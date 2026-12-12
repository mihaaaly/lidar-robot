"use strict";

// Optional Chromium smoke test for the stationary Nav2 verification panel.
// Supply an existing playwright-core installation:
//
//   PLAYWRIGHT_CORE=/abs/path/playwright-core node test/workspace-navigation-browser.cjs
//
// The fixture is a fake loopback preview service, so no ROS, Pi or hardware
// is involved. It checks the browser contract only: the start gate (including
// pose and focus), the exact request bodies, the keepalive cadence, the stop
// path (also before the start is answered), and that a lost, stalled or
// hidden page ends the run and is never resumed.
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs/promises");
const path = require("node:path");
const { registerBody, setup } = require("./helpers");

const drive = process.env.TEST_DRIVE === "1";
const mapId = "catalog-" + require("node:crypto").createHash("sha256").update("New map").digest("hex");
let TICKET = "0123456789abcdef0123456789abcdef";
const NAVIGATION_PATH = "/api/workspace/navigation";
const POSE = { x: 0.3, y: -0.2, yaw: 0.05 };
const orientation = { x: 0, y: 0, z: 0, w: 1 };
const position = { x: 0, y: 0, z: 0 };
const poseStamped = { position, orientation };
const tf = (parent, child) => ({ header: { frame_id: parent }, child_frame_id: child,
    transform: { translation: position, rotation: orientation } });

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeout, message) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        if (predicate()) { return; }
        await sleep(50);
    }
    throw new Error(message);
}

function mockRobot() {
    let epochCount = 0;
    let epoch = (++epochCount).toString(16).padStart(16, "0");
    let revision = 0;
    let mode = "idle";
    let mapRevision = 0;
    let mapWidth = 20;
    let navState = "ready";
    let navPose = { ...POSE };
    let offline = false;
    let startDelay = 0;
    let deferCancellation = false;
    let releasePlan = null;
    let planGate = null;
    const plans = [];
    const commands = [];
    const keepaliveAt = [];

    const server = http.createServer(async (req, res) => {
        const url = new URL(req.url, "http://127.0.0.1");
        const answer = (data, status = 200) =>
            res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(data));
        if (url.pathname === "/api/maps") {
            return answer([{ map_name: "New map", map_file: "/maps/new.yaml", is_active: 0,
                home_x: null, home_y: null, home_theta: null }]);
        }
        if (req.headers.origin || Object.keys(req.headers).some(name => name.startsWith("sec-fetch-"))) {
            return answer({}, 403); // the internal preview service refuses browsers outright
        }
        if (req.method === "POST") {
            let raw = "";
            for await (const chunk of req) { raw += chunk; }
            const body = JSON.parse(raw);
            if (url.pathname === "/mode") {
                if (drive && body.mode === "planning" && body.mapId !== mapId) { return answer({}, 422); }
                mode = body.mode;
                epoch = (++epochCount).toString(16).padStart(16, "0");
                revision = 0;
                mapRevision = mode === "idle" ? 0 : 1;
                navState = "ready";
                navPose = { ...POSE };
                return answer({ mode });
            }
            if (url.pathname === "/plan") {
                plans.push(body);
                if (planGate) { await planGate; }
                if (drive && plans.length > 1) {
                    TICKET = plans.length.toString(16).padStart(32, "0");
                    navState = "ready";
                }
                return answer({ path: { ...(drive ? { ticket: TICKET } : {}), header: { frame_id: "map" }, poses: [poseStamped, {
                    position: { x: body.x, y: body.y, z: 0 }, orientation
                }].map(item => ({ header: { frame_id: "map" }, pose: item })) } });
            }
            if (url.pathname === "/navigation") {
                commands.push(body);
                if (offline) { return answer({}, 503); }
                if (body.op === "start") {
                    if (navState !== "ready") { return answer({}, 409); }
                    navState = "accepted";
                    if (startDelay) {
                        await sleep(startDelay);
                        return answer({ state: "accepted" }); // deliberately stale HTTP reply
                    }
                } else if (body.op === "keepalive") {
                    if (navState === "ready" || navState === "canceled") { return answer({}, 409); }
                    keepaliveAt.push(Date.now());
                } else if (body.op === "stop") {
                    navState = deferCancellation ? "canceling" : "canceled";
                } else {
                    return answer({}, 400);
                }
                return answer({ state: navState });
            }
            return answer({}, 404);
        }
        if (url.pathname !== "/telemetry") { return answer({}, 404); }
        if (offline) { return answer({}, 503); }
        revision += 1;
        const messages = [];
        const put = (topic, msg) => messages.push({ topic, msg });
        put("/map", {
            header: { frame_id: "map" },
            info: { width: mapWidth, height: 20, resolution: 0.2,
                origin: { position: { x: -2, y: -2, z: 0 }, orientation } },
            data: Array(mapWidth * 20).fill(0)
        });
        put("/tf_static", { transforms: [tf("base_link", "laser"), tf("base_link", "imu_link")] });
        put("/tf", { transforms: [tf("map", "odom"), tf("odom", "base_link")] });
        put("/scan", { header: { frame_id: "laser" }, angle_min: 0, angle_increment: 0.4,
            range_min: 0.05, range_max: 12, ranges: [0.42, 0.5, null, 0.7] });
        put("/odom", { header: { frame_id: "odom" }, pose: { pose: poseStamped } });
        put("/imu/data_raw", { angular_velocity: { z: 0.01 }, linear_acceleration: { x: 0.05 } });
        return answer({
            configured: true, epoch, revision, mode,
            state: mode === "idle" ? "idle" : "ready",
            messages,
            ...(drive && mode === "planning" ? { planningMapId: mapId } : {}),
            navigation: drive && mode !== "planning" ? undefined : {
                ...(drive ? { drive: true } : {}),
                state: navState,
                ticket: TICKET,
                mapRevision,
                pose: mode === "planning" ? navPose : null
            }
        });
    });

    return {
        server,
        plans,
        commands,
        epoch: () => epoch,
        mapRevision: () => mapRevision,
        keepalives: () => commands.filter(body => body.op === "keepalive"),
        keepaliveTimes: () => keepaliveAt.slice(),
        setState: (state) => { navState = state; },
        setPose: (value) => { navPose = value; },
        setOffline: (value) => { offline = Boolean(value); },
        setStartDelay: (value) => { startDelay = value; },
        deferCancellation: (value) => { deferCancellation = value; },
        holdPlan: () => { planGate = new Promise(resolve => { releasePlan = resolve; }); },
        releasePlan: () => { releasePlan?.(); planGate = releasePlan = null; },
        republishMap: () => { mapRevision += 1; mapWidth = 24; }
    };
}

