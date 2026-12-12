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
            "map-save-form", "map-save-name", "map-save-button", "map-save-status", "map-save-link",
            "robot-telemetry", "robot-odom", "robot-pose", "robot-imu", "scale-value", "scale-unit", "zoom-in", "zoom-out",
            "zoom-note", "zoom-title", "map-rotate", "nav-destination", "nav-note", "send-goal", "goal-coordinates",
            "nav-source", "nav-source-text", "nav-source-live"]) {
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
        var savePending = false;
        var saveNote = "";
        var saveConfirmed = false;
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
        /* Identity of the grid that is currently plotted; only used for a
           planning map that carries no revision (live SLAM). */
        var mapSignature = null;
        /* Explicit catalog choice for Route planning; null means live SLAM,
           which is the default and never needs a stored selection. */
        var choice = null;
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

        /* ------------------------------------------------- map source --
           Live SLAM is the default planning map: nothing has to be chosen
           for Route planning to work. A catalog map is used only when the
           operator explicitly selected one on Map Selection, and only in the
           server-backed app - a demo/static map id can never leave the page. */
        function storage() {
            try { return window.localStorage; } catch (error) { return null; }
        }
        function serverCatalog() {
            return Boolean(window.Session && typeof window.Session.hasBackend === "function" &&
                window.Session.hasBackend());
        }
        function storedChoice() {
            var selection = window.MapStorage && typeof window.MapStorage.chosen === "function"
                ? window.MapStorage.chosen(storage()) : null;
            if (!selection || !serverCatalog() || typeof window.MapStorage.isCatalogId !== "function" ||
                !window.MapStorage.isCatalogId(selection.id)) {
                return null;
            }
            var name = typeof selection.name === "string" && selection.name.trim() ? selection.name : "Saved map";
            return { id: selection.id, name: name };
        }
        // Modes are shared across browsers; a local choice is not proof
        // that this is the grid currently served by the robot.
        function sourceMismatch() {
            return mode === "planning" && packetInfo && packetInfo.planningMapId !== undefined &&
                packetInfo.planningMapId !== (choice ? choice.id : null);
        }
        function fixedMap() {
            return packetInfo && packetInfo.planningMapId === undefined && packetInfo.navigation && packetInfo.navigation.drive;
        }
        function sourceText() {
            if (fixedMap()) { return "Route planning map: fixed robot map"; }
            return choice ? "Route planning map: “" + choice.name + "”" :
                "Route planning map: Live SLAM (default)";
        }
        function forgetChoice() {
            if (window.MapStorage) { window.MapStorage.clear(storage()); }
            choice = null;
            if (window.WorkspaceMap && typeof window.WorkspaceMap.refresh === "function") {
                window.WorkspaceMap.refresh();
            }
            schedule();
        }
        /* Adopt the stored choice, then check it against the catalog: an id
           that no longer names a catalog map is stale and is dropped instead
           of being sent to the robot. An unreachable catalog proves nothing,
           so the choice survives a network error. */
        async function refreshChoice() {
            choice = storedChoice();
            schedule();
            if (!choice && serverCatalog() && window.MapStorage) {
                /* A record this version did not write (an older deployment
                   stored the first catalog map by itself) is dropped instead
                   of being reused as a planning source. */
                var stale = window.MapStorage.read(storage());
                if (stale && !window.MapStorage.isChoice(stale)) { window.MapStorage.clear(storage()); }
            }
            if (!choice || !window.MapLibrary) { return; }
            var wanted = choice.id;
            var maps;
            try {
                maps = await window.MapLibrary.load();
            } catch (error) {
                return;
            }
            if (!choice || choice.id !== wanted) { return; }
            var found = false;
            for (var index = 0; index < (maps || []).length; index += 1) {
                if (maps[index] && maps[index].id === wanted) { found = true; break; }
            }
            if (!found) { forgetChoice(); }
        }

        /* A live SLAM grid changes without a map revision. A different grid
           may keep the destination and the plotted route only when the new
           grid proves them still clear; anything else drops them rather than
           leaving a route on a map it was not calculated for. */
        function gridChangeSafe(msg, at) {
            if (!selected) { return true; }
            if (window.WorkspaceLiveMap.isFree(msg, selected.x, selected.y) !== true) { return false; }
            if (!plan) { return true; }
            var points = pathPoints(at);
            return points.length > 0 && window.WorkspaceLiveMap.routeFree(msg, points.concat([selected]));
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
                return navBlock.pose && fresh ? { value: navBlock.pose, source: navBlock.drive ? "supervised drive" : "stationary profile" } : null;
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
            return packetInfo && !sourceMismatch() && ready() && mode === "planning" && !navigation.isActive() &&
                frameOf(map) === "map" && Boolean(localization(at)) &&
                (!packetInfo.navigation || packetInfo.navigation.mapRevision === mapRevision);
        }
        function canPlan(at) { return !calculating && planningReady(at); }
        function canSave() {
            return enabled && !savePending && view === "map" && ready() && mode === "mapping" &&
                packetInfo && packetInfo.mapSaveReady === true && now() - packetAt <= FRESH_MS && mapEpoch === packetInfo.epoch;
        }

        async function saveMap(event) {
            event.preventDefault();
            if (!canSave()) { return; }
            var input = dom["map-save-name"];
            var name = input.value.trim();
            saveConfirmed = false;
            if (!name || /[\u0000-\u001f\u007f-\u009f]/u.test(name)) {
                saveNote = "Enter a valid map name.";
                input.focus();
                schedule();
                return;
            }
            savePending = true;
            saveNote = "Saving map…";
            schedule();
            try {
                await preview.saveMap(name, packetInfo.epoch);
                input.value = "";
                saveNote = "Saved “" + name + "” to Maps.";
                saveConfirmed = true;
            } catch (error) {
                saveNote = error.status === 409 ? "That map name is already in use. Choose another name." :
                    error.status === 422 ? "No current scan to save. Wait for a fresh map in Mapping mode." :
                    error.status === 401 ? "Session expired. Sign in again." :
                    "Could not confirm the save. Check Maps before trying again.";
            } finally {
                savePending = false;
                schedule();
            }
        }
        /* An active stationary test owns the target, the route and the mode:
           the buttons stay disabled until the action is finished. */
        function canSwitch() {
            return service === "online" && !switching && !calculating && state !== "starting" &&
                !navigation.isActive();
        }
        function statusText() {
            if (service === "disabled") { return "Live workspace is not configured on this server."; }
            if (service === "signed-out") { return "Session expired. Sign in again to see live data."; }
            if (service === "offline") { return "Preview offline · Retrying…"; }
            if (service === "connecting") { return "Connecting to workspace…"; }
            if (modeNote) { return modeNote; }
            if (switching) { return "Switching preview mode…"; }
            if (state === "starting") {
                return mode === "idle" ? "Stopping sensors…" : "Starting sensors. Leave the robot still while the IMU calibrates.";
            }
            if (sourceMismatch()) { return "Different map active. Press Route planning to load your selection."; }
            if (state === "error" && mode === "planning" && choice) {
                return "Saved map unavailable or scan match uncertain. Check the LiDAR, retry or use Live SLAM.";
            }
            if (state === "error") { return "The sensor stack did not start. Check the robot or retry the mode."; }
            if (packetInfo && packetInfo.planningMapId && packetInfo.navigation && packetInfo.navigation.drive) {
                return "Saved map · Choose a destination in any direction, at least 20 cm away.";
            }
            /* Manual driving has its own panel; calling the preview's drive
               "disabled" there is misleading, so say what it really is. */
            return mode === "idle" ? "Choose Route planning. A saved map enables supervised navigation." :
                MODE_LABELS[mode] + (mode === "planning" || manualAvailable() ? " · Preview only" : " · Drive disabled");
        }

        function manualAvailable() {
            var control = window.WorkspaceManualControl;
            return Boolean(control && typeof control.isAvailable === "function" && control.isAvailable());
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
                var selection = window.MapStorage && typeof window.MapStorage.chosen === "function"
                    ? window.MapStorage.chosen(window.localStorage) : null;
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
                catalogDrive: Boolean(packetInfo && packetInfo.planningMapId && !sourceMismatch()),
                target: selected ? { x: selected.x, y: selected.y } : null,
                planTarget: planTarget,
                planTicket: plan && plan.ticket,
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
                var reload = packetInfo && packetInfo.planningMapId && packetInfo.navigation && packetInfo.navigation.drive &&
                    ["succeeded", "canceled", "stopped", "failed"].includes(packetInfo.navigation.state);
                button.disabled = !canSwitch() || (current && !reload && !sourceMismatch() && (state === "ready" || state === "idle"));
            }
            text(dom["preview-status"], statusText());
            dom["map-save-form"].hidden = view !== "map" || mode !== "mapping" ||
                !packetInfo || typeof packetInfo.mapSaveReady !== "boolean";
            var saveReady = canSave();
            dom["map-save-button"].disabled = !saveReady;
            dom["map-save-name"].readOnly = savePending;
            dom["map-save-link"].hidden = !saveConfirmed;
            text(dom["map-save-status"], saveNote || (saveReady ? "" : "Waiting for a fresh mapping scan…"));
            var planning = canPlan(at);
            dom["nav-destination"].hidden = service !== "online" || mode !== "planning";
            dom["nav-source"].hidden = service !== "online";
            text(dom["nav-source-text"], sourceText());
            dom["nav-source-live"].hidden = !choice;
            dom["nav-source-live"].disabled = !canSwitch();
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
            mapSignature = null;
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
                mapSaveReady: packet.mapSaveReady,
                planningMapId: packet.planningMapId,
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
                   packet that delivered /map, never from a later packet. A
                   planning map without that block is live SLAM: it is
                   republished continuously, so its identity is the grid
                   content (an unchanged grid only updates header.stamp). */
                var revision = packetInfo && packetInfo.navigation ? packetInfo.navigation.mapRevision : 0;
                var epoch = packetInfo ? packetInfo.epoch : null;
                var signature = window.WorkspaceLiveMap.signature(msg);
                var liveGrid = mode === "planning" && !(packetInfo && packetInfo.navigation);
                var replaced;
                if (liveGrid) {
                    replaced = signature !== mapSignature && !gridChangeSafe(msg, at);
                } else {
                    // Without a revision, another planning grid is not known
                    // to be the one used by the outstanding or plotted route.
                    replaced = revision !== mapRevision || epoch !== mapEpoch;
                }
                if (map && (replaced || frameOf(map) !== frameOf(msg))) {
                    invalidateTargets("The map was replaced. Select the destination again.");
                }
                map = msg;
                mapSignature = signature;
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
            /* Only an explicit catalog choice travels with Route planning;
               the wire format stays { mode } for the live SLAM default. */
            var mapId = null;
            if (next === "planning") {
                choice = storedChoice();
                mapId = choice && !fixedMap() ? choice.id : null;
            }
            clearData();
            switching = true;
            modeNote = "";
            var run = ++modeGeneration;
            reportConnection();
            schedule();
            try {
                await preview.setMode(next, mapId);
                if (run !== modeGeneration) { return; }
                mode = next;
                state = "starting";
            } catch (error) {
                if (run !== modeGeneration) { return; }
                modeNote = error.status === 401 ? "Session expired. Sign in again." :
                    error.status === 422 ? "The robot cannot plan on that saved map. Use live SLAM or choose another map." :
                    "Could not switch modes. Check the robot and retry.";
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
            /* The grid itself, so a live SLAM map that changed while the
               planner was answering cannot make this route startable. */
            var requestSignature = mapSignature;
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
                    (packetInfo ? packetInfo.epoch : null) === requestEpoch &&
                    mapSignature === requestSignature;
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
            refreshChoice();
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
            for (var key of ["workspace-view-tools", "preview-modes", "robot-telemetry", "nav-destination", "nav-source", "map-save-form"]) { dom[key].hidden = true; }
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
        dom["map-save-form"].addEventListener("submit", saveMap);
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
        /* Drop the catalog choice and - if we are already planning on it -
           ask the robot for Route planning again, now on live SLAM. */
        dom["nav-source-live"].addEventListener("click", function () {
            var replan = mode === "planning" && canSwitch();
            forgetChoice();
            if (replan) { setMode("planning"); }
        });
        window.addEventListener("resize", schedule);

        return { start: start, stop: stop, zoom: zoom, isMap: function () { return view === "map"; } };
    }

    window.WorkspaceLive = { create: create };
})();
