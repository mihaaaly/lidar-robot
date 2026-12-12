"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { rawRequest, request } = require("./helpers");
const { startSaveFixture } = require("./map-save-fixture");

const savePath = "/api/workspace/save-map";

test("authenticated live mapping save persists a Nav2 pair and confirms it in Maps", { timeout: 20000 }, async t => {
    const { app, robotOrigin, catalog, files, close } = await startSaveFixture();
    t.after(close);
    const post = (url, body, options) => request(app.base, url, { body, jar: app.jar, ...options });
    const telemetry = async () => (await request(app.base, "/api/workspace/telemetry", { jar: app.jar })).json;
    const maps = () => request(app.base, "/api/maps", { jar: app.jar });

    const idle = await telemetry();
    const body = { name: "Műhely / A'", epoch: idle.epoch };
    assert.equal(idle.mapSaveReady, false);
    assert.equal((await post(savePath, body, { jar: undefined })).status, 401);
    assert.equal((await post(savePath, body, { headers: { Origin: "http://other.example" } })).status, 403);
    // Node 22 fetch strips a trailing bare '?' before sending the request.
    const { host, port } = new URL(app.base);
    const payload = JSON.stringify(body);
    const raw = await rawRequest(Number(port), [
        `POST ${savePath}? HTTP/1.1`, `Host: ${host}`, `Origin: ${app.base}`,
        `Cookie: ${app.jar.header()}`, "Content-Type: application/json",
        `Content-Length: ${Buffer.byteLength(payload)}`, "Connection: close", "", payload
    ].join("\r\n"));
    assert.match(raw, /^HTTP\/1\.1 400 /);
    assert.equal((await post(savePath, { ...body, file: "/tmp/manual.yaml" })).status, 400);
    assert.equal((await post(savePath, { ...body, name: "a\u0000b" })).status, 400);
    assert.equal((await post(savePath, body)).status, 422);
    assert.equal((await request(robotOrigin, "/save-map", { body })).status, 403);
    assert.equal((await post("/api/workspace/mode", { mode: "mapping" })).status, 200);
    assert.equal((await post(savePath, body)).status, 422); // different epoch
    const mapping = await telemetry();
    assert.equal(mapping.mapSaveReady, true);
    body.epoch = mapping.epoch;

    catalog.setBehavior("non200");
    assert.equal((await post(savePath, body)).status, 503);
    assert.deepEqual(await fs.readdir(files), []);
    catalog.setBehavior("ok");
    const result = await post(savePath, body);
    assert.equal(result.status, 200, result.text);
    const saved = result.json.map;
    assert.equal(saved.map_name, body.name);
    assert.equal(saved.home_pose, null);
    assert.match(saved.map_file, /^map-[a-z0-9_]+\.yaml$/);
    const row = catalog.rows().find(row => row.map_name === body.name);
    assert.equal(row.is_active, 0);
    assert.equal(path.dirname(path.dirname(row.map_file)), files);
    assert.match(await fs.readFile(row.map_file, "utf8"), /origin: \[-0.2, 0.5, 0.0\]/);
    assert.deepEqual(await fs.readFile(row.map_file.replace(/\.yaml$/, ".pgm")),
        Buffer.concat([Buffer.from("P5\n3 2\n255\n"), Buffer.from([0, 254, 205, 205, 254, 0])]));
    assert.deepEqual((await maps()).json.maps.find(map => map.id === saved.id), saved);
    assert.equal((await telemetry()).mode, "mapping");
    assert.equal((await post(savePath, body)).status, 409);
    assert.equal((await fs.readdir(files)).length, 1);

    // A configured but unrelated catalog cannot confirm the save.
    catalog.setBehavior("empty");
    assert.equal((await post(savePath, { ...body, name: "Unconfirmed" })).status, 503);
    catalog.setBehavior("ok");
    await post("/api/workspace/mode", { mode: "planning" });
    const planning = await telemetry();
    assert.equal(planning.mapSaveReady, false);
    assert.equal((await post(savePath, { name: "Not a scan", epoch: planning.epoch })).status, 422);
});
