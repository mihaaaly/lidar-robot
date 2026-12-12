"use strict";

/* Standalone workspace modules in a bare `vm` context (no network, real
   timer or DOM): workspace-frames.js (TF), workspace-ros.js (rosbridge v2 on
   a fake socket + fake clock), live-map.js (fake canvas). Assertions stay on
   the documented contract - emitted frames, callback states, pointer -> map
   coordinates - so timer constants, throttle/queue numbers and drawing
   internals may change freely. */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const SRC = path.resolve(__dirname, "..", "..", "web", "public", "src");
const read = (name) => fs.readFileSync(path.join(SRC, name), "utf8");
const FRAMES_CODE = read("workspace-frames.js");
const ROS_CODE = fs.readFileSync(path.resolve(SRC, "..", "..", "experimental", "workspace-ros.js"), "utf8");
const LIVE_MAP_CODE = read("live-map.js");

/* Values cross the vm realm boundary, so compare plain JSON shapes only. */
const plain = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
function close(actual, expected, message, tolerance = 1e-9) {
    assert.ok(Math.abs(actual - expected) <= tolerance, `${message}: expected ${expected}, got ${actual}`);
}
function load(code, filename) {
    const sandbox = {};             // the IIFEs read and assign window.*
    sandbox.window = sandbox;
    vm.runInNewContext(code, sandbox, { filename });
    return sandbox;
}

/* ================================================================== TF */
const WorkspaceFrames = load(FRAMES_CODE, "workspace-frames.js").WorkspaceFrames;

/* Independent reference maths: the module must not be its own oracle. */
function combine(a, b) {
    const cos = Math.cos(a.yaw), sin = Math.sin(a.yaw);
    return { x: a.x + cos * b.x - sin * b.y, y: a.y + sin * b.x + cos * b.y, yaw: a.yaw + b.yaw };
}
function invert(p) {
    const cos = Math.cos(p.yaw), sin = Math.sin(p.yaw);
    return { x: -cos * p.x - sin * p.y, y: sin * p.x - cos * p.y, yaw: -p.yaw };
}
function apply(p, q) {
    const cos = Math.cos(p.yaw), sin = Math.sin(p.yaw);
    return { x: p.x + cos * q.x - sin * q.y, y: p.y + sin * q.x + cos * q.y };
}
const quat = (yaw) => ({ x: 0, y: 0, z: Math.sin(yaw / 2), w: Math.cos(yaw / 2) });
const tf = (parent, child, x, y, yaw) => ({
    header: { frame_id: parent }, child_frame_id: child,
    transform: { translation: { x, y, z: 0 }, rotation: quat(yaw) }
});
const tfMsg = (transforms) => ({ transforms });

