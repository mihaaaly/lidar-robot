"use strict";

/* ------------------------------------------------------------------
   Integration tests for the stationary workspace preview API:

     GET  /api/workspace/telemetry?after=N&epoch=ID
     POST /api/workspace/mode  { mode } | { mode: "planning", mapId }
     POST /api/workspace/plan  { x, y }

   The loopback preview service is the inline fixture below: it records
   every request and answers whatever a test tells it to, so the tests
   cover the session gate, the CSRF/Origin rules, the opt-in config, the
   topic allowlist and the status mapping without touching ROS.
   ------------------------------------------------------------------ */

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const sessions = require("../lib/sessions");
const users = require("../lib/users");
const workspacePreview = require("../lib/workspace-preview");
const { makeConfig, request, setup } = require("./helpers");

const SESSION_MS = 60 * 60 * 1000;
const REMEMBER_MS = 7 * 24 * 60 * 60 * 1000;
const TELEMETRY_PATH = "/api/workspace/telemetry";
const MODE_PATH = "/api/workspace/mode";
const CATALOG_MAP_ID = "catalog-" + "a".repeat(64);
const PLAN_PATH = "/api/workspace/plan";

const UNAVAILABLE_MESSAGE = "Service unavailable.";
const PLAN_REJECTED = {
    status: 409,
    code: "plan_rejected",
    message: "The planner rejected the requested target."
};
const PLAN_INVALID = {
    status: 422,
    code: "plan_invalid",
    message: "The requested target is outside the known map."
};
const MODE_REJECTED = {
    status: 409,
    code: "mode_rejected",
    message: "The robot rejected the requested mode."
};
const MODE_INVALID = {
    status: 422,
    code: "mode_invalid",
    message: "The requested mode is not available."
};

let seededUsers = 0;

/* ------------------------------------------------ session helpers ---- */

function seedSession(db) {
    seededUsers += 1;

    const user = users.createUser(db, {
        email: "workspace.user" + seededUsers + "@example.test",
        name: "Workspace User " + seededUsers,
        passwordHash: "scrypt$1024$8$1$" + "0".repeat(32) + "$" + "0".repeat(32)
    });

    return sessions.createSession(db, {
        userId: user.id,
        sessionMs: SESSION_MS,
        rememberMs: REMEMBER_MS
    });
}

function sessionHeaders(token) {
    return { Cookie: "lidar_session=" + token };
}

/* ------------------------------------------------ preview fixture --- */

function delay(ms) {
    return new Promise(function (resolve) {
        const timer = setTimeout(resolve, ms);

        if (timer.unref) {
            timer.unref();
        }
    });
}

/* responder({ method, pathname, searchParams, headers, body }) resolves
   to { status, json, text, headers, delayMs }. */
async function startPreview(t, responder) {
    const requests = [];

    const server = http.createServer(function (req, res) {
        const chunks = [];

        req.on("data", function (chunk) {
            chunks.push(chunk);
        });

        req.on("end", async function () {
            const url = new URL(req.url, "http://127.0.0.1");
            const raw = Buffer.concat(chunks).toString("utf8");
            let body = null;

            if (raw) {
                try {
                    body = JSON.parse(raw);
                } catch (error) {
                    body = raw;
                }
            }

            const entry = {
                method: req.method,
                pathname: url.pathname,
                searchParams: url.searchParams,
                query: url.search,
                headers: req.headers,
                body: body,
                raw: raw
            };

            requests.push(entry);

            let reply;

            try {
                reply = (await responder(entry)) || {};
            } catch (error) {
                reply = { status: 500 };
            }

            if (reply.delayMs) {
                await new Promise(function (resolve) {
                    const timer = setTimeout(resolve, reply.delayMs);

                    res.once("close", function () {
                        clearTimeout(timer);
                        resolve();
                    });
                });
            }

            if (res.destroyed || res.writableEnded) {
                return;
            }

            const headers = Object.assign({}, reply.headers || {});

            if (reply.text !== undefined) {
                res.writeHead(reply.status || 200, headers);
                res.end(reply.text);
                return;
            }

            const payload = Buffer.from(JSON.stringify(reply.json === undefined ? {} : reply.json), "utf8");

            headers["Content-Type"] = "application/json";

            if (!reply.noContentLength) {
                headers["Content-Length"] = String(payload.length);
            }

            res.writeHead(reply.status || 200, headers);
            res.end(payload);
        });
    });

    await new Promise(function (resolve, reject) {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });

    const origin = "http://127.0.0.1:" + server.address().port;

    t.after(function () {
        server.closeAllConnections?.();
        return new Promise(function (resolve) {
            server.close(resolve);
        });
    });

    return {
        origin: origin,
        requests: requests,
        hits(pathname) {
            return requests.filter(function (entry) {
                return entry.pathname === pathname;
            }).length;
        }
    };
}

