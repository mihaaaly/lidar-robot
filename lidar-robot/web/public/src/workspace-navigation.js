/* ------------------------------------------------------------------
   LiDAR Autonomous Robot · supervised drive or stationary Nav2 test

   The robot issues the ticket and selects the profile. A physical start
   requires separate confirmation and drive:true in the authenticated POST.

   Rules encoded below:
     - start needs the `ready` state, an authoritative pose, a calculated
       route for the *current* destination on the *current* map revision
       and epoch, a known free cell, a focused/visible page, and a fresh
       operator confirmation for the reported profile;
     - a start is never sent automatically and never retried, and a start
       reply that arrives after a Stop is ignored;
     - while this page owns a run it sends one keepalive at a time, about
       every 300 ms, on a deadline shorter than the robot lease;
     - hiding or unfocusing the page, leaving Live Mode, losing the
       preview, the session, the authoritative pose or the map revision,
       or telemetry that stops updating ends the keepalive and requests a
       best-effort stop - the keepalive is never resumed, not even after a
       reconnection;
     - Stop is available while the robot reports submitting/accepted/
       canceling, also in a tab that never started the run, and also while
       this page's own start request is still unanswered.
   ------------------------------------------------------------------ */
/* global window, document, Uint8Array */
(function (window, document) {
    "use strict";

    var STATES = ["unavailable", "ready", "submitting", "accepted", "canceling",
        "canceled", "succeeded", "failed", "stopped"];
    /* The robot accepts a stop before the action exists and while it is
       running or already cancelling; repeating it is harmless. */
    var STOPPABLE = ["submitting", "accepted", "canceling"];
    var FINISHED = ["unavailable", "ready", "canceled", "succeeded", "failed", "stopped"];
    var ID = /^[0-9a-f]{32}$/;
    var HEARTBEAT_MS = 300;
    var RESPONSE_STATE_MS = 1500;
    /* The preview polls about every 250 ms; older telemetry than this means
       the stream stalled and the robot lease must not be extended blindly. */
    var STALE_MS = 2000;

    function finite(value) { return typeof value === "number" && Number.isFinite(value); }
    function isId(value) { return typeof value === "string" && ID.test(value); }
    function text(node, value) { if (node && node.textContent !== value) { node.textContent = value; } }
    function now() { return window.performance ? window.performance.now() : Date.now(); }
    function formatPoint(point) {
        return "X " + point.x.toFixed(2) + " m · Y " + point.y.toFixed(2) + " m";
    }
    function formatPose(pose) {
        var yaw = Math.atan2(Math.sin(pose.yaw), Math.cos(pose.yaw)) * 180 / Math.PI;
        return formatPoint(pose) + " · " + yaw.toFixed(1) + "°";
    }

    /* One telemetry navigation block, or null when it is not usable.
       The robot (through the Node proxy) sends exactly
       { state, ticket, mapRevision, pose }; anything else reads as "the
       robot did not report a block" instead of being guessed at. */
    function block(value) {
        if (!value || typeof value !== "object") { return null; }
        if (STATES.indexOf(value.state) === -1) { return null; }
        if (!isId(value.ticket)) { return null; }
        if (!Number.isSafeInteger(value.mapRevision) || value.mapRevision < 0) { return null; }
        var pose = value.pose;
        if (pose !== null) {
            if (!pose || typeof pose !== "object" || !finite(pose.x) || !finite(pose.y) || !finite(pose.yaw)) {
                return null;
            }
            pose = { x: pose.x, y: pose.y, yaw: pose.yaw };
        }
        return { ...(value.drive === true ? { drive: true } : {}), state: value.state, ticket: value.ticket, mapRevision: value.mapRevision, pose: pose };
    }

    /* 32 lowercase hex characters from the platform CSPRNG, or null when the
       browser cannot provide one (then no start is possible at all). */
    function owner(source) {
        var crypto = source || window.crypto;
        if (!crypto || typeof crypto.getRandomValues !== "function") { return null; }
        var bytes = new Uint8Array(16);
        crypto.getRandomValues(bytes);
        var value = "";
        for (var index = 0; index < bytes.length; index += 1) {
            value += (bytes[index] < 16 ? "0" : "") + bytes[index].toString(16);
        }
        return value;
    }

    /* The whole start gate, pure: everything the robot, the workspace and
       the planner have to agree on before the operator's checkbox matters.
       `context` is the snapshot built by workspace-live.js plus the page's
       own focus/visibility flag. */
    function evaluate(context) {
        var nav = context && context.navigation ? context.navigation : null;
        if (!nav) {
            return { visible: false, startable: false, reason: "The robot has not reported a navigation profile." };
        }
        if (!context.online) {
            return { visible: true, startable: false, reason: "Waiting for live telemetry from the robot." };
        }
        if (!context.focused) {
            return { visible: true, startable: false, reason: "Keep this page visible and focused to start navigation." };
        }
        if (context.stackState !== "ready" || context.mode !== "planning") {
            return { visible: true, startable: false, reason: "Navigation needs the ready Route planning mode." };
        }
        if (typeof context.epoch !== "string" || !context.epoch) {
            return { visible: true, startable: false, reason: "Waiting for the robot telemetry session." };
        }
        if (nav.state !== "ready") {
            return { visible: true, startable: false, reason: "The robot is not ready for a new navigation action." };
        }
        if (!isId(nav.ticket)) {
            return { visible: true, startable: false, reason: "The robot has not issued a navigation ticket." };
        }
        if (!nav.pose) {
            return { visible: true, startable: false, reason: "The robot has no authoritative pose on the current map." };
        }
        if (!(nav.mapRevision >= 1) || nav.mapRevision !== context.mapRevision) {
            return { visible: true, startable: false, reason: "The planning map is not the map the robot reported. Wait for the map, then recalculate." };
        }
        if (!context.target) {
            return { visible: true, startable: false, reason: "Select a free destination on the map." };
        }
        if (context.free !== true) {
            return { visible: true, startable: false, reason: "The destination is not known free on the current map." };
        }
        if (!context.planTarget || context.planTarget.x !== context.target.x ||
            context.planTarget.y !== context.target.y) {
            return { visible: true, startable: false, reason: "Calculate the route for this destination first." };
        }
        if (context.planEpoch !== context.epoch || context.planMapRevision !== context.mapRevision) {
            return { visible: true, startable: false, reason: "The map or the robot session changed. Recalculate the route." };
        }
        if (nav.drive && context.catalogDrive) {
            var dx = context.target.x - nav.pose.x, dy = context.target.y - nav.pose.y;
            if (context.planTicket !== nav.ticket) {
                return { visible: true, startable: false, reason: "The route ticket changed. Calculate the route again." };
            }
            if (Math.hypot(dx, dy) < 0.20) {
                return { visible: true, startable: false, reason: "Choose a destination at least 20 cm away." };
            }
        }
        return { visible: true, startable: true, reason: nav.drive ? "Check the path and confirm physical motion." : "Route calculated on the current map. Confirm the disconnected motor power to start." };
    }

    /* Why the keepalive must not run; null means "keep going". Pure, so the
       fail-closed rules (fresh telemetry, authoritative pose, watched page,
       same run) can be tested without a DOM, timers or a network. `page` is
       { live, hidden, focused } and `run` is the owner record. */
    function keepaliveBlocked(context, run, page, nowMs) {
        if (!page || !page.live) { return "live-off"; }
        if (!context) { return "offline"; }
        if (page.hidden) { return "hidden"; }
        if (page.focused === false) { return "unfocused"; }
        if (!context.online) { return "offline"; }
        if (context.stackState !== "ready" || context.mode !== "planning") { return "offline"; }
        if (!run) { return "offline"; }
        if (typeof context.telemetryAt !== "number" ||
            (typeof nowMs === "number" && nowMs - context.telemetryAt > STALE_MS)) {
            return "stale";
        }
        if (!context.navigation) { return "offline"; }
        if (!context.navigation.pose) { return "pose"; }
        if (typeof context.session !== "string" || context.session !== run.session) { return "session"; }
        if (context.epoch !== run.epoch) { return "epoch"; }
        if (!(context.mapRevision >= 1) || context.mapRevision !== run.mapRevision) { return "map"; }
        return null;
    }

    function stateLabel(state) {
        switch (state) {
            case "ready": return "Ready";
            case "submitting": return "Submitting";
            case "accepted": return "Accepted · active";
            case "canceling": return "Canceling";
            case "canceled": return "Canceled";
            case "succeeded": return "Succeeded";
            case "failed": return "Failed";
            case "stopped": return "Stopped";
            default: return "Unavailable";
        }
    }

    /* Deliberately careful wording: success does not prove movement, and a
       stop is only done once the robot says so. */
    function stateNote(state) {
        switch (state) {
            case "ready":
                return "Ready. Nothing runs until you press Start.";
            case "submitting":
                return "Start submitted. Waiting for the robot to accept the action.";
            case "accepted":
                return "The action is active. Press Stop to end it; keep this page focused.";
            case "canceling":
                return "Stop requested. Waiting for the action to finish cancelling — not canceled yet.";
            case "canceled":
                return "The action was canceled. Navigation did not complete.";
            case "succeeded":
                return "The action reported success. That does not prove the robot moved; check the robot.";
            case "failed":
                return "The action failed or was aborted. Check the robot before another attempt.";
            case "stopped":
                return "The action was stopped.";
            default:
                return "Navigation is unavailable. Start stays disabled.";
        }
    }

    /* Fallback stops are fire-and-forget, so the wording never claims one was
       confirmed. */
    var REASONS = {
        "live-off": "Live Mode ended the keepalive; a best-effort stop was requested.",
        "offline": "Live telemetry was lost: the keepalive ended and a best-effort stop was requested.",
        "hidden": "The page was hidden: the keepalive ended and a best-effort stop was requested.",
        "unfocused": "The page lost focus: the keepalive ended and a best-effort stop was requested.",
        "session": "The selected map or the signed-in session changed: a best-effort stop was requested.",
        "epoch": "The robot started a new session: the keepalive ended and a best-effort stop was requested.",
        "map": "The map revision changed: the keepalive ended and a best-effort stop was requested.",
        "stale": "Live telemetry stopped updating: the keepalive ended and a best-effort stop was requested.",
        "pose": "The authoritative pose is missing: the keepalive ended and a best-effort stop was requested.",
        "network": "The keepalive failed: a best-effort stop was requested, the run is not resumed.",
        "signed-out": "The session expired: a best-effort stop was requested. Sign in again.",
        "unknown": "The start was not confirmed: a best-effort stop was requested. Check the robot before retrying."
    };

    function create(options) {
        var settings = options || {};
        var request = settings.request;
        var dom = {};
        ["stationary-nav-panel", "stationary-nav-confirm", "stationary-nav-start", "stationary-nav-stop",
            "stationary-nav-state", "stationary-nav-target", "stationary-nav-map", "stationary-nav-pose",
            "stationary-nav-note"].forEach(function (id) {
            dom[id] = document.getElementById(id);
        });
        if (!dom["stationary-nav-panel"] || typeof request !== "function") {
            return {
                update: function () {}, setLive: function () {},
                isActive: function () { return false; }, isBusy: function () { return false; }
            };
        }

        var live = false;
        var context = null;
        var run = null;
        var pending = null;
        /* A Stop has been requested locally and the robot has not yet
           reported a state that proves the action is over. While this is
           true the label stays "Canceling"; it must never fall back to the
           pre-stop telemetry state just because the request took long. */
        var canceling = false;
        var busy = null;
        var timer = null;
        var note = "";
        var startable = false;
        /* Bumped by every new command, so a late start reply can never touch
           the state of a run that a Stop (or a newer start) has taken over. */
        var token = 0;

        function gaze() {
            return !document.hidden && (typeof document.hasFocus !== "function" || document.hasFocus());
        }

        function view() {
            return context ? Object.assign({ focused: gaze() }, context) : null;
        }

        function effectiveState() {
            var state = context && context.navigation ? context.navigation.state : "unavailable";
            if (canceling && FINISHED.indexOf(state) === -1) { return "canceling"; }
            if (pending && pending.state !== state && now() - pending.at < RESPONSE_STATE_MS) {
                return pending.state;
            }
            return state;
        }

        function acceptState(state) {
            pending = STATES.indexOf(state) === -1 ? null : { state: state, at: now() };
            /* Any finished state is feedback from the robot; only then may
               the local cancellation stop being pending. */
            if (FINISHED.indexOf(state) !== -1) { canceling = false; }
        }

        function cancelBeat() {
            if (timer !== null) {
                window.clearTimeout(timer);
                timer = null;
            }
        }

        function ticketForStop() {
            if (run && !run.ended && isId(run.ticket)) { return run.ticket; }
            var nav = context && context.navigation;
            return nav && isId(nav.ticket) ? nav.ticket : null;
        }

        /* The keepalive may only run while the page is watched, the telemetry
           is fresh and the run still belongs to this exact map, epoch and
           session. Every branch fails closed. */
        function blockReason() {
            return keepaliveBlocked(context, run,
                { live: live, hidden: document.hidden, focused: gaze() }, now());
        }

        function sendFallbackStop(ticket) {
            if (!isId(ticket)) { return; }
            request({ op: "stop", ticket: ticket }).then(function (state) {
                if (ticket !== ticketForStop()) { return; }
                acceptState(state);
                render();
            }).catch(function () {
                /* Best effort: the wording already avoids claiming a stop. */
            });
        }

        function clearStopPendingNote() {
            if (/^Stop requested\./.test(note)) { note = ""; }
        }

        function finishRun() {
            cancelBeat();
            run = null;
            pending = null;
            canceling = false;
        }

        function endRun(reason, shouldStop) {
            if (!run) { return; }
            var ticket = run.ticket;
            run.ended = true;
            cancelBeat();
            if (shouldStop) { sendFallbackStop(ticket); }
            note = REASONS[reason] || "The keepalive ended and a best-effort stop was requested.";
        }

        async function beat() {
            timer = null;
            if (!run || run.ended) { return; }
            var blocked = blockReason();
            if (blocked) {
                endRun(blocked, true);
                render();
                return;
            }
            var watch = run;
            try {
                var state = await request({ op: "keepalive", ticket: watch.ticket, owner: watch.owner });
                if (!run || run.ended || run !== watch) { return; }
                acceptState(state);
                if (FINISHED.indexOf(state) !== -1) {
                    note = "";
                    finishRun();
                } else {
                    timer = window.setTimeout(beat, HEARTBEAT_MS);
                }
            } catch (error) {
                if (run && !run.ended && run === watch) {
                    endRun(error && error.status === 401 ? "signed-out" : "network", true);
                }
            } finally {
                render();
            }
        }

        async function start() {
            var verdict = evaluate(view());
            if (!live || busy || !verdict.startable || (run && !run.ended) ||
                !dom["stationary-nav-confirm"].checked) {
                return;
            }
            var ownerId = owner();
            if (!ownerId) {
                note = "This browser cannot generate a secure owner id, so navigation cannot start.";
                render();
                return;
            }
            var target = context.target;
            var nav = context.navigation;
            var watch = run = {
                owner: ownerId,
                ticket: nav.ticket,
                epoch: context.epoch,
                mapRevision: context.mapRevision,
                session: context.session,
                target: { x: target.x, y: target.y },
                ended: false
            };
            var mine = ++token;
            busy = "start";
            note = "Start submitted. Waiting for the robot to accept the action.";
            dom["stationary-nav-confirm"].checked = false;
            render();
            var state;
            try {
                state = await request({
                    op: "start",
                    ...(nav.drive ? { drive: true } : {}),
                    ticket: watch.ticket,
                    owner: watch.owner,
                    epoch: watch.epoch,
                    mapRevision: watch.mapRevision,
                    x: target.x,
                    y: target.y
                });
            } catch (error) {
                if (mine !== token || run !== watch) { render(); return; }
                busy = null;
                var status = error && error.status;
                if (status === 401) {
                    run = null;
                    note = "The session expired. Sign in again before starting again.";
                } else if (status === 409) {
                    run = null;
                    note = "The robot refused the start; another request may already own the action.";
                } else if (status === 400 || status === 422) {
                    run = null;
                    note = "The robot rejected the request. Recalculate the route and try again.";
                } else {
                    endRun("unknown", true);
                }
                render();
                return;
            }
            if (mine !== token || run !== watch || watch.ended) { render(); return; }
            busy = null;
            acceptState(state);
            note = "";
            if (state === "submitting" || state === "accepted") {
                timer = window.setTimeout(beat, HEARTBEAT_MS);
            } else if (FINISHED.indexOf(state) !== -1) {
                finishRun();
            } else {
                run = null;
            }
            render();
        }

        async function stop() {
            if (!live || busy === "stop") { return; }
            var ticket = ticketForStop();
            if (!isId(ticket)) { return; }
            var watch = run;
            if (watch) { watch.ended = true; }
            /* Invalidate any start reply still on the wire and stop the
               keepalive now: a stop must never wait behind another request. */
            var mine = ++token;
            cancelBeat();
            busy = "stop";
            canceling = true;
            note = "Stop requested. Waiting for the robot to report the action state.";
            render();
            var state;
            try {
                state = await request({ op: "stop", ticket: ticket });
                if (mine !== token) { return; }
            } catch (error) {
                if (mine !== token) { return; }
                busy = null;
                note = error && error.status === 401 ?
                    "The session expired. Sign in again; check the robot." :
                    "Stop was not confirmed. Check the robot, then press Stop again.";
                render();
                return;
            }
            busy = null;
            acceptState(state);
            if (FINISHED.indexOf(state) !== -1) {
                note = "";
                finishRun();
            } else {
                note = "Stop requested. The action is not finished yet.";
            }
            render();
        }

        function render() {
            var verdict = evaluate(view());
            var state = effectiveState();
            var ticket = ticketForStop();
            var visible = live && (verdict.visible || Boolean(run) || busy !== null);
            var canStart = verdict.startable && !busy && !run;
            /* Stop also works while this page's own start is still unanswered
               (the robot accepts a stop before it accepts the start). */
            var canStop = live && busy !== "stop" && isId(ticket) &&
                (busy === "start" || Boolean(run && !run.ended) || STOPPABLE.indexOf(state) !== -1);

            dom["stationary-nav-panel"].hidden = !visible;
            if (!visible) {
                dom["stationary-nav-confirm"].disabled = true;
                dom["stationary-nav-confirm"].checked = false;
                dom["stationary-nav-start"].disabled = true;
                dom["stationary-nav-stop"].disabled = true;
                return;
            }
            if (!canStart) { dom["stationary-nav-confirm"].checked = false; }
            dom["stationary-nav-confirm"].disabled = !canStart;
            dom["stationary-nav-start"].disabled = !canStart || !dom["stationary-nav-confirm"].checked;
            dom["stationary-nav-stop"].disabled = !canStop;
            text(dom["stationary-nav-state"], stateLabel(state) +
                (busy === "start" ? " · sending start" : busy === "stop" ? " · sending stop" : ""));
            text(dom["stationary-nav-target"], context && context.target ? formatPoint(context.target) : "No destination.");
            text(dom["stationary-nav-map"], context && context.mapRevision >= 1 ?
                "revision " + context.mapRevision + " · epoch " + String(context.epoch || "").slice(0, 8) :
                "No map revision yet.");
            var nav = context && context.navigation;
            text(dom["stationary-nav-pose"], nav && nav.pose ? formatPose(nav.pose) : "No authoritative pose.");
            var guidance = state === "ready" && !verdict.startable ? verdict.reason : stateNote(state);
            if (nav && nav.drive && context.catalogDrive && ["succeeded", "canceled", "failed", "stopped"].includes(state)) {
                guidance += " Select a destination and calculate a new route.";
            }
            text(dom["stationary-nav-note"], note || guidance);
        }

        var panel = dom["stationary-nav-panel"];
        var labels = [
            ["#stationary-nav-title", "Drive to destination"],
            [".drive-mode", "PHYSICAL MOTION"],
            [".drive-warning span", "The robot will move. Check the map, pose and path. Stay beside the power cutoff."],
            ["#stationary-nav-confirm-text", "The route is clear and I am supervising physical motion."],
            ["#stationary-nav-start", "Drive to selected point"],
            ["#stationary-nav-stop", "STOP ROBOT"]
        ].map(function (item) {
            var element = panel.querySelector(item[0]);
            return [element, item[1], element.textContent];
        });

        function update(next) {
            var old = context && context.navigation;
            var incoming = next && next.navigation;
            if (incoming && (!old || old.drive !== incoming.drive || old.ticket !== incoming.ticket)) {
                dom["stationary-nav-confirm"].checked = false;
                note = "";
                labels.forEach(function (item) { text(item[0], incoming.drive ? item[1] : item[2]); });
            }
            context = next || null;
            var raw = context && context.navigation ? context.navigation.state : "unavailable";
            var verdict = evaluate(view());
            if (incoming && incoming.drive && ((run && run.ticket !== incoming.ticket) ||
                ((run || busy === "stop") &&
                ["succeeded", "canceled", "failed", "stopped"].includes(raw)))) {
                token += 1;
                busy = null;
                note = "";
                finishRun();
            }
            /* Any final telemetry state is feedback: end the local pending
               cancellation even in a tab that never owned this run. */
            if (canceling && FINISHED.indexOf(raw) !== -1) {
                clearStopPendingNote();
                canceling = false;
                finishRun();
            } else if (canceling && STOPPABLE.indexOf(raw) === -1) {
                canceling = false;
                finishRun();
            }
            /* The pending-stop sentence must never outlive the terminal
               telemetry state, even if the local flag was already cleared. */
            if (FINISHED.indexOf(raw) !== -1) { clearStopPendingNote(); }
            if (run && !run.ended) {
                var blocked = blockReason();
                if (blocked) { endRun(blocked, true); }
            }
            if (run && run.ended) {
                var state = effectiveState();
                if (FINISHED.indexOf(state) !== -1) {
                    /* A pending Stop is now resolved by telemetry; drop the
                       "not finished yet" note so the final state explains
                       the result instead. */
                    clearStopPendingNote();
                    finishRun();
                }
            }
            if (startable && !verdict.startable) { dom["stationary-nav-confirm"].checked = false; }
            startable = verdict.startable;
            render();
        }

        function setLive(value) {
            live = Boolean(value);
            if (!live) {
                if (run && !run.ended) { endRun("live-off", true); }
                token += 1;
                finishRun();
                cancelBeat();
                busy = null;
                pending = null;
                note = "";
                startable = false;
                dom["stationary-nav-confirm"].checked = false;
            }
            render();
        }

        /* Losing attention ends the run: the robot lease is the last line of
           defence, not the first. Nothing restarts the keepalive later. */
        function lostAttention() {
            if (!run || run.ended) { return; }
            if (document.hidden) { endRun("hidden", true); render(); return; }
            if (typeof document.hasFocus === "function" && !document.hasFocus()) {
                endRun("unfocused", true);
                render();
            }
        }

        /* The workspace disables new selections, route calculation and mode
           switches while this is true, so an active test keeps its target,
           its route and its sensor mode. */
        function isActive() {
            var state = effectiveState();
            return live && (busy !== null || Boolean(run && !run.ended) ||
                ["submitting", "accepted", "canceling"].indexOf(state) !== -1);
        }

        dom["stationary-nav-confirm"].addEventListener("change", render);
        dom["stationary-nav-start"].addEventListener("click", start);
        dom["stationary-nav-stop"].addEventListener("click", stop);
        document.addEventListener("visibilitychange", lostAttention);
        window.addEventListener("blur", lostAttention);
        window.addEventListener("pagehide", function () {
            if (run && !run.ended) { endRun("hidden", true); }
        });

        return {
            update: update,
            setLive: setLive,
            isActive: isActive,
            isBusy: function () { return busy !== null; }
        };
    }

    window.WorkspaceNavigation = {
        HEARTBEAT_MS: HEARTBEAT_MS,
        STALE_MS: STALE_MS,
        STATES: STATES,
        block: block,
        create: create,
        evaluate: evaluate,
        keepaliveBlocked: keepaliveBlocked,
        owner: owner
    };
})(window, document);
