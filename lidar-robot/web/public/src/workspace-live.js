/* global window, document */
(function () {
    "use strict";

    var Frame = window.WorkspaceFrames;
    var FRESH_MS = 2500;
    var ZOOM = [0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];
    var MODE_LABELS = { idle: "Sensors off", mapping: "Mapping", planning: "Route planning" };

    function create(callbacks) {
        var dom = {};
        for (var id of ["workspace-view-tools", "show-radar", "show-map", "preview-modes", "preview-status", "workspace-topic",
            "radar-svg", "radar-title", "view-origin", "map-route-legend", "live-map-view", "live-map-canvas", "live-map-message",
            "robot-telemetry", "robot-odom", "robot-pose", "robot-imu", "scale-value", "scale-unit", "zoom-in", "zoom-out",
            "zoom-note", "zoom-title", "map-rotate", "nav-destination", "nav-note", "send-goal", "goal-coordinates"]) {
            dom[id] = document.getElementById(id);
        }
        var shell = document.querySelector("main.workspace");
        var modeButtons = Array.from(dom["preview-modes"].querySelectorAll("[data-preview-mode]"));
        var renderer = window.WorkspaceLiveMap.create(dom["live-map-canvas"]);
        var frames = Frame.create(FRESH_MS);
        var enabled = false;
        var service = "connecting";
        var mode = "idle";
        var state = "idle";
        var view = "radar";
        var map, scan, odom, amcl, imu, plan, selected;
        var note = "";
        var modeNote = "";
        var switching = false;
        var calculating = false;
        var generation = 0;
        var modeGeneration = 0;
        var zoomIndex = 2;
        var rotation = 0;
        var refresh = null;
        var animation = null;
        /* Latest telemetry packet facts: the epoch and the navigation block.
           The map revision is only taken from the packet that carried /map. */
        var packetInfo = null;
        var packetAt = 0;
        var mapRevision = 0;
        var mapEpoch = null;
        var planTarget = null;
        var planEpoch = null;
        var planMapRevision = 0;
        var preview = window.WorkspacePreview.create({ onStatus: onStatus, onMessage: onMessage });
        var navigation = window.WorkspaceNavigation.create({
            request: function (body) { return preview.navigate(body); }
        });

        function now() { return window.performance.now(); }
        function latest(record, at) { return record && at - record.at <= FRESH_MS ? record.msg : null; }
        function frameOf(msg) { return Frame.name(msg && msg.header && msg.header.frame_id); }
        function text(node, value) { if (node.textContent !== value) { node.textContent = value; } }
        function formatPoint(p) { return "X " + p.x.toFixed(2) + " m · Y " + p.y.toFixed(2) + " m"; }
        function formatPose(p) {
            var yaw = Math.atan2(Math.sin(p.yaw), Math.cos(p.yaw)) * 180 / Math.PI;
            return formatPoint(p) + " · " + yaw.toFixed(1) + "°";
        }
        function msgPose(msg) {
            var pose = msg && msg.pose && msg.pose.pose;
            return pose ? Frame.pose(pose.position, pose.orientation) : null;
        }

        function localization(at) {
            var frame = frameOf(map);
            if (!frame) { return null; }
            var navBlock = packetInfo ? packetInfo.navigation : null;
            if (navBlock && mode === "planning") {
                /* The stationary navigation profile owns the pose in this
                   mode: a different estimator is never substituted, no pose
                   means "no pose", and an old pose is treated as missing
                   instead of being drawn as a frozen live position. */
                var fresh = packetAt > 0 && at - packetAt <= window.WorkspaceNavigation.STALE_MS;
                return navBlock.pose && fresh ? { value: navBlock.pose, source: "stationary profile" } : null;
            }
            var estimate = latest(amcl, at);
            var value = msgPose(estimate);
            if (value && frameOf(estimate) === frame) { return { value: value, source: "AMCL" }; }
            value = frames.lookup(frame, "base_link", at);
            if (value) { return { value: value, source: "TF" }; }
            var sample = latest(odom, at);
            var transform = frames.lookup(frame, frameOf(sample), at);
            value = msgPose(sample);
            return transform && value ? { value: Frame.compose(transform, value), source: "EKF + TF" } : null;
        }

        function laserPose(at, robot, msg) {
            if (!robot || !msg) { return null; }
            var relative = frames.lookup("base_link", frameOf(msg), at);
            return relative ? Frame.compose(robot, relative) : frames.lookup(frameOf(map), frameOf(msg), at);
        }

        function pathPoints(at) {
            if (!plan || frameOf(plan) !== "map") { return []; }
            var transform = frames.lookup(frameOf(map), frameOf(plan), at);
            return transform ? plan.poses.slice(0, 10000).flatMap(function (entry) {
                var p = entry && entry.pose && entry.pose.position;
                return p && Number.isFinite(p.x) && Number.isFinite(p.y) ? [Frame.compose(transform, { x: p.x, y: p.y, yaw: 0 })] : [];
            }) : [];
        }

        function ready() { return service === "online" && state === "ready" && !switching; }
        /* The planner context independent of our own in-flight request, so a
           completed plan can be checked against the live map, pose and mode. */
        function planningReady(at) {
            return packetInfo && ready() && mode === "planning" && !navigation.isActive() &&
                frameOf(map) === "map" && Boolean(localization(at)) &&
                (!packetInfo.navigation || packetInfo.navigation.mapRevision === mapRevision);
        }
        function canPlan(at) { return !calculating && planningReady(at); }
        /* An active stationary test owns the target, the route and the mode:
           the buttons stay disabled until the action is finished. */
        function canSwitch() {
            return service === "online" && !switching && !calculating && state !== "starting" &&
                !navigation.isActive();
        }
        function statusText() {
            if (service === "disabled") { return "Stationary preview is not configured on this server."; }
            if (service === "signed-out") { return "Session expired. Sign in again to see live data."; }
            if (service === "offline") { return "Preview offline · Retrying…"; }
            if (service === "connecting") { return "Connecting to stationary preview…"; }
            if (modeNote) { return modeNote; }
            if (switching) { return "Switching preview mode…"; }
            if (state === "starting") {
                return mode === "idle" ? "Stopping sensors…" : "Starting sensors. Leave the robot still while the IMU calibrates.";
            }
            if (state === "error") { return "The sensor stack did not start. Check the robot or retry the mode."; }
            return mode === "idle" ? "Choose Mapping or Route planning to start sensors. Drive is disabled." :
                MODE_LABELS[mode] + " · Drive disabled";
        }

        function invalidateTargets(reason) {
            if (selected || plan) { note = reason; }
            if (calculating) {
                // Invalidate the in-flight response and let the user pick
                // another point as soon as the replacement map is ready.
                generation += 1;
                calculating = false;
            }
            selected = plan = null;
            planTarget = null;
            planEpoch = null;
            planMapRevision = 0;
        }

        function sessionKey() {
            var id = null;
            try {
                var selection = window.MapStorage ? window.MapStorage.read(window.localStorage) : null;
                id = selection ? selection.id : null;
            } catch (error) {
                id = null;
            }
            return (packetInfo ? packetInfo.epoch : "-") + "|" + (id || "-");
        }

        function updateNavigation() {
            navigation.update({
                online: service === "online",
                mode: mode,
                stackState: state,
                epoch: packetInfo ? packetInfo.epoch : null,
                telemetryAt: packetAt,
                mapRevision: mapRevision,
                navigation: packetInfo ? packetInfo.navigation : null,
                target: selected ? { x: selected.x, y: selected.y } : null,
                planTarget: planTarget,
                planEpoch: planEpoch,
                planMapRevision: planMapRevision,
                free: selected ? window.WorkspaceLiveMap.isFree(map, selected.x, selected.y) : null,
                session: sessionKey()
            });
        }

        function render() {
            animation = null;
            if (!enabled) { return; }
            var at = now();
            var robot = localization(at);
            var odometry = msgPose(latest(odom, at));
            var inertial = latest(imu, at);
            var scanMsg = latest(scan, at);
            if (scan && !scanMsg) { scan = null; callbacks.onScan(null); }
            text(dom["robot-odom"], odometry ? formatPose(odometry) : "—");
            text(dom["robot-pose"], robot ? formatPose(robot.value) + " · " + robot.source : "—");
            var gyro = inertial && inertial.angular_velocity && inertial.angular_velocity.z;
            var acceleration = inertial && inertial.linear_acceleration && inertial.linear_acceleration.x;
            text(dom["robot-imu"], Number.isFinite(gyro) && Number.isFinite(acceleration) ?
                "Z " + gyro.toFixed(3) + " rad/s · X " + acceleration.toFixed(2) + " m/s²" : "—");

            for (var button of modeButtons) {
                var current = button.dataset.previewMode === mode && service === "online";
                button.setAttribute("aria-pressed", String(current));
                button.disabled = !canSwitch() || (current && (state === "ready" || state === "idle"));
            }
            text(dom["preview-status"], statusText());
            var planning = canPlan(at);
            dom["nav-destination"].hidden = service !== "online" || mode !== "planning";
            dom["send-goal"].disabled = !planning || !selected ||
                window.WorkspaceLiveMap.isFree(map, selected.x, selected.y) !== true;
            text(dom["nav-note"], note || (mode !== "planning" ? "Select Route planning to calculate a path without moving the robot." :
                planning ? "Select a free point on the map, then press Calculate route." : "Waiting for the planning map and robot localization."));
            text(dom["goal-coordinates"], selected ? formatPoint(selected) : "No selected destination.");

            if (view === "map") {
                var info = map && map.info;
                var laser = laserPose(at, robot && robot.value, scanMsg);
                var warning = !ready() ? statusText() : !info ? "Waiting for the live map…" :
                    !robot ? "Waiting for robot localization…" : scanMsg && !laser ? "Waiting for LiDAR frame transform…" : "";
                text(dom["view-origin"], info ? info.width + " × " + info.height + " · " + info.resolution.toFixed(3) + " m/cell" : "No map received");
                text(dom["live-map-message"], warning);
                dom["live-map-message"].hidden = !warning;
                dom["live-map-view"].classList.toggle("is-targeting", planning);
                dom["map-rotate"].disabled = !map;
                dom["zoom-in"].disabled = !map || zoomIndex === ZOOM.length - 1;
                dom["zoom-out"].disabled = !map || zoomIndex === 0;
                text(dom["scale-value"], ZOOM[zoomIndex].toFixed(2));
                text(dom["zoom-note"], "Map rotation: " + rotation + "°. Scroll over the map to zoom.");
                renderer.draw({ map: map, scan: laser ? scanMsg : null, pose: robot && robot.value, laser: laser,
                    path: pathPoints(at), goal: selected, zoom: ZOOM[zoomIndex], rotation: rotation * Math.PI / 180 });
            }
            updateNavigation();
        }

        function schedule() {
            if (enabled && animation === null) { animation = window.requestAnimationFrame(render); }
        }

        function changeView(next) {
            view = next;
            var showMap = view === "map";
            dom["live-map-view"].hidden = !showMap;
            dom["radar-svg"].toggleAttribute("hidden", showMap);
            dom["show-map"].setAttribute("aria-pressed", String(showMap));
            dom["show-radar"].setAttribute("aria-pressed", String(!showMap));
            dom["map-rotate"].hidden = !showMap;
            dom["map-route-legend"].hidden = !showMap;
            text(dom["workspace-topic"], showMap ? "/map + /scan" : "/scan");
            text(dom["zoom-title"], showMap ? "Map View (Zoom)" : "Radar View (Zoom)");
            text(dom["radar-title"], showMap ? "Live Map" : "LiDAR Scanning");
            text(dom["scale-unit"], showMap ? "× fit" : "px / meter");
            if (!showMap) {
                text(dom["zoom-note"], "View is centered on the robot.");
                callbacks.onRadar();
            }
            schedule();
        }

        function clearData() {
            generation += 1;
            map = scan = odom = amcl = imu = plan = selected = null;
            packetInfo = null;
            packetAt = 0;
            mapRevision = 0;
            mapEpoch = null;
            planTarget = null;
            planEpoch = null;
            planMapRevision = 0;
            note = "";
            calculating = false;
            frames.clear();
            callbacks.onScan(null);
        }

        function reportConnection() {
            var channel = "offline";
            if (ready()) { channel = "connected"; }
            else if (switching || service === "connecting" || state === "starting") { channel = "connecting"; }
            else if (service === "online" && state === "idle") { channel = "idle"; }
            callbacks.onConnection(channel, statusText());
        }

        function onStatus(next, packet, changed) {
            if (!enabled) { return; }
            if (changed || (service === "online" && (next !== "online" || (state === "ready" && packet.state !== "ready")))) {
                clearData();
            }
            service = next;
            mode = packet ? packet.mode : "idle";
            state = packet ? packet.state : "idle";
            packetInfo = packet ? {
                epoch: packet.epoch,
                revision: packet.revision,
                navigation: window.WorkspaceNavigation.block(packet.navigation)
            } : null;
            /* Freshness of the packet itself: a stalled stream has to end the
               keepalive before the robot lease runs out. */
            packetAt = packet ? now() : 0;
            /* A different map identity than the one the plotted route was
               calculated on makes that route and its destination stale. */
            if (packetInfo && packetInfo.navigation && map &&
                (packetInfo.navigation.mapRevision !== mapRevision || packetInfo.epoch !== mapEpoch)) {
                invalidateTargets("The map changed. Select the destination again.");
            }
            reportConnection();
            schedule();
        }

        function onMessage(topic, msg) {
            if (!ready() || !msg || typeof msg !== "object") { return; }
            var at = now();
            var record = { msg: msg, at: at };
            if (topic === "/map" && frameOf(msg) && window.WorkspaceLiveMap.readMapInfo(msg)) {
                /* Map identity comes from the navigation block of the same
                   packet that delivered /map, never from a later packet. */
                var revision = packetInfo && packetInfo.navigation ? packetInfo.navigation.mapRevision : 0;
                var epoch = packetInfo ? packetInfo.epoch : null;
                // Without a revision, another planning grid is not known to
                // be the one used by the outstanding or plotted route.
                var unversionedPlan = mode === "planning" && !packetInfo.navigation;
                if (map && (unversionedPlan || revision !== mapRevision || epoch !== mapEpoch || frameOf(map) !== frameOf(msg))) {
                    invalidateTargets("The map was replaced. Select the destination again.");
                }
                map = msg;
                mapRevision = revision;
                mapEpoch = epoch;
            } else if (topic === "/scan" && Array.isArray(msg.ranges) && Number.isFinite(msg.angle_min) &&
                Number.isFinite(msg.angle_increment) && Number.isFinite(msg.range_min) && Number.isFinite(msg.range_max)) {
                scan = record;
                callbacks.onScan(msg, frames.lookup("base_link", frameOf(msg), at));
            } else if (topic === "/odom") { odom = record; }
            else if (topic === "/imu/data_raw") { imu = record; }
            else if (topic === "/amcl_pose") { amcl = record; }
            else if (topic === "/tf" || topic === "/tf_static") { frames.ingest(msg, at, topic === "/tf_static"); }
            schedule();
        }

        async function setMode(next) {
            if (!canSwitch() || !Object.hasOwn(MODE_LABELS, next)) { return; }
            clearData();
            switching = true;
            modeNote = "";
            var run = ++modeGeneration;
            reportConnection();
            schedule();
            try {
                await preview.setMode(next);
                if (run !== modeGeneration) { return; }
                mode = next;
                state = "starting";
            } catch (error) {
                if (run !== modeGeneration) { return; }
                modeNote = error.status === 401 ? "Session expired. Sign in again." : "Could not switch modes. Check the robot and retry.";
            } finally {
                if (run === modeGeneration) {
                    switching = false;
                    reportConnection();
                    schedule();
                }
            }
        }

        async function calculate() {
            var startedAt = now();
            if (!canPlan(startedAt) || !selected || window.WorkspaceLiveMap.isFree(map, selected.x, selected.y) !== true) { return; }
            var run = generation;
            /* Snapshot everything the route is valid for. Telemetry can
               republish the map, start a new epoch or lose the pose while
               the planner is answering; a route built for the old context
               must then never become startable. */
            var target = { x: selected.x, y: selected.y };
            var requestEpoch = packetInfo ? packetInfo.epoch : null;
            var requestRevision = mapRevision;
            calculating = true;
            plan = null;
            planTarget = null;
            note = "Calculating route…";
            schedule();
            try {
                var result = await preview.plan(target);
                if (run !== generation) { return; }
                if (frameOf(result) !== "map") { throw new Error("Invalid route frame"); }
                var sameTarget = selected && selected.x === target.x && selected.y === target.y;
                var sameMap = mapRevision === requestRevision &&
                    (packetInfo ? packetInfo.epoch : null) === requestEpoch;
                /* Invalidation already explains a replaced map or session;
                   a lost pose needs its own message. */
                var stillValid = sameTarget && sameMap && planningReady(now());
                if (!stillValid) {
                    if (sameTarget && sameMap) {
                        note = "The live pose, mode or map changed while calculating. Calculate the route again.";
                    }
                    return;
                }
                plan = result;
                planTarget = target;
                planEpoch = requestEpoch;
                planMapRevision = requestRevision;
                note = "Route calculated. No motion command was sent, so the robot has not moved.";
            } catch (error) {
                if (run !== generation) { return; }
                note = error.status === 422 ? "No valid route to that point. Choose another destination." :
                    error.status === 401 ? "Session expired. Sign in again." : "Planner unavailable or busy. Try again.";
            } finally {
                if (run === generation) {
                    calculating = false;
                    schedule();
                }
            }
        }

        function start() {
            if (enabled) { return; }
            enabled = true;
            shell.classList.add("is-live");
            for (var key of ["workspace-view-tools", "preview-modes", "robot-telemetry"]) { dom[key].hidden = false; }
            changeView("map");
            refresh = window.setInterval(schedule, 400);
            navigation.setLive(true);
            preview.start();
        }

        function stop() {
            if (!enabled) { return; }
            enabled = false;
            modeGeneration += 1;
            switching = false;
            modeNote = "";
            navigation.setLive(false);
            preview.stop();
            clearData();
            window.clearInterval(refresh);
            if (animation !== null) { window.cancelAnimationFrame(animation); animation = null; }
            shell.classList.remove("is-live");
            for (var key of ["workspace-view-tools", "preview-modes", "robot-telemetry", "nav-destination"]) { dom[key].hidden = true; }
            text(dom["nav-note"], "Live Mode is required to calculate a route.");
            changeView("radar");
        }

        function zoom(step) {
            if (view !== "map") { return false; }
            if (map) { zoomIndex = Math.max(0, Math.min(ZOOM.length - 1, zoomIndex + step)); }
            schedule();
            return true;
        }

        for (var button of modeButtons) {
            button.addEventListener("click", function (event) { setMode(event.currentTarget.dataset.previewMode); });
        }
        dom["show-map"].addEventListener("click", function () { changeView("map"); });
        dom["show-radar"].addEventListener("click", function () { changeView("radar"); });
        dom["map-rotate"].addEventListener("click", function () { rotation = (rotation + 90) % 360; schedule(); });
        dom["live-map-canvas"].addEventListener("wheel", function (event) {
            if (map && event.deltaY) { event.preventDefault(); zoom(event.deltaY < 0 ? 1 : -1); }
        }, { passive: false });
        dom["live-map-canvas"].addEventListener("click", function (event) {
            if (!canPlan(now())) { return; }
            selected = renderer.pick(event.clientX, event.clientY);
            plan = null;
            planTarget = null;
            note = selected ? "Destination selected. Press Calculate route." : "Choose a free, mapped point.";
            schedule();
        });
        dom["send-goal"].addEventListener("click", calculate);
        window.addEventListener("resize", schedule);

        return { start: start, stop: stop, zoom: zoom, isMap: function () { return view === "map"; } };
    }

    window.WorkspaceLive = { create: create };
})();