test("frames: map -> odom -> base_link -> laser composes, inverts and round-trips", function () {
    const frames = WorkspaceFrames.create(60000);
    const mapToOdom = { x: 1.5, y: -2, yaw: 0.6 };
    const odomToBase = { x: 0.2, y: 0.4, yaw: -0.3 };
    const baseToLaser = { x: 0.15, y: 0.05, yaw: 0.1 };
    frames.ingest(tfMsg([
        tf("map", "odom", mapToOdom.x, mapToOdom.y, mapToOdom.yaw),
        tf("odom", "base_link", odomToBase.x, odomToBase.y, odomToBase.yaw),
        tf("base_link", "laser", baseToLaser.x, baseToLaser.y, baseToLaser.yaw)
    ]), 1000, true);
    const mapToLaser = plain(frames.lookup("map", "laser", 1000));
    const expected = combine(combine(mapToOdom, odomToBase), baseToLaser);
    close(mapToLaser.x, expected.x, "composed x");
    close(mapToLaser.y, expected.y, "composed y");
    close(mapToLaser.yaw, expected.yaw, "composed yaw");
    /* A laser point must land where the three hops put it. */
    const point = { x: 2, y: 0 };
    const viaTree = apply(mapToLaser, point);
    const byHand = apply(mapToOdom, apply(odomToBase, apply(baseToLaser, point)));
    close(viaTree.x, byHand.x, "laser point x in map");
    close(viaTree.y, byHand.y, "laser point y in map");
    assert.ok(Math.hypot(viaTree.x - point.x, viaTree.y - point.y) > 1, "chain must not be a no-op");
    /* Intermediate hop, reverse direction and round trip. */
    const mapToBase = combine(mapToOdom, odomToBase);
    const baseInMap = plain(frames.lookup("map", "base_link", 1000));
    const baseInOdom = plain(frames.lookup("base_link", "odom", 1000));
    const inverseTf = invert(odomToBase);
    close(baseInMap.x, mapToBase.x, "map<-base_link x");
    close(baseInMap.yaw, mapToBase.yaw, "map<-base_link yaw");
    close(baseInOdom.x, inverseTf.x, "base_link<-odom x");
    close(baseInOdom.yaw, inverseTf.yaw, "base_link<-odom yaw");
    const round = plain(WorkspaceFrames.compose(
        frames.lookup("map", "laser", 1000), frames.lookup("laser", "map", 1000)));
    close(round.x, 0, "round trip x");
    close(round.y, 0, "round trip y");
    close(round.yaw, 0, "round trip yaw");
    assert.deepEqual(plain(frames.lookup("map", "map", 0)), { x: 0, y: 0, yaw: 0 });
    assert.equal(frames.lookup("map", "unknown", 0), null);
    assert.deepEqual(plain([WorkspaceFrames.name("/map"), WorkspaceFrames.name("//odom")]), ["map", "odom"]);
    assert.equal(WorkspaceFrames.pose(null, quat(0)), null);
    close(WorkspaceFrames.pose({ x: 1, y: 2 }, { x: 0, y: 0, z: 4 * Math.sin(0.15), w: 4 * Math.cos(0.15) }).yaw,
        0.3, "scaled quaternion yaw");
});

test("frames: dynamic edges expire, static edges persist, refreshes revive", function () {
    const frames = WorkspaceFrames.create(1000);
    frames.ingest(tfMsg([tf("odom", "base_link", 1, 0, 0)]), 5000, false);
    frames.ingest(tfMsg([tf("base_link", "laser", 0.1, 0, 0)]), 0, true);
    assert.ok(frames.lookup("odom", "base_link", 5000));
    assert.equal(frames.lookup("odom", "base_link", 6500), null, "1500 ms > maxAge 1000 ms");
    assert.ok(frames.lookup("base_link", "laser", 1e12), "static edge never expires");
    assert.equal(frames.lookup("odom", "laser", 6500), null, "stale edge breaks the chain");
    frames.ingest(tfMsg([tf("odom", "base_link", 2, 0, 0)]), 6500, false);
    close(plain(frames.lookup("odom", "base_link", 7000)).x, 2, "refreshed translation");
    assert.equal(frames.lookup("odom", "base_link", 8000), null);
});

test("frames: malformed transforms are ignored, names normalise, clear() empties", function () {
    const frames = WorkspaceFrames.create(60000);
    const junk = [null, undefined, {}, { transforms: null }, { transforms: "map" }, tfMsg([
        null, 5, {}, { header: { frame_id: "map" } }, { header: { frame_id: "map" }, child_frame_id: "odom" },
        { header: {}, child_frame_id: "odom", transform: { translation: { x: 0, y: 0 }, rotation: quat(0) } },
        tf("map", "map", 1, 1, 0), { header: { frame_id: "map" }, child_frame_id: "bad", transform: { translation: { x: NaN, y: 0 }, rotation: quat(0) } },
        { header: { frame_id: "map" }, child_frame_id: "noquat", transform: { translation: { x: 1, y: 1 }, rotation: { x: 0, y: 0, z: 0, w: 0 } } }])];
    for (const message of junk) {
        assert.doesNotThrow(() => frames.ingest(message, 0, true));
    }
    assert.equal(frames.lookup("map", "odom", 0), null);
    assert.equal(frames.lookup("map", "bad", 0), null);
    frames.ingest(tfMsg([tf("/map", "/odom", 1, 0, 0)]), 0, true);
    assert.ok(frames.lookup("map", "odom", 0) && frames.lookup("/map", "/odom", 0));
    frames.clear();
    assert.equal(frames.lookup("map", "odom", 0), null);
});

/* ============================================================ rosbridge */

