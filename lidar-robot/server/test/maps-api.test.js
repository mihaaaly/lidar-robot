"use strict";

/* ------------------------------------------------------------------
   Integration tests for GET /api/maps: session gate, allow-listed
   normalization of the upstream catalog and every failure mode of the
   upstream fetch (deadline, size limit, redirect, malformed payload).

   The upstream is the local fixture in ./map-upstream-fixture.js, which
   serves raw SQLite rows with internal columns and absolute map paths.
   ------------------------------------------------------------------ */

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const sessions = require("../lib/sessions");
const users = require("../lib/users");
const { makeConfig, request, setup } = require("./helpers");
const {
    DEFAULT_ROWS,
    FIXTURE_HOST,
    FIXTURE_PORT,
    MAPS_PATH,
    REDIRECT_TARGET_PATH,
    RESPONSE_LIMIT_BYTES,
    makeLargeCatalog,
    parseArgs,
    startFixture
} = require("./map-upstream-fixture");

const SESSION_MS = 60 * 60 * 1000;
const REMEMBER_MS = 7 * 24 * 60 * 60 * 1000;
const DEADLINE_LOWER_MS = 1900;
const DEADLINE_UPPER_MS = 5000;
const MAP_KEYS = ["id", "map_name", "map_file", "home_pose"];

let seededUsers = 0;

function catalogId(name) {
    return "catalog-" + crypto.createHash("sha256").update(name).digest("hex");
}

/* Seeds a user and an unexpired session row directly, so the tests do
   not pay for a scrypt registration pass. */
function seedSession(db, options) {
    const opts = options || {};

    seededUsers += 1;

    const user = users.createUser(db, {
        email: "maps.user" + seededUsers + "@example.test",
        name: "Maps User " + seededUsers,
        passwordHash: "scrypt$1024$8$1$" + "0".repeat(32) + "$" + "0".repeat(32)
    });

    const session = sessions.createSession(db, {
        userId: user.id,
        now: opts.now === undefined ? Date.now() : opts.now,
        sessionMs: opts.sessionMs === undefined ? SESSION_MS : opts.sessionMs,
        rememberMs: REMEMBER_MS
    });

    return session;
}

function sessionHeaders(token) {
    return { Cookie: "lidar_session=" + token };
}

async function startUpstream(t, options) {
    const fixture = await startFixture(options);

    t.after(function () {
        return fixture.close();
    });

    return fixture;
}

async function startApp(t, env) {
    const ctx = await setup(env);

    t.after(function () {
        return ctx.stop();
    });

    return ctx;
}

async function startWithUpstream(t, fixture, env) {
    return startApp(t, Object.assign({ MAPS_UPSTREAM_ORIGIN: fixture.origin }, env || {}));
}

async function getMaps(ctx, options) {
    const opts = options || {};

    return request(ctx.base, opts.pathname || MAPS_PATH, {
        headers: opts.headers
    });
}

/* Builds a fixture with the given behavior plus an app pointed at it,
   and returns an authenticated GET /api/maps result. */
async function callUpstream(t, behavior, options) {
    const opts = options || {};
    const fixture = await startUpstream(t, {
        behavior: behavior,
        rows: opts.rows,
        dbPath: opts.dbPath
    });
    const ctx = await startWithUpstream(t, fixture, opts.env);
    const session = seedSession(ctx.app.db);
    const startedAt = Date.now();
    const result = await getMaps(ctx, {
        headers: sessionHeaders(session.token),
        pathname: opts.pathname
    });

    return { fixture: fixture, result: result, elapsedMs: Date.now() - startedAt };
}

function assertUnavailable(result) {
    assert.equal(result.status, 503);
    assert.equal(result.json.error.code, "unavailable");
    assert.equal(result.json.error.message, "Service unavailable.");
    assert.equal(result.json.maps, undefined);
    assert.equal(result.text.includes("Invalid map response"), false);
    assert.equal(result.text.includes("Map response too large"), false);
    assert.equal(result.text.includes("Expected map rows"), false);
}

/* -------------------------------------------------- session gate ---- */

test("an unauthenticated request is rejected before the upstream is contacted", async function (t) {
    const fixture = await startUpstream(t);
    const ctx = await startWithUpstream(t, fixture);
    const result = await getMaps(ctx);

    assert.equal(result.status, 401);
    assert.equal(result.json.error.code, "authentication_required");
    assert.equal(result.json.error.message, "Sign in to access the map catalog.");
    assert.equal(result.json.error.requestId, result.headers.get("x-request-id"));
    assert.equal(result.json.maps, undefined);
    assert.equal(fixture.requests.length, 0);
});

