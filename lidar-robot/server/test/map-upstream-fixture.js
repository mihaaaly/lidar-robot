"use strict";

/* ------------------------------------------------------------------
   Fixture: a fake map-catalog upstream for the /api/maps tests and for
   manual runs.

   It owns a small SQLite database (node:sqlite) whose `maps` table holds
   the raw rows the robot would keep, and serves them as a JSON array on
   GET /api/maps. The zero-dependency service is expected to normalize
   that payload, so the fixture deliberately keeps the internal columns
   (row id, is_active, notes) and the full on-disk map_file path.

   CLI:
     node test/map-upstream-fixture.js [--port 1880] [--host 127.0.0.1]
                                       [--db FILE] [--behavior NAME]
                                       [--rows N]

   Tests bind an ephemeral port (port 0) and either pick a named
   behavior or pass their own handler.
   ------------------------------------------------------------------ */

const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const FIXTURE_HOST = "127.0.0.1";
const FIXTURE_PORT = 1880;
const MAPS_PATH = "/api/maps";
const REDIRECT_TARGET_PATH = "/maps-target";
const RESPONSE_LIMIT_BYTES = 256 * 1024;
const SLOW_RESPONSE_MS = 300;

const USAGE = [
    "Usage: node test/map-upstream-fixture.js [options]",
    "",
    "  --host HOST        bind address (default 127.0.0.1)",
    "  --port PORT        port (default 1880, 0 = ephemeral)",
    "  --db FILE          SQLite file (default a temp file per process)",
    "  --behavior NAME    " + "see BEHAVIORS (default ok)",
    "  --rows N           seed N generated rows instead of DEFAULT_ROWS"
].join("\n");

/* Raw rows exactly as a robot-side exporter would hand them over:
   internal absolute paths, internal bookkeeping columns, no cleanup. */
const DEFAULT_ROWS = [
    {
        map_name: "Bay 1 - Loading Dock",
        map_file: "/var/lib/robot/maps/bay-1-loading-dock.yaml",
        home_x: 1.25,
        home_y: -0.5,
        home_theta: 0.7854,
        is_active: 1,
        notes: "surveyed 2026-10-02"
    },
    {
        map_name: "Lab 2 / North Wing",
        map_file: "C:\\robot\\maps\\lab-2-north-wing.yaml",
        home_x: 0,
        home_y: 0,
        home_theta: -1.5708,
        is_active: 0,
        notes: null
    },
    {
        map_name: "Warehouse A",
        map_file: "/opt/robot/maps/warehouse-a.yaml",
        home_x: 12.5,
        home_y: 3.75,
        home_theta: 3.1416,
        is_active: 1,
        notes: "legacy export"
    }
];

const SCHEMA_SQL = `
CREATE TABLE maps (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  map_name   TEXT    NOT NULL,
  map_file   TEXT    NOT NULL,
  home_x     REAL    NOT NULL,
  home_y     REAL    NOT NULL,
  home_theta REAL    NOT NULL,
  is_active  INTEGER NOT NULL DEFAULT 1,
  notes      TEXT
) STRICT;
`;

const RAW_SELECT =
    "SELECT id, map_name, map_file, home_x, home_y, home_theta, is_active, notes " +
    "FROM maps ORDER BY id";

function noop() {}

function jsonBytes(value) {
    return Buffer.from(JSON.stringify(value), "utf8");
}

function safeWrite(res, chunk) {
    if (res.writableEnded || res.destroyed) {
        return false;
    }

    try {
        return res.write(chunk);
    } catch (error) {
        return false;
    }
}

function safeEnd(res, chunk) {
    if (res.writableEnded || res.destroyed) {
        return;
    }

    try {
        res.end(chunk);
    } catch (error) {
        /* the client aborted first */
    }
}

function respondJson(res, status, value, headers) {
    const body = jsonBytes(value);

    if (res.headersSent) {
        safeEnd(res, body);
        return;
    }

    try {
        res.writeHead(status, Object.assign({
            "Content-Type": "application/json; charset=utf-8",
            "Content-Length": String(body.length)
        }, headers || {}));
        res.end(body);
    } catch (error) {
        /* the client aborted first */
    }
}

function respondRows(res, rows) {
    respondJson(res, 200, rows);
}