function makeTimers() {
    let now = 0, seq = 0;
    const timers = new Map();
    const add = (fn, delay, every) => {
        const wait = Math.max(0, Number(delay) || 0);
        timers.set(++seq, { id: seq, fn, at: now + wait, every: every ? Math.max(1, wait) : 0 });
        return seq;
    };
    /* Virtual clock: every due timer, in (time, creation) order. */
    const advance = (ms) => {
        const target = now + Math.max(0, Number(ms) || 0);
        for (let steps = 0, due; (due = [...timers.values()].filter((t) => t.at <= target)
            .sort((a, b) => a.at - b.at || a.id - b.id)[0]); steps += 1) {
            assert.ok(steps < 5000, "clock: runaway timer loop");
            now = due.at;
            if (due.every) due.at = now + due.every; else timers.delete(due.id);
            due.fn();
        }
        now = target;
    };
    const clear = (id) => timers.delete(id);
    return { setTimeout: (fn, d) => add(fn, d, false), setInterval: (fn, d) => add(fn, d, true),
        clearTimeout: clear, clearInterval: clear, advance };
}

/* Fake rosbridge socket (readyState 1 = open); records and feeds frames. */
function makeSockets() {
    const created = [];
    function FakeWebSocket(url) {
        Object.assign(this, { url, readyState: 0, sent: [], closed: false, sendThrows: false,
            onopen: null, onmessage: null, onclose: null, onerror: null });
        created.push(this);
    }
    FakeWebSocket.prototype.send = function (data) {
        if (this.sendThrows) throw new Error("send failed");
        this.sent.push(JSON.parse(data));
    };
    FakeWebSocket.prototype.close = function () { this.readyState = 3; this.closed = true; if (this.onclose) this.onclose(); };
    FakeWebSocket.prototype.open = function () { this.readyState = 1; if (this.onopen) this.onopen(); };
    FakeWebSocket.prototype.lose = function () { this.readyState = 3; if (this.onclose) this.onclose(); };
    FakeWebSocket.prototype.receive = function (frame) {
        if (this.onmessage) this.onmessage({ data: typeof frame === "string" ? frame : JSON.stringify(frame) });
    };
    return { Ctor: FakeWebSocket, created, last: () => created[created.length - 1] };
}

function makeRos(callbacks) {
    const timers = makeTimers();
    const ws = makeSockets();
    const record = { states: [], messages: [], goals: [], navReady: [] };
    const sandbox = {
        WebSocket: ws.Ctor, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
        setInterval: timers.setInterval, clearInterval: timers.clearInterval
    };
    sandbox.window = sandbox;
    vm.runInNewContext(ROS_CODE, sandbox, { filename: "workspace-ros.js" });
    const ros = sandbox.WorkspaceRos.create(Object.assign({
        url: "ws://robot.test:9090",
        onState: (state) => record.states.push(state),
        onMessage: (topic, msg) => record.messages.push({ topic, msg }),
        onGoal: (goal) => record.goals.push(goal),
        onNavReady: (ready) => record.navReady.push(ready)
    }, callbacks));
    return { ros, timers, ws, record, sandbox };
}

function startRos(callbacks) {
    const harness = makeRos(callbacks);
    harness.ros.start();
    harness.sock = harness.ws.last();
    harness.sock.open();
    return harness;
}

const sent = (harness) => harness.sock.sent.map(plain);
const framesOf = (harness, op) => sent(harness).filter((frame) => frame.op === op);
const goalId = (harness) => framesOf(harness, "send_action_goal").pop().id;
const firstPoll = (harness) => framesOf(harness, "call_service")[0];