async function main() {
    assert.ok(process.env.PLAYWRIGHT_CORE, "Set PLAYWRIGHT_CORE to an installed playwright-core module path");
    const { chromium } = require(process.env.PLAYWRIGHT_CORE);
    const robot = mockRobot();
    let app, browser;
    try {
        await new Promise(resolve => robot.server.listen(0, "127.0.0.1", resolve));
        const origin = "http://127.0.0.1:" + robot.server.address().port;
        app = await setup({ WORKSPACE_PREVIEW_ORIGIN: origin, MAPS_UPSTREAM_ORIGIN: origin,
            ...(drive ? { MANUAL_CONTROL_SOCKET: "/tmp/unused-workspace.sock", WORKSPACE_SHARED_DRIVE: "1" } : {}) });
        browser = await chromium.launch();
        const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
        await context.route("https://fonts.googleapis.com/**", route => route.abort());
        const page = await context.newPage();
        page.setDefaultTimeout(10000);
        const errors = [];
        const sockets = [];
        const bodies = [];
        page.on("pageerror", error => errors.push(String(error)));
        page.on("websocket", socket => sockets.push(socket.url()));
        page.on("request", request => {
            if (request.method() === "POST" && request.url().endsWith(NAVIGATION_PATH)) {
                bodies.push(JSON.parse(request.postData()));
            }
        });

        await page.goto(app.base + "/workspace.html");
        assert.match(page.url(), /\/auth\.html/);
        const registration = await context.request.post(app.base + "/api/auth/register", {
            headers: { Origin: app.base }, data: registerBody()
        });
        assert.equal(registration.status(), 201);

        if (drive) {
            await page.goto(app.base + "/");
            await page.getByRole("option", { name: /New map/ }).click();
            await page.click("#open-workspace");
            await page.waitForURL("**/workspace.html");
        } else {
            await page.goto(app.base + "/workspace.html");
        }
        const panel = page.locator("#stationary-nav-panel");
        const start = page.locator("#stationary-nav-start");
        const confirm = page.locator("#stationary-nav-confirm");
        const stop = page.locator("#stationary-nav-stop");
        const actionState = page.locator("#stationary-nav-state");
        const actionNote = page.locator("#stationary-nav-note");
        const startEnabled = () => page.waitForFunction(() => !document.getElementById("stationary-nav-start").disabled);
        const noteMatches = (pattern) => page.waitForFunction(
            source => new RegExp(source, "i").test(document.getElementById("stationary-nav-note").textContent),
            pattern.source);
        assert.equal(await panel.isHidden(), true, "demo mode shows no stationary controls");

        await page.click("#mode-toggle");
        await page.getByRole("button", { name: "Route planning", exact: true }).click();
        await page.waitForFunction(() => /20 × 20/.test(document.getElementById("view-origin").textContent));
        await panel.waitFor({ state: "visible" });
        assert.equal(await start.isDisabled(), true, "no destination and no confirmation yet");
        assert.equal(await confirm.isDisabled(), true);
        assert.equal(await stop.isDisabled(), true);

        // The stationary profile owns the pose: it is displayed as-is.
        assert.match(await page.locator("#robot-pose").textContent(), drive ? /supervised drive/ : /X 0\.30 m · Y -0\.20 m .*stationary profile/);
        assert.match(await page.locator("#stationary-nav-pose").textContent(), /X 0\.30/);

        // No authoritative pose means no start (and no substitute pose).
        robot.setPose(null);
        await page.waitForFunction(() => /No authoritative pose/.test(document.getElementById("stationary-nav-pose").textContent));
        await noteMatches(/authoritative pose/);
        assert.equal(await confirm.isDisabled(), true);
        const boxWithoutPose = await page.locator("#live-map-canvas").boundingBox();
        await page.locator("#live-map-canvas").click({ position: { x: boxWithoutPose.width * 0.62, y: boxWithoutPose.height * 0.51 } });
        assert.equal(await page.locator("#send-goal").isDisabled(), true, "no target without a pose");
        robot.setPose({ ...POSE });
        await page.waitForFunction(() => /X 0\.30/.test(document.getElementById("stationary-nav-pose").textContent));

        async function selectAndPlan() {
            /* Wait for a localized, drawn map first: the click below must not
               race the telemetry that follows a reconnection. */
            await page.waitForFunction(() => /stationary profile|supervised drive/.test(document.getElementById("robot-pose").textContent) &&
                document.getElementById("live-map-message").hidden &&
                /m\/cell/.test(document.getElementById("view-origin").textContent));
            const box = await page.locator("#live-map-canvas").boundingBox();
            // Drive to a point behind the reported pose, outside the old cone.
            const fraction = drive ? 0.39 : 0.62;
            await page.locator("#live-map-canvas").click({ position: { x: box.width * fraction, y: box.height * (drive ? 0.54 : 0.51) } });
            await page.waitForFunction(() => !document.getElementById("send-goal").disabled);
            await page.click("#send-goal");
            await page.waitForFunction(() => /robot has not moved/.test(document.getElementById("nav-note").textContent));
        }

        async function startRun() {
            await confirm.check();
            await startEnabled();
            const answer = page.waitForResponse(response =>
                response.request().method() === "POST" && response.url().endsWith(NAVIGATION_PATH));
            await start.click();
            await answer;
        }

        async function waitForKeepalive() {
            await waitFor(() => robot.keepalives().length >= 1, 6000, "an accepted run must send a keepalive");
        }

        await selectAndPlan();
        assert.equal(robot.plans.length, 1);
        assert.equal(await start.isDisabled(), true, "the operator confirmation is a separate gate");
        assert.equal(await confirm.isDisabled(), false, JSON.stringify([robot.plans, await actionNote.textContent()]));
        await confirm.check();
        assert.equal(await start.isDisabled(), false);

        const startAnswer = page.waitForResponse(response =>
            response.request().method() === "POST" && response.url().endsWith(NAVIGATION_PATH));
        await start.click();
        assert.equal((await startAnswer).status(), 200);
        await page.waitForFunction(() => /Accepted/.test(document.getElementById("stationary-nav-state").textContent));

        const startBody = bodies.find(body => body.op === "start");
        if (drive) {
            assert.equal(startBody.drive, true);
            assert.ok(startBody.x < POSE.x - 0.5);
            assert.equal(await start.textContent(), "Drive to selected point");
        }
        assert.deepEqual(Object.keys(startBody).sort(), [...(drive ? ["drive"] : []), "epoch", "mapRevision", "op", "owner", "ticket", "x", "y"]);
        assert.match(startBody.owner, /^[0-9a-f]{32}$/);
        assert.equal(startBody.ticket, TICKET, "the robot-issued ticket is used unchanged");
        assert.equal(startBody.epoch, robot.epoch());
        assert.equal(startBody.mapRevision, robot.mapRevision());
        assert.deepEqual([startBody.x, startBody.y], [robot.plans[0].x, robot.plans[0].y],
            "the goal is the calculated route target");

        // An active test keeps its target, route and sensor mode.
        await page.waitForFunction(() => document.querySelector('[data-preview-mode="mapping"]').disabled);
        const targetBefore = await page.locator("#stationary-nav-target").textContent();
        const activeBox = await page.locator("#live-map-canvas").boundingBox();
        await page.locator("#live-map-canvas").click({ position: { x: activeBox.width * 0.3, y: activeBox.height * 0.3 } });
        assert.equal(await page.locator("#stationary-nav-target").textContent(), targetBefore,
            "the target must not change during the active test");
        assert.equal(await page.locator("#send-goal").isDisabled(), true, "no new route while the action is active");

        await waitFor(() => robot.keepalives().length >= 3, 6000, "keepalives should follow the accepted action");
        const keepalive = robot.keepalives()[0];
        assert.deepEqual(Object.keys(keepalive).sort(), ["op", "owner", "ticket"]);
        assert.equal(keepalive.owner, startBody.owner);
        assert.equal(keepalive.ticket, TICKET);
        const times = robot.keepaliveTimes();
        const gaps = times.slice(1).map((at, index) => at - times[index]);
        assert.ok(gaps.every(gap => gap >= 200 && gap <= 1200), "serial keepalives about every 300 ms: " + gaps.join(","));

        robot.deferCancellation(true);
        const stopAnswer = page.waitForResponse(response => response.request().method() === "POST" &&
            response.url().endsWith(NAVIGATION_PATH) && response.request().postDataJSON().op === "stop");
        await stop.click();
        const stopResponse = await stopAnswer;
        assert.equal(stopResponse.status(), 200);
        assert.deepEqual(await stopResponse.json(), { state: "canceling" });
        await page.waitForFunction(() => document.getElementById("stationary-nav-state").textContent === "Canceling");
        assert.equal(await page.locator('[data-preview-mode="mapping"]').isDisabled(), true,
            "the stop request is not a terminal Nav2 result");
        robot.setState("canceled");
        robot.deferCancellation(false);
        await page.waitForFunction(() => /Canceled/.test(document.getElementById("stationary-nav-state").textContent));
        assert.deepEqual(bodies.find(body => body.op === "stop"), { op: "stop", ticket: TICKET });
        await noteMatches(/did not complete/);
        await page.waitForFunction(() => !document.querySelector('[data-preview-mode="mapping"]').disabled,
            null, { timeout: 4000 });
        const afterStop = robot.keepalives().length;
        await page.waitForTimeout(900);
        assert.equal(robot.keepalives().length, afterStop, "the keepalive ends with the run");

        // Success must never imply movement in a motor-disconnected test.
        robot.setState("succeeded");
        await noteMatches(/does not prove the robot moved/);
        assert.equal(await start.isDisabled(), true);
        if (drive) {
            await selectAndPlan();
            assert.notEqual(TICKET, startBody.ticket);
            assert.equal(await confirm.isChecked(), false);
        } else {
            robot.setState("ready");
        }

        // Stop must be available before the start is answered, and the late
        // start reply must not resurrect the action or the keepalive.
        robot.setStartDelay(800);
        await confirm.check();
        await startEnabled();
        const lateStart = page.waitForResponse(response => response.request().method() === "POST" &&
            response.url().endsWith(NAVIGATION_PATH) && response.request().postDataJSON().op === "start");
        const beforeEarlyStop = bodies.length;
        const keepaliveBeforeEarlyStop = robot.keepalives().length;
        await start.click();
        await stop.click();
        await page.waitForFunction(() => /Canceled/.test(document.getElementById("stationary-nav-state").textContent));
        assert.ok(bodies.slice(beforeEarlyStop).some(body => body.op === "stop" && body.ticket === TICKET),
            "stop before the start response is sent");
        assert.deepEqual(await (await lateStart).json(), { state: "accepted" });
        await page.waitForTimeout(450);
        assert.equal(await actionState.textContent(), "Canceled", "a late start reply must not change the state");
        assert.equal(robot.keepalives().length, keepaliveBeforeEarlyStop, "a late start reply must not start the keepalive");
        robot.setStartDelay(0);
        robot.setState("ready");

        // A republished map invalidates the old route request without
        // blocking selection on the replacement map.
        robot.holdPlan();
        const mapBox = await page.locator("#live-map-canvas").boundingBox();
        await page.locator("#live-map-canvas").click({ position: { x: mapBox.width * 0.6, y: mapBox.height * 0.51 } });
        const plansBefore = robot.plans.length;
        await page.click("#send-goal");
        await waitFor(() => robot.plans.length > plansBefore, 3000, "the planner should have received the old target");
        robot.republishMap();
        await page.waitForFunction(() => /No destination/.test(document.getElementById("stationary-nav-target").textContent));
        await page.waitForFunction(() => /24 × 20/.test(document.getElementById("view-origin").textContent));
        assert.match(await page.locator("#nav-note").textContent(), /map/i);
        await page.locator("#live-map-canvas").click({ position: { x: mapBox.width * 0.45, y: mapBox.height * 0.55 } });
        await page.waitForFunction(() => !document.getElementById("send-goal").disabled);
        const delayedRoute = page.waitForResponse(response => response.url().endsWith("/api/workspace/plan"));
        robot.releasePlan();
        assert.equal((await delayedRoute).status(), 200);
        await page.waitForTimeout(500);
        assert.match(await page.locator("#nav-note").textContent(), /Destination selected/);
        assert.equal(await start.isDisabled(), true);
        assert.equal(await confirm.isDisabled(), true);

        // Losing telemetry during a run requests a stop and never resumes the keepalive.
        await selectAndPlan();
        await startRun();
        await waitForKeepalive();
        const commandCount = robot.commands.length;
        robot.setOffline(true);
        await waitFor(() => robot.commands.slice(commandCount).some(body => body.op === "stop"), 4000,
            "losing telemetry must send a best-effort stop");
        await noteMatches(/telemetry was lost|keepalive failed/);

        robot.setOffline(false);
        robot.setState("accepted");
        await page.waitForFunction(() => !document.getElementById("stationary-nav-stop").disabled);
        const keepalivesAfterLoss = robot.keepalives().length;
        await page.waitForTimeout(1200);
        assert.equal(robot.keepalives().length, keepalivesAfterLoss, "the keepalive is never resumed after reconnection");
        assert.equal(await stop.isDisabled(), false, "an observing tab may stop an active action");
        await stop.click();
        await page.waitForFunction(() => /Canceled/.test(document.getElementById("stationary-nav-state").textContent));
        robot.setState("ready");

        // A run without an authoritative pose fails closed as well.
        await selectAndPlan();
        await startRun();
        await waitForKeepalive();
        const beforePoseLoss = robot.commands.length;
        robot.setPose(null);
        await waitFor(() => robot.commands.slice(beforePoseLoss).some(body => body.op === "stop"), 5000,
            "losing the authoritative pose must send a best-effort stop");
        await noteMatches(/authoritative pose/);
        const afterPoseLoss = robot.keepalives().length;
        await page.waitForTimeout(900);
        assert.equal(robot.keepalives().length, afterPoseLoss, "no keepalive without an authoritative pose");
        robot.setPose({ ...POSE });
        robot.setState("ready");
        await page.waitForFunction(() => /X 0\.30/.test(document.getElementById("stationary-nav-pose").textContent));

        // Hidden page: the keepalive ends and a stop is requested.
        await selectAndPlan();
        await startRun();
        await waitForKeepalive();
        const beforeHide = robot.commands.length;
        await page.evaluate(() => {
            Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
            document.dispatchEvent(new Event("visibilitychange"));
        });
        await waitFor(() => robot.commands.slice(beforeHide).some(body => body.op === "stop"), 4000,
            "hiding the page must send a stop");
        await noteMatches(/hidden/);
        await page.evaluate(() => { delete document.hidden; });

        assert.equal(await page.locator("[data-drive], #workspace-stop, #go-home, #drive-test-panel").count(), 0);
        assert.equal(await page.locator("#manual-forward").isDisabled(), true);
        assert.equal(await page.locator("#manual-stop").isDisabled(), true);
        assert.deepEqual(sockets, [], "no rosbridge or other WebSocket from the page");
        assert.deepEqual(errors, []);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
        process.stdout.write((drive ? "Saved map drive" : "Stationary navigation") + " browser PASS: gated start, exact bodies, keepalive, stop before/after start, map, telemetry and focus invalidation.\n");
    } finally {
        robot.releasePlan();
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

if (require.main === module) {
    main().catch(error => { console.error(error); process.exitCode = 1; });
} else {
    module.exports = { mockRobot };
}
