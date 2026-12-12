"use strict";

const { createHash } = require("node:crypto");
const { basename } = require("node:path");

const RESPONSE_LIMIT_BYTES = 256 * 1024;
const REQUEST_TIMEOUT_MS = 2000;

function normalizeCatalog(rows) {
    if (!Array.isArray(rows)) {
        throw new Error("Expected map rows");
    }

    const names = new Set();

    return rows.map(function (row) {
        if (!row || typeof row.map_name !== "string" || !row.map_name.trim() ||
            typeof row.map_file !== "string" || !row.map_file.trim()) {
            throw new Error("Invalid map row");
        }

        const pose = [row.home_x, row.home_y, row.home_theta];
        const noBase = pose.every(value => value === null);
        if (!noBase && !pose.every(Number.isFinite)) {
            throw new Error("Invalid map base");
        }

        const name = row.map_name;
        const file = basename(row.map_file.replace(/\\/g, "/"));

        if (!file.trim() || file === "." || file === ".." || names.has(name)) {
            throw new Error("Invalid filename or duplicate map name");
        }

        names.add(name);

        return {
            id: "catalog-" + createHash("sha256").update(name).digest("hex"),
            map_name: name,
            map_file: file,
            home_pose: noBase ? null : { x: row.home_x, y: row.home_y, theta: row.home_theta }
        };
    });
}

async function loadCatalog(origin) {
    const response = await fetch(new URL("/api/maps", origin), {
        headers: { Accept: "application/json" },
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });

    if (response.status !== 200 || !response.body ||
        Number(response.headers.get("Content-Length")) > RESPONSE_LIMIT_BYTES) {
        await response.body?.cancel();
        throw new Error("Invalid map response");
    }

    // Count bytes as received, including for chunked or decoded responses.
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;

    while (true) {
        const { done, value } = await reader.read();

        if (done) {
            break;
        }

        size += value.byteLength;

        if (size > RESPONSE_LIMIT_BYTES) {
            await reader.cancel();
            throw new Error("Map response too large");
        }

        chunks.push(value);
    }

    return normalizeCatalog(JSON.parse(Buffer.concat(chunks, size).toString("utf8")));
}

module.exports = { loadCatalog };