test("ros: one advertise and every subscription with the robot's QoS", function () {
    const harness = startRos();
    const advertise = framesOf(harness, "advertise");
    const subscribe = framesOf(harness, "subscribe");
    assert.deepEqual([advertise.length, advertise[0].id, advertise[0].topic, advertise[0].type,
        advertise[0].latch, advertise[0].qos.reliability],
    [1, "advertise:/cmd_vel", "/cmd_vel", "geometry_msgs/msg/Twist", false, "reliable"]);
    assert.deepEqual(subscribe.map((frame) => [frame.topic, frame.id, frame.qos.reliability, frame.qos.durability]), [
        ["/map", "subscribe:/map", "reliable", "transient_local"],
        ["/scan", "subscribe:/scan", "best_effort", "volatile"],
        ["/odom", "subscribe:/odom", "best_effort", "volatile"],
        ["/imu/data_raw", "subscribe:/imu/data_raw", "best_effort", "volatile"],
        ["/amcl_pose", "subscribe:/amcl_pose", "reliable", "volatile"],
        ["/plan", "subscribe:/plan", "reliable", "volatile"],
        ["/tf", "subscribe:/tf", "reliable", "volatile"],
        ["/tf_static", "subscribe:/tf_static", "reliable", "transient_local"],
        ["/navigate_to_pose/_action/status", "subscribe:/navigate_to_pose/_action/status", "reliable", "transient_local"],
        ["/bt_navigator/transition_event", "subscribe:/bt_navigator/transition_event", "reliable", "volatile"]
    ]);
    assert.deepEqual([subscribe[0].type, subscribe[1].type, subscribe[8].type],
        ["nav_msgs/msg/OccupancyGrid", "sensor_msgs/msg/LaserScan", "action_msgs/msg/GoalStatusArray"]);
});

test("ros: /cmd_vel is bounded and a missing command never becomes zero", function () {
    const harness = startRos();
    const cases = [[10, 10, 0.22, 0.5], [-10, -10, -0.22, -0.5], [0.1, -0.2, 0.1, -0.2], ["0.05", "0.1", 0.05, 0.1]];
    for (const [linear, angular, wantLinear, wantAngular] of cases) {
        assert.equal(harness.ros.move(linear, angular), true);
        const frame = framesOf(harness, "publish").pop();
        assert.equal(frame.topic, "/cmd_vel");
        close(frame.msg.linear.x, wantLinear, "linear " + linear);
        close(frame.msg.angular.z, wantAngular, "angular " + angular);
        assert.deepEqual([frame.msg.linear.y, frame.msg.angular.x], [0, 0]);
    }
    for (const invalid of [null, undefined, "", NaN, Infinity]) {
        assert.equal(harness.ros.move(invalid, 0), false, "linear " + String(invalid));
        assert.equal(harness.ros.move(0, invalid), false, "angular " + String(invalid));
    }
    harness.sock.bufferedAmount = 64;
    assert.equal(harness.ros.move(0.1, 0), false, "do not queue a nonzero velocity behind pending frames");
    assert.equal(harness.ros.navigate({ x: 0, y: 0 }), false, "do not queue a goal behind pending frames");
    harness.sock.bufferedAmount = 0;
    harness.sock.sendThrows = true;
    assert.equal(harness.ros.move(0.1, 0), false);
    assert.deepEqual(plain(harness.sandbox.WorkspaceRos.LIMITS), { linear: 0.22, angular: 0.5 });
    assert.equal(framesOf(harness, "publish").length, cases.length);
    const offline = makeRos();
    assert.equal(offline.ros.move(0.1, 0), false);
    assert.equal(offline.ros.navigate({ x: 1, y: 1 }), false);
    assert.equal(offline.ros.cancel(), false);
    offline.ros.start();
    offline.sock = offline.ws.last();
    assert.equal(offline.ros.move(0.1, 0), false, "still handshaking");
    offline.sock.open();
    offline.ros.move(0.2, 0.1);
    const published = framesOf(offline, "publish").length;
    offline.ros.stop();
    assert.equal(offline.sock.closed, true);
    assert.equal(framesOf(offline, "publish").length, published);
    assert.deepEqual(plain(offline.record.states).slice(-1), ["offline"]);
    offline.timers.advance(60000);
    assert.equal(offline.ws.created.length, 1);
    assert.equal(offline.ros.move(0.1, 0), false);
});

test("ros: junk frames are ignored and only known topics are delivered", function () {
    const harness = startRos();
    const map = { info: { resolution: 0.05, width: 1, height: 1 }, data: [0] };

    harness.sock.receive({ op: "publish", topic: "/map", msg: map });
    for (const junk of [42, null, "", "{bad json", "null", JSON.stringify({ op: "subscribe" }),
        JSON.stringify({ op: "publish", topic: "/rosout", msg: {} }),
        JSON.stringify({ op: "publish", topic: "/map", msg: 5 })]) {
        harness.sock.receive(junk);
    }
    assert.deepEqual(plain(harness.record.messages), [{ topic: "/map", msg: map }]);
    assert.equal(harness.ros.isOpen(), true);
});