async function startApp(t, env) {
    const ctx = await setup(env);

    t.after(function () {
        return ctx.stop();
    });

    return ctx;
}

/* App + fixture + a seeded session, all wired through WORKSPACE_PREVIEW_ORIGIN. */
async function startWorkspace(t, responder, env) {
    const fixture = await startPreview(t, responder);
    const ctx = await startApp(t, Object.assign({ WORKSPACE_PREVIEW_ORIGIN: fixture.origin }, env || {}));
    const session = seedSession(ctx.app.db);

    return { fixture: fixture, ctx: ctx, headers: sessionHeaders(session.token) };
}

function telemetry(overrides) {
    return Object.assign(
        {
            epoch: "epoch-7",
            revision: 12,
            mode: "mapping",
            state: "ready",
            messages: [
                { topic: "/scan", msg: { angle_min: -3.14, ranges: [1.5, 2.5] } },
                { topic: "/odom", msg: { pose: { position: { x: 0, y: 0 } } } }
            ]
        },
        overrides || {}
    );
}

function pathReply() {
    return {
        path: {
            header: { frame_id: "map", stamp: { sec: 12, nanosec: 34 } },
            poses: [
                { header: { frame_id: "map" }, pose: { position: { x: 1, y: 2, z: 0 } } },
                { header: { frame_id: "map" }, pose: { position: { x: 3, y: 4, z: 0 } } }
            ]
        }
    };
}

function assertUnavailable(result) {
    assert.equal(result.status, 503);
    assert.equal(result.json.error.code, "unavailable");
    assert.equal(result.json.error.message, UNAVAILABLE_MESSAGE);
}

function assertFixedError(result, expected) {
    assert.equal(result.status, expected.status);
    assert.equal(result.json.error.code, expected.code);
    assert.equal(result.json.error.message, expected.message);
}

/* -------------------------------------------------------- config ---- */

function expectWorkspaceConfigError(value) {
    try {
        makeConfig({ WORKSPACE_PREVIEW_ORIGIN: value });
    } catch (error) {
        assert.equal(error.name, "ConfigError", JSON.stringify(value));
        assert.match(
            error.messages.join("\n"),
            /WORKSPACE_PREVIEW_ORIGIN must be an HTTP\(S\) origin at 127\.0\.0\.1 or \[::1\]/,
            JSON.stringify(value)
        );
        return;
    }

    assert.fail("Expected WORKSPACE_PREVIEW_ORIGIN=" + JSON.stringify(value) + " to be rejected");
}

test("the workspace preview is disabled by default", function () {
    assert.equal(makeConfig().workspacePreviewOrigin, "");
    assert.equal(makeConfig({ WORKSPACE_PREVIEW_ORIGIN: "" }).workspacePreviewOrigin, "");
});

test("accepts loopback HTTP(S) workspace preview origins", function () {
    const cases = [
        ["http://127.0.0.1:1881", "http://127.0.0.1:1881"],
        ["http://127.0.0.1:1881/", "http://127.0.0.1:1881"],
        ["https://127.0.0.1:8443", "https://127.0.0.1:8443"],
        ["http://[::1]:1881", "http://[::1]:1881"],
        ["http://[::1]", "http://[::1]"]
    ];

    for (const entry of cases) {
        assert.equal(
            makeConfig({ WORKSPACE_PREVIEW_ORIGIN: entry[0] }).workspacePreviewOrigin,
            entry[1],
            entry[0]
        );
    }
});

