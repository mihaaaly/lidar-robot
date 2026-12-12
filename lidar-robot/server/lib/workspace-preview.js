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
   /api/workspace prefix: /telemetry, /mode, /plan, /navigation and /save-map.

   /navigation is the one command with a hard 1 s deadline: the browser
   re-sends it as a keepalive, so a slow reply is worse than a 503.
   ------------------------------------------------------------------ */

const TELEMETRY_LIMIT_BYTES = 8 * 1024 * 1024;
const COMMAND_LIMIT_BYTES = 256 * 1024;
const TELEMETRY_TIMEOUT_MS = 1800;
const COMMAND_TIMEOUT_MS = 3000;
const PLAN_TIMEOUT_MS = 12000;
const NAVIGATION_TIMEOUT_MS = 1000;

const MAX_REVISION = 1000000000;
const MAX_EPOCH_LENGTH = 64;
const MAX_PATH_POSES = 4096;
const COORDINATE_LIMIT = 1000;

const MODES = ["idle", "mapping", "planning"];
const STATES = ["idle", "starting", "ready", "error"];

/* Navigation ticket lifecycle as the robot reports it. */
const NAVIGATION_PATH = "/navigation";
const NAVIGATION_LIMIT_BYTES = 4 * 1024;
const NAVIGATION_STATES = [
    "unavailable",
    "ready",
    "submitting",
    "accepted",
    "canceling",
    "canceled",
    "succeeded",
    "failed",
    "stopped"
];
const NAVIGATION_OPS = ["start", "keepalive", "stop"];

/* ticket and owner are opaque 32-character lowercase hex ids, epoch is
   the robot-side 16-character lowercase hex Telemetry epoch. */
const NAVIGATION_ID_PATTERN = /^[0-9a-f]{32}$/;
const NAVIGATION_EPOCH_PATTERN = /^[0-9a-f]{16}$/;

/* Catalog map ids are opaque "catalog-" + sha256(map name) hex strings
   built by lib/maps.js. They name a map, never a file or a path. */
const MAP_ID_PATTERN = /^catalog-[0-9a-f]{64}$/;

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

/* Sorted key comparison, so a request has exactly the documented shape
   and no smuggled extra field. */
function hasExactKeys(value, keys) {
    const expected = keys.slice().sort();
    const actual = Object.keys(value).sort();

    if (expected.length !== actual.length) {
        return false;
    }

    return expected.every(function (key, index) {
        return key === actual[index];
    });
}

/* A finite metre value inside the map bounds the planner already uses. */
function isCoordinate(value) {
    return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= COORDINATE_LIMIT;
}

