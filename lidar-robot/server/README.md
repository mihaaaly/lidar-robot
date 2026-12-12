# server/ — auth backend and web host

Zero-dependency Node.js service that provides the real, server-side session
for the LiDAR robot web UI. It serves `/api/auth/*` and the read-only `/api/maps`, hosts the static
files from `../web/public`, and gates the protected pages server-side.

- **Runtime:** Node.js **>= 22.16** (`node:sqlite` and its `backup()` API).
- **Dependencies:** none. No `npm install`, no build step.
- **Database:** one SQLite file (WAL), default `server/data/auth.db`.
- **Ports:** `8787` locally, `8080` on the Raspberry Pi (the existing URL).
- **TLS:** not included. Designed for a trusted LAN; `COOKIE_SECURE` and
  `TRUST_PROXY` are ready for a future Nginx + TLS reverse proxy.

The static demo (`webui.service`, `python3 -m http.server`) still works and does
not need this service; the demo login is client-side only. Node marks the HTML
it serves so the frontend knows to use the real API. API failures never switch
a Node-served page to demo authentication.

---

## Running locally

```bash
cd lidar-robot/server
AUTH_PORT=8787 node server.js
# http://127.0.0.1:8787/auth.html#/auth
```

The first start creates `server/data/auth.db` (directory `0700`, file `0600`).
Registration is enabled by default locally. Without `MAPS_UPSTREAM_ORIGIN`, the
signed-in map selector shows a catalog error instead of demo maps.

### Try the catalog without the Raspberry Pi

From `lidar-robot/server`, run these in two terminals:

```bash
# Terminal 1: synthetic Node-RED response on loopback
node test/map-upstream-fixture.js

# Terminal 2: Node service with an isolated auth DB
AUTH_PORT=8787 AUTH_DB_PATH=/tmp/lidar-dev/auth.db \
  MAPS_UPSTREAM_ORIGIN=http://127.0.0.1:1880 node server.js
```

1. `curl -i http://127.0.0.1:8787/api/maps` returns `401` without a session.
2. Open `http://127.0.0.1:8787/auth.html#/auth`, register a local account, and
   select **Lab 2 / North Wing**. Click **Open in Sensor Workspace** and reload:
   the name and base point are unchanged.
3. Stop the fixture and reload the selector. It shows an error, not demo maps.
   Restart the fixture and click **Retry** to restore the catalog.
4. For the independent static demo, serve `lidar-robot/web/public` with
   `python3 -m http.server 8080 --bind 127.0.0.1` and sign in at
   `http://127.0.0.1:8080/auth.html#/auth` with sample credentials. The four
   bundled maps and the sample radar appear without API requests. Use a
   separate hostname or browser profile if hosting anything less trusted:
   browsers share cookies across ports on the same host.

## Quality gate

```bash
npm test          # node:test, temp DBs (touches no real data)
npm run coverage  # same tests + 90% line / 75% branch thresholds (fails below)
npm run check     # syntax checks for the server, browser scripts and tests
npm run typecheck # tsc -p . (checkJs, strictNullChecks) — needs tsc installed
```

The map-save integration test uses Python 3.10+ to run the real loopback preview
with a simulated grid. It needs no ROS installation. Type checking uses TypeScript
is installed transiently and **never** added to `package.json`, so the service stays
dependency-free at runtime:

```bash
npm install --no-save --no-package-lock typescript@5 @types/node@22
```

Run the quality gate locally before every push; there is no GitHub Actions workflow:

```bash
# From the repository root:
cd lidar-robot/server
npm run check && npm run coverage && npm run typecheck
```

All three commands must pass before pushing. Coverage also runs the full test suite.
When changing Node compatibility, repeat the checks on Node 22 and 24.
Type checking deliberately excludes `test/` for now — the test helpers are dynamic
fixtures; the server code is what is checked.

```bash
npm test          # node --test test/*.test.js
npm run test:api  # integration tests only
node --check server.js
```

Tests use `node:test` and the built-in `fetch`; they need no dependencies and
write their temp databases outside `server/data`.

The optional Chromium smoke tests cover auth, offline and demo modes, and
Workspace behavior using local fixtures (no Pi, ROS, or motors). With an
existing `playwright-core` installation and its Chromium binaries, run:

```bash
PLAYWRIGHT_CORE=/absolute/path/to/playwright-core npm run test:browser
```

---

## Configuration