test("rejects non-loopback, credentialed or pathed workspace preview origins", function () {
    const cases = [
        "http://localhost:1881",
        "http://0.0.0.0:1881",
        "http://192.168.1.22:1881",
        "http://127.0.0.1.evil.example:1881",
        "http://[::2]:1881",
        "ftp://127.0.0.1:1881",
        "ws://127.0.0.1:1881",
        "127.0.0.1:1881",
        "http://127.0.0.1:1881/telemetry",
        "http://127.0.0.1:1881?epoch=1",
        "http://127.0.0.1:1881#fragment",
        "http://user:secret@127.0.0.1:1881",
        "http://127.0.0.1:99999"
    ];

    cases.forEach(expectWorkspaceConfigError);
});

/* ---------------------------------------------------- session gate -- */

test("every workspace route is session gated before the preview is contacted", async function (t) {
    let calls = 0;
    const workspace = await startWorkspace(t, function () {
        calls += 1;
        return { json: telemetry() };
    });

    const telemetryResult = await request(workspace.ctx.base, TELEMETRY_PATH);
    const modeResult = await request(workspace.ctx.base, MODE_PATH, { body: { mode: "idle" } });
    const planResult = await request(workspace.ctx.base, PLAN_PATH, { body: { x: 1, y: 2 } });

    for (const result of [telemetryResult, modeResult, planResult]) {
        assert.equal(result.status, 401);
        assert.equal(result.json.error.code, "authentication_required");
        assert.equal(result.json.error.message, "Sign in to use the sensor workspace.");
    }

    assert.equal(calls, 0, "the preview service was never contacted");
});

test("an unauthenticated GET is rejected even when the preview is disabled", async function (t) {
    const ctx = await startApp(t);
    const result = await request(ctx.base, TELEMETRY_PATH);

    assert.equal(result.status, 401);
    assert.equal(result.json.error.code, "authentication_required");
    assert.equal(result.json.error.message, "Sign in to use the sensor workspace.");
});

/* -------------------------------------------------------- disabled -- */

test("an authenticated GET reports the preview as unconfigured", async function (t) {
    const ctx = await startApp(t);
    const session = seedSession(ctx.app.db);
    const result = await request(ctx.base, TELEMETRY_PATH, {
        headers: sessionHeaders(session.token)
    });

    assert.equal(ctx.config.workspacePreviewOrigin, "");
    assert.equal(result.status, 200);
    assert.deepEqual(result.json, { configured: false });
});

test("mode and plan answer 503 consistently while the preview is disabled", async function (t) {
    const ctx = await startApp(t);
    const session = seedSession(ctx.app.db);
    const headers = sessionHeaders(session.token);
    const modeResult = await request(ctx.base, MODE_PATH, { headers: headers, body: { mode: "idle" } });
    const planResult = await request(ctx.base, PLAN_PATH, { headers: headers, body: { x: 1, y: 2 } });

    assertUnavailable(modeResult);
    assertUnavailable(planResult);
});

/* ------------------------------------------------------- telemetry -- */

test("proxies the latest revision per allow-listed topic", async function (t) {
    const workspace = await startWorkspace(t, function () {
        return { json: Object.assign(telemetry(), { internal_debug: "do not leak" }) };
    });
    const result = await request(workspace.ctx.base, TELEMETRY_PATH + "?after=12&epoch=epoch-7", {
        headers: workspace.headers
    });

    assert.equal(result.status, 200);
    assert.deepEqual(result.json, {
        configured: true,
        epoch: "epoch-7",
        revision: 12,
        mode: "mapping",
        state: "ready",
        messages: [
            { topic: "/scan", msg: { angle_min: -3.14, ranges: [1.5, 2.5] } },
            { topic: "/odom", msg: { pose: { position: { x: 0, y: 0 } } } }
        ]
    });
    assert.equal(result.text.includes("internal_debug"), false);
    assert.equal(result.text.includes("do not leak"), false);
});

