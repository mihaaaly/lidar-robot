# LiDAR robot

![Raspberry Pi 5](https://img.shields.io/badge/Raspberry_Pi-5-167D89?style=flat-square&labelColor=252D34)
![ROS 2 Jazzy](https://img.shields.io/badge/ROS_2-Jazzy-167D89?style=flat-square&labelColor=252D34)
![Node.js 22.16 or newer](https://img.shields.io/badge/Node.js-22.16%2B-167D89?style=flat-square&labelColor=252D34)

A Raspberry Pi 5 mobile robot with a browser-based **Sensor Workspace**. Use it to view live LiDAR scans, build and save a map, preview a route, or drive manually. The robot runs the web server and ROS 2 stack on board. The client only needs a browser.

**Route planning does not move the robot.** On a localized saved map, a separate confirmation and start command enable [supervised navigation](lidar-robot/docs/workspace-live.md#felügyelt-célkövetés-mentett-térképen). Live SLAM remains preview-only. There is no automatic return home.

[Try it locally](#try-it-locally) · [Deploy on the Pi](#deploy-on-the-pi) · [Verified features](lidar-robot/docs/project/STATUS.md) · [Demo checklist](lidar-robot/docs/project/ROADMAP.md)

![Sensor Workspace showing a 360° LiDAR scan, distance rings and the nearest obstacle at 1.21 m](assets/sensor-workspace-demo.png)

*Sensor Workspace in demo mode. The radar and telemetry use sample data; manual driving is disabled.*

## What works today

| Feature | What to expect |
| --- | --- |
| Sign-in and map selection | The Node.js server protects pages and APIs. Selecting a catalog entry opens it in the Workspace without changing the robot’s active map. |
| Live telemetry | View LiDAR scans, pose, odometry and IMU data. If the preview service is unavailable, Live Mode reports that it is offline rather than showing sample data. |
| Mapping | Build a SLAM map and save a snapshot to the catalog. Saving does not switch the planning map. |
| Route planning | Preview a path on the live SLAM map or localize on a saved map and plan there. |
| Supervised navigation | Confirm each saved-map goal separately. Tight turns can stall; check the robot before replanning. |
| Manual control | Hold a direction to drive. A separate robot-side watchdog handles lost commands. |

**Demo goal:** Repeat the full workflow on the Pi after a restart. Supervised motion is optional; reliable turns have not been verified.

## Try it locally

Run each command block from the **repository root**, next to this README. Neither option requires ROS 2 or a robot.

### Authenticated web app with a sample catalog

Use **Node.js 22.16 or newer** and Bash. No `npm install` or frontend build is required. Start the two processes in separate terminals.

**Terminal 1 — sample catalog** (stands in for Node-RED):

```bash
cd lidar-robot/server
node test/map-upstream-fixture.js
```

**Terminal 2 — web server** (uses a fresh temporary account database):

```bash
cd lidar-robot/server
AUTH_PORT=8787 AUTH_DB_PATH="$(mktemp -d)/auth.db" \
  MAPS_UPSTREAM_ORIGIN=http://127.0.0.1:1880 node server.js
```

1. Open [the sign-in page](http://127.0.0.1:8787/auth.html#/auth) and create a local account.
2. Select **Lab 2 / North Wing** and click **Open in Sensor Workspace**.
3. Refresh the page. The selected map name and base point should remain visible. **Live Mode will be offline** because the sample catalog does not simulate ROS sensors.

Stop both processes with `Ctrl+C`. Running the second command again creates a new database. For persistent accounts, omit `AUTH_DB_PATH` to use `lidar-robot/server/data/auth.db`.

### Static UI demo

For a quick look at the sample maps and radar, use Python 3 instead of Node.js:

```bash
python3 -m http.server 8080 --bind 127.0.0.1 --directory lidar-robot/web/public
```

Open [the demo](http://127.0.0.1:8080/auth.html#/auth) and use fictitious credentials. The demo stores session state in the browser. **It provides no access control and must not be used to serve the robot UI.**

## Deploy on the Pi

The target platform is a **Raspberry Pi 5 running Ubuntu 24.04 ARM64 and ROS 2 Jazzy**, with an RPLiDAR, MPU6050 IMU and two encoder-equipped DC motors driven by a DRV8833.

1. Review the [parts list and system setup](lidar-robot/docs/hardware-parts.md). Check the sensor connections and serial permissions before starting ROS 2.
2. Follow the [deployment guide](lidar-robot/deploy/README.md) to configure `/etc/lidar-auth.env`, create the first account and enable `lidar-auth.service`. Disable public registration (`ALLOW_REGISTRATION=0`) on the robot.
3. Configure the Node-RED map catalog and ROS 2 services. Check [live telemetry and mapping](lidar-robot/docs/workspace-live.md) before enabling [manual control](lidar-robot/docs/workspace-manual-control.md). Keep motor power disconnected for the optional stationary Nav2 test.
4. Open `http://<PI_IP>:8080` on a trusted LAN. The Node service does not provide TLS. If using Nginx, proxy to Node rather than serving `web/public` directly. Do not run the legacy `webui.service` alongside `lidar-auth.service`.

## How the services connect

The browser talks to **one Node.js server**. It checks the session before forwarding requests to the robot. The Workspace does not connect directly to rosbridge.

```mermaid
flowchart TD
    Browser[Sensor Workspace] -->|HTTP| Web[Node.js session gate]
    Web -->|Map catalog| Catalog[Node-RED]
    Web -->|Loopback HTTP| Preview[Workspace preview]
    Web -->|Unix socket| Manual[Manual control]
    Catalog -->|Read| DB[(robot.db)]
    Preview -->|Save map metadata| DB
    Preview --> Planning[ROS 2 · SLAM and Nav2]
    Manual --> Shared[Shared drive control]
    Planning -->|Confirmed goal only| Shared
    Shared --> Drive[ROS 2 · Motor controller]
```

The preview service saves map metadata to the same database that Node-RED reads. Manual control and supervised navigation share a single motor command publisher and cannot run together.

| Service | Endpoint | Role |
| --- | --- | --- |
| Node.js | `:8080` on the Pi, `:8787` locally | Web UI, SQLite-backed sessions and authenticated APIs |
| Node-RED | `127.0.0.1:1880` from Node | Saved map catalog and legacy automation |
| Workspace preview | `127.0.0.1:19190` | ROS 2 telemetry, mapping, Nav2 path previews and supervised goals |
| Manual control | Private Unix socket | Separate hold-to-drive commands |
| rosbridge / Foxglove | `:9090` / `:8765` | Legacy tools and developer diagnostics |

**Catalog error?** Check that the catalog service is running and `MAPS_UPSTREAM_ORIGIN` matches its address, then click **Retry**. Server mode never substitutes demo maps. A working catalog does not imply a live sensor connection.

## Development

| Directory | Start here |
| --- | --- |
| [`lidar-robot/web/`](lidar-robot/web/README.md) | Edit the served UI in `public/src/`, not the obsolete `web/src/` stub. |
| [`lidar-robot/server/`](lidar-robot/server/README.md) | HTTP routes, sessions, account CLI, backups and tests. |
| [`lidar-robot/robot/`](lidar-robot/robot/) | ROS 2 launch files, preview service, manual control and Node-RED flows. |
| [`lidar-robot/deploy/`](lidar-robot/deploy/README.md) | Environment template, systemd units and maintenance procedures. |
| [`lidar-robot/docs/`](lidar-robot/docs/) | Technical guides and project milestones, mostly in Hungarian. |

Before changing an endpoint, ROS topic or data format, update the [interface contract](lidar-robot/docs/interface.md). See the [architecture](lidar-robot/docs/architecture.md) for data flow and storage, and the [test course](lidar-robot/docs/test-course-map.md) for navigation trials.

### Checks before pushing

Follow the [type-check setup](lidar-robot/server/README.md#quality-gate) first. Then run the local checks from the repository root:

```bash
cd lidar-robot/server
npm run check && npm run coverage && npm run typecheck
```

Coverage runs the Node.js test suite and requires 90% line and 75% branch coverage. For a test-only run, use `npm test` in the same directory. Keep credentials, environment files and runtime databases out of Git.