test("ros: goal lifecycle — real NavigateToPose args, completion states, cancel ownership", function () {
    const harness = startRos();
    assert.equal(harness.ros.navigate({ x: 1.25, y: -0.5, yaw: Math.PI / 2 }), true);
    const goal = framesOf(harness, "send_action_goal")[0];
    assert.match(goal.id, /^navigate-/);
    assert.deepEqual([goal.action, goal.action_type, goal.feedback],
        ["/navigate_to_pose", "nav2_msgs/action/NavigateToPose", true]);
    assert.equal(goal.args.pose.header.frame_id, "map");
    assert.deepEqual(goal.args.pose.header.stamp, { sec: 0, nanosec: 0 });
    assert.deepEqual(goal.args.pose.pose.position, { x: 1.25, y: -0.5, z: 0 });
    close(goal.args.pose.pose.orientation.z, Math.SQRT1_2, "goal z quaternion");
    close(goal.args.pose.pose.orientation.w, Math.SQRT1_2, "goal w quaternion");
    assert.deepEqual(plain(harness.record.goals), [{ state: "sending" }]);
    /* An unanswered goal keeps its id cancellable, so no second goal. */
    assert.equal(harness.ros.navigate({ x: 0, y: 0 }), false);
    assert.equal(framesOf(harness, "send_action_goal").length, 1);
    /* Completion mapping; a non-terminal status is a cancellable heartbeat. */
    const completions = [
        [{ status: 4, result: true }, { state: "succeeded" }],
        [{ status: 5, result: true }, { state: "canceled" }],
        [{ status: 6, result: true }, { state: "failed", error: "action_failed" }],
        [{ result: false }, { state: "failed", error: "action_failed" }],
        [{ status: 3, result: true, values: { status: 3 } }, { state: "active", feedback: { status: 3 } }]
    ];
    for (const [payload, expected] of completions) {
        const result = startRos();
        result.ros.navigate({ x: 1, y: 2 });
        result.sock.receive(Object.assign({ op: "action_result", id: goalId(result) }, payload));
        assert.deepEqual(plain(result.record.goals).pop(), expected, JSON.stringify(payload));
    }
    /* Only our goal id is cancelled; foreign feedback is ignored. */
    const owned = startRos();
    assert.equal(owned.ros.cancel(), false, "no goal yet");
    owned.ros.navigate({ x: 1, y: 2 });
    const id = goalId(owned);
    owned.sock.receive({ op: "action_feedback", id: "foreign", values: { distance_remaining: 9 } });
    owned.sock.receive({ op: "action_result", id: "foreign", status: 4, result: true });
    assert.deepEqual(plain(owned.record.goals), [{ state: "sending" }]);
    owned.sock.receive({ op: "action_feedback", id, values: { distance_remaining: 1.5 } });
    assert.deepEqual(plain(owned.record.goals).pop(), { state: "active", feedback: { distance_remaining: 1.5 } });
    assert.equal(owned.ros.cancel(), true);
    assert.deepEqual(framesOf(owned, "cancel_action_goal"), [{ op: "cancel_action_goal", id, action: "/navigate_to_pose" }]);
    assert.deepEqual(plain(owned.record.goals).pop(), { state: "canceling" });
    assert.equal(owned.ros.cancel(), false, "cancel already in flight");
    owned.sock.receive({ op: "action_result", id, status: 5, result: true });
    assert.deepEqual(plain(owned.record.goals).pop(), { state: "canceled" });
    /* Goals without usable coordinates never reach the wire. */
    const invalid = startRos();
    for (const target of [undefined, {}, { x: 1 }, { x: NaN, y: 0 }, { x: 0, y: Infinity }, { x: 0, y: 0, yaw: "sideways" }]) {
        assert.equal(invalid.ros.navigate(target), false, JSON.stringify(target));
    }
    assert.deepEqual(framesOf(invalid, "send_action_goal"), []);
});

