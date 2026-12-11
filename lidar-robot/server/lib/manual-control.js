"use strict";

const net = require("node:net");

const DEADLINE_MS = 200;
const MAX_REPLY_BYTES = 512;
const CONTROL_ID = /^[a-f0-9]{32}$/;
const DIRECTIONS = new Set(["forward", "backward", "left", "right"]);
const CONFLICTS = new Set(["control_busy", "control_expired"]);

function matchesKeys(value, keys) {
    return value !== null && typeof value === "object" && !Array.isArray(value) &&
        Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function isControlId(value) {
    return typeof value === "string" && value.length === 32 && CONTROL_ID.test(value);
}

function parseCommand(value) {
    if (!value || typeof value !== "object") {
        return null;
    }

    switch (value.action) {
        case "claim":
            return matchesKeys(value, ["action", "generation"]) && isControlId(value.generation) ? value : null;
        case "heartbeat":
            return matchesKeys(value, ["action", "lease", "direction"]) &&
                isControlId(value.lease) && DIRECTIONS.has(value.direction) ? value : null;
        case "release":
            return matchesKeys(value, ["action", "lease"]) && isControlId(value.lease) ? value : null;
        case "stop":
            return matchesKeys(value, ["action"]) ? value : null;
        default:
            return null;
    }
}

function unavailable() {
    return { status: 503, error: "control_unavailable" };
}

function parseReply(action, line) {
    if (!line.endsWith("\n") || line.indexOf("\n") !== line.length - 1) {
        return unavailable();
    }

    let reply;

    try {
        reply = JSON.parse(line);
    } catch {
        return unavailable();
    }

    if (matchesKeys(reply, ["error"]) && CONFLICTS.has(reply.error)) {
        return { status: 409, error: reply.error };
    }

    let valid;

    if (action === "status") {
        valid = matchesKeys(reply, ["ready", "busy", "generation"]) && typeof reply.ready === "boolean" &&
            typeof reply.busy === "boolean" && isControlId(reply.generation);
    } else if (action === "claim") {
        valid = matchesKeys(reply, ["lease"]) && isControlId(reply.lease);
    } else {
        valid = matchesKeys(reply, ["ok"]) && reply.ok === true;
    }

    return valid ? { status: 200, value: reply } : unavailable();
}

/**
 * @param {string} socketPath
 * @param {{action: string}} message
 * @returns {Promise<{status: number, error?: string, value?: object}>}
 */
function requestControl(socketPath, message) {
    if (!socketPath) {
        return Promise.resolve(unavailable());
    }

    return new Promise((resolve) => {
        const socket = net.createConnection({ path: socketPath });
        /** @type {Buffer[]} */
        const chunks = [];
        let size = 0;
        let done = false;
        const timer = setTimeout(() => finish(unavailable()), DEADLINE_MS);

        function finish(result) {
            if (done) {
                return;
            }

            done = true;
            clearTimeout(timer);
            socket.destroy();
            resolve(result);
        }

        socket.on("error", () => finish(unavailable()));
        socket.on("close", () => finish(unavailable()));
        socket.once("connect", () => socket.write(JSON.stringify(message) + "\n"));
        socket.on("data", (chunk) => {
            size += chunk.length;
            if (size > MAX_REPLY_BYTES) {
                finish(unavailable());
            } else {
                chunks.push(chunk);
            }
        });
        socket.once("end", () => finish(parseReply(message.action, Buffer.concat(chunks).toString("utf8"))));
    });
}

module.exports = { parseCommand, requestControl };