Every variable has a default. An invalid value stops the process with a readable
message instead of leaving a half-running service.

| Variable | Default | Description |
| :--- | :--- | :--- |
| `NODE_ENV` | `production` | `development` only changes log verbosity today. |
| `AUTH_HOST` | `127.0.0.1` | Bind address. Pi: `0.0.0.0`; behind Nginx: `127.0.0.1`. |
| `AUTH_PORT` | `8787` | Port. Pi: `8080`. |
| `AUTH_DB_PATH` | `./data/auth.db` | SQLite file, relative to `server/`. |
| `WEB_ROOT` | `../web/public` | Static web root, relative to `server/`. |
| `PUBLIC_ORIGIN` | empty | Empty → derived from the request `Host` (recommended on the Pi: the address can change over DHCP). Set it only for a fixed address, e.g. `http://192.168.1.22:8080`. |
| `MAPS_UPSTREAM_ORIGIN` | empty | Optional HTTP(S) origin at `127.0.0.1` or `[::1]`, with optional port; no credentials, path, query or fragment. Example: `http://127.0.0.1:1880`. |
| `WORKSPACE_PREVIEW_ORIGIN` | empty | Optional loopback-only HTTP(S) origin for the stationary preview (same restrictions as the maps origin). Pi example: `http://127.0.0.1:19190`. |
| `WORKSPACE_SHARED_DRIVE` | empty | Set to `1` only when the same Workspace process arbitrates manual and saved-map drive commands. Never enable with a standalone manual adapter. |
| `MANUAL_CONTROL_SOCKET` | empty | Private Unix socket for the manual adapter (absolute path, at most 107 bytes). The manual-control deployment sets it in `lidar-auth.service`. |
| `TRUST_PROXY` | `0` | `1` only behind a trusted reverse proxy (uses `X-Forwarded-For`). |
| `COOKIE_SECURE` | `0` | `1` only with HTTPS. |
| `ALLOW_REGISTRATION` | `1` | `0` → `403 registration_disabled` (recommended on the Pi). |
| `SESSION_REMEMBER_DAYS` | `7` | Remember-me session length. |
| `SESSION_HOURS` | `24` | Non-remember session length. |
| `LOGIN_IP_LIMIT` | `20` | Login attempts / IP / window. |
| `LOGIN_EMAIL_LIMIT` | `10` | Login attempts / email / window. |
| `LOGIN_WINDOW_MIN` | `15` | Login rate-limit window (minutes). |
| `REGISTER_IP_LIMIT` | `10` | Register attempts / IP / window. |
| `REGISTER_WINDOW_MIN` | `60` | Register rate-limit window (minutes). |
| `BODY_LIMIT_BYTES` | `16384` | JSON body limit. |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error`, `silent`. |
| `SCRYPT_N` | `16384` | Test-only reduction; production keeps 16384. |

Startup validation rejects a missing `WEB_ROOT`, an invalid port/origin, a bad
`ALLOW_REGISTRATION` value and Node older than 22.16. Warnings are logged for
`COOKIE_SECURE=1` with an `http://` origin and for `TRUST_PROXY=1` on `0.0.0.0`.

---

## API

All responses are JSON (`application/json; charset=utf-8`), `Cache-Control:
no-store`, with security headers (`nosniff`, `X-Frame-Options: DENY`,
`Referrer-Policy: no-referrer`, `Permissions-Policy`). Every response also sets
the readable `lidar_backend=1` marker cookie (1 day).

Errors use the envelope:

```json
{
  "error": {
    "code": "validation_error",
    "message": "Check the highlighted fields.",
    "fields": { "email": "Enter a valid email address." },
    "requestId": "8f0c1a2b3c4d5e6f"
  }
}
```

`fields` is present only for validation errors; `requestId` appears in every
error and in the `X-Request-Id` response header.

