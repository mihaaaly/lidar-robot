/* ------------------------------------------------------------------
   LiDAR Autonomous Robot · rosbridge v2 client for the sensor workspace

   Standalone, dependency-free WebSocket client for the rosbridge JSON
   protocol (ROS 2). One instance owns one socket, the telemetry
   subscriptions, the `/cmd_vel` publisher and the Nav2
   `/navigate_to_pose` action.

     var ros = WorkspaceRos.create({
         url: "ws://pi5-ros.local:9090",
         onState: function (state) {},        // "connecting" | "connected" | "offline"
         onMessage: function (topic, msg) {}, // parsed message per subscribed topic
         onGoal: function (goal) {},          // { state, feedback?, error? }
         onNavReady: function (ready) {}      // optional; bt_navigator active gate
     });

     ros.start();  ros.stop();  ros.isOpen();
     ros.move(linear, angular);  ros.navigate({ x, y, yaw });  ros.cancel();

   Rules this module keeps:
   - No outgoing queue, no command replay, and no command the caller did not
     ask for: connecting, reconnecting, protocol errors and `stop()` emit
     advertise/subscribe/call_service ops only. `/cmd_vel` is written solely
     by an explicit `move()`, so stopping the transport cannot fight another
     client's navigation or a sign-out that ends telemetry only.
   - `stop()` is definite: reconnect and handshake timers cleared, socket
     retired, every late event of a retired socket ignored (generation).
   - Goal states: sending | active | canceling | succeeded | canceled |
     failed | unknown. Only short `error` codes leave the module — never
     upstream exception text or raw result payloads.
   - `onNavReady` fails closed (timeout, error, bad response, disconnect),
     except while a goal of ours runs: with
     `send_action_goals_in_new_thread:=false` rosbridge sits inside
     `send_action_goal` and cannot answer, so silence then must not be read
     as "not ready".
   - Cancellation needs rosbridge to keep reading ops while a goal runs,
     i.e. `send_action_goals_in_new_thread` must stay true (Jazzy default,
     true on the deployed instance). With it false, `cancel_action_goal` is
     only parsed after the goal has ended and `cancel()` is useless.
   - Callbacks run in try/catch; only `window.WebSocket` and the `window`
     timers are used, so the file loads in a bare `vm` context.
   ------------------------------------------------------------------ */