test("forwards only the validated after/epoch query and fixed headers", async function (t) {
    const workspace = await startWorkspace(t, function () {
        return { json: telemetry() };
    });
    await request(workspace.ctx.base, TELEMETRY_PATH + "?after=0&epoch=epoch-7", {
        headers: Object.assign({ "X-Client": "ignored", "X-Forwarded-For": "10.0.0.9" }, workspace.headers)
    });

    const upstream = workspace.fixture.requests[0];

    assert.equal(upstream.method, "GET");
    assert.equal(upstream.pathname, "/telemetry");
    assert.equal(upstream.searchParams.get("after"), "0");
    assert.equal(upstream.searchParams.get("epoch"), "epoch-7");
    assert.equal(upstream.headers.accept, "application/json");
    assert.equal(upstream.headers.cookie, undefined);
    assert.equal(upstream.headers.authorization, undefined);
    assert.equal(upstream.headers["x-forwarded-for"], undefined);
    assert.equal(upstream.headers["x-client"], undefined);
    assert.equal(upstream.headers["content-type"], undefined);
});

test("omits empty query values and forwards none when both are absent", async function (t) {
    const workspace = await startWorkspace(t, function () {
        return { json: telemetry() };
    });

    const empty = await request(workspace.ctx.base, TELEMETRY_PATH + "?after=&epoch=", {
        headers: workspace.headers
    });
    const bare = await request(workspace.ctx.base, TELEMETRY_PATH, {
        headers: workspace.headers
    });

    assert.equal(empty.status, 200);
    assert.equal(bare.status, 200);
    assert.equal(workspace.fixture.requests[0].query, "");
    assert.equal(workspace.fixture.requests[1].query, "");
});

test("rejects malformed or unknown telemetry query parameters", async function (t) {
    const workspace = await startWorkspace(t, function () {
        return { json: telemetry() };
    });
    const cases = [
        "?after=-1",
        "?after=abc",
        "?after=1.5",
        "?after=10000000000",
        "?epoch=bad%20epoch",
        "?epoch=" + "a".repeat(65),
        "?since=3",
        "?after=1&after=2"
    ];

    for (const query of cases) {
        const result = await request(workspace.ctx.base, TELEMETRY_PATH + query, {
            headers: workspace.headers
        });

        assert.equal(result.status, 400, query);
        assert.equal(result.json.error.code, "bad_request", query);
    }

    assert.equal(workspace.fixture.requests.length, 0, "the preview service was never contacted");
});

test("rejects telemetry with a topic outside the read-only allowlist", async function (t) {
    const workspace = await startWorkspace(t, function () {
        return {
            json: telemetry({
                messages: [{ topic: "/cmd_vel", msg: { linear: { x: 0.4 } } }]
            })
        };
    });
    const result = await request(workspace.ctx.base, TELEMETRY_PATH, {
        headers: workspace.headers
    });

    assertUnavailable(result);
    assert.equal(result.text.includes("/cmd_vel"), false);
    assert.equal(result.text.includes("linear"), false);
});

test("rejects telemetry that breaks the envelope schema", async function (t) {
    const invalidBodies = [
        ["not an object", []],
        ["configured only", { configured: false }],
        ["missing epoch", telemetry({ epoch: undefined })],
        ["empty epoch", telemetry({ epoch: "" })],
        ["epoch with control chars", telemetry({ epoch: "epoch\n1" })],
        ["epoch too long", telemetry({ epoch: "e".repeat(65) })],
        ["negative revision", telemetry({ revision: -1 })],
        ["fractional revision", telemetry({ revision: 1.5 })],
        ["string revision", telemetry({ revision: "12" })],
        ["unknown mode", telemetry({ mode: "moving" })],
        ["unknown state", telemetry({ state: "paused" })],
        ["messages not an array", telemetry({ messages: {} })],
        ["too many messages", telemetry({ messages: new Array(8).fill({ topic: "/scan", msg: {} }) })],
        ["duplicate topic", telemetry({ messages: [{ topic: "/scan", msg: {} }, { topic: "/scan", msg: {} }] })],
        ["null message", telemetry({ messages: [{ topic: "/scan", msg: null }] })],
        ["array message", telemetry({ messages: [{ topic: "/scan", msg: [] }] })],
        ["missing topic", telemetry({ messages: [{ msg: {} }] })]
    ];

    for (const entry of invalidBodies) {
        const workspace = await startWorkspace(t, function () {
            return { json: entry[1] };
        });
        const result = await request(workspace.ctx.base, TELEMETRY_PATH, {
            headers: workspace.headers
        });

        assertUnavailable(result);
        assert.equal(result.text.includes("paused"), false, entry[0]);
        assert.equal(workspace.fixture.requests.length, 1, entry[0]);
    }
});