| Method | Path | Purpose |
| :--- | :--- | :--- |
| `GET`/`HEAD` | `/api/auth/health` | `{service:"lidar-auth",status:"ok",version,time}`; `503` on DB failure. |
| `POST` | `/api/auth/register` | `{name,email,password,consent}` → `201 {user,expiresAt}`. |
| `POST` | `/api/auth/login` | `{email,password,remember}` → `200 {user,expiresAt}`. |
| `GET`/`HEAD` | `/api/auth/session` | `{authenticated:false}` or `{authenticated:true,user,expiresAt}`. |
| `POST` | `/api/auth/logout` | `{}` (empty body allowed) → `200 {ok:true}`; idempotent. |
| `GET` | `/api/maps` | Requires an active session. Returns `200 {maps:[{id,map_name,map_file,home_pose}]}` (possibly an empty list; `home_pose` is `{x,y,theta}` or `null`), `401 authentication_required` or `503 unavailable`. |
| `GET`/`POST` | `/api/workspace/manual-control` | Requires an active session. GET reports adapter status; POST accepts a bounded JSON command with an exact same-origin header. See [manual control](../docs/workspace-manual-control.md). |
| `POST` | `/api/workspace/mode` | Authenticated mode switch. Use `{mode:"planning"}` for current SLAM or add `mapId` (catalog ID only) to localize on a saved map. Check telemetry for readiness. |
| `POST` | `/api/workspace/save-map` | Requires an active session and the preview and catalog origins. Accepts `{name,epoch}` with no query. Returns `200 {map}` only after the current Mapping grid is saved and confirmed in the catalog; `409` name taken, `422` no savable grid, `503` unable to confirm. |
| `POST` | `/api/workspace/navigation` | Requires an active session, an exact same-origin JSON request and `WORKSPACE_PREVIEW_ORIGIN`. Proxies only `{op:"start"|"keepalive"|"stop",...}` ticket operations to the configured navigation profile. No query string and no free-form motion fields. |

For `/api/maps`, the Node service reads the raw Node-RED list at the configured
origin. It forwards no incoming cookies, headers or query, and follows no
redirects. The entire upstream request has a 2 s deadline and a 256 KiB
response limit. Only the filename is returned, not an internal path or link.
IDs are SHA-256 hashes of the exact name with a `catalog-` prefix; duplicate
names are a source error. The deployed response and loopback access on the Pi
have not been verified.

Validation messages match the frontend: name 2–80 characters, email pattern and
max 254 characters, password 12–1024 with a number and a non-alphanumeric,
consent strictly `true`.

Status codes: `400` validation/invalid JSON/bad request, `401` invalid
credentials, `403` registration disabled or forbidden origin, `404` unknown API
path, `405` wrong method (+`Allow`), `409` conflict (email taken, command
rejected, navigation disabled), `413` body too large, `415` non-JSON body,
`429` rate limit (+`Retry-After`), `500` internal error, `503` database or
upstream unavailable.

### CSRF rules

- `POST` requires `Content-Type: application/json` (else `415`).
- If `Origin` is present it must exactly match `PUBLIC_ORIGIN` or
  `http://<Host>`; `Sec-Fetch-Site: cross-site` is always rejected.
- No CORS headers; same-origin only.

### Cookies

| Cookie | HttpOnly | Max-Age | Purpose |
| :--- | :---: | :--- | :--- |
| `lidar_session` | yes | remember: 7 days; else session cookie | Raw session token (32 bytes base64url). |
| `lidar_auth` | no | remaining TTL; session cookie when not remembered | Readable hint for the frontend guard. |
| `lidar_backend` | no | 1 day, refreshed on every response | Legacy marker; frontend mode is determined by the served HTML. |

All cookies are host-only, `Path=/`, `SameSite=Lax`; `Secure` follows
`COOKIE_SECURE`. The raw token is never stored in the database (only its
SHA-256 hex) and never written to logs.

---

## Database

Schema v1 (`PRAGMA user_version = 1`), created in one transaction on first
start:

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  email         TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  name          TEXT    NOT NULL,
  password_hash TEXT    NOT NULL,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
) STRICT;

CREATE TABLE sessions (
  token_hash TEXT    PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  remember   INTEGER NOT NULL DEFAULT 0,
  ip         TEXT,
  user_agent TEXT
) STRICT;
```

- Emails are stored trimmed and lowercased; timestamps are milliseconds.
- Passwords use scrypt (`N=16384, r=8, p=1`, 16-byte salt, 64-byte key) stored
  as `scrypt$N$r$p$<salt-base64>$<hash-base64>`.
- Sessions expire absolutely (no sliding); remember sessions live 7 days, others
  24 hours. At most 10 sessions per user, oldest pruned. Expired rows are
  deleted at startup and every 15 minutes.
- DB directory `0700`, DB file `0600`; the service and CLI set `umask 077`
  before SQLite creates the `-wal` / `-shm` files, and the systemd unit sets
  `UMask=0077` as well.
- A database whose `user_version` is newer than the service supports is
  refused at startup, so an older build cannot write into a newer schema.

---

## Admin CLI

Runs with the same config/db/password modules as the service and works while the
service is running (WAL + busy timeout). Passwords come from stdin.

```bash
# create
read -rsp "Password: " PW; echo
printf '%s' "$PW" | node bin/users.js add \
  --email alex@example.com --name "Alex Morgan" --password-stdin