test("ros: silence is bounded by watchdogs instead of hanging", function () {
    const ack = startRos();
    ack.ros.navigate({ x: 1, y: 2 });
    ack.timers.advance(60000);
    assert.deepEqual(plain(ack.record.goals).pop(), { state: "unknown", error: "no_feedback" });
    assert.equal(ack.ros.cancel(), true, "unknown goal stays cancellable");
    const cancelled = startRos();
    cancelled.ros.navigate({ x: 1, y: 2 });
    cancelled.ros.cancel();
    cancelled.timers.advance(60000);
    assert.deepEqual(plain(cancelled.record.goals).pop(), { state: "unknown", error: "cancel_timeout" });
    assert.equal(cancelled.ros.isOpen(), true);
    assert.equal(cancelled.ros.navigate({ x: 0, y: 0 }), false, "the earlier goal could still be running");
    assert.equal(cancelled.ros.cancel(), true, "a timed-out cancellation may be retried");
    cancelled.sock.receive({ op: "action_result", id: goalId(cancelled), status: 5, result: true });
    assert.deepEqual(plain(cancelled.record.goals).pop(), { state: "canceled" });
});

test("ros: readiness comes from /bt_navigator/get_state and fails closed", function () {
    const harness = startRos();
    const poll = firstPoll(harness);
    assert.deepEqual([poll.service, poll.type, plain(poll.args)], ["/bt_navigator/get_state", "lifecycle_msgs/srv/GetState", {}]);
    harness.sock.receive({ op: "service_response", id: poll.id, result: true, values: { current_state: { id: 3, label: "active" } } });
    assert.deepEqual(plain(harness.record.navReady), [true]);
    harness.timers.advance(60000);
    assert.equal(plain(harness.record.navReady).pop(), false);
    const bad = [{ result: false }, { result: true }, { result: true, values: {} },
        { result: true, values: { current_state: { id: 1, label: "unconfigured" } } }, { result: true, values: { current_state: "active" } }];
    for (const payload of bad) {
        const other = startRos();
        /* The transition event opens the gate so the closing edge is visible. */
        other.sock.receive({ op: "publish", topic: "/bt_navigator/transition_event", msg: { goal_state: { id: 3 } } });
        other.sock.receive(Object.assign({ op: "service_response", id: firstPoll(other).id }, payload));
        assert.equal(plain(other.record.navReady).pop(), false, JSON.stringify(payload));
    }
    harness.sock.receive({ op: "publish", topic: "/bt_navigator/transition_event", msg: { goal_state: { id: 2, label: "inactive" } } });
    assert.deepEqual(plain(harness.record.navReady).pop(), false, "transition event is a side channel");
    /* While our goal runs the poll is suspended; silence is not "not ready". */
    const suspended = startRos();
    suspended.ros.navigate({ x: 1, y: 2 });
    suspended.timers.advance(60000);
    assert.equal(framesOf(suspended, "call_service").length, 1);
    assert.deepEqual(plain(suspended.record.navReady), []);
});

test("ros: a lost socket reports offline, releases the goal and reconnects once", function () {
    const harness = startRos();
    harness.ros.navigate({ x: 1, y: 2 });
    const stale = harness.sock;
    const staleMessage = stale.onmessage;
    stale.lose();
    assert.deepEqual(plain(harness.record.states), ["connecting", "connected", "offline"]);
    assert.equal(harness.ros.isOpen(), false);
    assert.deepEqual(plain(harness.record.goals).pop(), { state: "unknown", error: "disconnected" });
    harness.timers.advance(3000);
    assert.equal(harness.ws.created.length, 2);
    harness.sock = harness.ws.last();
    harness.sock.open();
    assert.deepEqual(plain(harness.record.states).slice(-1), ["connected"]);
    /* Handlers of the retired socket stay inert and nothing is replayed. */
    const delivered = harness.record.messages.length;
    staleMessage({ data: JSON.stringify({ op: "publish", topic: "/scan", msg: { ranges: [1] } }) });
    assert.equal(harness.record.messages.length, delivered);
    assert.deepEqual(framesOf(harness, "publish"), []);
    assert.equal(harness.ros.navigate({ x: 4, y: 5 }), true, "released id allows a new goal");
});

/* ============================================================== renderer */

const WorkspaceLiveMap = load(LIVE_MAP_CODE, "live-map.js").WorkspaceLiveMap;
const ROBOT = { x: 0.5, y: 0.5, yaw: 0.3 };