test("answers 503 for a non-200, malformed or redirected telemetry reply", async function (t) {
    const workspace = await startWorkspace(t, function (entry) {
        if (entry.pathname === "/telemetry") {
            return { status: 500, json: { error: "Traceback in /opt/robot/preview.py" } };
        }

        return { json: telemetry() };
    });
    const serverError = await request(workspace.ctx.base, TELEMETRY_PATH, {
        headers: workspace.headers
    });

    assertUnavailable(serverError);
    assert.equal(serverError.text.includes("Traceback"), false);

    const malformed = await startWorkspace(t, function () {
        return { text: "not json" };
    });
    const malformedResult = await request(malformed.ctx.base, TELEMETRY_PATH, {
        headers: malformed.headers
    });

    assertUnavailable(malformedResult);

    const redirect = await startWorkspace(t, function (entry) {
        if (entry.pathname === "/telemetry") {
            return { status: 302, headers: { Location: "/telemetry-target" }, json: {} };
        }

        return { json: telemetry() };
    });
    const redirectResult = await request(redirect.ctx.base, TELEMETRY_PATH, {
        headers: redirect.headers
    });

    assertUnavailable(redirectResult);
    assert.equal(redirect.fixture.hits("/telemetry-target"), 0, "redirects are not followed");
});

test("answers 503 when the telemetry body exceeds 8 MiB", async function (t) {
    const oversized = await startWorkspace(t, function () {
        return {
            headers: { "Content-Length": String(workspacePreview.TELEMETRY_LIMIT_BYTES + 1) },
            text: ""
        };
    });
    const declaredResult = await request(oversized.ctx.base, TELEMETRY_PATH, {
        headers: oversized.headers
    });

    assertUnavailable(declaredResult);
    assert.equal(declaredResult.text.includes("padding"), false);
    assert.ok(declaredResult.text.length < 512, "the error body stays small");

    const chunked = await startWorkspace(t, function () {
        return {
            noContentLength: true,
            text: JSON.stringify({ padding: "x".repeat(workspacePreview.TELEMETRY_LIMIT_BYTES + 1024) })
        };
    });
    const chunkedResult = await request(chunked.ctx.base, TELEMETRY_PATH, {
        headers: chunked.headers
    });

    assertUnavailable(chunkedResult);
});

test("aborts the telemetry fetch after about 1.8 s", async function (t) {
    const workspace = await startWorkspace(t, function () {
        return { delayMs: 4000, json: telemetry() };
    });
    const startedAt = Date.now();
    const result = await request(workspace.ctx.base, TELEMETRY_PATH, {
        headers: workspace.headers
    });
    const elapsedMs = Date.now() - startedAt;

    assertUnavailable(result);
    assert.ok(elapsedMs >= 1700, "waited for the deadline: " + elapsedMs + "ms");
    assert.ok(elapsedMs < 5000, "did not hang: " + elapsedMs + "ms");
});

/* ------------------------------------------------------------ mode -- */

test("forwards a validated mode and echoes the acknowledgement", async function (t) {
    const workspace = await startWorkspace(t, function () {
        return { json: { mode: "planning", internal_debug: "do not leak" } };
    });
    const result = await request(workspace.ctx.base, MODE_PATH, {
        headers: workspace.headers,
        body: { mode: "planning" }
    });

    assert.equal(result.status, 200);
    assert.deepEqual(result.json, { mode: "planning" });
    assert.equal(result.text.includes("internal_debug"), false);

    const upstream = workspace.fixture.requests[0];

    assert.equal(upstream.method, "POST");
    assert.equal(upstream.pathname, "/mode");
    assert.deepEqual(upstream.body, { mode: "planning" });
    assert.equal(upstream.headers["content-type"], "application/json");
    assert.equal(upstream.headers.accept, "application/json");
    assert.equal(upstream.headers.cookie, undefined);
});

