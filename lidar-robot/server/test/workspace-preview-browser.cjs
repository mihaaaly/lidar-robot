"use strict";

// Optional Chromium smoke test; supply an existing playwright-core installation.
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs/promises");
const path = require("node:path");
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
    const plans = [];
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
            if (url.searchParams.get("epoch") !== id || publishMap) {
                publishMap = false;
                const width = mode === "mapping" ? 24 : planningWidth;
                put("/map", { header, info: { width, height: 20, resolution: 0.2,
                    origin: { position: { x: -2, y: -2, z: 0 }, orientation } }, data: Array(width * 20).fill(0) });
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
        server, plans,
        setOffline(value) { offline = value; },
        replacePlanningMap() { planningWidth = 22; publishMap = true; }
    };
}

async function main() {
    assert.ok(process.env.PLAYWRIGHT_CORE, "Set PLAYWRIGHT_CORE to an installed playwright-core module path");
    const { chromium } = require(process.env.PLAYWRIGHT_CORE);
    const robot = mockRobot();
    let app, browser;
    try {
        await new Promise(resolve => robot.server.listen(0, "127.0.0.1", resolve));
        app = await setup({ WORKSPACE_PREVIEW_ORIGIN: "http://127.0.0.1:" + robot.server.address().port });
        browser = await chromium.launch();
        const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
        const page = await context.newPage();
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
        await page.getByRole("link", { name: "open the Sensor Workspace" }).click();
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
        const box = await page.locator("#live-map-canvas").boundingBox();
        await page.locator("#live-map-canvas").click({ position: { x: box.width * 0.62, y: box.height * 0.51 } });
        await page.click("#send-goal");
        await page.waitForFunction(() => window.dashedRoutes > 0 && /No motion command was sent/.test(document.getElementById("nav-note").textContent));
        assert.equal(robot.plans.length, 1);
        assert.deepEqual(Object.keys(robot.plans[0]).sort(), ["x", "y"]);
        assert.equal(await page.locator("[data-drive], #workspace-stop, #go-home").count(), 0);
        assert.ok(await page.locator("#manual-forward").isDisabled());

        // Preview-only telemetry has no navigation block/map revision.
        robot.replacePlanningMap();
        await page.waitForFunction(() => /22 × 20/.test(document.getElementById("view-origin").textContent));
        assert.match(await page.locator("#nav-note").textContent(), /map was replaced/);
        assert.equal(await page.locator("#send-goal").isDisabled(), true);
        await page.getByRole("button", { name: "Sensors off" }).click();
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
    }
}

module.exports = { mockRobot };

if (require.main === module) {
    main().catch(error => { console.error(error); process.exitCode = 1; });
}