test("an unknown session token is rejected without contacting the upstream", async function (t) {
    const fixture = await startUpstream(t);
    const ctx = await startWithUpstream(t, fixture);
    const result = await getMaps(ctx, {
        headers: sessionHeaders("not-a-real-session-token")
    });

    assert.equal(result.status, 401);
    assert.equal(result.json.error.code, "authentication_required");
    assert.equal(fixture.requests.length, 0);
});

test("an expired session is rejected, deleted and never reaches the upstream", async function (t) {
    const fixture = await startUpstream(t);
    const ctx = await startWithUpstream(t, fixture);
    const expired = seedSession(ctx.app.db, {
        now: Date.now() - 2 * SESSION_MS,
        sessionMs: SESSION_MS
    });

    assert.equal(ctx.app.db.prepare("SELECT COUNT(*) AS n FROM sessions").get().n, 1);

    const result = await getMaps(ctx, { headers: sessionHeaders(expired.token) });

    assert.equal(result.status, 401);
    assert.equal(result.json.error.code, "authentication_required");
    assert.equal(fixture.requests.length, 0);
    assert.equal(ctx.app.db.prepare("SELECT COUNT(*) AS n FROM sessions").get().n, 0);
});

test("only GET is routed on /api/maps", async function (t) {
    const fixture = await startUpstream(t);
    const ctx = await startWithUpstream(t, fixture);
    const session = seedSession(ctx.app.db);

    for (const method of ["POST", "HEAD", "PUT", "DELETE"]) {
        const result = await request(ctx.base, MAPS_PATH, {
            method: method,
            headers: Object.assign({ "Content-Type": "application/json" }, sessionHeaders(session.token)),
            body: method === "POST" || method === "PUT" ? { probe: true } : undefined
        });

        assert.equal(result.status, 405, method);
        assert.equal(result.headers.get("allow"), "GET", method);

        if (method !== "HEAD") {
            assert.equal(result.json.error.code, "method_not_allowed", method);
        }
    }

    assert.equal(fixture.requests.length, 0);
});

/* ------------------------------------------------- normalization ---- */

