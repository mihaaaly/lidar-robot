"use strict";

/* Standalone rules test for web/public/src/workspace-navigation.js.

   The module is loaded into a bare `vm` context (no DOM, no network, no
   real timers) so the safety gate can be asserted directly: what makes a
   stationary Nav2 start possible, what invalidates it, and that the owner
   id is 32 lowercase hex characters from the platform CSPRNG. */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const SRC = path.resolve(__dirname, "..", "..", "web", "public", "src");
const CODE = fs.readFileSync(path.join(SRC, "workspace-navigation.js"), "utf8");

const TICKET = "0123456789abcdef0123456789abcdef";
const EPOCH = "fedcba9876543210";

function fakeCrypto() {
    return {
        getRandomValues(bytes) {
            for (let index = 0; index < bytes.length; index += 1) { bytes[index] = (index * 37 + 11) & 0xff; }
            return bytes;
        }
    };
}

function load(crypto) {
    const sandbox = { document: {} };
    sandbox.window = sandbox;
    sandbox.performance = { now: () => 1000 };
    sandbox.crypto = crypto;
    vm.runInNewContext(CODE, sandbox, { filename: "workspace-navigation.js" });
    return sandbox.WorkspaceNavigation;
}

const nav = () => ({
    state: "ready",
    ticket: TICKET,
    mapRevision: 7,
    pose: { x: 1, y: -2, yaw: 0.5 }
});

/* Everything the robot, the workspace and the planner have to agree on. */
function context() {
    return {
        online: true,
        mode: "planning",
        stackState: "ready",
        epoch: EPOCH,
        telemetryAt: 1000,
        mapRevision: 7,
        navigation: nav(),
        target: { x: 1.5, y: 2.5 },
        planTarget: { x: 1.5, y: 2.5 },
        planEpoch: EPOCH,
        planMapRevision: 7,
        free: true,
        focused: true,
        session: EPOCH + "|map-1"
    };
}

test("navigation rules: a fresh route on the current map with a ready robot may start", function () {
    const rules = load(fakeCrypto());
    const verdict = rules.evaluate(context());
    assert.equal(verdict.visible, true);
    assert.equal(verdict.startable, true);
    assert.equal(typeof verdict.reason, "string");
});

test("navigation rules: every precondition alone blocks the start", function () {
    const rules = load(fakeCrypto());
    const mutations = {
        "no navigation block": (value) => { value.navigation = null; },
        "preview offline": (value) => { value.online = false; },
        "page not focused": (value) => { value.focused = false; },
        "sensor stack not ready": (value) => { value.stackState = "starting"; },
        "mapping mode": (value) => { value.mode = "mapping"; },
        "no telemetry epoch": (value) => { value.epoch = ""; value.planEpoch = ""; },
        "robot unavailable": (value) => { value.navigation.state = "unavailable"; },
        "action already running": (value) => { value.navigation.state = "accepted"; },
        "no ticket": (value) => { value.navigation.ticket = ""; },
        "no authoritative pose": (value) => { value.navigation.pose = null; },
        "uppercase ticket": (value) => { value.navigation.ticket = TICKET.toUpperCase(); },
        "no map revision": (value) => { value.navigation.mapRevision = 0; value.mapRevision = 0; },
        "robot map newer than the plotted one": (value) => { value.navigation.mapRevision = 8; },
        "no destination": (value) => { value.target = null; },
        "destination not known free": (value) => { value.free = false; },
        "destination undecidable": (value) => { value.free = null; },
        "no calculated route": (value) => { value.planTarget = null; },
        "route for another destination": (value) => { value.planTarget = { x: 9, y: 9 }; },
        "route from another epoch": (value) => { value.planEpoch = "0000000000000000"; },
        "route on another map revision": (value) => { value.planMapRevision = 6; }
    };

    for (const [name, mutate] of Object.entries(mutations)) {
        const value = context();
        mutate(value);
        const verdict = rules.evaluate(value);
        assert.equal(verdict.startable, false, name);
        assert.equal(typeof verdict.reason, "string", name);
        assert.ok(verdict.reason.length > 0, name);
    }

    /* Only a missing navigation block may hide the panel entirely. */
    const hidden = context();
    hidden.navigation = null;
    assert.equal(rules.evaluate(hidden).visible, false);
    for (const [name, mutate] of Object.entries(mutations)) {
        if (name === "no navigation block") { continue; }
        const value = context();
        mutate(value);
        assert.equal(rules.evaluate(value).visible, true, name);
    }
});