function respondText(res, status, text) {
    const body = Buffer.from(text, "utf8");

    try {
        res.writeHead(status, {
            "Content-Type": "text/plain; charset=utf-8",
            "Content-Length": String(body.length)
        });
        res.end(body);
    } catch (error) {
        /* the client aborted first */
    }
}

/* Chunked (no Content-Length) response so the byte counter in the
   service, not a declared header, has to enforce the limit. */
function respondChunked(res, body, chunkSize) {
    const size = chunkSize || 8192;
    let offset = 0;

    function pump() {
        while (offset < body.length) {
            if (res.destroyed || res.writableEnded) {
                return;
            }

            const chunk = body.subarray(offset, offset + size);
            let flushed;

            offset += chunk.length;

            try {
                flushed = res.write(chunk);
            } catch (error) {
                return;
            }

            if (!flushed) {
                res.once("drain", pump);
                return;
            }
        }

        safeEnd(res);
    }

    try {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    } catch (error) {
        return;
    }

    pump();
}

/* Deterministic generated rows, used for the size-limit tests and for
   the CLI's --rows flag. */
function makeRows(count, prefix) {
    const rows = [];

    for (let i = 0; i < count; i += 1) {
        const label = String(i + 1).padStart(4, "0");

        rows.push({
            map_name: (prefix || "Warehouse aisle") + " " + label,
            map_file: "/var/lib/robot/maps/warehouse-aisle-" + label + ".yaml",
            home_x: i * 0.5,
            home_y: i === 0 ? 0 : i * -0.25,
            home_theta: 0,
            is_active: i % 2,
            notes: "seed row"
        });
    }

    return rows;
}

/* A catalog that stays just below the 256 KiB limit, and one that
   crosses it, both generated from the real serializer. */
function makeLargeCatalog(options) {
    const opts = options || {};
    const margin = 4096;
    let count = opts.count || 1000;

    if (opts.overLimit) {
        while (jsonBytes(makeRows(count)).length <= RESPONSE_LIMIT_BYTES + margin) {
            count += 100;
        }
    } else {
        while (jsonBytes(makeRows(count)).length > RESPONSE_LIMIT_BYTES - margin) {
            count -= 50;

            if (count <= 0) {
                throw new Error("Cannot build a catalog below the response limit");
            }
        }
    }

    const rows = makeRows(count);

    return { rows: rows, bytes: jsonBytes(rows).length };
}

function createCatalogDb(options) {
    const opts = options || {};
    const dbPath = opts.dbPath || ":memory:";
    const db = new DatabaseSync(dbPath);

    db.exec("PRAGMA foreign_keys = ON;");
    db.exec(SCHEMA_SQL);

    insertMapRows(db, opts.rows || DEFAULT_ROWS);

    return { db: db, dbPath: dbPath };
}

function insertMapRows(db, rows) {
    const statement = db.prepare(
        "INSERT INTO maps (map_name, map_file, home_x, home_y, home_theta, is_active, notes) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?)"
    );

    rows.forEach(function (row) {
        statement.run(
            row.map_name,
            row.map_file,
            row.home_x,
            row.home_y,
            row.home_theta,
            row.is_active === undefined ? 1 : row.is_active,
            row.notes === undefined ? null : row.notes
        );
    });
}

function readMapRows(db) {
    return db.prepare(RAW_SELECT).all();
}

/* Named upstream behaviors. Each one gets (res, ctx) where ctx.rows()
   returns the current raw rows from the fixture database. */
