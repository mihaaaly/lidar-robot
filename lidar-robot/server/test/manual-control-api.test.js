"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { loadConfig } = require("../lib/config");
const sessions = require("../lib/sessions");
const { makeConfig, registerBody, request, startApp } = require("./helpers");

const ENDPOINT = "/api/workspace/manual-control";
const GENERATION = "a".repeat(32);
const LEASE = "b".repeat(32);

async function fixture(t, { reply, configured = true } = {}) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lidar-manual-api-"));
    const socketPath = path.join(dir, "control.sock");
    const commands = [];
    const sockets = new Set();
    const server = net.createServer((socket) => {
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
        socket.on("error", () => {});
        let data = "";
        socket.on("data", (chunk) => {
            data += chunk.toString("utf8");
            if (!data.endsWith("\n")) {
                return;
            }

            const command = JSON.parse(data);
            commands.push(command);
            if (reply) {
                reply(command, socket);
                return;
            }

            const response = command.action === "status" ? { ready: true, busy: false, generation: GENERATION }
                : command.action === "claim" ? { lease: LEASE } : { ok: true };
            socket.end(JSON.stringify(response) + "\n");
        });
    });
    let ctx;
    t.after(async () => {
        if (ctx) await ctx.stop();
        for (const socket of sockets) socket.destroy();
        await new Promise((resolve) => server.close(resolve));
        await fs.rm(dir, { recursive: true, force: true });
        if (ctx) await fs.rm(path.dirname(ctx.config.dbPath), { recursive: true, force: true });
    });
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, resolve);
    });
    ctx = await startApp(makeConfig({ MANUAL_CONTROL_SOCKET: configured ? socketPath : "" }));
    return { ...ctx, commands };
}

async function signIn(ctx) {
    const result = await request(ctx.base, "/api/auth/register", { jar: ctx.jar, body: registerBody() });
    assert.equal(result.status, 201);
    return sessions.hashSessionToken(ctx.jar.get("lidar_session"));
}

test("manual control is opt-in and accepts only an absolute Linux socket path", () => {
    assert.equal(loadConfig({}).config.manualControlSocket, "");
    assert.throws(() => loadConfig({ MANUAL_CONTROL_SOCKET: "./control.sock" }), /MANUAL_CONTROL_SOCKET/);
    assert.throws(() => loadConfig({ MANUAL_CONTROL_SOCKET: "/" + "é".repeat(54) }), /MANUAL_CONTROL_SOCKET/);
});

test("authentication, exact Origin, JSON and strict allow-list precede any adapter contact", async (t) => {
    const ctx = await fixture(t);
    const stop = { action: "stop" };
    const unauthorized = await request(ctx.base, ENDPOINT);
    assert.equal(unauthorized.status, 401);
    assert.equal(unauthorized.json.error.message, "Sign in to use manual control.");
    assert.equal((await request(ctx.base, ENDPOINT, { body: stop })).status, 401);
    await signIn(ctx);
    const send = (options) => request(ctx.base, ENDPOINT, { jar: ctx.jar, ...options });
    assert.equal((await send({ method: "PUT" })).status, 405);
    assert.equal((await send({ body: stop, noOrigin: true })).status, 403);
    assert.equal((await send({ body: stop, headers: { Origin: "http://other.test" } })).status, 403);
    assert.equal((await send({ body: stop, headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
    assert.equal((await send({ body: stop, headers: { "Content-Type": "text/plain" } })).status, 415);
    assert.equal((await send({ body: " ".repeat(257) })).status, 413);
    for (const body of [
        { action: "claim", generation: GENERATION + "\n" },
        { action: "claim", generation: GENERATION, owner: "c".repeat(64) },
        { action: "heartbeat", lease: LEASE, direction: "up" },
        { action: "heartbeat", lease: LEASE, direction: "forward", linear: 100 },
        { action: "stop", topic: "/cmd_vel" }, { action: "status" }, null, []
    ]) {
        assert.equal((await send({ body })).status, 400);
    }
    assert.deepEqual(ctx.commands, []);
});

test("forwards only allow-listed commands, derives ownership from session and never exposes it", async (t) => {
    const ctx = await fixture(t);
    const owner = await signIn(ctx);
    const get = await request(ctx.base, ENDPOINT, { jar: ctx.jar });
    assert.deepEqual(get.json, { ready: true, busy: false, generation: GENERATION });
    assert.equal(get.headers.get("cache-control"), "no-store");
    const post = async (body, expected) => {
        const result = await request(ctx.base, ENDPOINT, { jar: ctx.jar, body });
        assert.equal(result.status, 200);
        assert.deepEqual(result.json, expected);
    };
    await post({ action: "claim", generation: GENERATION }, { lease: LEASE });
    for (const direction of ["forward", "backward", "left", "right"]) {
        await post({ action: "heartbeat", lease: LEASE, direction }, { ok: true });
    }
    await post({ action: "release", lease: LEASE }, { ok: true });
    await post({ action: "stop" }, { ok: true });
    assert.deepEqual(ctx.commands, [
        { action: "status" }, { action: "claim", generation: GENERATION, owner },
        ...["forward", "backward", "left", "right"].map((direction) => ({ action: "heartbeat", lease: LEASE, direction, owner })),
        { action: "release", lease: LEASE, owner }, { action: "stop" }
    ]);
    const logout = await request(ctx.base, "/api/auth/logout", { jar: ctx.jar, body: {} });
    assert.equal(logout.status, 200);
    assert.equal((await request(ctx.base, ENDPOINT, { jar: ctx.jar, body: { action: "heartbeat", lease: LEASE, direction: "right" } })).status, 401);
    assert.equal(ctx.commands.length, 8);
});

test("returns conflict and fails closed on malformed, oversized or stalled adapter replies", async (t) => {
    const ctx = await fixture(t, { reply: (command, socket) => {
        if (command.action === "claim") socket.end('{"error":"control_busy"}\n');
        if (command.action === "heartbeat") socket.end('{"error":"control_expired"}\n');
        if (command.action === "status") socket.end('{"ready":true,"email":"secret-fixture"}\n');
        if (command.action === "release") socket.end("x".repeat(513));
        // STOP is deliberately left open to test the hard deadline.
    } });
    await signIn(ctx);
    for (const [body, status, code] of [
        [{ action: "claim", generation: GENERATION }, 409, "control_busy"],
        [{ action: "heartbeat", lease: LEASE, direction: "left" }, 409, "control_expired"],
        [undefined, 503, "control_unavailable"],
        [{ action: "release", lease: LEASE }, 503, "control_unavailable"],
        [{ action: "stop" }, 503, "control_unavailable"]
    ]) {
        const result = await request(ctx.base, ENDPOINT, { jar: ctx.jar, body });
        assert.equal(result.status, status);
        assert.equal(result.json.error.code, code);
        assert.equal(result.text.includes("secret-fixture"), false);
    }
});

test("without opt-in even authenticated requests cannot reach an adapter", async (t) => {
    const ctx = await fixture(t, { configured: false });
    await signIn(ctx);
    const result = await request(ctx.base, ENDPOINT, { jar: ctx.jar });
    assert.equal(result.status, 503);
    assert.equal(result.json.error.code, "control_unavailable");
    assert.deepEqual(ctx.commands, []);
});
