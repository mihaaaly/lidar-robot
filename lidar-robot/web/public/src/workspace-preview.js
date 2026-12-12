/* global window, document */
(function () {
    "use strict";

    var API = "/api/workspace/";
    var MODES = ["idle", "mapping", "planning"];
    /* The only map id this page may put on the wire: the server catalog
       shape ("catalog-" + sha256). Validated again here, so a demo/static
       map id can never reach the robot even if a caller passes one. */
    var CATALOG_ID = /^catalog-[0-9a-f]{64}$/;
    var STATES = ["idle", "starting", "ready", "error"];
    var ORDER = ["/tf_static", "/tf", "/map", "/amcl_pose", "/odom", "/imu/data_raw", "/scan"];
    var NAVIGATION_STATES = ["unavailable", "ready", "submitting", "accepted", "canceling",
        "canceled", "succeeded", "failed", "stopped"];
    /* Shorter than the robot's 1.5 s navigation lease, so a keepalive is
       already over before the lease could expire. */
    var NAVIGATION_TIMEOUT_MS = 1200;

    function create(callbacks) {
        var lifetime = null;
        var timer = null;
        var cursor = null;
        var controlPending = false;
        var revision = 0;

        async function request(path, run, body) {
            var writing = body !== undefined;
            var signal = AbortSignal.any([run.signal, AbortSignal.timeout(writing ? 15000 : 5000)]);
            var response = await window.fetch(API + path, {
                method: writing ? "POST" : "GET",
                credentials: "same-origin", cache: "no-store", redirect: "error", signal: signal,
                headers: writing ? { "Content-Type": "application/json" } : undefined,
                body: writing ? JSON.stringify(body) : undefined
            });
            if (!response.ok) { throw Object.assign(new Error("Workspace request failed"), { status: response.status }); }
            return response.json();
        }

        async function poll(run) {
            var wait = 250;
            var generation = revision;
            try {
                if (document.hidden) { wait = 1000; return; }
                // Request full snapshots during startup so latched data is not skipped.
                var query = cursor && cursor.state === "ready" ? "?" + new URLSearchParams({ after: cursor.revision, epoch: cursor.epoch }) : "";
                var packet = await request("telemetry" + query, run);
                if (run !== lifetime || generation !== revision || controlPending) { return; }
                if (packet && packet.configured === false) {
                    cursor = null;
                    wait = 2500;
                    callbacks.onStatus("disabled");
                    return;
                }
                if (!packet || packet.configured !== true || typeof packet.epoch !== "string" || !packet.epoch ||
                    !Number.isSafeInteger(packet.revision) || packet.revision < 0 ||
                    !MODES.includes(packet.mode) || !STATES.includes(packet.state) || !Array.isArray(packet.messages)) {
                    throw new Error("Invalid telemetry packet");
                }
                var changed = !cursor || cursor.epoch !== packet.epoch || cursor.mode !== packet.mode || packet.revision < cursor.revision;
                cursor = { epoch: packet.epoch, revision: packet.revision, mode: packet.mode, state: packet.state };
                callbacks.onStatus("online", packet, changed);
                if (packet.state !== "ready") { wait = 700; return; }
                var byTopic = new Map(packet.messages.filter(item => item && item.msg).map(item => [item.topic, item.msg]));
                for (var topic of ORDER) {
                    if (byTopic.has(topic)) { callbacks.onMessage(topic, byTopic.get(topic)); }
                }
            } catch (error) {
                if (run !== lifetime || generation !== revision) { return; }
                cursor = null;
                wait = 2500;
                callbacks.onStatus(error.status === 401 ? "signed-out" : "offline");
            } finally {
                if (run === lifetime) { timer = window.setTimeout(function () { poll(run); }, wait); }
            }
        }

        function start() {
            if (lifetime) { return; }
            lifetime = new AbortController();
            callbacks.onStatus("connecting");
            poll(lifetime);
        }

        function stop() {
            if (!lifetime) { return; }
            lifetime.abort();
            lifetime = cursor = null;
            controlPending = false;
            revision += 1;
            window.clearTimeout(timer);
        }

        /* mode is one of MODES. mapId is optional: only Route planning can
           name a catalog map, and without it the wire format stays { mode }
           (the robot then plans on its live SLAM map). */
        async function setMode(mode, mapId) {
            if (!lifetime || controlPending || !MODES.includes(mode)) { return false; }
            var body = { mode: mode };
            if (mode === "planning" && typeof mapId === "string" && CATALOG_ID.test(mapId)) {
                body.mapId = mapId;
            }
            var run = lifetime;
            controlPending = true;
            revision += 1;
            try {
                await request("mode", run, body);
                return run === lifetime;
            } finally {
                if (run === lifetime) {
                    cursor = null;
                    revision += 1;
                    controlPending = false;
                }
            }
        }

        async function plan(point) {
            if (!lifetime || controlPending || !cursor || cursor.mode !== "planning" || cursor.state !== "ready") {
                throw new Error("Planner not ready");
            }
            var result = await request("plan", lifetime, { x: point.x, y: point.y });
            if (!result || !result.path || !Array.isArray(result.path.poses) || result.path.poses.length < 2) {
                throw new Error("Invalid route");
            }
            return result.path;
        }

        async function saveMap(name, epoch) {
            if (!lifetime || controlPending || !cursor || cursor.mode !== "mapping" ||
                cursor.state !== "ready" || cursor.epoch !== epoch) {
                throw Object.assign(new Error("Mapping not ready"), { status: 422 });
            }
            var result = await request("save-map", lifetime, { name: name, epoch: epoch });
            if (!result || !result.map || result.map.map_name !== name) { throw new Error("Unconfirmed save"); }
        }

        /* POST /api/workspace/navigation with the same authenticated fetch as
           every other workspace call, but on its own short deadline and
           deliberately independent of the telemetry lifetime: the final
           stop after Live Mode was turned off still has to leave the
           browser. The reply is exactly { state }. */
        async function navigate(body) {
            var response = await window.fetch(API + "navigation", {
                method: "POST",
                credentials: "same-origin",
                cache: "no-store",
                redirect: "error",
                keepalive: true,
                signal: AbortSignal.timeout(NAVIGATION_TIMEOUT_MS),
                headers: { Accept: "application/json", "Content-Type": "application/json" },
                body: JSON.stringify(body)
            });
            if (!response.ok) {
                throw Object.assign(new Error("Navigation request failed"), { status: response.status });
            }
            var data = await response.json();
            if (!data || NAVIGATION_STATES.indexOf(data.state) === -1) {
                throw Object.assign(new Error("Invalid navigation reply"), { status: 0 });
            }
            return data.state;
        }

        return { start: start, stop: stop, setMode: setMode, plan: plan, navigate: navigate, saveMap: saveMap };
    }

    window.WorkspacePreview = { create: create };
})();
