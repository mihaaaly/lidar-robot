"use strict";

const http = require("node:http");
const https = require("node:https");

/* ------------------------------------------------------------------
   Loopback client for the stationary workspace preview service.

   The preview service is a local Python process that owns the ROS
   subscriptions and the path planner. It is opt-in: without
   WORKSPACE_PREVIEW_ORIGIN the browser only ever sees
   { configured: false } and the command routes stay unavailable.

   Everything crossing this boundary is rebuilt here, never forwarded:

   - the client query is validated and re-encoded (after, epoch),
   - request headers are a fixed Accept/Content-Type pair (no cookies,
     no client headers, no credentials),
   - redirects are not followed and every request has a deadline,
   - responses are size-limited JSON and are normalized field by field,
     so unknown upstream keys never reach the browser.

   The internal API uses the same paths as the browser ones minus the
   /api/workspace prefix: /telemetry, /mode and /plan.
   ------------------------------------------------------------------ */

const TELEMETRY_LIMIT_BYTES = 8 * 1024 * 1024;
const COMMAND_LIMIT_BYTES = 256 * 1024;
const TELEMETRY_TIMEOUT_MS = 1800;
const COMMAND_TIMEOUT_MS = 3000;
const PLAN_TIMEOUT_MS = 12000;

const MAX_REVISION = 1000000000;
const MAX_EPOCH_LENGTH = 64;
const MAX_PATH_POSES = 4096;
const COORDINATE_LIMIT = 1000;

const MODES = ["idle", "mapping", "planning"];
const STATES = ["idle", "starting", "ready", "error"];

/* Read-only topics the workspace page may display. Anything else, and
   anything that could command the robot, is rejected upstream. */
const TOPICS = [
    "/map",
    "/scan",
    "/odom",
    "/imu/data_raw",
    "/amcl_pose",
    "/tf",
    "/tf_static"
];

/* The epoch is opaque, but it has to survive a URL round trip and stay
   bounded: printable ASCII, no spaces or control characters. */
const EPOCH_PATTERN = /^[!-~]{1,64}$/;
const AFTER_PATTERN = /^\d{1,10}$/;

/* kind: "unavailable" (503), "rejected" (409) or "invalid" (422).
   The message never carries upstream text; the router decides the fixed
   client-facing string. */
class PreviewError extends Error {
    constructor(kind) {
        super(kind);
        this.name = "PreviewError";
        this.kind = kind;
    }
}

function isPlainObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

/* ------------------------------------------------- client input ---- */

/* Validates ?after=N&epoch=ID. Unknown or repeated parameters are a
   client error; an empty value counts as absent. */
function parseTelemetryQuery(searchParams) {
    const names = Array.from(searchParams.keys());

    if (names.length !== new Set(names).size) {
        return null;
    }

    for (const name of names) {
        if (name !== "after" && name !== "epoch") {
            return null;
        }
    }

    const query = {};
    const after = searchParams.get("after");
    const epoch = searchParams.get("epoch");

    if (after !== null && after !== "") {
        if (!AFTER_PATTERN.test(after)) {
            return null;
        }

        const revision = Number.parseInt(after, 10);

        if (revision > MAX_REVISION) {
            return null;
        }

        query.after = revision;
    }

    if (epoch !== null && epoch !== "") {
        if (!EPOCH_PATTERN.test(epoch)) {
            return null;
        }

        query.epoch = epoch;
    }

    return query;
}

function telemetryPath(query) {
    const params = new URLSearchParams();

    if (query.after !== undefined) {
        params.set("after", String(query.after));
    }

    if (query.epoch !== undefined) {
        params.set("epoch", query.epoch);
    }

    const suffix = params.toString();

    return suffix ? "/telemetry?" + suffix : "/telemetry";
}

/* POST /api/workspace/mode accepts exactly { mode }. */
function parseModeRequest(body) {
    if (!isPlainObject(body)) {
        return null;
    }

    const keys = Object.keys(body);

    if (keys.length !== 1 || keys[0] !== "mode" || MODES.indexOf(body.mode) === -1) {
        return null;
    }

    return { mode: body.mode };
}

/* POST /api/workspace/plan accepts exactly { x, y }: two finite metres
   inside the map bounds. No orientation, no velocity, no move command. */
function parsePlanRequest(body) {
    if (!isPlainObject(body)) {
        return null;
    }

    const keys = Object.keys(body).sort();

    if (keys.length !== 2 || keys[0] !== "x" || keys[1] !== "y") {
        return null;
    }

    if (typeof body.x !== "number" || typeof body.y !== "number") {
        return null;
    }

    if (!Number.isFinite(body.x) || !Number.isFinite(body.y)) {
        return null;
    }

    if (Math.abs(body.x) > COORDINATE_LIMIT || Math.abs(body.y) > COORDINATE_LIMIT) {
        return null;
    }

    return { x: body.x, y: body.y };
}

/* -------------------------------------------------- transport ----- */