/* global window */
(function (window) {
    "use strict";

    function qos(reliability, durability, depth) {
        return { reliability: reliability, durability: durability, depth: depth };
    }

    function spec(topic, type, throttle, queue, reliability, durability, depth) {
        return {
            topic: topic,
            type: type,
            throttle: throttle,
            queue: queue,
            qos: qos(reliability, durability, depth)
        };
    }

    /* `throttle` is rosbridge `throttle_rate` in ms (0 = stream). QoS mirrors
       the robot's publishers: `/scan` and `/odom` are best_effort, `/map`,
       `/tf_static` and the action status topic are transient_local. */
    var TOPICS = [
        spec("/map", "nav_msgs/msg/OccupancyGrid", 1000, 1, "reliable", "transient_local", 1),
        spec("/scan", "sensor_msgs/msg/LaserScan", 150, 1, "best_effort", "volatile", 5),
        spec("/odom", "nav_msgs/msg/Odometry", 100, 1, "best_effort", "volatile", 5),
        spec("/imu/data_raw", "sensor_msgs/msg/Imu", 100, 1, "best_effort", "volatile", 5),
        spec("/amcl_pose", "geometry_msgs/msg/PoseWithCovarianceStamped", 250, 1, "reliable", "volatile", 1),
        spec("/plan", "nav_msgs/msg/Path", 250, 1, "reliable", "volatile", 1),
        spec("/tf", "tf2_msgs/msg/TFMessage", 100, 5, "reliable", "volatile", 100),
        spec("/tf_static", "tf2_msgs/msg/TFMessage", 0, 10, "reliable", "transient_local", 1),
        /* Every goal the robot knows about, ours and foreign ones; the UI
           locks manual control while any is running. The topic does not
           exist before the first goal, so no data on start is normal. */
        spec("/navigate_to_pose/_action/status", "action_msgs/msg/GoalStatusArray", 200, 1,
            "reliable", "transient_local", 1),
        spec("/bt_navigator/transition_event", "lifecycle_msgs/msg/TransitionEvent", 0, 5,
            "reliable", "volatile", 10)
    ];

    var CMD_VEL = "/cmd_vel";
    var CMD_VEL_TYPE = "geometry_msgs/msg/Twist";
    var CMD_VEL_ID = "advertise:" + CMD_VEL;
    var CMD_VEL_QOS = qos("reliable", "volatile", 1);

    var ACTION = "/navigate_to_pose";
    var ACTION_TYPE = "nav2_msgs/action/NavigateToPose";

    /* Lifecycle gate: rosbridge `call_service` on the standard lifecycle
       service every rclcpp node exposes (ACTIVE = 3). */
    var NAV_STATE_SERVICE = "/bt_navigator/get_state";
    var NAV_STATE_SERVICE_TYPE = "lifecycle_msgs/srv/GetState";
    var LIFECYCLE_ACTIVE = 3;
    var TRANSITION_EVENT = "/bt_navigator/transition_event";

    /* Clamp manual commands to the reference dashboard's speed envelope. */
    var MAX_LINEAR = 0.22;
    var MAX_ANGULAR = 0.5;

    var RECONNECT_MS = 2000;
    var OPEN_TIMEOUT_MS = 5000;
    var NAV_READY_POLL_MS = 2000;
    var NAV_READY_TIMEOUT_MS = 2000;
    var GOAL_ACK_TIMEOUT_MS = 6000;
    var CANCEL_TIMEOUT_MS = 8000;

    /* States that block a new goal and still allow a cancel. */
    var ACTIVE_GOAL = { sending: true, active: true, canceling: true, unknown: true };

    var GOAL_STATE_BY_CODE = {
        1: "active", 2: "active", 3: "active",
        4: "succeeded", 5: "canceled", 6: "failed"
    };
    var GOAL_STATE_BY_LABEL = {
        succeeded: "succeeded", canceled: "canceled", cancelled: "canceled",
        aborted: "failed", failed: "failed", rejected: "failed",
        accepted: "active", executing: "active", canceling: "active"
    };

    function clamp(value, min, max) {
        if (value < min) {
            return min;
        }
        return value > max ? max : value;
    }

    /* Finite number or null. `null`/`undefined`/`""` are invalid on purpose:
       a missing value must not silently become a zero command. */
    function finite(value) {
        var number = typeof value === "number" ? value : Number(value);

        if (value === null || value === undefined || value === "" || !isFinite(number)) {
            return null;
        }

        return number;
    }

    /* `action_msgs/msg/GoalStatus` code or label -> reported goal state. */
    function normalizeGoalState(status) {
        var code = finite(status);
        var label;

        if (typeof status === "string") {
            label = status.toLowerCase();
            if (GOAL_STATE_BY_LABEL.hasOwnProperty(label)) {
                return GOAL_STATE_BY_LABEL[label];
            }
        }

        if (code !== null && GOAL_STATE_BY_CODE.hasOwnProperty(code)) {
            return GOAL_STATE_BY_CODE[code];
        }

        return "unknown";
    }

    function create(options) {
        var config = options || {};
        var url = typeof config.url === "string" ? config.url : "";
        var onState = typeof config.onState === "function" ? config.onState : null;
        var onMessage = typeof config.onMessage === "function" ? config.onMessage : null;
        var onGoal = typeof config.onGoal === "function" ? config.onGoal : null;
        var onNavReady = typeof config.onNavReady === "function" ? config.onNavReady : null;

        var state = "offline";
        var notifiedState = "offline";
        var active = false;
        var socket = null;
        var generation = 0;
        var reconnectTimer = null;
        var openTimer = null;

        var goal = null;
        var goalSeq = 0;
        var ackTimer = null;
        var cancelTimer = null;

        var pollTimer = null;
        var pollPending = null;
        var pollTimeoutTimer = null;
        var pollSeq = 0;
        var navReady = false;

        /* ---- callbacks ---- */

        function safeCall(fn, first, second) {
            if (!fn) {
                return;
            }
            try {
                fn(first, second);
            } catch (error) {
                /* A consumer exception must never break the transport. */
            }
        }

        /* `announce` is separate from the state change on purpose: the
           "connected" notification must only reach the consumer once the
           advertise/subscribe batch is on the wire, so a consumer reacting
           inside its onState callback can publish immediately. */
        function announce() {
            if (notifiedState === state) {
                return;
            }
            notifiedState = state;
            safeCall(onState, state);
        }

        function setState(next) {
            state = next;
            announce();
        }

        function emitGoal(nextState, feedback, error) {
            var payload = { state: nextState };

            if (feedback) {
                payload.feedback = feedback;
            }
            if (error) {
                payload.error = error;
            }

            safeCall(onGoal, payload);
        }

        function setNavReady(ready) {
            var value = ready === true;

            if (navReady === value) {
                return;
            }

            navReady = value;
            safeCall(onNavReady, value);
        }

        /* ---- socket plumbing ---- */

        function isOpen() {
            return state === "connected" && !!socket && socket.readyState === 1;
        }

        function send(frame) {
            var data;

            if (!isOpen()) {
                return false;
            }

            try {
                data = JSON.stringify(frame);
                socket.send(data);
            } catch (error) {
                return false;
            }

            return true;
        }

        function clearTimer(id) {
            if (id !== null) {
                window.clearTimeout(id);
            }
            return null;
        }

        function dropSocket() {
            var dead = socket;

            /* Retire the generation first: every handler of the old socket
               compares against it and silently bails out. */
            generation += 1;
            socket = null;
            openTimer = clearTimer(openTimer);

            if (!dead) {
                return;
            }

            dead.onopen = null;
            dead.onmessage = null;
            dead.onclose = null;
            dead.onerror = null;

            try {
                dead.close();
            } catch (error) {
                /* Already closed. */
            }
        }

        function scheduleReconnect() {
            if (!active || reconnectTimer !== null) {
                return;
            }

            reconnectTimer = window.setTimeout(function () {
                reconnectTimer = null;
                connect();
            }, RECONNECT_MS);
        }

        function connect() {
            var Ctor;
            var mine;
            var ws;

            if (!active) {
                return;
            }

            reconnectTimer = clearTimer(reconnectTimer);
            Ctor = window.WebSocket;

            if (typeof Ctor !== "function") {
                setState("offline");
                scheduleReconnect();
                return;
            }

            generation += 1;
            mine = generation;

            try {
                ws = new Ctor(url);
            } catch (error) {
                setState("offline");
                scheduleReconnect();
                return;
            }

            socket = ws;
            setState("connecting");

            /* A socket that neither opens nor errors (black-holed TCP,
               half-open NAT entry) would sit in "connecting" forever, so the
               handshake gets a deadline like every other step. */
            openTimer = window.setTimeout(function () {
                openTimer = null;

                if (!active || mine !== generation || ws !== socket) {
                    return;
                }

                handleLost();
            }, OPEN_TIMEOUT_MS);

            ws.onopen = function () {
                if (!active || mine !== generation || ws !== socket) {
                    return;
                }
                handleOpen();
            };

            ws.onmessage = function (event) {
                if (mine !== generation || ws !== socket) {
                    return;
                }
                handleFrame(event && event.data);
            };

            ws.onclose = function () {
                if (mine !== generation || ws !== socket) {
                    return;
                }
                handleLost();
            };

            ws.onerror = function () {
                if (mine !== generation || ws !== socket) {
                    return;
                }
                handleLost();
            };
        }

        function handleOpen() {
            openTimer = clearTimer(openTimer);
            state = "connected";
            subscribeAll();
            startNavPolling();
            announce();
        }

        function handleLost() {
            dropSocket();
            ackTimer = clearTimer(ackTimer);
            cancelTimer = clearTimer(cancelTimer);
            stopNavPolling();
            setNavReady(false);

            /* The robot may still be executing our goal, but without a
               socket we can neither correlate nor cancel it: say so and
               release the id so the next navigate() is possible. */
            if (goal) {
                goal = null;
                emitGoal("unknown", null, "disconnected");
            }

            setState("offline");
            scheduleReconnect();
        }

        /* ---- inbound frames ---- */

        function handleFrame(raw) {
            var frame;

            if (typeof raw !== "string") {
                return;
            }

            try {
                frame = JSON.parse(raw);
            } catch (error) {
                return;
            }

            if (!frame || typeof frame !== "object") {
                return;
            }

            if (frame.op === "publish") {
                handlePublish(frame);
            } else if (frame.op === "action_feedback") {
                handleActionFeedback(frame);
            } else if (frame.op === "action_result") {
                handleActionResult(frame);
            } else if (frame.op === "service_response") {
                handleServiceResponse(frame);
            } else if (frame.op === "status") {
                handleStatus(frame);
            }
            /* Anything else (capability echo, progress) is not ours. */
        }

        function knownTopic(topic) {
            var i;

            for (i = 0; i < TOPICS.length; i += 1) {
                if (TOPICS[i].topic === topic) {
                    return true;
                }
            }

            return false;
        }

        function handlePublish(frame) {
            var topic = frame.topic;
            var message = frame.msg;

            /* Only our own subscriptions reach the UI: a stray frame must
               never look like workspace data. */
            if (typeof topic !== "string" || !message || typeof message !== "object" ||
                !knownTopic(topic)) {
                return;
            }

            if (topic === TRANSITION_EVENT) {
                handleTransitionEvent(message);
            }

            safeCall(onMessage, topic, message);
        }

        function handleTransitionEvent(message) {
            var goalState = message.goal_state;

            if (!goalState || typeof goalState !== "object") {
                return;
            }

            setNavReady(goalState.id === LIFECYCLE_ACTIVE || goalState.label === "active");
        }

        function handleStatus(frame) {
            var id = frame.id;

            if (frame.level !== "error") {
                return;
            }

            /* Correlate by the id we put on our own operations; unlabelled
               bridge errors are informational only. */
            if (goal && id === goal.id) {
                ackTimer = clearTimer(ackTimer);
                cancelTimer = clearTimer(cancelTimer);
                if (goal.state === "sending") {
                    goal = null;
                    emitGoal("failed", null, "protocol_error");
                } else {
                    goal.state = "unknown";
                    emitGoal("unknown", null, "protocol_error");
                }
                return;
            }

            if (pollPending !== null && typeof id === "string" && id === pollPending) {
                clearPoll();
                setNavReady(false);
            }
        }

        /* ---- action bookkeeping ---- */

        function startAckTimer() {
            ackTimer = clearTimer(ackTimer);
            ackTimer = window.setTimeout(function () {
                ackTimer = null;

                /* No feedback yet. Keep the id: cancel must stay possible
                   for a goal the bridge accepted but never reported on. */
                if (!goal || goal.state !== "sending") {
                    return;
                }

                goal.state = "unknown";
                emitGoal("unknown", null, "no_feedback");
            }, GOAL_ACK_TIMEOUT_MS);
        }

        /* A missing cancel response does not prove the robot stopped. Keep
           the id for a late result or another explicit cancel attempt. */
        function startCancelWatchdog() {
            cancelTimer = clearTimer(cancelTimer);
            cancelTimer = window.setTimeout(function () {
                cancelTimer = null;

                if (!goal || goal.state !== "canceling") {
                    return;
                }

                goal.state = "unknown";
                emitGoal("unknown", null, "cancel_timeout");
            }, CANCEL_TIMEOUT_MS);
        }

        function goalIdOf(frame) {
            if (typeof frame.id === "string") {
                return frame.id;
            }
            return typeof frame.goal_id === "string" ? frame.goal_id : null;
        }

        function ownedGoal(frame) {
            var id = goalIdOf(frame);

            if (!goal || id === null || id !== goal.id || !ACTIVE_GOAL[goal.state]) {
                return null;
            }

            return goal;
        }

        function handleActionFeedback(frame) {
            var feedback = frame.values || frame.feedback || null;

            if (!ownedGoal(frame)) {
                return;
            }

            if (goal.state === "canceling") {
                /* A cancel is in flight; keep the watchdog running. */
                emitGoal("canceling", feedback);
                return;
            }

            goal.state = "active";
            ackTimer = clearTimer(ackTimer);
            emitGoal("active", feedback);
        }

        function handleActionResult(frame) {
            var status = frame.status;
            var mapped;

            if (!ownedGoal(frame)) {
                return;
            }

            if (status === undefined || status === null) {
                status = frame.values && frame.values.status;
            }

            /* `status` is the numeric GoalStatus; the sibling `result`
               boolean only says whether the bridge handled the call. */
            mapped = normalizeGoalState(status);
            if (mapped === "unknown" && frame.result === false) {
                mapped = "failed";
            }

            /* A non-terminal status in a result is a heartbeat, not an
               outcome: keep the goal so its id stays cancellable. */
            if (mapped === "active") {
                if (goal.state !== "canceling") { goal.state = "active"; }
                ackTimer = clearTimer(ackTimer);
                emitGoal(goal.state, frame.values && typeof frame.values === "object" ? frame.values : null);
                return;
            }
            if (mapped === "unknown") {
                if (goal.state !== "canceling") { goal.state = "unknown"; }
                ackTimer = clearTimer(ackTimer);
                emitGoal(goal.state);
                return;
            }

            goal = null;
            ackTimer = clearTimer(ackTimer);
            cancelTimer = clearTimer(cancelTimer);

            if (mapped === "failed") {
                emitGoal("failed", null, "action_failed");
            } else {
                emitGoal(mapped);
            }
        }

        /* ---- bt_navigator readiness ---- */

        function clearPoll() {
            pollPending = null;
            pollTimeoutTimer = clearTimer(pollTimeoutTimer);
        }

        function stopNavPolling() {
            if (pollTimer !== null) {
                window.clearInterval(pollTimer);
                pollTimer = null;
            }
            clearPoll();
        }

        function startNavPolling() {
            stopNavPolling();
            pollTimer = window.setInterval(pollTick, NAV_READY_POLL_MS);
            pollTick();
        }

        function pollTick() {
            var id;

            if (!isOpen() || pollPending !== null) {
                return;
            }

            /* If a goal of ours runs on a rosbridge that keeps
               send_action_goal on its protocol thread it cannot answer:
               do not ask, and do not read that silence as "not ready". */
            if (goal && ACTIVE_GOAL[goal.state]) {
                return;
            }

            pollSeq += 1;
            id = "nav-state-" + pollSeq;

            if (!send({
                op: "call_service",
                id: id,
                service: NAV_STATE_SERVICE,
                type: NAV_STATE_SERVICE_TYPE,
                args: {}
            })) {
                return;
            }

            pollPending = id;
            pollTimeoutTimer = window.setTimeout(function () {
                pollTimeoutTimer = null;

                if (pollPending !== id) {
                    return;
                }

                pollPending = null;

                if (goal && ACTIVE_GOAL[goal.state]) {
                    return;
                }

                setNavReady(false);
            }, NAV_READY_TIMEOUT_MS);
        }

        /* `values` is a dict on success and an error string on failure. */
        function readLifecycleActive(values) {
            var current = values && typeof values === "object" ? values.current_state : null;

            if (!current || typeof current !== "object") {
                return false;
            }

            return current.id === LIFECYCLE_ACTIVE || current.label === "active";
        }

        function handleServiceResponse(frame) {
            var id = frame.id;

            if (pollPending === null || typeof id !== "string" || id !== pollPending) {
                return;
            }

            clearPoll();

            if (frame.result === false) {
                setNavReady(false);
                return;
            }

            setNavReady(readLifecycleActive(frame.values));
        }

        /* ---- subscriptions ---- */

        function subscribeAll() {
            var i;
            var item;

            /* One synchronous batch, so the workspace is wired as soon as the
               socket reports open. */
            send({
                op: "advertise",
                id: CMD_VEL_ID,
                topic: CMD_VEL,
                type: CMD_VEL_TYPE,
                queue_size: 1,
                latch: false,
                qos: CMD_VEL_QOS
            });

            for (i = 0; i < TOPICS.length; i += 1) {
                item = TOPICS[i];
                send({
                    op: "subscribe",
                    id: "subscribe:" + item.topic,
                    topic: item.topic,
                    type: item.type,
                    throttle_rate: item.throttle,
                    queue_length: item.queue,
                    qos: item.qos
                });
            }
        }

        /* ---- public API ---- */

        function start() {
            if (active) {
                return;
            }

            active = true;
            connect();
        }

        /* No command here: the controller owns the manual command lifecycle. */
        function stop() {
            active = false;
            reconnectTimer = clearTimer(reconnectTimer);
            ackTimer = clearTimer(ackTimer);
            cancelTimer = clearTimer(cancelTimer);
            stopNavPolling();
            setNavReady(false);
            goal = null;
            dropSocket();
            setState("offline");
        }

        function move(linear, angular) {
            var lin = finite(linear);
            var ang = finite(angular);

            if (lin === null || ang === null || !isOpen() || ((lin || ang) && socket.bufferedAmount > 0)) {
                return false;
            }

            return send({
                op: "publish",
                topic: CMD_VEL,
                msg: {
                    linear: { x: clamp(lin, -MAX_LINEAR, MAX_LINEAR), y: 0, z: 0 },
                    angular: { x: 0, y: 0, z: clamp(ang, -MAX_ANGULAR, MAX_ANGULAR) }
                }
            });
        }

        function navigate(target) {
            var x;
            var y;
            var yaw;
            var half;
            var id;

            if (!isOpen() || socket.bufferedAmount > 0) {
                return false;
            }

            /* One goal at a time: an unanswered goal still counts as active
               because its id must stay cancellable. */
            if (goal && ACTIVE_GOAL[goal.state]) {
                return false;
            }

            x = finite(target && target.x);
            y = finite(target && target.y);
            yaw = target && target.yaw !== undefined && target.yaw !== null ? finite(target.yaw) : 0;

            if (x === null || y === null || yaw === null) {
                return false;
            }

            goalSeq += 1;
            id = "navigate-" + Date.now().toString(36) + "-" + goalSeq;
            half = yaw / 2;
            cancelTimer = clearTimer(cancelTimer);

            /* Stamp zero = "latest available": Nav2 resolves the pose in the
               map frame without a stale timestamp. */
            if (!send({
                op: "send_action_goal",
                id: id,
                action: ACTION,
                action_type: ACTION_TYPE,
                args: {
                    pose: {
                        header: { frame_id: "map", stamp: { sec: 0, nanosec: 0 } },
                        pose: {
                            position: { x: x, y: y, z: 0 },
                            orientation: { x: 0, y: 0, z: Math.sin(half), w: Math.cos(half) }
                        }
                    }
                },
                feedback: true
            })) {
                return false;
            }

            goal = { id: id, state: "sending" };
            emitGoal("sending");
            startAckTimer();

            return true;
        }

        function cancel() {
            if (!isOpen() || !goal || !ACTIVE_GOAL[goal.state] || goal.state === "canceling") {
                return false;
            }

            if (!send({ op: "cancel_action_goal", id: goal.id, action: ACTION })) {
                return false;
            }

            goal.state = "canceling";
            emitGoal("canceling");
            startCancelWatchdog();

            return true;
        }

        return {
            start: start,
            stop: stop,
            isOpen: isOpen,
            move: move,
            navigate: navigate,
            cancel: cancel
        };
    }

    window.WorkspaceRos = {
        create: create,
        LIMITS: { linear: MAX_LINEAR, angular: MAX_ANGULAR },
        TOPICS: TOPICS.map(function (item) {
            return item.topic;
        })
    };
})(window);