test("rejects invalid mode bodies before contacting the preview", async function (t) {
    const workspace = await startWorkspace(t, function () {
        return { json: { mode: "idle" } };
    });
    const bodies = [
        {},
        { mode: "moving" },
        { mode: "IDLE" },
        { mode: 1 },
        { mode: null },
        { mode: "idle", target: { x: 1, y: 2 } },
        { mode: "idle", extra: true }
    ];

    for (const body of bodies) {
        const result = await request(workspace.ctx.base, MODE_PATH, {
            headers: workspace.headers,
            body: body
        });

        assert.equal(result.status, 400, JSON.stringify(body));
        assert.equal(result.json.error.code, "bad_request", JSON.stringify(body));
    }

    assert.equal(workspace.fixture.requests.length, 0);
});

test("applies the JSON and Origin checks to mode and plan", async function (t) {
    const workspace = await startWorkspace(t, function () {
        return { json: { mode: "idle" } };
    });
    const crossOrigin = await request(workspace.ctx.base, MODE_PATH, {
        headers: Object.assign({ Origin: "http://evil.example" }, workspace.headers),
        body: { mode: "idle" }
    });

    assert.equal(crossOrigin.status, 403);
    assert.equal(crossOrigin.json.error.code, "forbidden_origin");

    const crossSite = await request(workspace.ctx.base, PLAN_PATH, {
        headers: Object.assign({ "Sec-Fetch-Site": "cross-site" }, workspace.headers),
        body: { x: 1, y: 2 }
    });

    assert.equal(crossSite.status, 403);
    assert.equal(crossSite.json.error.code, "forbidden_origin");

    const wrongType = await request(workspace.ctx.base, MODE_PATH, {
        headers: Object.assign({ "Content-Type": "text/plain" }, workspace.headers),
        body: JSON.stringify({ mode: "idle" })
    });

    assert.equal(wrongType.status, 415);
    assert.equal(wrongType.json.error.code, "unsupported_media_type");

    const badJson = await request(workspace.ctx.base, PLAN_PATH, {
        headers: workspace.headers,
        body: "{not json"
    });

    assert.equal(badJson.status, 400);
    assert.equal(badJson.json.error.code, "invalid_json");

    assert.equal(workspace.fixture.requests.length, 0);
});

test("normalizes rejected and invalid mode replies to fixed errors", async function (t) {
    const rejected = await startWorkspace(t, function () {
        return { status: 409, json: { detail: "Estop is latched on /robot/estop" } };
    });
    const rejectedResult = await request(rejected.ctx.base, MODE_PATH, {
        headers: rejected.headers,
        body: { mode: "mapping" }
    });

    assertFixedError(rejectedResult, MODE_REJECTED);
    assert.equal(rejectedResult.text.includes("Estop"), false);

    const invalid = await startWorkspace(t, function () {
        return { status: 422, json: { detail: "mode not allowed: mapping" } };
    });
    const invalidResult = await request(invalid.ctx.base, MODE_PATH, {
        headers: invalid.headers,
        body: { mode: "mapping" }
    });

    assertFixedError(invalidResult, MODE_INVALID);
    assert.equal(invalidResult.text.includes("not allowed"), false);

    const mismatched = await startWorkspace(t, function () {
        return { json: { mode: "idle" } };
    });
    const mismatchedResult = await request(mismatched.ctx.base, MODE_PATH, {
        headers: mismatched.headers,
        body: { mode: "mapping" }
    });

    assertUnavailable(mismatchedResult);
});