function requestJson(origin, method, pathname, payload, timeoutMs, limit) {
    const url = new URL(pathname, origin);
    const client = url.protocol === "https:" ? https : http;
    const body = payload === null ? null : Buffer.from(JSON.stringify(payload));
    const headers = { Accept: "application/json" };

    if (body) {
        headers["Content-Type"] = "application/json";
        headers["Content-Length"] = body.length;
    }

    // Keep a fixed header set. fetch() adds Sec-Fetch-Mode, which the internal
    // preview service rejects to prevent direct browser access.
    return new Promise(function (resolve, reject) {
        function unavailable() { reject(new PreviewError("unavailable")); }

        const request = client.request(url, { method, headers, signal: AbortSignal.timeout(timeoutMs) }, function (response) {
            if (response.statusCode !== 200) {
                const kind = response.statusCode === 409 ? "rejected" : response.statusCode === 422 ? "invalid" : "unavailable";
                reject(new PreviewError(kind));
                response.destroy();
                return;
            }

            if (Number(response.headers["content-length"]) > limit) {
                unavailable();
                response.destroy();
                return;
            }

            const chunks = [];
            let size = 0;
            response.on("data", function (chunk) {
                size += chunk.length;
                if (size > limit) {
                    unavailable();
                    response.destroy();
                    return;
                }
                chunks.push(chunk);
            });
            response.on("error", unavailable);
            response.on("end", function () {
                try {
                    resolve(JSON.parse(Buffer.concat(chunks, size).toString("utf8")));
                } catch (error) {
                    unavailable();
                }
            });
        });
        request.on("error", unavailable);
        request.end(body);
    });
}

/* ---------------------------------------------------- normalizers -- */

function normalizeTelemetry(body) {
    if (!isPlainObject(body)) {
        throw new PreviewError("unavailable");
    }

    const epoch = body.epoch;
    const revision = body.revision;
    const mode = body.mode;
    const state = body.state;
    const messages = body.messages;

    if (typeof epoch !== "string" || !EPOCH_PATTERN.test(epoch)) {
        throw new PreviewError("unavailable");
    }

    if (!Number.isInteger(revision) || revision < 0 || revision > MAX_REVISION) {
        throw new PreviewError("unavailable");
    }

    if (MODES.indexOf(mode) === -1 || STATES.indexOf(state) === -1) {
        throw new PreviewError("unavailable");
    }

    if (!Array.isArray(messages) || messages.length > TOPICS.length) {
        throw new PreviewError("unavailable");
    }

    const seen = new Set();
    const normalized = messages.map(function (entry) {
        if (!isPlainObject(entry) || TOPICS.indexOf(entry.topic) === -1) {
            throw new PreviewError("unavailable");
        }

        if (seen.has(entry.topic) || !isPlainObject(entry.msg)) {
            throw new PreviewError("unavailable");
        }

        seen.add(entry.topic);

        return { topic: entry.topic, msg: entry.msg };
    });

    /* One message per topic is the latest revision of that topic. */
    return {
        epoch: epoch,
        revision: revision,
        mode: mode,
        state: state,
        messages: normalized
    };
}

function normalizeModeReply(body, requested) {
    if (!isPlainObject(body) || MODES.indexOf(body.mode) === -1) {
        throw new PreviewError("unavailable");
    }

    if (body.mode !== requested) {
        throw new PreviewError("unavailable");
    }

    return body.mode;
}

function normalizePlanReply(body) {
    if (!isPlainObject(body) || !isPlainObject(body.path)) {
        throw new PreviewError("unavailable");
    }

    const path = body.path;

    if (path.header !== undefined && !isPlainObject(path.header)) {
        throw new PreviewError("unavailable");
    }

    if (path.poses !== undefined && !Array.isArray(path.poses)) {
        throw new PreviewError("unavailable");
    }

    if (Array.isArray(path.poses) && (path.poses.length > MAX_PATH_POSES ||
        !path.poses.every(isPlainObject))) {
        throw new PreviewError("unavailable");
    }

    return path;
}

/* --------------------------------------------------------- API ----- */

async function fetchTelemetry(origin, query) {
    const body = await requestJson(
        origin,
        "GET",
        telemetryPath(query),
        null,
        TELEMETRY_TIMEOUT_MS,
        TELEMETRY_LIMIT_BYTES
    );

    return normalizeTelemetry(body);
}

async function sendMode(origin, mode) {
    const body = await requestJson(
        origin,
        "POST",
        "/mode",
        { mode: mode },
        COMMAND_TIMEOUT_MS,
        COMMAND_LIMIT_BYTES
    );

    return normalizeModeReply(body, mode);
}

async function sendPlan(origin, target) {
    const body = await requestJson(
        origin,
        "POST",
        "/plan",
        { x: target.x, y: target.y },
        PLAN_TIMEOUT_MS,
        COMMAND_LIMIT_BYTES
    );

    return normalizePlanReply(body);
}

module.exports = {
    COORDINATE_LIMIT,
    MAX_EPOCH_LENGTH,
    MAX_PATH_POSES,
    MAX_REVISION,
    MODES,
    PreviewError,
    STATES,
    TELEMETRY_LIMIT_BYTES,
    TELEMETRY_TIMEOUT_MS,
    TOPICS,
    fetchTelemetry,
    parseModeRequest,
    parsePlanRequest,
    parseTelemetryQuery,
    sendMode,
    sendPlan
};
