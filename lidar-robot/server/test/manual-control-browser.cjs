"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");
const test = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const { registerBody, setup } = require("./helpers");
const { startFixture } = require("./map-upstream-fixture");
const { mockRobot: mockPreview } = require("./workspace-preview-browser.cjs");

const ENDPOINT = "/api/workspace/manual-control";
const STOPPED = [0, 0];

async function startRobot(t) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lidar-manual-browser-"));
    const socket = path.join(dir, "control.sock");
    const worker = spawn("python3", ["-B", "-u", path.join(__dirname, "manual-control-robot-fixture.py"), socket], {
        stdio: ["ignore", "pipe", "inherit"]
    });
    const exited = once(worker, "close");
    t.after(async () => {
        worker.kill();
        await exited;
        await fs.rm(dir, { recursive: true, force: true });
    });
    const lines = readline.createInterface({ input: worker.stdout });
    const events = [];
    const [ready] = await Promise.race([
        once(lines, "line", { signal: AbortSignal.timeout(4000) }),
        exited.then(() => { throw new Error("Simulated robot exited during startup"); })
    ]);
    assert.equal(ready, "ready");
    lines.on("line", (line) => events.push(JSON.parse(line)));
    return { socket, events };
}

async function until(predicate, message, timeout = 3000) {
    const deadline = performance.now() + timeout;
    while (!predicate() && performance.now() < deadline) await delay(20);
    assert.ok(predicate(), message);
}

function matches(actual, expected) {
    return actual && actual[0] === expected[0] && actual[1] === expected[1];
}

async function holdPointer(page, button) {
    await button.and(page.locator(":enabled")).waitFor();
    await button.scrollIntoViewIfNeeded();
    const box = await button.boundingBox();
    assert.ok(box);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
}

function pad(page, name) {
    return page.getByRole("button", { name: new RegExp("^" + name + "(?:\\b|$)", "i") });
}

function isAction(response, action) {
    const req = response.request();
    return response.url().endsWith(ENDPOINT) && req.method() === "POST" && req.postDataJSON().action === action;
}

async function postFromTab(page, command) {
    return page.evaluate(async ({ endpoint, body }) => {
        const response = await fetch(endpoint, {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
        });
        return { status: response.status, data: await response.json() };
    }, { endpoint: ENDPOINT, body: command });
}

