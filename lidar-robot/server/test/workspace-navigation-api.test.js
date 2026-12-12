"use strict";

/* ------------------------------------------------------------------
   Integration tests for the local navigation ticket proxy:

     POST /api/workspace/navigation
       { op: "start", ticket, owner, epoch, mapRevision, x, y }
       { op: "keepalive", ticket, owner }
       { op: "stop", ticket }
     GET  /api/workspace/telemetry  (optional `navigation` block)

   The loopback preview service is the inline fixture below: it records
   every request and answers whatever a test tells it to, so the tests
   cover the session gate, the CSRF/Origin rules, the opt-in config, the
   strict operation shapes, the 1 s deadline and the status mapping
   without touching ROS or a real base.
   ------------------------------------------------------------------ */

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const sessions = require("../lib/sessions");
const users = require("../lib/users");
const workspacePreview = require("../lib/workspace-preview");
const { makeConfig, rawRequest, request, setup } = require("./helpers");

const SESSION_MS = 60 * 60 * 1000;
const REMEMBER_MS = 7 * 24 * 60 * 60 * 1000;
const NAVIGATION_PATH = "/api/workspace/navigation";
const TELEMETRY_PATH = "/api/workspace/telemetry";

const TICKET = "0123456789abcdef0123456789abcdef";
const OTHER_TICKET = "fedcba9876543210fedcba9876543210";
const OWNER = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const EPOCH = "0123456789abcdef";
const MAX_REVISION = workspacePreview.MAX_REVISION;

const UNAVAILABLE_MESSAGE = "Service unavailable.";
const NAVIGATION_REJECTED = {
    status: 409,
    code: "navigation_rejected",
    message: "The robot rejected the navigation command."
};
const NAVIGATION_INVALID = {
    status: 422,
    code: "navigation_invalid",
    message: "The navigation request is not valid."
};
const NAVIGATION_DISABLED = {
    status: 409,
    code: "navigation_disabled",
    message: "Navigation is disabled while the manual control adapter is configured."
};

let seededUsers = 0;

/* ------------------------------------------------ session helpers ---- */