const BEHAVIORS = {
    ok(res, ctx) {
        respondRows(res, ctx.rows());
    },
    empty(res) {
        respondRows(res, []);
    },
    non200(res) {
        respondJson(res, 500, { error: "catalog unavailable" });
    },
    noContent(res) {
        try {
            res.writeHead(204);
            res.end();
        } catch (error) {
            /* the client aborted first */
        }
    },
    malformed(res) {
        respondText(res, 200, "this is not a json catalog");
    },
    objectPayload(res, ctx) {
        respondJson(res, 200, { maps: ctx.rows() });
    },
    nullRow(res) {
        respondJson(res, 200, [null]);
    },
    missingName(res, ctx) {
        const rows = ctx.rows();

        rows[0].map_name = "   ";
        respondJson(res, 200, rows);
    },
    nameNotString(res, ctx) {
        const rows = ctx.rows();

        rows[0].map_name = 42;
        respondJson(res, 200, rows);
    },
    missingFile(res, ctx) {
        const rows = ctx.rows();

        rows[1].map_file = "";
        respondJson(res, 200, rows);
    },
    badPose(res, ctx) {
        const rows = ctx.rows();

        rows[0].home_x = "1.25";
        respondJson(res, 200, rows);
    },
    duplicate(res, ctx) {
        const rows = ctx.rows();

        rows.push(Object.assign({}, rows[0], { map_file: "/var/lib/robot/maps/other.yaml" }));
        respondJson(res, 200, rows);
    },
    redirect(res) {
        try {
            res.writeHead(302, { Location: REDIRECT_TARGET_PATH, "Content-Length": "0" });
            res.end();
        } catch (error) {
            /* the client aborted first */
        }
    },
    stall(res) {
        /* headers never arrive */
    },
    stallBody(res) {
        try {
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        } catch (error) {
            return;
        }

        safeWrite(res, Buffer.from("[{\"map_name\":\"Half a catal", "utf8"));
        /* the rest never arrives */
    },
    slow(res, ctx) {
        ctx.setTimeout(function () {
            respondRows(res, ctx.rows());
        }, SLOW_RESPONSE_MS);
    },
    declaredTooLarge(res) {
        const body = Buffer.alloc(RESPONSE_LIMIT_BYTES + 1, 0x20);

        try {
            res.writeHead(200, {
                "Content-Type": "application/json; charset=utf-8",
                "Content-Length": String(body.length)
            });
        } catch (error) {
            return;
        }

        safeWrite(res, body);
        safeEnd(res);
    },
    chunkedTooLarge(res) {
        respondChunked(res, jsonBytes(makeLargeCatalog({ overLimit: true }).rows));
    },
    chunkedWithinLimit(res) {
        respondChunked(res, jsonBytes(makeLargeCatalog().rows));
    }
};

function resolveBehavior(behavior) {
    if (typeof behavior === "function") {
        return behavior;
    }

    const name = behavior || "ok";
    const handler = BEHAVIORS[name];

    if (!handler) {
        throw new Error(
            "Unknown fixture behavior \"" + name + "\" (known: " +
            Object.keys(BEHAVIORS).join(", ") + ")"
        );
    }

    return handler;
}

async function startFixture(options) {
    const opts = options || {};
    const host = opts.host || FIXTURE_HOST;
    let behavior = resolveBehavior(opts.behavior);
    const catalog = createCatalogDb({ dbPath: opts.dbPath, rows: opts.rows });
    const requests = [];
    const hitCounts = new Map();
    const timers = new Set();

    const ctx = {
        db: catalog.db,
        dbPath: catalog.dbPath,
        rows() {
            return readMapRows(catalog.db);
        },
        setTimeout(callback, delayMs) {
            const timer = setTimeout(function () {
                timers.delete(timer);
                callback();
            }, delayMs);

            timers.add(timer);
            return timer;
        }
    };

    const server = http.createServer(function (req, res) {
        const rawUrl = String(req.url || "");
        const url = new URL(rawUrl, "http://" + (req.headers.host || host));

        requests.push({
            method: req.method,
            url: rawUrl,
            pathname: url.pathname,
            search: url.search,
            headers: Object.assign({}, req.headers)
        });
        hitCounts.set(url.pathname, (hitCounts.get(url.pathname) || 0) + 1);

        req.on("error", noop);
        res.on("error", noop);

        if (url.pathname === REDIRECT_TARGET_PATH) {
            respondRows(res, ctx.rows());
            return;
        }

        if (url.pathname !== MAPS_PATH) {
            respondJson(res, 404, { error: "not_found" });
            return;
        }

        try {
            const result = behavior(res, ctx);

            if (result && typeof result.then === "function") {
                result.catch(function (error) {
                    respondJson(res, 500, { error: String(error && error.message) });
                });
            }
        } catch (error) {
            respondJson(res, 500, { error: String(error && error.message) });
        }
    });

    server.keepAliveTimeout = 1000;

    await new Promise(function (resolve, reject) {
        server.once("error", reject);
        server.listen(opts.port === undefined ? 0 : opts.port, host, function () {
            server.removeListener("error", reject);
            resolve();
        });
    });

    const port = server.address().port;

    return {
        server: server,
        host: host,
        port: port,
        origin: "http://" + (host.indexOf(":") === -1 ? host : "[" + host + "]") + ":" + port,
        db: catalog.db,
        dbPath: catalog.dbPath,
        requests: requests,
        behaviors: Object.keys(BEHAVIORS),
        rows() {
            return readMapRows(catalog.db);
        },
        hits(pathname) {
            return hitCounts.get(pathname) || 0;
        },
        hitPaths() {
            return Array.from(hitCounts.keys());
        },
        setBehavior(next) {
            behavior = resolveBehavior(next);
        },
        async close() {
            timers.forEach(function (timer) {
                clearTimeout(timer);
            });
            timers.clear();

            await new Promise(function (resolve) {
                server.close(function () {
                    resolve();
                });

                if (typeof server.closeAllConnections === "function") {
                    server.closeAllConnections();
                }
            });

            try {
                catalog.db.close();
            } catch (error) {
                /* already closed */
            }
        }
    };
}