function grid(options) {
    const opts = options || {};
    const width = opts.width === undefined ? 4 : opts.width;
    const height = opts.height === undefined ? 3 : opts.height;
    const yaw = opts.originYaw || 0;
    const orientation = yaw ? quat(yaw) : { x: 0, y: 0, z: 0, w: 1 };
    return {
        info: {
            resolution: opts.resolution === undefined ? 0.5 : opts.resolution, width, height,
            origin: { position: { x: opts.originX || 0, y: opts.originY || 0, z: 0 }, orientation }
        },
        data: opts.data || new Array(width * height).fill(opts.fill === undefined ? 0 : opts.fill)
    };
}

/* Records every 2d-context call; no real canvas or DOM is involved. */
function fakeCanvas(width = 400, height = 400) {
    const calls = [];
    const ctx = new Proxy({}, {
        get: (target, key) => (key in target ? target[key] : (...args) => calls.push([key, ...args])),
        set: (target, key, value) => { target[key] = value; return true; }
    });
    return {
        calls,
        canvas: {
            width: 0, height: 0,
            getContext: () => ctx,
            getBoundingClientRect: () => ({ left: 0, top: 0, width, height })
        }
    };
}

test("live-map: isFree is tri-state and unusable grids are rejected", function () {
    const api = WorkspaceLiveMap;
    const mixed = grid({ width: 2, height: 1, resolution: 1, data: [0, 100] });
    const unknown = grid({ width: 2, height: 1, resolution: 1, data: [-1, -1] });
    assert.deepEqual([
        api.isFree(mixed, 0.5, 0.5), api.isFree(mixed, 1.5, 0.5), api.isFree(unknown, 0.5, 0.5),
        api.isFree(mixed, -0.5, 0.5), api.isFree(mixed, 2.5, 0.5), api.isFree(mixed, NaN, 0.5),
        api.isFree(null, 0.5, 0.5)
    ], [true, false, false, null, null, null, null]);
    const info = plain(api.readMapInfo(grid({ originX: 1.5, originY: -2, originYaw: 0.4 })));
    assert.deepEqual([info.resolution, info.width, info.height, info.originX, info.originY], [0.5, 4, 3, 1.5, -2]);
    close(info.originYaw, 0.4, "origin yaw");
    const bad = [null, {}, { info: {}, data: [] }, { info: { resolution: 0, width: 2, height: 2 }, data: [0, 0, 0, 0] },
        { info: { resolution: 1, width: 4, height: 3 }, data: [0, 0] }, { info: { resolution: 1, width: 5000, height: 5000 }, data: [] }];
    for (const map of bad) {
        assert.equal(api.readMapInfo(map), null, JSON.stringify(map));
    }
});

test("live-map: draw/pick round-trip the projection and refuse bad cells", function () {
    assert.throws(() => WorkspaceLiveMap.create(null), /canvas/);
    assert.throws(() => WorkspaceLiveMap.create({ getContext: () => null }), /2d context/);
    const live = WorkspaceLiveMap.create(fakeCanvas().canvas);
    /* 40 x 40 cells at 0.1 m = a free 4 m x 4 m map centred on (2, 2). */
    const map = grid({ width: 40, height: 40, resolution: 0.1 });
    live.draw({ map, pose: ROBOT, zoom: 1, rotation: 0 });
    const centre = plain(live.pick(200, 200));
    assert.ok(centre, "canvas centre must hit a free cell");
    close(centre.x, 2, "centre map x", 0.1);
    close(centre.y, 2, "centre map y", 0.1);
    assert.equal(live.isFree(2, 2), true);
    /* ROS y-up is flipped on canvas: right is +x, up is +y. */
    const right = plain(live.pick(260, 200));
    const up = plain(live.pick(200, 140));
    assert.ok(right.x > centre.x);
    close(right.y, centre.y, "same row keeps y");
    assert.ok(up.y > centre.y);
    assert.deepEqual(plain(live.pick(201, 199)), centre, "nearby pixels quantise to the cell");
    /* Zoom and rotation keep the grid centre pinned under the pointer. */
    live.draw({ map, pose: ROBOT, zoom: 2, rotation: 0.7 });
    close(plain(live.pick(200, 200)).x, 2, "rotated centre x", 0.1);
    assert.equal(live.pick(-5, 200), null);
    assert.equal(live.pick(200, 500), null);
    /* Occupied and unknown cells refuse a goal. */
    const blocked = new Array(1600).fill(0);
    for (let v = 30; v < 40; v += 1) {
        for (let u = 30; u < 40; u += 1) {
            blocked[v * 40 + u] = 100;
        }
    }
    live.draw({ map: grid({ width: 40, height: 40, resolution: 0.1, data: blocked }), pose: ROBOT, zoom: 1, rotation: 0 });
    assert.ok(live.pick(200, 200), "free centre");
    assert.equal(live.pick(350, 50), null, "occupied corner is not a goal");
    assert.equal(live.isFree(3.6, 3.6), false);
    live.draw({ map: grid({ width: 40, height: 40, resolution: 0.1, fill: -1 }), pose: ROBOT, zoom: 1, rotation: 0 });
    assert.equal(live.pick(200, 200), null, "unknown is not free");
});