function seedSession(db) {
    seededUsers += 1;

    const user = users.createUser(db, {
        email: "navigation.user" + seededUsers + "@example.test",
        name: "Navigation User " + seededUsers,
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

function startApp(t, env) {
    return setup(env).then(function (ctx) {
        t.after(function () {
            return ctx.stop();
        });

        return ctx;
    });
}

/* App + fixture + a seeded session, all wired through WORKSPACE_PREVIEW_ORIGIN. */
async function startWorkspace(t, responder, env) {
    const fixture = await startPreview(t, responder);
    const ctx = await startApp(t, Object.assign({ WORKSPACE_PREVIEW_ORIGIN: fixture.origin }, env || {}));
    const session = seedSession(ctx.app.db);

    return { fixture: fixture, ctx: ctx, headers: sessionHeaders(session.token) };
}

/* ------------------------------------------------ body factories ---- */

function startBody(overrides) {
    return Object.assign(
        {
            op: "start",
            ticket: TICKET,
            owner: OWNER,
            epoch: EPOCH,
            mapRevision: 7,
            x: 1.5,
            y: -2.25
        },
        overrides || {}
    );
}

function navigationBody(overrides) {
    return Object.assign(
        {
            state: "ready",
            ticket: TICKET,
            mapRevision: 7,
            pose: { x: 1, y: 2, yaw: 0.5 }
        },
        overrides || {}
    );
}

function telemetry(overrides) {
    return Object.assign(
        {
            epoch: "epoch-7",
            revision: 12,
            mode: "mapping",
            state: "ready",
            messages: [{ topic: "/scan", msg: { angle_min: -3.14, ranges: [1.5] } }]
        },
        overrides || {}
    );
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

test("the navigation proxy shares the opt-in preview origin and is off by default", function () {
    assert.equal(makeConfig().workspacePreviewOrigin, "");

    const enabled = makeConfig({ WORKSPACE_PREVIEW_ORIGIN: "http://127.0.0.1:1881" });

    assert.equal(enabled.workspacePreviewOrigin, "http://127.0.0.1:1881");
    assert.equal(workspacePreview.NAVIGATION_PATH, "/navigation");
    assert.equal(workspacePreview.NAVIGATION_TIMEOUT_MS, 1000);
});

test("an authenticated POST answers 503 while the preview is disabled", async function (t) {
    const ctx = await startApp(t);
    const session = seedSession(ctx.app.db);
    const result = await request(ctx.base, NAVIGATION_PATH, {
        headers: sessionHeaders(session.token),
        body: startBody()
    });

    assert.equal(ctx.config.workspacePreviewOrigin, "");
    assertUnavailable(result);
});

test("navigation fails closed on a node that also configures the manual adapter", async function (t) {
    const workspace = await startWorkspace(t, function () {
        return { json: { state: "accepted" } };
    }, { MANUAL_CONTROL_SOCKET: "/tmp/lidar-navigation-guard.sock" });

    assert.equal(workspace.ctx.config.manualControlSocket, "/tmp/lidar-navigation-guard.sock");

    const result = await request(workspace.ctx.base, NAVIGATION_PATH, {
        headers: workspace.headers,
        body: startBody()
    });

    assertFixedError(result, NAVIGATION_DISABLED);
    assert.equal(workspace.fixture.requests.length, 0, "the preview service was never contacted");
});

test("shared workspace permits confirmed motion but not a bench start", async function (t) {
    const workspace = await startWorkspace(t, () => ({ json: { state: "accepted" } }),
        { MANUAL_CONTROL_SOCKET: "/tmp/lidar-navigation-guard.sock", WORKSPACE_SHARED_DRIVE: "1" });
    const post = body => request(workspace.ctx.base, NAVIGATION_PATH, { headers: workspace.headers, body });
    assertFixedError(await post(startBody()), NAVIGATION_DISABLED);
    assert.equal((await post(startBody({ drive: true }))).status, 200);
    assert.equal(workspace.fixture.requests.length, 1);
});

/* ---------------------------------------------------- session gate -- */

test("navigation requires a session before the robot is contacted", async function (t) {
    let calls = 0;
    const workspace = await startWorkspace(t, function () {
        calls += 1;
        return { json: { state: "accepted" } };
    });

    const anonymous = await request(workspace.ctx.base, NAVIGATION_PATH, {
        body: startBody()
    });

    assert.equal(anonymous.status, 401);
    assert.equal(anonymous.json.error.code, "authentication_required");
    assert.equal(anonymous.json.error.message, "Sign in to use the sensor workspace.");

    const stale = await request(workspace.ctx.base, NAVIGATION_PATH, {
        headers: sessionHeaders("ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"),
        body: startBody()
    });

    assert.equal(stale.status, 401);
    assert.equal(stale.json.error.code, "authentication_required");
    assert.equal(calls, 0, "the preview service was never contacted");
});

/* --------------------------------------------------- CSRF / body ----- */

test("applies the JSON, Origin and body-bound guards to navigation", async function (t) {
    const workspace = await startWorkspace(t, function () {
        return { json: { state: "accepted" } };
    });
    const base = workspace.ctx.base;

    const crossOrigin = await request(base, NAVIGATION_PATH, {
        headers: Object.assign({ Origin: "http://evil.example" }, workspace.headers),
        body: startBody()
    });

    assert.equal(crossOrigin.status, 403);
    assert.equal(crossOrigin.json.error.code, "forbidden_origin");

    const crossSite = await request(base, NAVIGATION_PATH, {
        headers: Object.assign({ "Sec-Fetch-Site": "cross-site" }, workspace.headers),
        body: startBody()
    });

    assert.equal(crossSite.status, 403);
    assert.equal(crossSite.json.error.code, "forbidden_origin");

    const wrongType = await request(base, NAVIGATION_PATH, {
        headers: Object.assign({ "Content-Type": "text/plain" }, workspace.headers),
        body: JSON.stringify(startBody())
    });

    assert.equal(wrongType.status, 415);
    assert.equal(wrongType.json.error.code, "unsupported_media_type");

    const badJson = await request(base, NAVIGATION_PATH, {
        headers: workspace.headers,
        body: "{\"op\":\"stop\",\"ticket\":"
    });

    assert.equal(badJson.status, 400);
    assert.equal(badJson.json.error.code, "invalid_json");

    const arrayBody = await request(base, NAVIGATION_PATH, {
        headers: workspace.headers,
        body: "[]"
    });

    assert.equal(arrayBody.status, 400);
    assert.equal(arrayBody.json.error.code, "bad_request");

    const tooLarge = await request(base, NAVIGATION_PATH, {
        headers: workspace.headers,
        body: JSON.stringify(startBody({ x: "x".repeat(64 * 1024) }))
    });

    assert.equal(tooLarge.status, 413);
    assert.equal(tooLarge.json.error.code, "payload_too_large");
    assert.equal(workspace.fixture.requests.length, 0, "the preview service was never contacted");
});

test("only POST is exposed on the navigation route", async function (t) {
    const workspace = await startWorkspace(t, function () {
        return { json: { state: "accepted" } };
    });

    for (const method of ["GET", "PUT", "DELETE"]) {
        const result = await request(workspace.ctx.base, NAVIGATION_PATH, {
            method: method,
            headers: workspace.headers,
            noOrigin: true
        });

        assert.equal(result.status, 405, method);
        assert.equal(result.json.error.code, "method_not_allowed", method);
        assert.match(String(result.headers.get("allow")), /POST/, method);
    }

    assert.equal(workspace.fixture.requests.length, 0);
});

/* ----------------------------------------------------------- query -- */

test("navigation rejects any query string, including a bare question mark", async function (t) {
    const workspace = await startWorkspace(t, function () {
        return { json: { state: "accepted" } };
    });
    const base = workspace.ctx.base;

    for (const query of ["?op=stop", "?ticket=" + TICKET, "?x=1", "?unknown"]) {
        const result = await request(base, NAVIGATION_PATH + query, {
            headers: workspace.headers,
            body: startBody()
        });

        assert.equal(result.status, 400, query);
        assert.equal(result.json.error.code, "bad_request", query);
    }

    const port = workspace.ctx.server.address().port;
    const token = workspace.headers.Cookie.split("=")[1];
    const raw = await rawRequest(
        port,
        "POST " + NAVIGATION_PATH + "? HTTP/1.1\r\n" +
        "Host: 127.0.0.1:" + port + "\r\n" +
        "Cookie: lidar_session=" + token + "\r\n" +
        "Content-Type: application/json\r\n" +
        "Content-Length: " + Buffer.byteLength(JSON.stringify({ op: "stop", ticket: TICKET })) + "\r\n" +
        "Connection: close\r\n\r\n" +
        JSON.stringify({ op: "stop", ticket: TICKET })
    );

    assert.match(raw, /^HTTP\/1\.1 400 /);
    assert.equal(workspace.fixture.requests.length, 0, "the preview service was never contacted");
});

/* ----------------------------------------------------- operations ---- */

test("forwards exactly the three documented operations", async function (t) {
    const workspace = await startWorkspace(t, function () {
        return { json: { state: "accepted", ticket: TICKET, internal_debug: "do not leak" } };
    });
    const base = workspace.ctx.base;
    const cases = [
        [startBody(), startBody()],
        [{ op: "keepalive", ticket: TICKET, owner: OWNER }, { op: "keepalive", ticket: TICKET, owner: OWNER }],
        [{ op: "stop", ticket: OTHER_TICKET }, { op: "stop", ticket: OTHER_TICKET }]
    ];

    for (const entry of cases) {
        const result = await request(base, NAVIGATION_PATH, {
            headers: workspace.headers,
            body: entry[0]
        });

        assert.equal(result.status, 200, JSON.stringify(entry[0]));
        assert.deepEqual(result.json, { state: "accepted" });
        assert.equal(result.text.includes("do not leak"), false);
    }

    assert.equal(workspace.fixture.requests.length, 3);

    for (const upstream of workspace.fixture.requests) {
        assert.equal(upstream.method, "POST");
        assert.equal(upstream.pathname, "/navigation");
        assert.equal(upstream.query, "");
        assert.equal(upstream.headers["content-type"], "application/json");
        assert.equal(upstream.headers.accept, "application/json");
        assert.equal(upstream.headers.cookie, undefined);
        assert.equal(upstream.headers.authorization, undefined);
    }

    assert.deepEqual(workspace.fixture.requests.map(function (entry) {
        return entry.body;
    }), [startBody(), { op: "keepalive", ticket: TICKET, owner: OWNER }, { op: "stop", ticket: OTHER_TICKET }]);
});

test("never forwards a field that is not part of the documented shape", async function (t) {
    const workspace = await startWorkspace(t, function () {
        return { json: { state: "accepted" } };
    });
    const result = await request(workspace.ctx.base, NAVIGATION_PATH, {
        headers: Object.assign({ "X-Client": "ignored" }, workspace.headers),
        body: Object.assign(startBody(), { velocity: 1, yaw: 0.1 })
    });

    assert.equal(result.status, 400);
    assert.equal(result.json.error.code, "bad_request");
    assert.equal(workspace.fixture.requests.length, 0, "the preview service was never contacted");
});

test("rejects every malformed navigation body before contacting the robot", async function (t) {
    const workspace = await startWorkspace(t, function () {
        return { json: { state: "accepted" } };
    });
    const base = workspace.ctx.base;
    const bad = [
        ["empty object", {}],
        ["unknown operation", { op: "cancel", ticket: TICKET }],
        ["missing op", { ticket: TICKET }],
        ["non-string op", { op: 1, ticket: TICKET }],
        ["stop with owner", { op: "stop", ticket: TICKET, owner: OWNER }],
        ["stop without ticket", { op: "stop" }],
        ["keepalive without owner", { op: "keepalive", ticket: TICKET }],
        ["keepalive with epoch", { op: "keepalive", ticket: TICKET, owner: OWNER, epoch: EPOCH }],
        ["keepalive with a goal", { op: "keepalive", ticket: TICKET, owner: OWNER, x: 1, y: 2 }],
        ["start without owner", startBody({ owner: undefined })],
        ["start without epoch", startBody({ epoch: undefined })],
        ["uppercase ticket", startBody({ ticket: TICKET.toUpperCase() })],
        ["short ticket", startBody({ ticket: TICKET.slice(1) })],
        ["long ticket", startBody({ ticket: TICKET + "0" })],
        ["non-hex ticket", startBody({ ticket: "g".repeat(32) })],
        ["numeric ticket", startBody({ ticket: Number.parseInt(TICKET.slice(0, 8), 16) })],
        ["padded ticket", startBody({ ticket: " " + TICKET.slice(1) })],
        ["uppercase owner", startBody({ owner: OWNER.toUpperCase() })],
        ["short owner", startBody({ owner: OWNER.slice(1) })],
        ["missing owner", { op: "start", ticket: TICKET, epoch: EPOCH, mapRevision: 7, x: 1, y: 2 }],
        ["uppercase epoch", startBody({ epoch: EPOCH.toUpperCase() })],
        ["16-byte epoch with prefix", startBody({ epoch: "0x" + EPOCH.slice(2) })],
        ["short epoch", startBody({ epoch: EPOCH.slice(1) })],
        ["long epoch", startBody({ epoch: EPOCH + "00" })],
        ["non-hex epoch", startBody({ epoch: "z".repeat(16) })],
        ["missing epoch", { op: "start", ticket: TICKET, owner: OWNER, mapRevision: 7, x: 1, y: 2 }],
        ["mapRevision 0", startBody({ mapRevision: 0 })],
        ["negative mapRevision", startBody({ mapRevision: -1 })],
        ["fractional mapRevision", startBody({ mapRevision: 1.5 })],
        ["mapRevision above the bound", startBody({ mapRevision: MAX_REVISION + 1 })],
        ["mapRevision as string", startBody({ mapRevision: "7" })],
        ["missing mapRevision", { op: "start", ticket: TICKET, owner: OWNER, epoch: EPOCH, x: 1, y: 2 }],
        ["missing x", { op: "start", ticket: TICKET, owner: OWNER, epoch: EPOCH, mapRevision: 7, y: 2 }],
        ["missing y", { op: "start", ticket: TICKET, owner: OWNER, epoch: EPOCH, mapRevision: 7, x: 1 }],
        ["string coordinate", startBody({ x: "1.5" })],
        ["null coordinate", startBody({ y: null })],
        ["boolean coordinate", startBody({ x: true })],
        ["coordinate above the bound", startBody({ x: workspacePreview.COORDINATE_LIMIT + 1 })],
        ["coordinate below the bound", startBody({ y: -workspacePreview.COORDINATE_LIMIT - 1 })]
    ];

    for (const entry of bad) {
        const result = await request(base, NAVIGATION_PATH, {
            headers: workspace.headers,
            body: JSON.parse(JSON.stringify(entry[1]))
        });

        assert.equal(result.status, 400, entry[0]);
        assert.equal(result.json.error.code, "bad_request", entry[0]);
    }

    assert.equal(workspace.fixture.requests.length, 0, "the preview service was never contacted");
});

test("accepts the documented boundaries", async function (t) {
    const workspace = await startWorkspace(t, function () {
        return { json: { state: "ready" } };
    });
    const base = workspace.ctx.base;
    const limit = workspacePreview.COORDINATE_LIMIT;
    const cases = [
        startBody({ mapRevision: 1, x: 0, y: 0 }),
        startBody({ mapRevision: MAX_REVISION }),
        startBody({ x: limit, y: -limit }),
        startBody({ x: -0.001, y: 0.001 })
    ];

    for (const body of cases) {
        const result = await request(base, NAVIGATION_PATH, {
            headers: workspace.headers,
            body: body
        });

        assert.equal(result.status, 200, JSON.stringify(body));
        assert.deepEqual(result.json, { state: "ready" });
    }

    assert.equal(workspace.fixture.requests.length, cases.length);
});

/* ------------------------------------------------------- replies ----- */

test("normalizes the reply to the current state only", async function (t) {
    const states = workspacePreview.NAVIGATION_STATES;
    const workspace = await startWorkspace(t, function (entry) {
        return {
            json: {
                state: entry.body.op === "start" ? "submitting" : "stopped",
                ticket: TICKET,
                accepted_at: 12,
                detail: "internal"
            }
        };
    });

    for (const state of states) {
        const result = await request(workspace.ctx.base, NAVIGATION_PATH, {
            headers: workspace.headers,
            body: state === "stopped" ? { op: "stop", ticket: TICKET } : startBody()
        });

        assert.equal(result.status, 200, state);
        assert.deepEqual(Object.keys(result.json), ["state"], state);
        assert.equal(result.text.includes("accepted_at"), false, state);
        assert.equal(result.text.includes("internal"), false, state);
    }
});

test("rejects a reply that is not a known navigation state", async function (t) {
    for (const reply of [
        { json: { state: "moving" } },
        { json: { state: 5 } },
        { json: { ticket: TICKET } },
        { json: {} },
        { json: { state: "ready", extra: true }, text: undefined, status: 500 }
    ]) {
        const workspace = await startWorkspace(t, function () {
            return reply;
        });
        const result = await request(workspace.ctx.base, NAVIGATION_PATH, {
            headers: workspace.headers,
            body: { op: "stop", ticket: TICKET }
        });

        assertUnavailable(result);
    }

    const workspace = await startWorkspace(t, function () {
        return { text: "<html>not json</html>" };
    });
    const notJson = await request(workspace.ctx.base, NAVIGATION_PATH, {
        headers: workspace.headers,
        body: { op: "stop", ticket: TICKET }
    });

    assertUnavailable(notJson);
});

test("maps the upstream status contract to fixed errors", async function (t) {
    const reject = await startWorkspace(t, function () {
        return { status: 409, json: { error: "ticket_owned_by_someone_else" } };
    });
    const rejected = await request(reject.ctx.base, NAVIGATION_PATH, {
        headers: reject.headers,
        body: startBody()
    });

    assertFixedError(rejected, NAVIGATION_REJECTED);
    assert.equal(rejected.text.includes("ticket_owned_by_someone_else"), false);

    const invalid = await startWorkspace(t, function () {
        return { status: 422, json: { error: "map_revision_mismatch" } };
    });
    const invalidResult = await request(invalid.ctx.base, NAVIGATION_PATH, {
        headers: invalid.headers,
        body: startBody()
    });

    assertFixedError(invalidResult, NAVIGATION_INVALID);
    assert.equal(invalidResult.text.includes("map_revision_mismatch"), false);

    for (const status of [400, 401, 403, 404, 429, 500, 502, 503]) {
        const failure = await startWorkspace(t, function () {
            return { status: status, json: { error: "boom" } };
        });
        const result = await request(failure.ctx.base, NAVIGATION_PATH, {
            headers: failure.headers,
            body: startBody()
        });

        assertUnavailable(result);
        assert.equal(result.text.includes("boom"), false, String(status));
    }
});

test("abandons a slow navigation request after one second", async function (t) {
    const workspace = await startWorkspace(t, function () {
        return { delayMs: 3000, json: { state: "accepted" } };
    });
    const startedAt = Date.now();
    const result = await request(workspace.ctx.base, NAVIGATION_PATH, {
        headers: workspace.headers,
        body: startBody()
    });
    const elapsedMs = Date.now() - startedAt;

    assertUnavailable(result);
    assert.ok(elapsedMs >= 900, "waited for the deadline: " + elapsedMs + "ms");
    assert.ok(elapsedMs < 2500, "did not wait for the upstream: " + elapsedMs + "ms");
});

/* ---------------------------------------------- telemetry block ----- */

test("telemetry keeps its shape when the robot reports no navigation", async function (t) {
    const workspace = await startWorkspace(t, function () {
        return { json: telemetry() };
    });
    const result = await request(workspace.ctx.base, TELEMETRY_PATH, {
        headers: workspace.headers
    });

    assert.equal(result.status, 200);
    assert.deepEqual(result.json, {
        configured: true,
        epoch: "epoch-7",
        revision: 12,
        mode: "mapping",
        state: "ready",
        messages: [{ topic: "/scan", msg: { angle_min: -3.14, ranges: [1.5] } }]
    });
    assert.equal(Object.hasOwn(result.json, "navigation"), false);
});

test("telemetry normalizes a navigation block with and without a pose", async function (t) {
    const workspace = await startWorkspace(t, function (entry) {
        if (entry.pathname === "/navigation") {
            return { json: { state: "accepted" } };
        }

        return { json: telemetry({ navigation: navigationBody({ internal_debug: "do not leak" }) }) };
    });
    const withPose = await request(workspace.ctx.base, TELEMETRY_PATH, {
        headers: workspace.headers
    });

    assert.equal(withPose.status, 200);
    assert.deepEqual(withPose.json.navigation, {
        state: "ready",
        ticket: TICKET,
        mapRevision: 7,
        pose: { x: 1, y: 2, yaw: 0.5 }
    });
    assert.equal(withPose.text.includes("internal_debug"), false);
    assert.equal(withPose.text.includes("do not leak"), false);

    const nullPose = await startWorkspace(t, function () {
        return {
            json: telemetry({
                navigation: navigationBody({ pose: null, state: "unavailable", mapRevision: 0 })
            })
        };
    });
    const noPose = await request(nullPose.ctx.base, TELEMETRY_PATH, {
        headers: nullPose.headers
    });

    assert.equal(noPose.status, 200);
    assert.deepEqual(noPose.json.navigation, {
        state: "unavailable",
        ticket: TICKET,
        mapRevision: 0,
        pose: null
    });
});

test("telemetry accepts every navigation state and the revision bounds", async function (t) {
    for (const state of workspacePreview.NAVIGATION_STATES) {
        const workspace = await startWorkspace(t, function () {
            return { json: telemetry({ navigation: navigationBody({ state: state, mapRevision: 0 }) }) };
        });
        const result = await request(workspace.ctx.base, TELEMETRY_PATH, {
            headers: workspace.headers
        });

        assert.equal(result.status, 200, state);
        assert.equal(result.json.navigation.state, state, state);
        assert.equal(result.json.navigation.mapRevision, 0, state);
    }

    const maxed = await startWorkspace(t, function () {
        return { json: telemetry({ navigation: navigationBody({ mapRevision: MAX_REVISION }) }) };
    });
    const result = await request(maxed.ctx.base, TELEMETRY_PATH, {
        headers: maxed.headers
    });

    assert.equal(result.status, 200);
    assert.equal(result.json.navigation.mapRevision, MAX_REVISION);
});

test("telemetry rejects a malformed navigation block", async function (t) {
    const bad = [
        ["not an object", "ready"],
        ["array", []],
        ["unknown state", navigationBody({ state: "moving" })],
        ["missing state", { ticket: TICKET, mapRevision: 7, pose: null }],
        ["uppercase ticket", navigationBody({ ticket: TICKET.toUpperCase() })],
        ["short ticket", navigationBody({ ticket: TICKET.slice(1) })],
        ["missing ticket", { state: "ready", mapRevision: 7, pose: null }],
        ["negative mapRevision", navigationBody({ mapRevision: -1 })],
        ["fractional mapRevision", navigationBody({ mapRevision: 2.5 })],
        ["mapRevision above the bound", navigationBody({ mapRevision: MAX_REVISION + 1 })],
        ["string mapRevision", navigationBody({ mapRevision: "7" })],
        ["missing mapRevision", { state: "ready", ticket: TICKET, pose: null }],
        ["missing pose", { state: "ready", ticket: TICKET, mapRevision: 7 }],
        ["undefined pose", navigationBody({ pose: undefined })],
        ["pose without yaw", { state: "ready", ticket: TICKET, mapRevision: 7, pose: { x: 1, y: 2 } }],
        ["pose with an extra axis", { state: "ready", ticket: TICKET, mapRevision: 7, pose: { x: 1, y: 2, yaw: 0, z: 3 } }],
        ["string pose coordinate", navigationBody({ pose: { x: "1", y: 2, yaw: 0 } })],
        ["non-finite yaw", navigationBody({ pose: { x: 1, y: 2, yaw: null } })],
        ["pose out of bounds", navigationBody({ pose: { x: workspacePreview.COORDINATE_LIMIT + 1, y: 0, yaw: 0 } })]
    ];

    for (const entry of bad) {
        const workspace = await startWorkspace(t, function () {
            return { json: telemetry({ navigation: entry[1] }) };
        });
        const result = await request(workspace.ctx.base, TELEMETRY_PATH, {
            headers: workspace.headers
        });

        assertUnavailable(result);
    }
});