function isNavigationId(value) {
    return typeof value === "string" && NAVIGATION_ID_PATTERN.test(value);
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

/* POST /api/workspace/mode accepts exactly one of two shapes:

     { mode }
     { mode: "planning", mapId: "catalog-<sha256>" }

   A map id is only meaningful for planning, and it stays an opaque
   catalog id: no filename, no path and no extra key ever crosses the
   boundary. Without mapId the wire format is exactly what it was. The
   robot re-checks the id against its own map database. */
function parseModeRequest(body) {
    if (!isPlainObject(body)) {
        return null;
    }

    if (hasExactKeys(body, ["mode"])) {
        if (MODES.indexOf(body.mode) === -1) {
            return null;
        }

        return { mode: body.mode };
    }

    if (!hasExactKeys(body, ["mode", "mapId"]) || body.mode !== "planning" ||
        typeof body.mapId !== "string" || !MAP_ID_PATTERN.test(body.mapId)) {
        return null;
    }

    return { mode: "planning", mapId: body.mapId };
}

/* Save only the current mapping epoch. The display name is not a path. */
function parseSaveMapRequest(body) {
    if (!isPlainObject(body) || !hasExactKeys(body, ["name", "epoch"]) ||
        typeof body.name !== "string" || body.name !== body.name.trim() ||
        !body.name || [...body.name].length > 80 || /[\u0000-\u001f\u007f-\u009f]|\p{Cs}/u.test(body.name) ||
        typeof body.epoch !== "string" || !EPOCH_PATTERN.test(body.epoch)) {
        return null;
    }

    return { name: body.name, epoch: body.epoch };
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

    if (!isCoordinate(body.x) || !isCoordinate(body.y)) {
        return null;
    }

    return { x: body.x, y: body.y };
}

/* POST /api/workspace/navigation accepts exactly three shapes:

     { op: "start", ticket, owner, epoch, mapRevision, x, y }
     { op: "keepalive", ticket, owner }
     { op: "stop", ticket }

   No orientation, no velocity and no free-form fields: the goal is the
   same x/y the planner already accepts, and ticket/owner/epoch are
   opaque ids that are never interpreted here. The returned object is
   rebuilt key by key, so only these fields ever reach the robot. */
function parseNavigationRequest(body) {
    if (!isPlainObject(body) || typeof body.op !== "string") {
        return null;
    }

    if (NAVIGATION_OPS.indexOf(body.op) === -1 || !isNavigationId(body.ticket)) {
        return null;
    }

    if (body.op === "stop") {
        if (!hasExactKeys(body, ["op", "ticket"])) {
            return null;
        }

        return { op: "stop", ticket: body.ticket };
    }

    if (!isNavigationId(body.owner)) {
        return null;
    }

    if (body.op === "keepalive") {
        if (!hasExactKeys(body, ["op", "ticket", "owner"])) {
            return null;
        }

        return { op: "keepalive", ticket: body.ticket, owner: body.owner };
    }

    const keys = ["op", "ticket", "owner", "epoch", "mapRevision", "x", "y"];
    if (body.drive === true) { keys.push("drive"); }
    if (!hasExactKeys(body, keys)) {
        return null;
    }

    if (typeof body.epoch !== "string" || !NAVIGATION_EPOCH_PATTERN.test(body.epoch)) {
        return null;
    }

    /* 0 is the telemetry "no map" value and cannot be a navigation target. */
    if (!Number.isInteger(body.mapRevision) || body.mapRevision < 1 || body.mapRevision > MAX_REVISION) {
        return null;
    }

    if (!isCoordinate(body.x) || !isCoordinate(body.y)) {
        return null;
    }

    return {
        op: "start",
        ...(body.drive === true ? { drive: true } : {}),
        ticket: body.ticket,
        owner: body.owner,
        epoch: body.epoch,
        mapRevision: body.mapRevision,
        x: body.x,
        y: body.y
    };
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
    const telemetry = {
        epoch: epoch,
        revision: revision,
        mode: mode,
        state: state,
        messages: normalized
    };

    /* The navigation block is optional: an older robot without the
       ticket worker simply never sends it, and the telemetry shape stays
       exactly what it was. */
    if (body.navigation !== undefined) {
        telemetry.navigation = normalizeNavigationTelemetry(body.navigation);
    }
    if (body.mode === "planning" && (body.planningMapId === null ||
        (typeof body.planningMapId === "string" && MAP_ID_PATTERN.test(body.planningMapId)))) {
        telemetry.planningMapId = body.planningMapId;
    }
    if (typeof body.mapSaveReady === "boolean") {
        telemetry.mapSaveReady = body.mapSaveReady;
    }

    return telemetry;
}

/* A goal pose from the robot: null when localization has none, otherwise
   exactly x/y/yaw and nothing else. yaw is left unwrapped, so the
   robot's own normalization is the only source of truth. */
function normalizeNavigationPose(pose) {
    if (pose === null) {
        return null;
    }

    if (!isPlainObject(pose) || !hasExactKeys(pose, ["x", "y", "yaw"])) {
        throw new PreviewError("unavailable");
    }

    if (!isCoordinate(pose.x) || !isCoordinate(pose.y) ||
        typeof pose.yaw !== "number" || !Number.isFinite(pose.yaw)) {
        throw new PreviewError("unavailable");
    }

    return { x: pose.x, y: pose.y, yaw: pose.yaw };
}

/* telemetry.navigation = { state, ticket, mapRevision, pose }.
   mapRevision 0 means "no map loaded"; unknown or partial blocks are an
   upstream protocol error, not something to guess about. */
function normalizeNavigationTelemetry(value) {
    if (!isPlainObject(value)) {
        throw new PreviewError("unavailable");
    }

    if (NAVIGATION_STATES.indexOf(value.state) === -1) {
        throw new PreviewError("unavailable");
    }

    if (!isNavigationId(value.ticket)) {
        throw new PreviewError("unavailable");
    }

    const mapRevision = value.mapRevision;

    if (!Number.isInteger(mapRevision) || mapRevision < 0 || mapRevision > MAX_REVISION) {
        throw new PreviewError("unavailable");
    }

    return {
        state: value.state,
        ticket: value.ticket,
        ...(value.drive === true ? { drive: true } : {}),
        mapRevision: mapRevision,
        pose: normalizeNavigationPose(value.pose)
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

/* POST /navigation answers exactly one thing: the current state. Any
   other upstream field (ticket echo, debug text, timestamps) is dropped. */
function normalizeNavigationReply(body) {
    if (!isPlainObject(body) || NAVIGATION_STATES.indexOf(body.state) === -1) {
        throw new PreviewError("unavailable");
    }

    return { state: body.state };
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

/* target is the parsed request: { mode } or { mode, mapId }. The payload
   is rebuilt here, so a map id only travels when the client sent one. */
async function sendMode(origin, target) {
    const payload = target.mapId === undefined
        ? { mode: target.mode }
        : { mode: target.mode, mapId: target.mapId };
    const body = await requestJson(
        origin,
        "POST",
        "/mode",
        payload,
        COMMAND_TIMEOUT_MS,
        COMMAND_LIMIT_BYTES
    );

    return normalizeModeReply(body, target.mode);
}

async function sendNavigation(origin, target) {
    const body = await requestJson(
        origin,
        "POST",
        NAVIGATION_PATH,
        target,
        NAVIGATION_TIMEOUT_MS,
        NAVIGATION_LIMIT_BYTES
    );

    return normalizeNavigationReply(body);
}

async function sendSaveMap(origin, target) {
    const body = await requestJson(origin, "POST", "/save-map", target, 5000, 4096);
    if (!isPlainObject(body) || typeof body.map_file !== "string" || !/^map-[a-z0-9_]{1,32}\.yaml$/.test(body.map_file)) {
        throw new PreviewError("unavailable");
    }
    return body.map_file;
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
    NAVIGATION_LIMIT_BYTES,
    NAVIGATION_OPS,
    NAVIGATION_PATH,
    NAVIGATION_STATES,
    NAVIGATION_TIMEOUT_MS,
    PreviewError,
    STATES,
    TELEMETRY_LIMIT_BYTES,
    TELEMETRY_TIMEOUT_MS,
    TOPICS,
    fetchTelemetry,
    normalizeNavigationReply,
    normalizeNavigationTelemetry,
    parseModeRequest,
    parseNavigationRequest,
    parsePlanRequest,
    parseSaveMapRequest,
    parseTelemetryQuery,
    sendMode,
    sendNavigation,
    sendPlan,
    sendSaveMap
};