test("Workspace hold-to-drive: real Chromium, auth service, Unix socket and adapter watchdog", { timeout: 35000 }, async (t) => {
    assert.ok(process.env.PLAYWRIGHT_CORE, "Set PLAYWRIGHT_CORE to the installed playwright-core module path");
    const { chromium } = require(process.env.PLAYWRIGHT_CORE);
    const robot = await startRobot(t);
    const maps = await startFixture();
    t.after(() => maps.close());
    const preview = mockPreview();
    await new Promise(resolve => preview.server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise(resolve => preview.server.close(resolve)));
    const app = await setup({
        MANUAL_CONTROL_SOCKET: robot.socket,
        MAPS_UPSTREAM_ORIGIN: maps.origin,
        WORKSPACE_PREVIEW_ORIGIN: "http://127.0.0.1:" + preview.server.address().port
    });
    t.after(async () => {
        await app.stop();
        await fs.rm(path.dirname(app.config.dbPath), { recursive: true, force: true });
    });
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await context.route("https://fonts.googleapis.com/**", (route) => route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(app.base + "/workspace.html");
    assert.match(page.url(), /\/auth\.html/);
    const registration = await context.request.post(app.base + "/api/auth/register", {
        headers: { Origin: app.base }, data: registerBody()
    });
    assert.equal(registration.status(), 201);
    await page.goto(app.base);
    await page.getByRole("option", { name: /loading dock/i }).click();
    await page.locator("#open-workspace").click();
    await page.waitForURL("**/workspace.html");
    await page.waitForFunction(() => /loading dock/i.test(document.querySelector("#workspace-map-name").textContent));
    const forward = pad(page, "forward");
    assert.equal(await forward.isDisabled(), true);
    assert.equal(await page.getByRole("button", { name: /go home/i }).count(), 0);
    assert.deepEqual(robot.events, []);
    await page.locator("#mode-toggle").click();
    await forward.and(page.locator(":enabled")).waitFor();

    // Route planning and manual control share this Workspace, but not a command path.
    await page.getByRole("button", { name: "Route planning", exact: true }).click();
    await page.waitForFunction(() => /20 × 20/.test(document.getElementById("view-origin").textContent));
    const canvas = page.locator("#live-map-canvas");
    const box = await canvas.boundingBox();
    await canvas.click({ position: { x: box.width * 0.62, y: box.height * 0.51 } });
    await page.click("#send-goal");
    await page.waitForFunction(() => /No motion command was sent/.test(document.getElementById("nav-note").textContent));
    assert.equal(preview.plans.length, 1);
    /* Manual driving is available here, so the preview never claims the drive
       is disabled; Route planning is a preview and says so. */
    assert.match(await page.locator("#preview-status").textContent(), /Route planning · Preview only/);
    /* The map chosen on Map Selection is the visible planning source. */
    assert.equal(await page.locator("#nav-source-live").isVisible(), true, "a catalog map is chosen: live SLAM stays switchable");
    assert.match(await page.locator("#nav-source-text").textContent(), /Loading Dock/i);
    assert.deepEqual(robot.events, []);
    assert.equal(await forward.isEnabled(), true);

    for (const [direction, vector] of [["forward", [0.2, 0]], ["backward", [-0.2, 0]], ["left", [0, 0.5]], ["right", [0, -0.5]]]) {
        const button = pad(page, direction);
        await button.evaluate((el) => el.click()); // Ordinary/synthesized clicks cannot move.
        const mark = robot.events.length;
        await holdPointer(page, button);
        await until(() => matches(robot.events.at(-1), vector), direction + " did not move");
        const released = page.waitForResponse((response) => isAction(response, "release"));
        await page.mouse.up();
        assert.equal((await released).status(), 200);
        await until(() => matches(robot.events.at(-1), STOPPED), direction + " did not stop on release");
        assert.ok(robot.events.slice(mark, -1).every((entry) => matches(entry, vector)));
    }

    // A second tab, sharing the same session, still cannot take the live lease.
    const other = await context.newPage();
    await other.goto(app.base + "/workspace.html");
    await page.bringToFront();
    await forward.focus();
    await page.keyboard.down("Space");
    await until(() => matches(robot.events.at(-1), [0.2, 0]), "keyboard hold did not move");
    const status = await other.evaluate(async (endpoint) => (await fetch(endpoint)).json(), ENDPOINT);
    assert.equal(status.busy, true);
    const denied = await postFromTab(other, { action: "claim", generation: status.generation });
    assert.equal(denied.status, 409);
    assert.equal(denied.data.error.code, "control_busy");
    assert.equal((await postFromTab(other, { action: "stop" })).status, 200);
    await until(() => matches(robot.events.at(-1), STOPPED), "second tab STOP did not reach the adapter");
    const afterStop = robot.events.length;
    await page.keyboard.down("Space"); // Repeated keydown while the original press is held.
    await delay(550);
    assert.equal(robot.events.length, afterStop, "STOP was followed by movement without a new press");
    await page.keyboard.up("Space");

    let drop = false;
    let delayedClaim = null;
    await context.route("**" + ENDPOINT, async (route) => {
        if (drop) return route.abort("internetdisconnected");
        const req = route.request();
        if (!delayedClaim || req.method() !== "POST" || req.postDataJSON().action !== "claim") {
            return route.continue();
        }
        const { seen, resume } = delayedClaim;
        delayedClaim = null;
        const response = await route.fetch();
        seen.resolve(response.status());
        await resume.promise;
        return route.fulfill({ response });
    });

    const seen = Promise.withResolvers();
    const resume = Promise.withResolvers();
    t.after(() => resume.resolve());
    delayedClaim = { seen, resume };
    const beforeLateClaim = robot.events.length;
    await holdPointer(page, forward);
    assert.equal(await Promise.race([seen.promise, delay(2000, "claim not sent", { ref: false })]), 200);
    await page.mouse.up();
    const lateRelease = page.waitForResponse((response) => isAction(response, "release"));
    resume.resolve();
    assert.equal((await lateRelease).status(), 200);
    assert.equal(robot.events.length, beforeLateClaim, "a claim delivered after release must not move");

    const left = pad(page, "left");
    await holdPointer(page, left);
    await until(() => matches(robot.events.at(-1), [0, 0.5]), "next hold did not move");
    drop = true; // Hide both further heartbeats and any best-effort release from Node.
    await until(() => matches(robot.events.at(-1), STOPPED), "network loss did not trip the robot watchdog", 900);
    const afterDisconnect = robot.events.length;
    drop = false;
    await delay(1100);
    assert.equal(robot.events.length, afterDisconnect, "recovery restarted a still-held input");
    await page.mouse.up();
    await holdPointer(page, left);
    await until(() => matches(robot.events.at(-1), [0, 0.5]), "a new press after reconnect did not move");
    await page.mouse.up();
    await until(() => matches(robot.events.at(-1), STOPPED), "reconnected hold did not stop");
    const right = pad(page, "right");
    await right.focus();
    await page.keyboard.down("Enter");
    await until(() => matches(robot.events.at(-1), [0, -0.5]), "Enter hold did not move");
    const red = pad(page, "stop");
    const stopResponse = page.waitForResponse((response) => isAction(response, "stop"));
    await red.evaluate((el) => el.click()); // Do not move keyboard focus away from the held direction.
    assert.equal((await stopResponse).status(), 200);
    await until(() => matches(robot.events.at(-1), STOPPED), "the STOP button did not stop the held direction");
    await page.keyboard.up("Enter");
    await holdPointer(page, forward);
    await until(() => matches(robot.events.at(-1), [0.2, 0]), "hold before focus loss did not move");
    const blurredRelease = page.waitForResponse((response) => isAction(response, "release"));
    // Headless Chromium keeps both pages focused even after bringToFront().
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    assert.equal((await blurredRelease).status(), 200);
    await until(() => matches(robot.events.at(-1), STOPPED), "blur did not stop movement");
    await page.mouse.up();

    const toggle = page.locator("#mode-toggle");
    await holdPointer(page, forward);
    await until(() => matches(robot.events.at(-1), [0.2, 0]), "hold before demo switch did not move");
    const demoRelease = page.waitForResponse((response) => isAction(response, "release"));
    await toggle.evaluate((el) => el.click()); // Change mode without releasing the pointer first.
    assert.equal((await demoRelease).status(), 200);
    await until(() => matches(robot.events.at(-1), STOPPED), "switching to demo did not stop movement");
    assert.equal(await forward.isDisabled(), true);
    await page.mouse.up();
    await toggle.click();

    await holdPointer(page, forward);
    await until(() => matches(robot.events.at(-1), [0.2, 0]), "hold before sign-out did not move");
    await page.locator("#sign-out").evaluate((el) => el.click());
    await page.waitForURL("**/auth.html#/auth");
    await until(() => matches(robot.events.at(-1), STOPPED), "sign-out did not stop movement");
    await page.mouse.up();
    await page.goto(app.base + "/workspace.html");
    assert.match(page.url(), /\/auth\.html/);
    assert.deepEqual(errors, []);
});