test("forwards a planning mode with a catalog map id", async function (t) {
    const workspace = await startWorkspace(t, function () {
        return { json: { mode: "planning", mapId: CATALOG_MAP_ID, internal_debug: "do not leak" } };
    });
    const result = await request(workspace.ctx.base, MODE_PATH, {
        headers: workspace.headers,
        body: { mode: "planning", mapId: CATALOG_MAP_ID }
    });

    assert.equal(result.status, 200);
    assert.deepEqual(result.json, { mode: "planning" });
    assert.equal(result.text.includes("internal_debug"), false);
    assert.equal(result.text.includes("catalog-"), false, "a map id is never echoed");

    const upstream = workspace.fixture.requests[0];

    assert.equal(upstream.method, "POST");
    assert.equal(upstream.pathname, "/mode");
    assert.deepEqual(upstream.body, { mode: "planning", mapId: CATALOG_MAP_ID });
    assert.equal(upstream.headers.cookie, undefined);
});

test("keeps the mode wire format unchanged when no map id is sent", async function (t) {
    const workspace = await startWorkspace(t, function () {
        return { json: { mode: "planning" } };
    });
    const result = await request(workspace.ctx.base, MODE_PATH, {
        headers: workspace.headers,
        body: { mode: "planning" }
    });

    assert.equal(result.status, 200);
    assert.deepEqual(result.json, { mode: "planning" });
    assert.deepEqual(workspace.fixture.requests[0].body, { mode: "planning" });
});

test("rejects a map id unless it is a catalog id on a planning request", async function (t) {
    const workspace = await startWorkspace(t, function () {
        return { json: { mode: "planning" } };
    });
    const bodies = [
        { mode: "idle", mapId: CATALOG_MAP_ID },
        { mode: "mapping", mapId: CATALOG_MAP_ID },
        { mode: "planning", mapId: "catalog-" + "A".repeat(64) },
        { mode: "planning", mapId: "catalog-" + "a".repeat(63) },
        { mode: "planning", mapId: "catalog-" + "a".repeat(65) },
        { mode: "planning", mapId: "map-" + "a".repeat(64) },
        { mode: "planning", mapId: "a".repeat(64) },
        { mode: "planning", mapId: "" },
        { mode: "planning", mapId: 1 },
        { mode: "planning", mapId: null },
        { mode: "planning", mapId: CATALOG_MAP_ID, extra: true }
    ];

    for (const body of bodies) {
        const result = await request(workspace.ctx.base, MODE_PATH, {
            headers: workspace.headers,
            body: body
        });

        assert.equal(result.status, 400, JSON.stringify(body));
        assert.equal(result.json.error.code, "bad_request", JSON.stringify(body));
    }

    assert.equal(workspace.fixture.requests.length, 0);
});

/* ------------------------------------------------------------ plan -- */

test("forwards a bounded target and returns the ROS path", async function (t) {
    const workspace = await startWorkspace(t, function () {
        return { json: pathReply() };
    });
    const result = await request(workspace.ctx.base, PLAN_PATH, {
        headers: workspace.headers,
        body: { x: 1.5, y: -2.25 }
    });

    assert.equal(result.status, 200);
    assert.deepEqual(result.json, pathReply());

    const upstream = workspace.fixture.requests[0];

    assert.equal(upstream.method, "POST");
    assert.equal(upstream.pathname, "/plan");
    assert.deepEqual(upstream.body, { x: 1.5, y: -2.25 });
    assert.equal(upstream.headers["content-type"], "application/json");
    assert.equal(upstream.headers.cookie, undefined);
});

test("rejects invalid plan targets before contacting the preview", async function (t) {
    const workspace = await startWorkspace(t, function () {
        return { json: pathReply() };
    });
    const bodies = [
        {},
        { x: 1 },
        { y: 2 },
        { x: 1, y: 2, z: 0 },
        { x: 1, y: 2, theta: 0.5 },
        { x: "1", y: 2 },
        { x: 1, y: null },
        { x: 1, y: 2, mode: "mapping" },
        { x: 1001, y: 0 },
        { x: 0, y: -1000.5 }
    ];

    for (const body of bodies) {
        const result = await request(workspace.ctx.base, PLAN_PATH, {
            headers: workspace.headers,
            body: body
        });

        assert.equal(result.status, 400, JSON.stringify(body));
        assert.equal(result.json.error.code, "bad_request", JSON.stringify(body));
    }

    const notFinite = await request(workspace.ctx.base, PLAN_PATH, {
        headers: workspace.headers,
        body: "{\"x\":1e999,\"y\":0}"
    });

    assert.equal(notFinite.status, 400);
    assert.equal(notFinite.json.error.code, "bad_request");
    assert.equal(workspace.fixture.requests.length, 0, "no move or plan reached the robot");
});