test("live-map: an identical grid keeps its signature, a different one does not", function () {
    const signature = WorkspaceLiveMap.signature;
    const base = grid({ width: 4, height: 3, resolution: 0.5 });
    /* A live SLAM publisher re-stamps the same grid; the stamp is not identity. */
    const restamped = Object.assign({}, base, { header: { frame_id: "map", stamp: { sec: 7, nanosec: 3 } } });
    assert.equal(signature(null), null, "no grid has no identity");
    assert.equal(signature({}), null, "an unusable grid has no identity");
    const identity = signature(base);
    assert.equal(typeof identity, "string");
    assert.equal(signature(restamped), identity, "same grid, new header stamp");
    assert.notEqual(signature(grid({ width: 4, height: 3, resolution: 0.5, originX: 0.5 })), identity, "moved origin");
    assert.notEqual(signature(grid({ width: 4, height: 3, resolution: 0.5, originYaw: 0.2 })), identity, "rotated origin");
    assert.notEqual(signature(grid({ width: 5, height: 3, resolution: 0.5 })), identity, "resized grid");
    assert.notEqual(signature(grid({ width: 4, height: 3, resolution: 0.25 })), identity, "different resolution");
    /* One occupied cell anywhere is a different grid. */
    const occupied = new Array(12).fill(0);
    occupied[7] = 100;
    assert.notEqual(signature(grid({ width: 4, height: 3, resolution: 0.5, data: occupied })), identity);
});

test("live-map: routeFree needs every crossed cell mapped and free", function () {
    const routeFree = WorkspaceLiveMap.routeFree;
    /* 40 x 40 cells at 0.1 m: a free 4 m x 4 m grid from (0, 0). */
    const free = grid({ width: 40, height: 40, resolution: 0.1 });
    const route = [{ x: 0.5, y: 0.5 }, { x: 3.5, y: 0.5 }];
    assert.equal(routeFree(free, route), true);
    assert.equal(routeFree(free, [route[0]]), true, "a single point is its own corridor");
    assert.equal(routeFree(free, []), false);
    assert.equal(routeFree(free, null), false);
    assert.equal(routeFree(null, route), false);
    assert.equal(routeFree(free, [route[0], null]), false, "a missing point is not a route");
    assert.equal(routeFree(free, [{ x: 0.5, y: 0.5 }, { x: 9, y: 9 }]), false, "outside the grid");
    assert.equal(routeFree(free, [{ x: -1, y: 0.5 }]), false, "outside start");
    /* A single occupied cell in the middle of a long segment is enough:
       segments are sampled at half a cell, so nothing is stepped over. */
    const data = new Array(1600).fill(0);
    data[5 * 40 + 20] = 100;
    assert.equal(routeFree(grid({ width: 40, height: 40, resolution: 0.1, data }), route), false);
    data[5 * 40 + 20] = 0;
    assert.equal(routeFree(grid({ width: 40, height: 40, resolution: 0.1, data }), route), true);
    /* Unknown (-1) is not free either. */
    data[5 * 40 + 20] = -1;
    assert.equal(routeFree(grid({ width: 40, height: 40, resolution: 0.1, data }), route), false);
    /* A route that leaves the mapped area is never "demonstrably safe". */
    const small = grid({ width: 10, height: 10, resolution: 0.1 });
    assert.equal(routeFree(small, route), false);
});
