/* Workspace manual control: claim once, heartbeat while held, release on stop.
   Readiness is independent of rosbridge. A failed request ends the hold; no
   automatic retry/resume happens without a fresh pointerdown or keydown. */
/* global window, document, navigator */
(function (window, document) {
    "use strict";

    var API = "/api/workspace/manual-control", HEX32 = /^[0-9a-f]{32}$/;
    var API_MS = 350, HEARTBEAT_MS = 150, POLL_MS = 1500, RETRY_MS = 3000;
    var LABELS = { forward: "Forward", backward: "Backward", left: "Left", right: "Right" };
    var DEMO_STATE = { phase: "demo", text: "Demo mode — manual control is unavailable.", tone: "demo" };
    var OFFLINE_STATE = { phase: "offline", text: "You are offline. Manual control is disabled.", tone: "error" };
    var LOADING_STATE = { phase: "loading", text: "Checking manual control…", tone: "pending" };
    var byId = function (id) { return document.getElementById(id); };

    var panel = byId("manual-control"), status = byId("manual-status");
    var stop = byId("manual-stop"), signOut = byId("sign-out");
    var buttons = [
        { button: byId("manual-forward"), dir: "forward" },
        { button: byId("manual-backward"), dir: "backward" },
        { button: byId("manual-left"), dir: "left" },
        { button: byId("manual-right"), dir: "right" }
    ];

    if (!panel || !status || !stop) { return; }
    for (var b = 0; b < buttons.length; b += 1) {
        if (!buttons[b].button) { return; }
    }

    var demo = true, started = false, epoch = 0;
    var ready = false, busy = false, generation = null;
    var pollTimer = null, polling = false, stopInFlight = false, hold = null;
    var notice = null, noticeTimer = null, remote = LOADING_STATE;

    function offline() { return typeof navigator !== "undefined" && navigator.onLine === false; }
    function hex32(value) { return typeof value === "string" && HEX32.test(value); }
    function errorCode(data) { return (data && data.error && data.error.code) || null; }
    function resetControl() { ready = false; busy = false; generation = null; }
    function cancelPoll() { if (pollTimer) { window.clearTimeout(pollTimer); } pollTimer = null; }

    /* One bounded same-origin request; settles exactly once. */
    function request(method, body, keepalive) {
        return new Promise(function (resolve) {
            var done = false, timer = null, controller = null;
            function finish(result) {
                if (done) return;
                done = true;
                if (timer) window.clearTimeout(timer);
                resolve(result);
            }
            if (typeof window.fetch !== "function") { finish({ ok: false, status: 0, code: "network", data: null }); return; }
            if (typeof window.AbortController === "function") {
                try { controller = new window.AbortController(); } catch (error) { controller = null; }
            }
            timer = window.setTimeout(function () {
                timer = null;
                if (controller) { try { controller.abort(); } catch (error) { /* noop */ } }
                finish({ ok: false, status: 0, code: "timeout", data: null });
            }, API_MS);
            var options = { method: method, credentials: "same-origin", cache: "no-store", headers: { Accept: "application/json" } };
            if (method !== "GET") {
                options.headers["Content-Type"] = "application/json";
                options.body = JSON.stringify(body || {});
            }
            if (keepalive) options.keepalive = true;
            if (controller) options.signal = controller.signal;
            var pending;
            try { pending = window.fetch(API, options); }
            catch (error) { finish({ ok: false, status: 0, code: "network", data: null }); return; }
            pending.then(function (response) {
                return response.text().then(function (text) {
                    var data = null, ok = response.ok && !response.redirected;
                    if (text) { try { data = JSON.parse(text); } catch (error) { data = null; } }
                    if (ok && method !== "GET") {
                        if (body && body.action === "claim") ok = !!(data && hex32(data.lease));
                        else ok = !!(data && data.ok === true);
                    }
                    finish({
                        ok: ok,
                        status: response.redirected ? 0 : response.status,
                        data: data,
                        code: ok ? errorCode(data)
                            : response.redirected ? "redirected"
                                : response.ok ? "invalid_response" : errorCode(data)
                    });
                });
            }).then(null, function () {
                finish({ ok: false, status: 0, code: "network", data: null });
            });
        });
    }

    function render() {
        var shown;
        if (demo) shown = DEMO_STATE;
        else if (hold) {
            var label = LABELS[hold.dir].toLowerCase();
            shown = hold.lease
                ? { phase: "held", text: "Moving " + label + ". Release or press STOP to stop.", tone: "active" }
                : { phase: "claiming", text: "Requesting control for " + label + "…", tone: "pending" };
        } else shown = notice || remote;

        panel.setAttribute("data-mode", demo ? "demo" : "live");
        panel.setAttribute("data-state", shown.phase);
        panel.setAttribute("data-ready", String(!demo && ready));
        panel.setAttribute("data-busy", String(!demo && busy));
        panel.setAttribute("data-held", String(!!hold));
        if (status.textContent !== shown.text) { status.textContent = shown.text; }
        status.setAttribute("data-tone", shown.tone);

        var canStart = !demo && ready && !busy && !!generation && !hold;
        for (var i = 0; i < buttons.length; i += 1) {
            var held = hold && hold.button === buttons[i].button;
            buttons[i].button.disabled = !canStart && !held;
            if (held) { buttons[i].button.setAttribute("data-held", "true"); }
            else { buttons[i].button.removeAttribute("data-held"); }
        }
        /* STOP remains available while ready/busy or during a local hold. */
        stop.disabled = demo || !(ready || busy || !!hold);
    }

    function setRemote(phase, text, tone) {
        remote = { phase: phase, text: text, tone: tone };
        render();
    }

    function setNotice(text, tone, phase, duration) {
        if (noticeTimer) { window.clearTimeout(noticeTimer); }
        notice = { phase: phase, text: text, tone: tone };
        if (duration !== 0) {
            noticeTimer = window.setTimeout(function () {
                noticeTimer = null;
                notice = null;
                render();
            }, duration || 2200);
        }
        render();
    }

    function clearNotice() { if (noticeTimer) window.clearTimeout(noticeTimer); noticeTimer = null; notice = null; }

    function clearHold() {
        var current = hold;
        if (!current) return null;
        if (current.timer) window.clearTimeout(current.timer);
        hold = null;
        return current;
    }

    function authFail() {
        clearHold();
        resetControl();
        cancelPoll();
        setRemote("auth", "Session expired. Sign in again to control the robot.", "error");
    }

    function failureText(result, action) {
        var failure = result.code;
        if (result.status === 401 || failure === "authentication_required") return "Session expired. Sign in again to control the robot.";
        if (failure === "control_busy") return "Robot is busy. Try again shortly.";
        if (failure === "control_expired") return "Control permission expired. Try again.";
        if (failure === "control_unavailable" || result.status === 503) return "Manual control is unavailable.";
        if (action === "heartbeat") return "Control connection lost. The robot stops automatically.";
        if (action === "stop") return "STOP could not be confirmed.";
        if (action === "release") return "Stop could not be confirmed.";
        return "Could not start manual control. Try again.";
    }

    function fail(result, action) {
        var message = failureText(result, action), failure = result.code;
        if (result.status === 401 || failure === "authentication_required") {
            authFail();
            setNotice(message, "error", "auth", 4000);
            return;
        }
        if (failure === "control_busy") { ready = false; busy = true; setNotice(message, "busy", "busy", 3000); pollSoon(0); return; }
        resetControl();
        if (failure === "control_expired") setRemote("expired", message, "error");
        else if (failure === "control_unavailable" || result.status === 503) setRemote("unavailable", message, "error");
        else setRemote("network", message, "error");
        setNotice(message, "error", "error", 4000);
        pollSoon(0);
    }

    function pollSoon(delay) {
        if (demo || offline() || stopInFlight || pollTimer || polling) return;
        pollTimer = window.setTimeout(function () { pollTimer = null; poll(); }, delay);
    }

    function poll() {
        if (demo || polling) return;
        if (offline()) { resetControl(); setRemote("offline", OFFLINE_STATE.text, "error"); return; }
        var pollEpoch = epoch;
        polling = true;
        request("GET", null, false).then(function (result) {
            polling = false;
            if (pollEpoch !== epoch) { if (!demo) pollSoon(0); return; }
            var data = result.data;
            if (result.ok && data && typeof data.ready === "boolean" &&
                    typeof data.busy === "boolean" && hex32(data.generation)) {
                ready = data.ready;
                busy = data.busy;
                generation = data.generation;
                if (busy) setRemote("busy", "Robot is busy. STOP is available.", "busy");
                else if (ready) setRemote("ready", "Ready. Hold a direction to move.", "ready");
                else setRemote("idle", "Manual control is not ready.", "pending");
                pollSoon(POLL_MS);
                return;
            }
            if (result.status === 401 || result.code === "authentication_required") { authFail(); return; }
            resetControl();
            if (result.code === "control_unavailable" || result.status === 503) setRemote("unavailable", "Manual control is unavailable.", "error");
            else setRemote("network", "Manual control unreachable. Retrying…", "error");
            pollSoon(RETRY_MS);
        });
    }

    function sendRelease(lease, keepalive, silent) {
        request("POST", { action: "release", lease: lease }, keepalive).then(function (result) {
            if (result.ok || result.code === "control_expired") return;
            if (result.status === 401 || result.code === "authentication_required") authFail();
            else if (!silent) setNotice(failureText(result, "release"), "error", "error", 4000);
        });
    }

    function releaseHold(keepalive) {
        var released = clearHold();
        if (!released) return;
        render();
        if (released.lease) sendRelease(released.lease, keepalive, keepalive);
    }

    function stopAll() {
        /* Fence cached status and in-flight claims until a fresh status after
           this STOP succeeds. This prevents a stale generation claim. */
        stopInFlight = true;
        epoch += 1;
        cancelPoll();
        clearHold();
        resetControl();
        render();
        setNotice("Stopping…", "pending", "stopping", 0);

        request("POST", { action: "stop" }, false).then(function (result) {
            stopInFlight = false;
            var authFailure = result.status === 401 || result.code === "authentication_required";
            if (result.ok) setNotice("Stopped.", "ready", "stopped", 1400);
            else {
                if (authFailure) authFail();
                setNotice(authFailure ? failureText(result, "stop") : "STOP could not be confirmed.",
                    "error", "error", 4500);
            }
            if (!authFailure) pollSoon(0);
        });
    }

    function heartbeat(current) {
        if (!current || hold !== current || !current.lease || current.inFlight) return;
        current.inFlight = true;
        var started = Date.now();
        request("POST", { action: "heartbeat", lease: current.lease, direction: current.dir }, false).then(function (result) {
            current.inFlight = false;
            if (hold !== current) return;
            if (!result.ok) {
                var lease = current.lease;
                clearHold();
                render();
                sendRelease(lease, true, true);
                fail(result, "heartbeat");
                return;
            }
            current.timer = window.setTimeout(function () { heartbeat(current); },
                Math.max(0, HEARTBEAT_MS - (Date.now() - started)));
        });
    }

    function start(entry, source, pointerId) {
        if (demo || !ready || busy || !generation || hold || offline()) return false;
        var current = {
            dir: entry.dir, button: entry.button, source: source,
            pointerId: typeof pointerId === "number" ? pointerId : null,
            epoch: epoch, lease: null, inFlight: false, timer: null
        };
        hold = current;
        render();
        request("POST", { action: "claim", generation: generation }, false).then(function (result) {
            var lease = result.ok && result.data && hex32(result.data.lease) ? result.data.lease : null;
            /* Input ended, STOP or mode switch before the claim returned:
               release the lease, never heartbeat it. */
            if (current.epoch !== epoch || hold !== current) { if (lease) sendRelease(lease, true, true); return; }
            if (!lease) { clearHold(); render(); fail(result, "claim"); return; }
            current.lease = lease;
            render();
            heartbeat(current);
        });
        return true;
    }

    function holdKey(event) {
        return event.key === " " || event.key === "Spacebar" || event.key === "Enter";
    }

    function pointerDown(entry, event) {
        if ((typeof event.button === "number" && event.button !== 0) ||
                event.isPrimary === false || hold) { return; }
        if (!start(entry, "pointer", event.pointerId)) { return; }
        event.preventDefault();
        if (typeof event.pointerId === "number" &&
                typeof entry.button.setPointerCapture === "function") {
            try { entry.button.setPointerCapture(event.pointerId); } catch (error) { /* noop */ }
        }
    }

    function pointerEnd(event) {
        if (!hold || hold.source !== "pointer") { return; }
        if (typeof event.pointerId === "number" && typeof hold.pointerId === "number" &&
                event.pointerId !== hold.pointerId) { return; }
        releaseHold(false);
    }

    function keyDown(entry, event) {
        if (!holdKey(event)) { return; }
        event.preventDefault();
        if (event.repeat || hold || event.ctrlKey || event.metaKey || event.altKey) { return; }
        if (!entry.button.disabled) { start(entry, "keyboard", null); }
    }

    function keyUp(entry, event) {
        if (!holdKey(event) || !hold || hold.source !== "keyboard" ||
                (entry && hold.button !== entry.button)) { return; }
        event.preventDefault();
        releaseHold(false);
    }

    for (var i = 0; i < buttons.length; i += 1) {
        (function (entry) {
            entry.button.addEventListener("pointerdown", function (event) { pointerDown(entry, event); }, { passive: false });
            entry.button.addEventListener("pointerup", pointerEnd, { passive: false });
            entry.button.addEventListener("pointercancel", pointerEnd, { passive: false });
            entry.button.addEventListener("lostpointercapture", pointerEnd, { passive: false });
            entry.button.addEventListener("keydown", function (event) { keyDown(entry, event); });
            entry.button.addEventListener("keyup", function (event) { keyUp(entry, event); });
            entry.button.addEventListener("blur", function () {
                if (hold && hold.source === "keyboard" && hold.button === entry.button) releaseHold(false);
            });
            entry.button.addEventListener("contextmenu", function (event) { event.preventDefault(); });
        })(buttons[i]);
    }

    window.addEventListener("pointerup", pointerEnd, true);
    window.addEventListener("pointercancel", pointerEnd, true);
    window.addEventListener("keyup", function (event) { keyUp(null, event); }, true);

    stop.addEventListener("click", function (event) {
        if (demo || stop.disabled) { return; }
        event.preventDefault();
        stopAll();
    });
    if (signOut) {
        signOut.addEventListener("click", function () {
            if (demo) { return; }
            cancelPoll();
            releaseHold(true);
        }, true);
    }

    /* Lifecycle stops: local state is cleared before any request. */
    window.addEventListener("blur", function () { releaseHold(true); });
    window.addEventListener("pagehide", function () { releaseHold(true); cancelPoll(); });
    window.addEventListener("pageshow", function (event) {
        if (!event.persisted || demo) return;
        resetControl();
        setRemote("loading", LOADING_STATE.text, "pending");
        pollSoon(0);
    });
    document.addEventListener("visibilitychange", function () {
        if (document.visibilityState === "hidden") releaseHold(true);
    });
    window.addEventListener("offline", function () {
        if (demo) return;
        releaseHold(true);
        epoch += 1;
        resetControl();
        cancelPoll();
        setRemote("offline", OFFLINE_STATE.text, "error");
    });
    window.addEventListener("online", function () {
        if (demo) return;
        resetControl();
        setRemote("loading", LOADING_STATE.text, "pending");
        pollSoon(0);
    });

    /* Public integration point used by app.js when the Workspace mode changes. */
    function setDemoMode(value) {
        var nextDemo = value === true;
        if (started && nextDemo === demo) { render(); return; }
        if (!demo && nextDemo) { cancelPoll(); releaseHold(true); }
        demo = nextDemo;
        started = true;
        epoch += 1;
        cancelPoll();
        clearNotice();
        resetControl();
        remote = demo ? DEMO_STATE : (offline() ? OFFLINE_STATE : LOADING_STATE);
        render();
        if (!demo && !offline()) pollSoon(0);
    }

    /* True while the robot's manual-control adapter answers and nothing else
       owns it: the preview then says "Preview only" instead of claiming the
       drive is disabled. */
    function isAvailable() {
        return !demo && (ready || busy);
    }

    window.WorkspaceManualControl = { setDemoMode: setDemoMode, isAvailable: isAvailable };
    setDemoMode(window.Session && typeof window.Session.getDemoMode === "function"
        ? window.Session.getDemoMode()
        : true);
})(window, document);
