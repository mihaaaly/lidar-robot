"""Loopback contracts for telemetry, modes, map saves, planning and stationary navigation.

``Api`` holds the operations (testable in process); ``Server``/``Handler``
add: bind ``127.0.0.1``, JSON only, fixed error bodies, no CORS headers.  Direct
browser traffic is refused outright - ``Host`` must be the loopback address this
server bound (blocks DNS rebinding), and any ``Origin`` or ``Sec-Fetch-*`` header
(a browser always sends one) is rejected, so a web page cannot start a mode or
ask for a path.  Bounds match the Node proxy (8 MiB telemetry, 256 KiB / 4096
poses per path, ``|x|,|y| <= 1000`` m, ``after <= 10**9``).
"""

from __future__ import annotations

import http.server
import json
import logging
import math
import re
import sqlite3
import threading
from typing import Any
from urllib.parse import parse_qs, urlsplit

from .map_save import MAX_MAP_AGE, DuplicateName, MapStore, valid_name
from .ros import PlanError
from .telemetry import Telemetry, dumps, sanitize

MAX_TELEMETRY_BYTES = 8 * 1024 * 1024
MAX_REPLY_BYTES = 256 * 1024
MAX_POSES = 4096
MAX_COORD = 1000.0
MAX_BODY_BYTES = 64 * 1024
MAX_AFTER = 10**9
FREE_MAX = 65  # same occupancy threshold as the Workspace; Nav2 may reject costlier cells

MODES = ("idle", "mapping", "planning")
_EPOCH = re.compile(r"^[!-~]{1,64}$")  # printable ASCII, survives a URL round trip
_DIGITS = re.compile(r"^[0-9]{1,10}$")


class Grid:
    """Read-only view of a ``nav_msgs/OccupancyGrid`` in JSON form."""

    __slots__ = ("width", "height", "resolution", "origin_x", "origin_y", "frame_id", "data")

    def __init__(self, width, height, resolution, origin, frame_id, data):
        self.width, self.height, self.resolution = width, height, resolution
        self.origin_x, self.origin_y = origin
        self.frame_id, self.data = frame_id, data

    @classmethod
    def from_message(cls, message: Any) -> "Grid | None":
        if not isinstance(message, dict):
            return None
        info, cells = message.get("info"), message.get("data")
        if not isinstance(info, dict) or not isinstance(cells, list):
            return None
        try:
            width, height = int(info["width"]), int(info["height"])
            resolution = float(info["resolution"])
            origin_pose = info.get("origin") or {}
            position = origin_pose.get("position") or {}
            origin = (float(position.get("x", 0.0)), float(position.get("y", 0.0)))
            q = origin_pose.get("orientation") or {"x": 0, "y": 0, "z": 0, "w": 1}
            # The Nav2 static costmap used for planning is axis-aligned.
            axis_aligned = all(float(q[key]) == 0.0 for key in ("x", "y", "z")) and abs(float(q["w"])) == 1.0
            frame = message["header"]["frame_id"]
        except (AttributeError, KeyError, OverflowError, TypeError, ValueError):
            return None
        if not axis_aligned or frame != "map" or not all(map(math.isfinite, origin)):
            return None
        if width <= 0 or height <= 0 or not 0 < resolution < math.inf or len(cells) != width * height:
            return None
        return cls(width, height, resolution, origin, frame, cells)

    def occupancy(self, x: float, y: float) -> int | None:
        column = math.floor((x - self.origin_x) / self.resolution)
        row = math.floor((y - self.origin_y) / self.resolution)
        if not (0 <= column < self.width and 0 <= row < self.height):
            return None
        value = self.data[row * self.width + column]
        return value if type(value) is int and -1 <= value <= 100 else None

    def target_error(self, x: float, y: float) -> str | None:
        """Only a known free cell may be previewed as a target."""

        value = self.occupancy(x, y)
        if value is None:
            return "target_out_of_bounds"
        if value < 0:
            return "target_unknown"
        return "target_occupied" if value >= FREE_MAX else None

    def path_error(self, path: Any) -> str | None:
        """Every pose must stay in known free space: no unknown shortcut."""

        if not isinstance(path, dict):
            return "unreachable"
        frame = (path.get("header") or {}).get("frame_id")
        if frame != self.frame_id:
            return "unreachable"
        poses = path.get("poses")
        if not isinstance(poses, list) or len(poses) < 2:
            return "unreachable"
        if len(poses) > MAX_POSES:
            return "path_too_large"  # the proxy refuses more than 4096 poses
        for pose in poses:
            point = _position(pose)
            value = None if point is None else self.occupancy(*point)
            if value is None or value < 0 or value >= FREE_MAX:
                return "unreachable"
        return None


