"use strict";

// Run directly to drive the synthetic workspace in a live browser, or import in tests.
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createInterface } = require("node:readline");
const { startFixture } = require("./map-upstream-fixture");
const { registerBody, request, setup } = require("./helpers");

async function startSaveFixture() {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lidar-map-save-"));
    const files = path.join(dir, "maps");
    let catalog, robot, app;
    async function close() {
        if (app) { await app.stop(); }
        if (robot && robot.exitCode === null && robot.signalCode === null && robot.pid) {
            robot.kill();
            await once(robot, "exit");
        }
        if (catalog) { await catalog.close(); }
        await fs.rm(dir, { recursive: true, force: true });
    }

    try {
        await fs.mkdir(files);
        catalog = await startFixture({ dbPath: path.join(dir, "robot.db") });
        robot = spawn("python3", [path.join(__dirname, "map-save-robot-fixture.py"), files, catalog.dbPath], {
            stdio: ["ignore", "pipe", "inherit"],
            cwd: path.join(__dirname, "../../robot"),
            env: { ...process.env, PYTHONPATH: path.join(__dirname, "../../robot"), PYTHONDONTWRITEBYTECODE: "1" }
        });
        const lines = createInterface({ input: robot.stdout });
        const port = await new Promise((resolve, reject) => {
            lines.once("line", resolve);
            robot.once("error", reject);
            robot.once("exit", code => reject(new Error("Preview fixture exited with code " + code)));
        });
        lines.close();
        const robotOrigin = "http://127.0.0.1:" + port;
        app = await setup({ AUTH_DB_PATH: path.join(dir, "auth.db"), WORKSPACE_PREVIEW_ORIGIN: robotOrigin, MAPS_UPSTREAM_ORIGIN: catalog.origin });
        const account = registerBody();
        const registration = await request(app.base, "/api/auth/register", { body: account, jar: app.jar });
        if (registration.status !== 201) { throw new Error("Could not register the synthetic account"); }
        return { app, account, catalog, files, robotOrigin, close };
    } catch (error) {
        await close();
        throw error;
    }
}

if (require.main === module) {
    startSaveFixture().then(fixture => {
        process.stdout.write(fixture.app.base + "\n");
        process.on("SIGTERM", () => { void fixture.close(); });
    }).catch(error => { console.error(error); process.exitCode = 1; });
}

module.exports = { startSaveFixture };