function parseArgs(argv) {
    const options = {
        host: FIXTURE_HOST,
        port: FIXTURE_PORT,
        dbPath: null,
        behavior: "ok",
        rows: null,
        help: false
    };

    for (let i = 0; i < argv.length; i += 1) {
        const arg = String(argv[i]);
        const separator = arg.indexOf("=");
        const flag = separator === -1 ? arg : arg.slice(0, separator);

        function value() {
            if (separator !== -1) {
                return arg.slice(separator + 1);
            }

            i += 1;
            return argv[i];
        }

        if (flag === "--help" || flag === "-h") {
            options.help = true;
        } else if (flag === "--host") {
            options.host = String(value());
        } else if (flag === "--port") {
            const port = Number(value());

            if (!Number.isInteger(port) || port < 0 || port > 65535) {
                throw new Error("--port must be an integer between 0 and 65535");
            }

            options.port = port;
        } else if (flag === "--db") {
            options.dbPath = path.resolve(String(value()));
        } else if (flag === "--behavior") {
            options.behavior = String(value());
        } else if (flag === "--rows") {
            const rows = Number(value());

            if (!Number.isInteger(rows) || rows < 1) {
                throw new Error("--rows must be a positive integer");
            }

            options.rows = rows;
        } else {
            throw new Error("Unknown argument: " + arg);
        }
    }

    return options;
}

async function main(argv) {
    const options = parseArgs(argv);

    if (options.help) {
        process.stdout.write(USAGE + "\n");
        return null;
    }

    const dbPath = options.dbPath ||
        path.join(os.tmpdir(), "lidar-maps-fixture-" + process.pid + ".db");

    if (options.dbPath) {
        fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }

    const fixture = await startFixture({
        host: options.host,
        port: options.port,
        dbPath: dbPath,
        behavior: options.behavior,
        rows: options.rows ? makeRows(options.rows) : undefined
    });

    process.stdout.write(JSON.stringify({
        listening: fixture.origin,
        path: MAPS_PATH,
        behavior: options.behavior,
        db: fixture.dbPath,
        maps: fixture.rows().length
    }) + "\n");

    let closing = false;

    async function shutdown() {
        if (closing) {
            return;
        }

        closing = true;
        await fixture.close();
        process.exit(0);
    }

    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);

    return fixture;
}

module.exports = {
    BEHAVIORS,
    DEFAULT_ROWS,
    FIXTURE_HOST,
    FIXTURE_PORT,
    MAPS_PATH,
    REDIRECT_TARGET_PATH,
    RESPONSE_LIMIT_BYTES,
    createCatalogDb,
    makeLargeCatalog,
    makeRows,
    parseArgs,
    readMapRows,
    respondChunked,
    respondJson,
    respondRows,
    startFixture
};

if (require.main === module) {
    main(process.argv.slice(2)).catch(function (error) {
        process.stderr.write("map-upstream-fixture: " + (error && error.message) + "\n");
        process.exit(1);
    });
}