def _position(pose_stamped: Any) -> tuple[float, float] | None:
    pose = pose_stamped.get("pose") if isinstance(pose_stamped, dict) else None
    position = pose.get("position") if isinstance(pose, dict) else None
    if not isinstance(position, dict):
        return None
    x, y = position.get("x"), position.get("y")
    if isinstance(x, bool) or isinstance(y, bool) or not isinstance(x, (int, float)):
        return None
    if not isinstance(y, (int, float)):
        return None
    return (float(x), float(y)) if abs(x) <= MAX_COORD and abs(y) <= MAX_COORD else None


def parse_target(payload: Any) -> tuple[float, float] | None:
    """Two finite metres and nothing else: no orientation, no velocity."""

    if not isinstance(payload, dict) or set(payload) != {"x", "y"}:
        return None
    target = []
    for key in ("x", "y"):
        value = payload.get(key)
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            return None
        if abs(value) > MAX_COORD or not math.isfinite(value):
            return None
        target.append(float(value))
    return target[0], target[1]


class Api:
    def __init__(self, config: Any, telemetry: Telemetry, supervisor: Any, ros: Any = None,
                 log: logging.Logger | None = None, *, navigation: Any = None,
                 map_store: MapStore | None = None) -> None:
        self._config, self._telemetry, self._supervisor, self._ros = config, telemetry, supervisor, ros
        self._log = log or logging.getLogger("preview.api")
        self._plan_lock = threading.Lock()
        self._navigation = navigation
        self._map_store = map_store

    def close(self) -> None:
        if self._navigation is not None:
            self._navigation.close()

    def telemetry(self, after: int = 0, epoch: str | None = None) -> tuple[int, dict]:
        mode, state = self._supervisor.status()
        snapshot = self._telemetry.collect(after, epoch)
        messages = list(snapshot.messages)
        body = {"configured": True, "epoch": snapshot.epoch, "revision": snapshot.revision,
                "mode": mode, "state": state, "messages": messages}
        if mode == "planning" and state in ("ready", "error") and getattr(self._config, "live_planning", False):
            body["planningMapId"] = self._supervisor.planning_map_id
        if self._navigation is not None and (not getattr(self._config, "live_planning", False)
                                              or body.get("planningMapId")):
            body["navigation"] = self._navigation.status(snapshot.epoch, snapshot.map_revision)
        if self._map_store is not None:
            live_epoch, _, sample = self._telemetry.map_sample(MAX_MAP_AGE)
            body["mapSaveReady"] = ((mode, state) == ("mapping", "ready") and
                                    live_epoch == snapshot.epoch and sample is not None)
        while True:
            if len(dumps(body).encode()) <= MAX_TELEMETRY_BYTES or not messages:
                return 200, body
            self._log.warning("telemetry over the byte cap; dropping a topic")
            messages.pop()

    def mode(self, payload: Any) -> tuple[int, dict]:
        if (isinstance(payload, dict) and set(payload) == {"mode", "mapId"} and
                payload["mode"] == "planning" and isinstance(payload["mapId"], str) and
                re.fullmatch(r"catalog-[0-9a-f]{64}", payload["mapId"]) and
                self._map_store and getattr(self._config, "live_planning", False)):
            try:
                path = self._map_store.lookup(payload["mapId"])
            except (OSError, sqlite3.Error, ValueError):
                return 503, {"error": "unavailable"}
            if path is None:
                return 422, {"error": "unknown_map"}
            request = self._supervisor.request if self._navigation is None else self._navigation.change_mode
            result = request("planning", map_yaml=path, map_id=payload["mapId"])
            if result is None:
                return 409, {"error": "navigation_active"}
            if not result:
                return 503, {"error": "shutting_down"}
            return 200, {"mode": "planning"}
        if not isinstance(payload, dict) or set(payload) != {"mode"}:
            return 422, {"error": "invalid_body"}
        mode = payload["mode"]
        if mode not in MODES:
            return 422, {"error": "invalid_mode"}
        result = (self._supervisor.request(mode) if self._navigation is None
                  else self._navigation.change_mode(mode))
        if result is None:
            return 409, {"error": "navigation_active"}
        if not result:
            return 503, {"error": "shutting_down"}
        # Answer now: the transition may take much longer than the 3 s deadline.
        return 200, {"mode": mode}

    def save_map(self, payload: Any) -> tuple[int, dict]:
        if (not isinstance(payload, dict) or set(payload) != {"name", "epoch"} or
                not valid_name(payload["name"]) or not isinstance(payload["epoch"], str) or
                not _EPOCH.fullmatch(payload["epoch"])):
            return 422, {"error": "invalid_body"}
        if self._map_store is None:
            return 503, {"error": "unavailable"}
        if self._supervisor.status() != ("mapping", "ready"):
            return 422, {"error": "not_ready"}
        epoch, _, sample = self._telemetry.map_sample(MAX_MAP_AGE)
        # Recheck after capture: a pending mode change cannot turn a planning
        # map into a saved scan. Subsequent changes don't affect the snapshot.
        if epoch != payload["epoch"] or self._supervisor.status() != ("mapping", "ready"):
            return 422, {"error": "not_ready"}
        grid = Grid.from_message(sample)
        if grid is None:
            return 422, {"error": "invalid_map"}
        try:
            file = self._map_store.save(payload["name"], grid)
        except DuplicateName:
            return 409, {"error": "duplicate_name"}
        except ValueError:
            return 422, {"error": "invalid_map"}
        except (OSError, sqlite3.Error):
            self._log.exception("could not persist the live map")
            return 503, {"error": "unavailable"}
        return 200, {"map_file": file}

    def plan(self, payload: Any) -> tuple[int, dict]:
        if self._supervisor.status() != ("planning", "ready"):
            return 409, {"error": "not_ready"}
        if not self._plan_lock.acquire(blocking=False):
            return 409, {"error": "busy"}
        try:
            if self._navigation is not None and self._navigation.active():
                return 409, {"error": "navigation_active"}
            return self._plan(payload)
        finally:
            self._plan_lock.release()

    def navigation(self, payload: Any) -> tuple[int, dict]:
        if self._navigation is None:
            return 404, {"error": "not_found"}
        # A separate ComputePathToPose request must not preempt the BT's planner.
        if isinstance(payload, dict) and payload.get("op") == "start":
            if not self._plan_lock.acquire(blocking=False):
                return 409, {"error": "busy"}
            try:
                return self._navigation.command(payload)
            finally:
                self._plan_lock.release()
        return self._navigation.command(payload)

    def _plan(self, payload: Any) -> tuple[int, dict]:
        target = parse_target(payload)
        if target is None:
            return 422, {"error": "invalid_target"}
        epoch, revision, message = self._telemetry.map_sample()
        drive = getattr(self._config, "manual_socket", None) and self._supervisor.planning_map_id
        if drive:
            ticket = self._navigation.planning_ticket()
            if not ticket:
                return 409, {"error": "navigation_conflict"}
        grid = Grid.from_message(message)
        if grid is None:
            return 409, {"error": "not_ready"}  # cannot prove the target is free
        problem = grid.target_error(*target)
        if problem:
            return 422, {"error": problem}
        try:
            path = sanitize(self._ros.compute_path(*target, self._config.plan_timeout))
        except PlanError as exc:
            return 422, {"error": exc.code}
        except Exception:
            self._log.exception("planner call failed")
            return 422, {"error": "unreachable"}
        if self._supervisor.status() != ("planning", "ready") or epoch != self._telemetry.collect().epoch:
            return 409, {"error": "not_ready"}  # the runtime changed under the call
        problem = grid.path_error(path)
        if problem:
            self._log.info("planner returned an unusable path: %s", problem)
            return 422, {"error": problem}
        if drive:
            ticket = self._navigation.prepare_route(ticket, (epoch, revision), target, path["poses"])
            if not ticket:
                return 409, {"error": "not_ready"}
            path["ticket"] = ticket
        if len(dumps({"path": path}).encode()) > MAX_REPLY_BYTES:
            return 422, {"error": "path_too_large"}  # never truncate a path
        return 200, {"path": path}


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "lidar-preview"

    def setup(self) -> None:
        self.request.settimeout(5.0)
        super().setup()

    def version_string(self) -> str:
        return self.server_version

    def do_GET(self) -> None:  # noqa: N802 - http.server API
        if not self._guard():
            return
        parts = urlsplit(self.path)
        if parts.path != "/telemetry":
            return self._reply(404, {"error": "not_found"})
        query = parse_qs(parts.query, keep_blank_values=True)
        if any(key not in ("after", "epoch") or len(values) != 1 for key, values in query.items()):
            return self._reply(400, {"error": "invalid_query"})
        after, raw_after = 0, query.get("after")
        if raw_after is not None:
            if not _DIGITS.match(raw_after[0]) or int(raw_after[0]) > MAX_AFTER:
                return self._reply(400, {"error": "invalid_query"})
            after = int(raw_after[0])
        epoch = query.get("epoch", [None])[0]
        if epoch is not None and not _EPOCH.match(epoch):
            return self._reply(400, {"error": "invalid_query"})
        self._reply(*self.server.api.telemetry(after, epoch))  # type: ignore[attr-defined]

    def do_POST(self) -> None:  # noqa: N802
        if not self._guard():
            return
        path = urlsplit(self.path).path
        operations = {"/mode": "mode", "/plan": "plan", "/navigation": "navigation", "/save-map": "save_map"}
        if path not in operations:
            return self._reply(404, {"error": "not_found"})
        if path in ("/navigation", "/save-map") and "?" in self.path:
            return self._reply(400, {"error": "invalid_query"})
        payload = self._body()
        if payload is _REJECTED:
            return
        api = self.server.api  # type: ignore[attr-defined]
        self._reply(*getattr(api, operations[path])(payload))

    def do_PUT(self) -> None:  # noqa: N802
        if self._guard():
            self._reply(405, {"error": "method_not_allowed"})

    do_DELETE = do_PATCH = do_OPTIONS = do_PUT  # no CORS preflight support

    def _guard(self) -> bool:
        peer = self.client_address[0]
        if peer.startswith("::ffff:"):
            peer = peer[7:]
        if peer not in ("127.0.0.1", "::1"):
            self._reply(403, {"error": "forbidden_peer"})
            return False
        if not self._loopback_host():
            self._reply(403, {"error": "forbidden_host"})
            return False
        # Browsers always send Origin (cross-site) or Sec-Fetch-* (same-site);
        # the Node proxy sends neither, so their presence means "not the proxy".
        if self.headers.get("Origin") or any(
            name.lower().startswith("sec-fetch-") for name in self.headers.keys()
        ):
            self._reply(403, {"error": "forbidden_origin"})
            return False
        return True

    def _loopback_host(self) -> bool:
        """Reject DNS-rebinding: Host must name the loopback port we bound."""

        port = str(self.server.server_address[1])
        host = (self.headers.get("Host") or "").strip().lower()
        return host in (f"127.0.0.1:{port}", f"localhost:{port}", f"[::1]:{port}")

    def _body(self) -> Any:
        media = self.headers.get("Content-Type", "").split(";", 1)[0].strip().lower()
        if media != "application/json":
            self._reply(415, {"error": "unsupported_media_type"})
            return _REJECTED
        length = self.headers.get("Content-Length", "")
        if self.headers.get("Transfer-Encoding") or not length.isdigit():
            self._reply(400, {"error": "invalid_body"})  # no chunked bodies
            return _REJECTED
        if int(length) > MAX_BODY_BYTES:
            self._reply(413, {"error": "body_too_large"})
            return _REJECTED
        try:
            return json.loads(self.rfile.read(int(length)).decode("utf-8"))
        except (OSError, ValueError):
            self._reply(400, {"error": "invalid_body"})
            return _REJECTED

    def _reply(self, status: int, body: Any) -> None:
        try:
            payload = dumps(body).encode("utf-8")
        except (TypeError, ValueError):  # pragma: no cover - sanitizer prevents this
            status, payload = 500, b'{"error":"internal"}'
        try:
            self.send_response(status)
            for name, value in (("Content-Type", "application/json; charset=utf-8"),
                                ("Content-Length", str(len(payload))),
                                ("Cache-Control", "no-store"),
                                ("X-Content-Type-Options", "nosniff"),
                                ("Connection", "close")):
                self.send_header(name, value)
            self.end_headers()
            self.wfile.write(payload)
        except (BrokenPipeError, ConnectionResetError):  # pragma: no cover
            pass
        finally:
            self.close_connection = True

    def log_message(self, fmt: str, *args: Any) -> None:  # pragma: no cover
        log = logging.getLogger("preview.http")
        emit = log.debug if self.command == "GET" and len(args) > 1 and args[1] == "200" else log.info
        emit("%s %s", self.client_address[0], fmt % args)


class _Rejected:
    pass


_REJECTED = _Rejected()


class Server(http.server.ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, api: Api, port: int, log: logging.Logger | None = None) -> None:
        if not 0 <= int(port) <= 65535:
            raise ValueError("port out of range")
        self.api = api
        self.log = log or logging.getLogger("preview.http")
        super().__init__(("127.0.0.1", int(port)), Handler)  # loopback only, ever
