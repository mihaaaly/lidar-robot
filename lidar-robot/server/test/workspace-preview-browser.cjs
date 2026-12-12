"use strict";

// Optional Chromium smoke test; supply an existing playwright-core installation.
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { registerBody, setup } = require("./helpers");

const orientation = { x: 0, y: 0, z: 0, w: 1 };
const position = { x: 0, y: 0, z: 0 };
const pose = { position, orientation };
const header = { frame_id: "map" };
const identity = { translation: position, rotation: orientation };
const tf = (parent, child) => ({ header: { frame_id: parent }, child_frame_id: child, transform: identity });

function mockRobot() {
    let mode = "idle";
    let revision = 0;
    let epoch = 0;
    let starting = 0;
    let offline = false;
    let planningWidth = 20;
    let publishMap = false;
    /* A live SLAM publisher republishes the same grid at ~1 Hz; only the
       header stamp changes. `alwaysPublish` models exactly that. */
    let alwaysPublish = false;
    let stamp = 0;
    let occupied = [];
    /* The robot may refuse a catalog map it cannot load (unknown_map). */
    let refuseMapIds = false;
    const plans = [];
    const modes = [];
    const grid = (width) => {
        const data = Array(width * 20).fill(0);
        for (const index of occupied) { data[index] = 100; }
        return { header: { frame_id: "map", stamp: { sec: stamp++, nanosec: 0 } },
            info: { width, height: 20, resolution: 0.2, origin: { position: { x: -2, y: -2, z: 0 }, orientation } },
            data };
    };
    const server = http.createServer(async (req, res) => {
        const url = new URL(req.url, "http://127.0.0.1");
        const answer = (data, status = 200) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(data));
        if (req.headers.origin || Object.keys(req.headers).some(name => name.startsWith("sec-fetch-"))) {
            return answer({}, 403); // same ingress guard as the real Python server
        }
        if (req.method === "POST") {
            let text = "";
            for await (const chunk of req) { text += chunk; }
            const body = JSON.parse(text);
            if (url.pathname === "/mode") {
                modes.push(body);
                if (body.mapId && refuseMapIds) { return answer({ error: "unknown_map" }, 422); }
                mode = body.mode;
                epoch += 1;
                starting = mode === "idle" ? 0 : 2;
                return answer({ mode });
            }
            if (url.pathname === "/plan" && mode === "planning") {
                plans.push(body);
                return answer({ path: { header, poses: [pose, { position: { x: body.x, y: body.y, z: 0 }, orientation }]
                    .map(p => ({ header, pose: p })) } });
            }
            return answer({}, 409);
        }
        if (url.pathname !== "/telemetry") { return answer({}, 404); }
        if (offline) { return answer({}, 503); }
        const messages = [];
        const put = (topic, msg) => messages.push({ topic, msg });
        const id = "mock-" + epoch;
        if (mode !== "idle") {
            if (url.searchParams.get("epoch") !== id || publishMap || alwaysPublish) {
                publishMap = false;
                put("/map", grid(mode === "mapping" ? 24 : planningWidth));
                put("/tf_static", { transforms: [tf("base_link", "laser"), tf("base_link", "imu_link")] });
            }
            put("/tf", { transforms: [tf("map", "odom"), tf("odom", "base_link")] });
            put("/scan", { header: { frame_id: "laser" }, angle_min: 0, angle_increment: 0.4,
                range_min: 0.05, range_max: 12, ranges: [0.42, 0.5, null, 0.7] });
            put("/odom", { header: { frame_id: "odom" }, pose: { pose } });
            put("/imu/data_raw", { angular_velocity: { z: 0.01 }, linear_acceleration: { x: 0.05 } });
        }
        const state = mode === "idle" ? "idle" : starting-- > 0 ? "starting" : "ready";
        return answer({ configured: true, epoch: id, revision: ++revision, mode, state, messages });
    });
    return {
        server, plans, modes,
        setOffline(value) { offline = value; },
        replacePlanningMap() { planningWidth = 22; occupied = []; publishMap = true; },
        /* Same grid, new stamp: must not count as a replaced map. */
        republishIdenticalGrid(value) { alwaysPublish = value === true; },
        refuseCatalogMaps(value) { refuseMapIds = value === true; },
        /* A different grid: only a route that is still clear survives. */
        setOccupiedCells(cells) { occupied = cells; publishMap = true; }
    };
}