test("returns the allow-listed normalized catalog", async function (t) {
    const fixture = await startUpstream(t);
    const ctx = await startWithUpstream(t, fixture);
    const session = seedSession(ctx.app.db);
    const result = await getMaps(ctx, { headers: sessionHeaders(session.token) });

    assert.equal(result.status, 200);
    assert.match(result.headers.get("content-type"), /^application\/json; charset=utf-8$/);
    assert.equal(result.headers.get("cache-control"), "no-store");
    assert.equal(result.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(Object.keys(result.json), ["maps"]);
    assert.equal(Array.isArray(result.json.maps), true);
    assert.equal(result.json.maps.length, DEFAULT_ROWS.length);

    const upstreamRows = fixture.rows();

    assert.deepEqual(result.json.maps, DEFAULT_ROWS.map(function (row, index) {
        const file = row.map_file.split(/[\\/]/).pop();

        return {
            id: catalogId(row.map_name),
            map_name: row.map_name,
            map_file: file,
            home_pose: { x: row.home_x, y: row.home_y, theta: row.home_theta }
        };
    }));

    result.json.maps.forEach(function (map, index) {
        assert.deepEqual(Object.keys(map), MAP_KEYS, "map " + index);
        assert.deepEqual(Object.keys(map.home_pose), ["x", "y", "theta"], "map " + index);
        assert.match(map.id, /^catalog-[0-9a-f]{64}$/);
        assert.notEqual(map.id, "catalog-" + upstreamRows[index].id);
        assert.equal(map.map_file.includes("/"), false, "no directory part: " + map.map_file);
        assert.equal(map.map_file.includes("\\"), false, "no directory part: " + map.map_file);
        assert.equal(map.map_file, map.map_file.trim());
    });

    const ids = new Set(result.json.maps.map(function (map) {
        return map.id;
    }));

    assert.equal(ids.size, result.json.maps.length, "ids are unique");
    assert.equal(result.text.includes("var/lib/robot"), false);
    assert.equal(result.text.includes("/opt/robot"), false);
    assert.equal(result.text.includes("C:"), false);
    assert.equal(result.text.includes("is_active"), false);
    assert.equal(result.text.includes("notes"), false);
    assert.equal(result.text.includes("home_x"), false);
    assert.equal(fixture.requests.length, 1);
});

test("normalization is deterministic and basenames every path style", async function (t) {
    const fixture = await startUpstream(t);
    const ctx = await startWithUpstream(t, fixture);
    const session = seedSession(ctx.app.db);
    const headers = sessionHeaders(session.token);
    const first = await getMaps(ctx, { headers: headers });
    const second = await getMaps(ctx, { headers: headers });

    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.deepEqual(first.json, second.json);
    assert.deepEqual(first.json.maps.map(function (map) {
        return [map.map_name, map.map_file];
    }), [
        ["Bay 1 - Loading Dock", "bay-1-loading-dock.yaml"],
        ["Lab 2 / North Wing", "lab-2-north-wing.yaml"],
        ["Warehouse A", "warehouse-a.yaml"]
    ]);
    // The id follows the exact name, not the trimmed or normalized one.
    assert.equal(first.json.maps[0].id, catalogId("Bay 1 - Loading Dock"));
    assert.notEqual(first.json.maps[0].id, catalogId("bay 1 - loading dock"));
    assert.equal(fixture.requests.length, 2);
});

test("does not forward incoming headers, cookies or the query string", async function (t) {
    const fixture = await startUpstream(t);
    const ctx = await startWithUpstream(t, fixture);
    const session = seedSession(ctx.app.db);
    const result = await getMaps(ctx, {
        headers: Object.assign({
            "X-Trace-Id": "trace-123",
            Authorization: "Bearer should-not-leak",
            "X-Forwarded-For": "203.0.113.7"
        }, sessionHeaders(session.token)),
        pathname: MAPS_PATH + "?include=secrets&limit=500"
    });

    assert.equal(result.status, 200);
    assert.equal(fixture.requests.length, 1);

    const upstreamRequest = fixture.requests[0];

    assert.equal(upstreamRequest.method, "GET");
    assert.equal(upstreamRequest.pathname, MAPS_PATH);
    assert.equal(upstreamRequest.search, "");
    assert.equal(upstreamRequest.url, MAPS_PATH);
    assert.equal(upstreamRequest.headers.accept, "application/json");
    assert.equal(upstreamRequest.headers.cookie, undefined);
    assert.equal(upstreamRequest.headers["x-trace-id"], undefined);
    assert.equal(upstreamRequest.headers.authorization, undefined);
    assert.equal(upstreamRequest.headers["x-forwarded-for"], undefined);
});

test("returns an empty catalog when the upstream has no maps", async function (t) {
    const call = await callUpstream(t, "empty");

    assert.equal(call.result.status, 200);
    assert.deepEqual(call.result.json, { maps: [] });
    assert.equal(call.fixture.requests.length, 1);
});

/* ------------------------------------------------ failure modes ----- */

test("answers 503 when the map upstream is not configured", async function (t) {
    const ctx = await startApp(t);
    const session = seedSession(ctx.app.db);
    const result = await getMaps(ctx, { headers: sessionHeaders(session.token) });

    assert.equal(ctx.config.mapsUpstreamOrigin, "");
    assertUnavailable(result);
});

test("answers 503 when the upstream is unreachable", async function (t) {
    const closed = await startUpstream(t);
    const origin = closed.origin;

    await closed.close();

    const ctx = await startApp(t, { MAPS_UPSTREAM_ORIGIN: origin });
    const session = seedSession(ctx.app.db);
    const startedAt = Date.now();
    const result = await getMaps(ctx, { headers: sessionHeaders(session.token) });

    assertUnavailable(result);
    assert.ok(Date.now() - startedAt < DEADLINE_LOWER_MS, "refused immediately");
});

test("answers 503 for a non-200 upstream response", async function (t) {
    const serverError = await callUpstream(t, "non200");

    assertUnavailable(serverError.result);
    assert.equal(serverError.fixture.requests.length, 1);

    const emptyBody = await callUpstream(t, "noContent");

    assertUnavailable(emptyBody.result);
});

test("answers 503 for a malformed upstream payload", async function (t) {
    const notJson = await callUpstream(t, "malformed");

    assertUnavailable(notJson.result);

    const wrongShape = await callUpstream(t, "objectPayload");

    assertUnavailable(wrongShape.result);
    assert.equal(wrongShape.result.text.includes("Expected map rows"), false);
});

test("answers 503 for invalid or duplicate upstream map rows", async function (t) {
    const behaviors = ["nullRow", "missingName", "nameNotString", "missingFile", "badPose", "duplicate"];

    for (const behavior of behaviors) {
        const call = await callUpstream(t, behavior);

        assertUnavailable(call.result);
        assert.equal(call.fixture.requests.length, 1, behavior);
    }
});

test("does not follow upstream redirects", async function (t) {
    const fixture = await startUpstream(t, { behavior: "redirect" });
    const ctx = await startWithUpstream(t, fixture);
    const session = seedSession(ctx.app.db);
    const result = await getMaps(ctx, { headers: sessionHeaders(session.token) });

    assertUnavailable(result);
    assert.equal(fixture.hits(MAPS_PATH), 1);
    assert.equal(fixture.hits(REDIRECT_TARGET_PATH), 0, "the redirect target was never fetched");

    // Sanity check: following the redirect would have produced a 200.
    const target = await fetch(fixture.origin + REDIRECT_TARGET_PATH);

    assert.equal(target.status, 200);
    assert.equal((await target.json()).length, DEFAULT_ROWS.length);
});

/* ------------------------------------------------- deadline/size ---- */

test("aborts the upstream fetch after 2 s when headers never arrive", async function (t) {
    const call = await callUpstream(t, "stall");

    assertUnavailable(call.result);
    assert.ok(call.elapsedMs >= DEADLINE_LOWER_MS, "waited for the deadline: " + call.elapsedMs + "ms");
    assert.ok(call.elapsedMs < DEADLINE_UPPER_MS, "did not hang: " + call.elapsedMs + "ms");
    assert.equal(call.fixture.requests.length, 1);
});

test("aborts after 2 s even when the body stalls mid-stream", async function (t) {
    const call = await callUpstream(t, "stallBody");

    assertUnavailable(call.result);
    assert.ok(call.elapsedMs >= DEADLINE_LOWER_MS, "total deadline covers the body: " + call.elapsedMs + "ms");
    assert.ok(call.elapsedMs < DEADLINE_UPPER_MS, "did not hang: " + call.elapsedMs + "ms");
});

test("serves a slow but complete upstream response within the deadline", async function (t) {
    const call = await callUpstream(t, "slow");

    assert.equal(call.result.status, 200);
    assert.equal(call.result.json.maps.length, DEFAULT_ROWS.length);
    assert.ok(call.elapsedMs >= 250, "the fixture really was slow: " + call.elapsedMs + "ms");
    assert.ok(call.elapsedMs < DEADLINE_LOWER_MS, "well inside the deadline: " + call.elapsedMs + "ms");
});

test("refuses an upstream response that declares more than 256 KiB", async function (t) {
    const call = await callUpstream(t, "declaredTooLarge");

    assertUnavailable(call.result);
    assert.ok(call.elapsedMs < DEADLINE_LOWER_MS, "rejected on the header, not on the deadline");
});

test("refuses a chunked upstream response over 256 KiB", async function (t) {
    const call = await callUpstream(t, "chunkedTooLarge");

    assertUnavailable(call.result);
    assert.ok(call.elapsedMs < DEADLINE_LOWER_MS, "rejected while streaming, not on the deadline");
});

test("accepts a chunked catalog just under the 256 KiB limit", async function (t) {
    const large = makeLargeCatalog();

    assert.ok(large.bytes <= RESPONSE_LIMIT_BYTES, "fixture payload fits the limit: " + large.bytes);

    const call = await callUpstream(t, "chunkedWithinLimit");

    assert.equal(call.result.status, 200);
    assert.equal(call.result.json.maps.length, large.rows.length);
    assert.deepEqual(call.result.json.maps[0], {
        id: catalogId(large.rows[0].map_name),
        map_name: large.rows[0].map_name,
        map_file: large.rows[0].map_file.split("/").pop(),
        home_pose: { x: large.rows[0].home_x, y: large.rows[0].home_y, theta: large.rows[0].home_theta }
    });
    assert.equal(new Set(call.result.json.maps.map(function (map) {
        return map.id;
    })).size, large.rows.length);
    assert.equal(call.result.text.includes("/var/lib/robot"), false);
});

/* --------------------------------------------------- config gate ---- */

function expectUpstreamConfigError(value) {
    try {
        makeConfig({ MAPS_UPSTREAM_ORIGIN: value });
    } catch (error) {
        assert.equal(error.name, "ConfigError", JSON.stringify(value));
        assert.match(
            error.messages.join("\n"),
            /MAPS_UPSTREAM_ORIGIN must be an HTTP\(S\) origin at 127\.0\.0\.1 or \[::1\]/,
            JSON.stringify(value)
        );
        return;
    }

    assert.fail("Expected MAPS_UPSTREAM_ORIGIN=" + JSON.stringify(value) + " to be rejected");
}

test("accepts loopback HTTP(S) map upstream origins", async function () {
    const cases = [
        ["http://127.0.0.1:1880", "http://127.0.0.1:1880"],
        ["http://127.0.0.1:1880/", "http://127.0.0.1:1880"],
        ["https://127.0.0.1:8443", "https://127.0.0.1:8443"],
        ["https://127.0.0.1", "https://127.0.0.1"],
        ["http://[::1]:1880", "http://[::1]:1880"],
        ["http://[::1]", "http://[::1]"]
    ];

    for (const entry of cases) {
        const config = makeConfig({ MAPS_UPSTREAM_ORIGIN: entry[0] });

        assert.equal(config.mapsUpstreamOrigin, entry[1], entry[0]);
    }
});

test("rejects non-loopback, credentialed or pathed map upstream origins", async function () {
    const cases = [
        "http://localhost:1880",
        "http://0.0.0.0:1880",
        "http://192.168.1.22:1880",
        "http://10.0.0.5:1880",
        "http://127.0.0.1.evil.example:1880",
        "http://[::2]:1880",
        "ftp://127.0.0.1:1880",
        "ws://127.0.0.1:1880",
        "127.0.0.1:1880",
        "http://127.0.0.1:1880/api/maps",
        "http://127.0.0.1:1880?include=all",
        "http://127.0.0.1:1880#fragment",
        "http://user:secret@127.0.0.1:1880",
        "http://127.0.0.1:99999"
    ];

    cases.forEach(expectUpstreamConfigError);
});

test("the map upstream is disabled by default", async function () {
    assert.equal(makeConfig().mapsUpstreamOrigin, "");
    assert.equal(makeConfig({ MAPS_UPSTREAM_ORIGIN: "" }).mapsUpstreamOrigin, "");
});

/* ------------------------------------------------------- fixture ---- */

test("the fixture CLI defaults to 127.0.0.1:1880 and parses overrides", async function () {
    const defaults = parseArgs([]);

    assert.equal(FIXTURE_HOST, "127.0.0.1");
    assert.equal(FIXTURE_PORT, 1880);
    assert.equal(defaults.host, "127.0.0.1");
    assert.equal(defaults.port, 1880);
    assert.equal(defaults.behavior, "ok");
    assert.equal(defaults.dbPath, null);

    const overrides = parseArgs(["--port", "1899", "--behavior=empty", "--rows", "2", "--db", "/tmp/maps.db"]);

    assert.equal(overrides.port, 1899);
    assert.equal(overrides.behavior, "empty");
    assert.equal(overrides.rows, 2);
    assert.equal(overrides.dbPath, "/tmp/maps.db");

    assert.throws(function () {
        parseArgs(["--port", "not-a-port"]);
    }, /--port must be an integer/);
    assert.throws(function () {
        parseArgs(["--bogus"]);
    }, /Unknown argument/);
});

test("the fixture serves raw SQLite rows and rejects unknown behaviors", async function (t) {
    const fixture = await startUpstream(t);
    const direct = await fetch(fixture.origin + MAPS_PATH);
    const rows = await direct.json();

    assert.equal(direct.status, 200);
    assert.equal(rows.length, DEFAULT_ROWS.length);
    assert.deepEqual(Object.keys(rows[0]), [
        "id", "map_name", "map_file", "home_x", "home_y", "home_theta", "is_active", "notes"
    ]);
    assert.ok(rows[0].map_file.startsWith("/var/lib/robot/maps/"));
    assert.equal(fixture.rows().length, DEFAULT_ROWS.length);

    await assert.rejects(function () {
        return startFixture({ behavior: "no-such-behavior", port: 0 });
    }, /Unknown fixture behavior/);
});