test("navigation rules: the telemetry block is copied field by field", function () {
    const rules = load(fakeCrypto());
    const pose = { x: 1, y: 2, yaw: 3 };
    const accepted = rules.block({ state: "accepted", ticket: TICKET, mapRevision: 12, pose, extra: "ignored" });
    assert.deepEqual(JSON.parse(JSON.stringify(accepted)),
        { state: "accepted", ticket: TICKET, mapRevision: 12, pose: { x: 1, y: 2, yaw: 3 } });
    assert.notEqual(accepted.pose, pose, "the pose must be copied, not aliased");
    assert.deepEqual(JSON.parse(JSON.stringify(rules.block({
        state: "ready", ticket: TICKET, mapRevision: 0, pose: null
    }))), { state: "ready", ticket: TICKET, mapRevision: 0, pose: null });

    const rejected = [
        undefined, null, "ready", [],
        { state: "moving", ticket: TICKET, mapRevision: 1, pose: null },
        { state: "ready", ticket: "short", mapRevision: 1, pose: null },
        { state: "ready", ticket: TICKET, mapRevision: -1, pose: null },
        { state: "ready", ticket: TICKET, mapRevision: 1.5, pose: null },
        { state: "ready", ticket: TICKET, mapRevision: 1, pose: { x: 1, y: 2 } },
        { state: "ready", ticket: TICKET, mapRevision: 1, pose: { x: NaN, y: 2, yaw: 0 } },
        { state: "ready", ticket: TICKET, mapRevision: 1, pose: { x: 1, y: 2, yaw: Infinity } }
    ];
    for (const value of rejected) {
        assert.equal(rules.block(value), null, JSON.stringify(value));
    }

    const states = ["unavailable", "ready", "submitting", "accepted", "canceling",
        "canceled", "succeeded", "failed", "stopped"];
    assert.deepEqual(Array.from(rules.STATES), states);
    for (const state of states) {
        assert.ok(rules.block({ state, ticket: TICKET, mapRevision: 1, pose: null }), state);
    }
});

test("navigation rules: the owner id is 32 lowercase hex from getRandomValues", function () {
    const rules = load(fakeCrypto());
    const value = rules.owner();
    assert.match(value, /^[0-9a-f]{32}$/);
    assert.equal(rules.owner(), value, "the fake CSPRNG is deterministic");
    assert.equal(rules.owner({}), null, "no getRandomValues means no start");
    assert.equal(rules.owner({ getRandomValues: "no" }), null);

    /* Injected source is used as-is, so the test can prove the call reaches
       the platform CSPRNG instead of Math.random(). */
    let calls = 0;
    const source = { getRandomValues(bytes) { calls += 1; bytes.fill(0xab); return bytes; } };
    assert.equal(rules.owner(source), "ab".repeat(16));
    assert.equal(calls, 1);
});

test("navigation rules: the keepalive period is inside the robot lease", function () {
    const rules = load(fakeCrypto());
    assert.ok(rules.HEARTBEAT_MS > 0);
    assert.ok(rules.HEARTBEAT_MS <= 500, "one keepalive well inside the 1.5 s lease");
});

test("navigation rules: the keepalive fails closed on every unsafe condition", function () {
    const rules = load(fakeCrypto());
    const run = {
        owner: "ab".repeat(16),
        ticket: TICKET,
        epoch: EPOCH,
        telemetryAt: 1000,
        mapRevision: 7,
        session: EPOCH + "|map-1"
    };
    const page = { live: true, hidden: false, focused: true };

    assert.equal(rules.keepaliveBlocked(context(), run, page, 1000), null, "healthy run keeps the lease");
    assert.ok(rules.STALE_MS > 0 && rules.STALE_MS < 5000);
    assert.equal(rules.keepaliveBlocked(context(), run, page, 1000 + rules.STALE_MS), null,
        "the boundary itself is still fresh");

    const blocks = {
        "live mode off": () => rules.keepaliveBlocked(context(), run, { ...page, live: false }, 1000),
        "no telemetry packet yet": () => rules.keepaliveBlocked(null, run, page, 1000),
        "page hidden": () => rules.keepaliveBlocked(context(), run, { ...page, hidden: true }, 1000),
        "page unfocused": () => rules.keepaliveBlocked(context(), run, { ...page, focused: false }, 1000),
        "preview offline": () => rules.keepaliveBlocked({ ...context(), online: false }, run, page, 1000),
        "sensor stack not ready": () => rules.keepaliveBlocked({ ...context(), stackState: "starting" }, run, page, 1000),
        "mapping mode": () => rules.keepaliveBlocked({ ...context(), mode: "mapping" }, run, page, 1000),
        "no owner run": () => rules.keepaliveBlocked(context(), null, page, 1000),
        "stale telemetry": () => rules.keepaliveBlocked(context(), run, page, 1000 + rules.STALE_MS + 1),
        "unknown telemetry age": () => rules.keepaliveBlocked({ ...context(), telemetryAt: undefined }, run, page, 1000),
        "no navigation block": () => rules.keepaliveBlocked({ ...context(), navigation: null }, run, page, 1000),
        "no authoritative pose": () => rules.keepaliveBlocked({ ...context(), navigation: { ...nav(), pose: null } }, run, page, 1000),
        "session changed": () => rules.keepaliveBlocked({ ...context(), session: EPOCH + "|map-2" }, run, page, 1000),
        "session unknown": () => rules.keepaliveBlocked({ ...context(), session: undefined }, run, page, 1000),
        "new robot epoch": () => rules.keepaliveBlocked({ ...context(), epoch: "0000000000000000" }, run, page, 1000),
        "map revision changed": () => rules.keepaliveBlocked({ ...context(), mapRevision: 8 }, run, page, 1000),
        "no map revision": () => rules.keepaliveBlocked({ ...context(), mapRevision: 0 }, run, page, 1000)
    };

    for (const [name, call] of Object.entries(blocks)) {
        const reason = call();
        assert.equal(typeof reason, "string", name);
        assert.ok(reason.length > 0, name);
    }

    /* The context used by evaluate() also carries telemetryAt; the pure gate
       must not depend on a live clock when no timestamp is supplied. */
    const contextWithoutClock = { ...context(), telemetryAt: 500 };
    assert.equal(rules.keepaliveBlocked(contextWithoutClock, run, page), null);
});
