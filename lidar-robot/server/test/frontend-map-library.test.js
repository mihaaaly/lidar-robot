"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../../web/public/src/map-library.js"), "utf8");
const demo = { id: "MAP-001", name: "Robotics lab", preview: {} };

function makeLibrary(hasBackend, api) {
    const window = { MAP_LIBRARY: { maps: [demo] }, Session: { hasBackend: () => hasBackend, api } };
    vm.runInNewContext(source, { window });
    return window.MapLibrary;
}

test("the static library uses the bundled maps without an API call", async function () {
    let calls = 0;
    const library = makeLibrary(false, () => { calls += 1; });
    assert.equal(library.usesServer(), false);
    assert.deepEqual(await library.load(), [demo]);
    assert.equal(calls, 0);
});

test("the server library uses same-origin catalog GET and adapts only real metadata", async function () {
    let calls = 0;
    const library = makeLibrary(true, async function (url, body, options) {
        calls += 1;
        assert.equal(url, "/api/maps");
        assert.equal(body, undefined);
        assert.equal(options.method, "GET");
        return { ok: true, status: 200, data: { maps: [{
            id: "catalog-1", map_name: "Fixture lab", map_file: "lab.yaml",
            home_pose: { x: 1.25, y: -0.5, theta: 0 }
        }] } };
    });

    assert.equal(library.usesServer(), true);
    const maps = await library.load();
    assert.deepEqual(JSON.parse(JSON.stringify(maps)), [{
        id: "catalog-1", name: "Fixture lab", file: { name: "lab.yaml" },
        baseCoordinates: "1.25 / -0.5 m · θ 0 rad"
    }]);
    assert.equal(calls, 1);
});

test("a newly saved map can have no base pose", async function () {
    const library = makeLibrary(true, async () => ({ ok: true, data: { maps: [{
        id: "catalog-2", map_name: "New scan", map_file: "map-generated.yaml", home_pose: null
    }] } }));
    const [map] = await library.load();
    assert.equal(map.baseCoordinates, null);
});

test("a real empty result does not fall back to demo maps", async function () {
    const library = makeLibrary(true, async () => ({ ok: true, status: 200, data: { maps: [] } }));
    assert.equal((await library.load()).length, 0);
});

test("session expiry is distinct from map service failure", async function () {
    const library = makeLibrary(true, async () => ({ ok: false, status: 401, data: null }));
    await assert.rejects(library.load(), { code: "authentication_required" });
});

test("network, HTTP and invalid catalog responses never fall back to demo maps", async function () {
    const cases = [
        async () => { throw new Error("offline"); },
        async () => ({ ok: false, status: 503 }),
        async () => ({ ok: true, status: 200, data: null }),
        async () => ({ ok: true, status: 200, data: { maps: {} } }),
        async () => ({ ok: true, status: 200, data: { maps: [null] } })
    ];

    for (const api of cases) {
        await assert.rejects(makeLibrary(true, api).load(), { code: "unavailable" });
    }
});