test("normalizes rejected and invalid plan replies to fixed errors", async function (t) {
    const rejected = await startWorkspace(t, function () {
        return { status: 409, json: { detail: "goal in inflation radius around /map obstacle 42" } };
    });
    const rejectedResult = await request(rejected.ctx.base, PLAN_PATH, {
        headers: rejected.headers,
        body: { x: 4, y: 5 }
    });

    assertFixedError(rejectedResult, PLAN_REJECTED);
    assert.equal(rejectedResult.text.includes("inflation"), false);

    const invalid = await startWorkspace(t, function () {
        return { status: 422, json: { detail: "target outside map bounds" } };
    });
    const invalidResult = await request(invalid.ctx.base, PLAN_PATH, {
        headers: invalid.headers,
        body: { x: 400, y: 500 }
    });

    assertFixedError(invalidResult, PLAN_INVALID);
    assert.equal(invalidResult.text.includes("outside map bounds"), false);

    const failing = await startWorkspace(t, function () {
        return { status: 500, json: { detail: "planner crashed" } };
    });
    const failingResult = await request(failing.ctx.base, PLAN_PATH, {
        headers: failing.headers,
        body: { x: 1, y: 2 }
    });

    assertUnavailable(failingResult);
    assert.equal(failingResult.text.includes("planner crashed"), false);
});

test("rejects a malformed path reply", async function (t) {
    const bodies = [
        ["no path", {}],
        ["path not an object", { path: [] }],
        ["poses not an array", { path: { poses: {} } }],
        ["pose not an object", { path: { poses: [1, 2] } }],
        ["header not an object", { path: { header: "map", poses: [] } }],
        ["too many poses", { path: { poses: new Array(workspacePreview.MAX_PATH_POSES + 1).fill({}) } }]
    ];

    for (const entry of bodies) {
        const workspace = await startWorkspace(t, function () {
            return { json: entry[1] };
        });
        const result = await request(workspace.ctx.base, PLAN_PATH, {
            headers: workspace.headers,
            body: { x: 1, y: 2 }
        });

        assertUnavailable(result);
        assert.equal(workspace.fixture.requests.length, 1, entry[0]);
    }
});

/* ------------------------------------------------- route surface ---- */

test("exposes no move or other workspace capability", async function (t) {
    const workspace = await startWorkspace(t, function () {
        return { json: telemetry() };
    });

    const move = await request(workspace.ctx.base, "/api/workspace/move", {
        headers: workspace.headers,
        noOrigin: true
    });

    assert.equal(move.status, 404);
    assert.equal(move.json.error.code, "not_found");

    const telemetryPost = await request(workspace.ctx.base, TELEMETRY_PATH, {
        headers: workspace.headers,
        body: {}
    });

    assert.equal(telemetryPost.status, 405);
    assert.equal(telemetryPost.json.error.code, "method_not_allowed");
    assert.match(String(telemetryPost.headers.get("allow")), /GET/);

    const modeGet = await request(workspace.ctx.base, MODE_PATH, {
        headers: workspace.headers
    });

    assert.equal(modeGet.status, 405);
    assert.match(String(modeGet.headers.get("allow")), /POST/);
    assert.equal(workspace.fixture.requests.length, 0);
});

/* ----------------------------------------------------- normalizers -- */

test("the query parser bounds after and epoch", function () {
    assert.deepEqual(workspacePreview.parseTelemetryQuery(new URLSearchParams("")), {});
    assert.deepEqual(
        workspacePreview.parseTelemetryQuery(new URLSearchParams("after=0&epoch=a.b-c_d:1")),
        { after: 0, epoch: "a.b-c_d:1" }
    );
    assert.equal(workspacePreview.parseTelemetryQuery(new URLSearchParams("after=1000000001")), null);
    assert.deepEqual(workspacePreview.parseTelemetryQuery(new URLSearchParams("epoch=")), {});
});
