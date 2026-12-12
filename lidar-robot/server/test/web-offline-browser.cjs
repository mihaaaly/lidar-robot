"use strict";

// Optional Chromium smoke test. Both web servers and all upstreams are local fixtures.
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs/promises");
const path = require("node:path");
const { test } = require("node:test");
const { setup } = require("./helpers");
const { startFixture } = require("./map-upstream-fixture");
const { mimeType } = require("../lib/static");

async function startDemo(root) {
    const server = http.createServer(async (req, res) => {
        const pathname = new URL(req.url, "http://127.0.0.1").pathname;
        if (pathname === "/favicon.ico") { res.writeHead(204).end(); return; }
        if (!/^\/(?:auth|index|workspace)\.html$|^\/(?:src|assets)\/[\w/-]+\.[a-z]+$/.test(pathname)) {
            res.writeHead(404).end();
            return;
        }
        try {
            const file = path.join(root, pathname);
            const body = await fs.readFile(file);
            res.writeHead(200, { "Content-Type": mimeType(file) }).end(body);
        } catch (error) {
            res.writeHead(404).end();
        }
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    return { base: `http://127.0.0.1:${server.address().port}`, stop: () => new Promise(resolve => server.close(resolve)) };
}

const email = "offline-browser@example.test";
const password = "Fixture!offline2026";

async function assertFits(page) {
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
}

test("auth, map catalog, offline workspace and static demo stay distinct without a robot", { timeout: 30000 }, async t => {
    assert.ok(process.env.PLAYWRIGHT_CORE, "Set PLAYWRIGHT_CORE to an installed playwright-core module path");
    const { chromium } = require(process.env.PLAYWRIGHT_CORE);
    const catalog = await startFixture();
    t.after(() => catalog.close());
    const app = await setup({ MAPS_UPSTREAM_ORIGIN: catalog.origin, WORKSPACE_PREVIEW_ORIGIN: catalog.origin });
    t.after(async () => {
        await app.stop();
        await fs.rm(path.dirname(app.config.dbPath), { recursive: true, force: true });
    });
    const demo = await startDemo(app.config.webRoot);
    t.after(() => demo.stop());
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const context = await browser.newContext({ viewport: { width: 320, height: 800 } });
    await context.route("https://fonts.googleapis.com/**", route => route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    const demoApi = [];
    page.on("pageerror", error => errors.push(error.message));
    page.on("request", req => { if (req.url().startsWith(demo.base + "/api/")) { demoApi.push(req.url()); } });

    await page.goto(app.base + "/workspace.html");
    await page.waitForURL("**/auth.html#/auth");
    await page.locator('[data-panel="start"] a[href="#/auth/register"]').click();
    await page.fill("#register-name", "Browser Fixture");
    await page.fill("#register-email", email);
    await page.fill("#register-password", password);
    await page.fill("#register-confirm", password);
    await assertFits(page);
    assert.equal(await page.locator("#register-consent").isChecked(), false);
    await page.click("#register-submit");
    await page.getByText(/Confirm that you understand/).waitFor();
    await page.locator('label[for="register-consent"] .auth-check-box').click();
    await page.click("#register-submit");
    await page.waitForURL("**/index.html");

    const savedMaps = page.getByRole("listbox").getByRole("option");
    await savedMaps.first().waitFor();
    /* No automatic selection: nothing is chosen until the operator picks. */
    assert.equal(await page.locator('[role="option"][aria-selected="true"]').count(), 0);
    assert.equal(await page.locator("#open-workspace").isDisabled(), true);
    await page.fill("#map-search", "north wing");
    assert.equal(await savedMaps.count(), 1);
    await page.click("#view-list");
    assert.equal(await page.locator("#view-list").getAttribute("aria-pressed"), "true");
    await page.getByRole("option", { name: /North Wing/ }).press("Enter");
    assert.equal(await page.locator("#open-workspace").isDisabled(), false);
    await page.click("#open-workspace");
    await page.getByText("Lab 2 / North Wing", { exact: true }).waitFor();
    await page.reload();
    await page.getByText("Lab 2 / North Wing", { exact: true }).waitFor();
    await page.click("#mode-toggle");
    await page.waitForFunction(() => /Preview offline/.test(document.getElementById("preview-status").textContent));
    assert.equal(await page.getByRole("button", { name: "Route planning", exact: true }).isDisabled(), true);
    assert.equal(await page.locator("#point-count").textContent(), "0");
    await assertFits(page);

    catalog.setBehavior("malformed");
    await page.reload();
    await page.getByText("Could not load the map catalog").waitFor();
    assert.equal(await page.getByRole("link", { name: "Browse maps" }).isVisible(), true);
    await page.evaluate(() => { window.catalogRetryCheck = true; });
    catalog.setBehavior("ok");
    await page.click("#workspace-map-retry");
    await page.getByText("Lab 2 / North Wing", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.catalogRetryCheck), true, "retry does not reload the workspace");

    // A server session cookie is present on the same host, but not a demo session.
    await page.goto(demo.base + "/workspace.html");
    await page.waitForURL(demo.base + "/auth.html#/auth");
    assert.match(await page.evaluate(() => document.cookie), /lidar_backend=1/);
    await page.evaluate(() => localStorage.setItem("lidar.demoMode", "0"));
    await page.locator('[data-panel="start"] a[href="#/auth/login"]').click();
    await page.fill("#login-email", "demo@example.test");
    await page.fill("#login-password", "sample password");
    await page.click("#login-submit");
    await page.waitForURL(demo.base + "/index.html");
    const demoMaps = page.getByRole("listbox").getByRole("option");
    await demoMaps.first().waitFor();
    assert.equal(await demoMaps.count(), 4);
    assert.equal(await page.locator("#mode-toggle").isHidden(), true);
    /* The demo library also waits for an explicit click. */
    await demoMaps.first().click();
    await page.click("#open-workspace");
    await page.waitForFunction(() => document.getElementById("point-count").textContent === "720");
    assert.equal(await page.locator("#mode-toggle").isHidden(), true);
    assert.equal(await page.locator("#manual-forward").isDisabled(), true);
    await assertFits(page);
    await page.click("#sign-out");
    await page.waitForURL(demo.base + "/auth.html#/auth");
    assert.match(await page.evaluate(() => document.cookie), /lidar_auth=1/, "demo sign-out does not clear the server hint");
    assert.deepEqual(demoApi, []);

    await page.goto(app.base + "/workspace.html");
    await page.route("**/api/auth/logout", async route => route.fulfill({ contentType: "text/html", body: "Not the auth service" }), { times: 1 });
    await page.click("#sign-out");
    await page.locator("#sign-out-error").waitFor();
    assert.equal(new URL(page.url()).pathname, "/workspace.html");
    await page.click("#sign-out");
    await page.waitForURL(app.base + "/auth.html#/auth");
    await page.locator('[data-panel="start"] a[href="#/auth/login"]').click();
    await page.fill("#login-email", email);
    await page.fill("#login-password", "incorrect password");
    await page.click("#login-submit");
    await page.getByText("Invalid email or password.").waitFor();
    await page.fill("#login-password", password);
    await page.route("**/api/auth/login", route => route.fulfill({ contentType: "text/html", body: "Offline" }), { times: 1 });
    await page.click("#login-submit");
    await page.getByText("Could not reach the authentication service. Try again.").waitFor();
    assert.equal(await page.evaluate(() => window.Session.isAuthenticated()), false, "server failure never falls back to demo login");
    await page.click("#login-submit");
    await page.waitForURL(app.base + "/index.html");
    await page.setViewportSize({ width: 1280, height: 900 });
    await assertFits(page);
    assert.deepEqual(errors, []);
});