/* Minimal map catalog: the Node service normalises these rows and derives
   the only id the browser is allowed to send for Route planning. */
function mockCatalog() {
    const rows = [{ map_name: "Bench map", map_file: "/var/lib/robot/maps/bench.yaml",
        home_x: null, home_y: null, home_theta: null, is_active: 0, notes: "fixture" }];
    const server = http.createServer((req, res) => {
        if (new URL(req.url, "http://127.0.0.1").pathname !== "/api/maps") {
            res.writeHead(404, { "Content-Type": "application/json" }).end("[]");
            return;
        }
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(rows));
    });
    return {
        server,
        id: "catalog-" + createHash("sha256").update(rows[0].map_name).digest("hex")
    };
}

async function main() {
    assert.ok(process.env.PLAYWRIGHT_CORE, "Set PLAYWRIGHT_CORE to an installed playwright-core module path");
    const { chromium } = require(process.env.PLAYWRIGHT_CORE);
    const robot = mockRobot();
    const catalog = mockCatalog();
    let app, browser;
    try {
        await new Promise(resolve => robot.server.listen(0, "127.0.0.1", resolve));
        await new Promise(resolve => catalog.server.listen(0, "127.0.0.1", resolve));
        app = await setup({
            WORKSPACE_PREVIEW_ORIGIN: "http://127.0.0.1:" + robot.server.address().port,
            MAPS_UPSTREAM_ORIGIN: "http://127.0.0.1:" + catalog.server.address().port
        });
        browser = await chromium.launch();
        const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
        const page = await context.newPage();
        /* Null-safe text waits: a predicate that runs while the next document
           is still loading must not throw on a missing node. */
        const waitForText = (id, source) => page.waitForFunction(([id, source]) => {
            const node = document.getElementById(id);
            return Boolean(node) && new RegExp(source).test(node.textContent || "");
        }, [id, source]);
        const errors = [];
        const sockets = [];
        const motionRequests = [];
        page.on("request", request => {
            if (request.method() === "POST" && /\/api\/workspace\/(manual-control|navigation|drive-test)$/.test(request.url())) {
                motionRequests.push(request.url());
            }
        });
        page.on("pageerror", error => errors.push(String(error)));
        page.on("websocket", socket => sockets.push(socket.url()));
        await page.route("https://fonts.googleapis.com/**", route => route.abort());
        await context.addInitScript(() => {
            const original = CanvasRenderingContext2D.prototype.stroke;
            window.dashedRoutes = 0;
            CanvasRenderingContext2D.prototype.stroke = function (...args) {
                if (this.canvas.id === "live-map-canvas" && String(this.getLineDash()) === "7,5") { window.dashedRoutes++; }
                return original.apply(this, args);
            };
        });
        await page.goto(app.base + "/workspace.html");
        assert.match(page.url(), /\/auth.html/);
        const registration = await context.request.post(app.base + "/api/auth/register", {
            headers: { Origin: app.base }, data: registerBody()
        });
        assert.equal(registration.status(), 201);
        await page.goto(app.base + "/");
        /* No automatic selection: opening the workspace straight from the map
           screen plans on live SLAM, and no map id is stored. */
        assert.equal(await page.locator('[role="option"][aria-selected="true"]').count(), 0);
        await page.getByRole("link", { name: "open the Sensor Workspace" }).click();
        await page.waitForFunction(() => /Live SLAM/.test(document.getElementById("nav-source-text").textContent));
        assert.equal(await page.evaluate(() => localStorage.getItem("lidar.map")), null);
        await page.click("#mode-toggle");
        await page.getByRole("button", { name: "Mapping", exact: true }).click();
        await page.waitForFunction(() => /24 × 20/.test(document.getElementById("view-origin").textContent));
        await page.waitForFunction(() => /rad\/s/.test(document.getElementById("robot-imu").textContent));
        await page.click("#show-radar");
        await page.waitForFunction(() => document.querySelectorAll(".radar-points circle").length === 3 &&
            /Origin: robot/.test(document.getElementById("view-origin").textContent));
        await page.click("#show-map");
        await page.getByRole("button", { name: "Route planning", exact: true }).click();
        await page.waitForFunction(() => /20 × 20/.test(document.getElementById("view-origin").textContent));
        /* No stored choice: Route planning asks for live SLAM, so the mode
           request carries no map id at all. */
        assert.deepEqual(robot.modes.at(-1), { mode: "planning" });
        assert.match(await page.locator("#nav-source-text").textContent(), /Live SLAM/);
        const box = await page.locator("#live-map-canvas").boundingBox();
        await page.locator("#live-map-canvas").click({ position: { x: box.width * 0.62, y: box.height * 0.51 } });
        await page.click("#send-goal");
        await page.waitForFunction(() => window.dashedRoutes > 0 && /No motion command was sent/.test(document.getElementById("nav-note").textContent));
        assert.equal(robot.plans.length, 1);
        assert.deepEqual(Object.keys(robot.plans[0]).sort(), ["x", "y"]);
        assert.equal(await page.locator("[data-drive], #workspace-stop, #go-home").count(), 0);
        assert.ok(await page.locator("#manual-forward").isDisabled());

        /* Live SLAM republishes the same grid at ~1 Hz; only header.stamp
           changes. That is the same map, so the plotted route must survive. */
        const goal = robot.plans[0];
        robot.republishIdenticalGrid(true);
        await page.waitForTimeout(900);
        assert.match(await page.locator("#nav-note").textContent(), /No motion command was sent/);
        assert.equal(await page.locator("#send-goal").isDisabled(), false, "identical grid keeps the route");
        assert.equal(await page.locator("#goal-coordinates").textContent(),
            "X " + goal.x.toFixed(2) + " m · Y " + goal.y.toFixed(2) + " m");

        /* A different grid keeps the route only while every crossed cell is
           still free: one cell the route does not touch is harmless... */
        robot.setOccupiedCells([0]);
        await page.waitForTimeout(900);
        assert.match(await page.locator("#nav-note").textContent(), /No motion command was sent/);
        assert.equal(await page.locator("#send-goal").isDisabled(), false, "a clear route survives an unrelated change");
        /* ...but a grid that no longer proves the route free drops it. */
        robot.setOccupiedCells(Array.from({ length: 20 * 20 }, (_, index) => index));
        await page.waitForFunction(() => /map was replaced/.test(document.getElementById("nav-note").textContent));
        assert.equal(await page.locator("#send-goal").isDisabled(), true);
        assert.equal(await page.locator("#goal-coordinates").textContent(), "No selected destination.");
        robot.republishIdenticalGrid(false);

        // Preview-only telemetry has no navigation block/map revision.
        robot.replacePlanningMap();
        await page.waitForFunction(() => /22 × 20/.test(document.getElementById("view-origin").textContent));
        assert.match(await page.locator("#nav-note").textContent(), /map was replaced/);
        assert.equal(await page.locator("#send-goal").isDisabled(), true);        await page.getByRole("button", { name: "Sensors off" }).click();
        await page.waitForFunction(() => /No map received/.test(document.getElementById("view-origin").textContent));
        const strokes = await page.evaluate(() => window.dashedRoutes);
        await page.waitForTimeout(500);
        assert.equal(await page.evaluate(() => window.dashedRoutes), strokes);
        robot.setOffline(true);
        await page.waitForFunction(() => /Preview offline/.test(document.getElementById("preview-status").textContent));
        assert.ok(await page.getByRole("button", { name: "Mapping", exact: true }).isDisabled());
        robot.setOffline(false);
        await page.getByRole("button", { name: "Mapping", exact: true }).click();
        await page.waitForFunction(() => /24 × 20/.test(document.getElementById("view-origin").textContent));

        /* An explicit catalog choice is the only thing that names a map for
           Route planning; the choice is shown in the workspace. */
        await page.goto(app.base + "/");
        await page.getByRole("option", { name: /Bench map/ }).click();
        await page.click("#open-workspace");
        await page.waitForURL("**/workspace.html");
        await waitForText("workspace-map-name", "Bench map");
        /* Live Mode stays on across reloads once it was enabled. */
        await page.getByRole("button", { name: "Route planning", exact: true }).click();
        await page.waitForFunction(() => /× 20 · 0.200 m\/cell/.test(document.getElementById("view-origin").textContent));
        assert.deepEqual(robot.modes.at(-1), { mode: "planning", mapId: catalog.id });
        await waitForText("nav-source-text", "Bench map");

        /* Switching to live SLAM forgets the choice and re-requests planning
           without a map id. */
        await page.click("#nav-source-live");
        await page.waitForFunction(() => /Live SLAM/.test(document.getElementById("nav-source-text").textContent));
        await waitForText("workspace-map-name", "Live SLAM");
        await page.waitForFunction(() => /× 20 · 0.200 m\/cell/.test(document.getElementById("view-origin").textContent));
        assert.deepEqual(robot.modes.at(-1), { mode: "planning" });
        assert.equal(await page.evaluate(() => localStorage.getItem("lidar.map")), null);

        /* A record an older deployment wrote by itself carries no version
           marker: it is not a choice, so it is dropped and never becomes a
           planning source. */
        await page.evaluate(id => localStorage.setItem("lidar.map",
            JSON.stringify({ id, name: "Bench map", at: Date.now() })), catalog.id);
        await page.reload();
        await waitForText("workspace-map-name", "Live SLAM");
        assert.equal(await page.evaluate(() => localStorage.getItem("lidar.map")), null, "a legacy record is cleared");
        await page.getByRole("button", { name: "Mapping", exact: true }).click();
        await page.waitForFunction(() => /24 × 20/.test(document.getElementById("view-origin").textContent));
        await page.getByRole("button", { name: "Route planning", exact: true }).click();
        await page.waitForFunction(() => /× 20 · 0.200 m\/cell/.test(document.getElementById("view-origin").textContent));
        assert.deepEqual(robot.modes.at(-1), { mode: "planning" }, "no map id from a legacy record");
        assert.equal(await page.locator("#nav-source-live").isHidden(), true);

        /* A catalog map the robot refuses is reported, not retried silently. */
        robot.refuseCatalogMaps(true);
        await page.goto(app.base + "/");
        await page.getByRole("option", { name: /Bench map/ }).click();
        await page.click("#open-workspace");
        await page.waitForURL("**/workspace.html");
        await waitForText("workspace-map-name", "Bench map");
        await page.getByRole("button", { name: "Mapping", exact: true }).click();
        await page.waitForFunction(() => /24 × 20/.test(document.getElementById("view-origin").textContent));
        await page.getByRole("button", { name: "Route planning", exact: true }).click();
        await page.waitForFunction(() => /cannot plan on that saved map/.test(document.getElementById("preview-status").textContent));
        /* The way back to live SLAM always works. */
        robot.refuseCatalogMaps(false);
        await page.click("#nav-source-live");
        await page.getByRole("button", { name: "Route planning", exact: true }).click();
        await page.waitForFunction(() => /× 20 · 0.200 m\/cell/.test(document.getElementById("view-origin").textContent));
        assert.deepEqual(robot.modes.at(-1), { mode: "planning" });
        assert.equal(await page.evaluate(() => localStorage.getItem("lidar.map")), null);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
        assert.deepEqual(errors, []);
        assert.deepEqual(sockets, []);
        assert.deepEqual(motionRequests, []);
        process.stdout.write("Workspace browser PASS: session, mapping + radar, route preview, sensors off, recovery, no motion requests or direct WebSocket.\n");
    } finally {
        if (browser) { await browser.close(); }
        if (app) {
            await app.stop();
            const db = app.config.dbPath;
            for (const suffix of ["", "-shm", "-wal"]) { await fs.rm(db + suffix, { force: true }); }
            await fs.rmdir(path.dirname(db));
        }
        robot.server.close();
        catalog.server.close();
    }
}

module.exports = { mockRobot };

if (require.main === module) {
    main().catch(error => { console.error(error); process.exitCode = 1; });
}