unset PW

# list (id, email, name, created; never hashes)
node bin/users.js list

# reset a password (revokes every session of the user)
read -rsp "New password: " PW; echo
printf '%s' "$PW" | node bin/users.js passwd \
  --email alex@example.com --password-stdin
unset PW

# delete (needs --yes; sessions cascade)
node bin/users.js remove --email alex@example.com --yes

# consistent online backup
node bin/users.js backup --out /path/auth-YYYY-MM-DD.db
```

The backup contains password hashes: keep it `0600` and treat it like the
database. Restore: stop the service, remove stale `-wal`/`-shm` files, copy the
backup over `auth.db`, fix owner/mode, start the service.

On the Pi use the `deploy/lidar-auth-users.sh` wrapper, which loads
`/etc/lidar-auth.env` and runs the CLI as the service user:

```bash
sudo -u admin /usr/local/bin/lidar-auth-users list
```

---

## Static hosting and the page gate

| Path | Gate |
| :--- | :--- |
| `/`, `/index.html`, `/workspace.html` | valid session, else `302 /auth.html#/auth` |
| `/auth.html` | public; redirects to `/` only with a session **and** the `lidar_auth` hint |
| `/src/*`, `/assets/*`, `/js/*`, `/mock/*` | public |
| `/favicon.ico` | `204` |
| anything else | `404` (no SPA fallback, no directory listing) |

Static responses only allow `GET`/`HEAD` (`405` + `Allow: GET, HEAD`).
Path handling decodes and normalizes the path before routing, rejects NUL bytes,
dotfiles, traversal outside `WEB_ROOT` and symlink escapes (`realpath` prefix
check). HTML is `no-store`, assets are `no-cache` (revalidate; no ETag/304).

---

## Security notes

- scrypt is asynchronous; unknown emails run a dummy verification so timing does
  not reveal account existence.
- Passwords, tokens, cookie values and bodies are never logged. Logs are JSON
  lines on stdout (journald): `ts, level, event, method, path, status, ms, ip,
  userId, requestId, code`. `userId` is set for authenticated API calls **and**
  for pages served through the static gate; it stays `null` for anonymous
  requests.
- Rate limits are in-memory (restart resets them): login 20/IP and 10/email per
  15 minutes, register 10/IP per hour. `Retry-After` is always sent on `429`.
- `TRUST_PROXY=0` ignores `X-Forwarded-For` entirely, so a client cannot spoof
  its IP and bypass the IP limit.
- Security headers are always sent; HSTS is not (HTTP-only deployment) and there
  is no CSP in v1 because the UI uses inline scripts/styles and Google Fonts.
- Not protected by this service: `rosbridge` (`:9090`), Node-RED (`:1880`), and
  the LAN traffic itself (HTTP, no TLS). Use a trusted network or a later TLS
  reverse-proxy round.

The Workspace uses session-gated `GET /api/workspace/telemetry`
and origin-checked `POST /api/workspace/mode`, `/api/workspace/plan` and
`/api/workspace/navigation`. The preview cannot command velocity or proxy raw
ROS. Navigation is opt-in: only opaque ticket
operations (`start`, `keepalive`, `stop`) and an x/y goal are forwarded, and the
reply is reduced to the robot's navigation state. The bench must run on a
separate Node process with `MANUAL_CONTROL_SOCKET` unset; when that socket is
configured, `/api/workspace/navigation` normally fails closed with `409`
(`navigation_disabled`) instead of exposing a second motion path. The integrated
`WORKSPACE_SHARED_DRIVE=1` profile accepts only `drive:true` starts with
the ticket issued for the calculated route. The robot enforces mutual
exclusion, ticket validation and the operator heartbeat. Without a
preview upstream, telemetry reports `{configured:false}` and the preview POST
endpoints return `503`.
See [Workspace](../docs/workspace-live.md) for testing and [deploy](../deploy/README.md)
for the Raspberry Pi installation.
