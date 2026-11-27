#!/usr/bin/env python3
"""Manual-control adapter: private Unix socket -> short-lived lease -> /cmd_vel.

One bounded JSON line per connection.  The socket directory must already exist
and be owner-only, the socket is 0600, an existing path is never unlinked, and
only the inode created here is cleaned up on exit.  The lease is global; claim
never moves, the first heartbeat fixes direction, the deadline is 500 ms
monotonic, and the watchdog publishes zero on every revocation.  ROS imports
are lazy so the core/server work without rclpy installed.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import secrets
import signal
import socket
import socketserver
import stat
import sys
import threading
import time
from collections import namedtuple
from typing import Any, Iterable, Optional

LEASE_TTL_SECONDS = 0.5
WATCHDOG_INTERVAL_SECONDS = 0.02
MAX_WATCHDOG_INTERVAL_SECONDS = 0.05
DEFAULT_IO_TIMEOUT_SECONDS = 0.1
MAX_MESSAGE_BYTES = 4096
CMD_VEL_TOPIC = "/cmd_vel"
TWIST_TYPE = "geometry_msgs/msg/Twist"
MOTOR_CONTROLLER_NODE_NAME = "motor_controller"
MOTOR_CONTROLLER_NAMESPACE = "/"
ERROR_CONTROL_BUSY = "control_busy"
ERROR_CONTROL_EXPIRED = "control_expired"
ERROR_CONTROL_UNAVAILABLE = "control_unavailable"
ERROR_BAD_REQUEST = "bad_request"
OWNER_RE = re.compile(r"\A[0-9a-f]{64}\Z")
TOKEN_RE = re.compile(r"\A[0-9a-f]{32}\Z")
ACTION_KEYS = {
    "status": frozenset(("action",)),
    "claim": frozenset(("action", "owner", "generation")),
    "heartbeat": frozenset(("action", "owner", "lease", "direction")),
    "release": frozenset(("action", "owner", "lease")),
    "stop": frozenset(("action",)),
}


VelocityCommand = namedtuple(
    "VelocityCommand", "linear_x linear_y linear_z angular_x angular_y angular_z",
    defaults=(0.0,) * 6)


ZERO_COMMAND = VelocityCommand()
DIRECTION_COMMANDS = {
    "forward": VelocityCommand(linear_x=0.2),
    "backward": VelocityCommand(linear_x=-0.2),
    "left": VelocityCommand(angular_z=0.5),
    "right": VelocityCommand(angular_z=-0.5),
}


def _error(code: str) -> dict:
    return {"error": code}


def _owner(value: Any) -> bool:
    return isinstance(value, str) and OWNER_RE.fullmatch(value) is not None


def _token(value: Any) -> bool:
    return isinstance(value, str) and TOKEN_RE.fullmatch(value) is not None


def _readiness(probe: Any) -> bool:
    try:
        method = getattr(probe, "is_ready", None)
        return bool(method() if callable(method) else probe())
    except Exception:
        return False


class ManualControl:
    """Thread-safe lease state machine; publisher receives VelocityCommand."""

    def __init__(self, readiness, publisher, *, clock=None,
                 generation_factory=None, lease_factory=None):
        self._clock = clock or time
        self._readiness, self._publisher = readiness, publisher
        self._new_generation = generation_factory or (lambda: secrets.token_hex(16))
        self._new_lease = lease_factory or (lambda: secrets.token_hex(16))
        self._lock, self._publish_lock = threading.RLock(), threading.Lock()
        self._generation = self._new_generation()
        self._owner = self._lease = self._direction = None
        self._deadline, self._last_ready, self._closed = 0.0, None, False

    def dispatch(self, request: Any) -> dict:
        if not isinstance(request, dict):
            return _error(ERROR_BAD_REQUEST)
        action = request.get("action")
        if not isinstance(action, str) or action not in ACTION_KEYS:
            return _error(ERROR_BAD_REQUEST)
        if set(request.keys()) != ACTION_KEYS[action]:
            return _error(ERROR_BAD_REQUEST)
        if action == "status":
            return self.status()
        if action == "claim":
            return self.claim(request["owner"], request["generation"])
        if action == "heartbeat":
            return self.heartbeat(request["owner"], request["lease"], request["direction"])
        if action == "release":
            return self.release(request["owner"], request["lease"])
        return self.stop()

    def status(self) -> dict:
        ready = _readiness(self._readiness)
        with self._lock:
            self._observe_ready(ready)
            zero = self._sweep(self._now(), ready)
            busy, generation = self._lease is not None, self._generation
            ready = ready and not self._closed
        if zero:
            self._publish_zero()
        return {"ready": ready, "busy": busy, "generation": generation}

    def claim(self, owner: Any, generation: Any) -> dict:
        if not _owner(owner) or not _token(generation):
            return _error(ERROR_BAD_REQUEST)
        ready, now = _readiness(self._readiness), self._now()
        with self._lock:
            self._observe_ready(ready)
            zero = self._sweep(now, ready)
            if self._closed:
                response = _error(ERROR_CONTROL_UNAVAILABLE)
            elif generation != self._generation:
                response = _error(ERROR_CONTROL_EXPIRED)
            elif self._lease is not None:
                response = _error(ERROR_CONTROL_BUSY)
            elif not ready:
                response = _error(ERROR_CONTROL_UNAVAILABLE)
            else:
                self._owner, self._lease = owner, self._new_lease()
                self._direction, self._deadline = None, now + LEASE_TTL_SECONDS
                response = {"lease": self._lease}
        if zero:
            self._publish_zero()
        return response

    def heartbeat(self, owner: Any, lease: Any, direction: Any) -> dict:
        if (not _owner(owner) or not _token(lease) or not isinstance(direction, str)
                or direction not in DIRECTION_COMMANDS):
            return _error(ERROR_BAD_REQUEST)
        ready, now = _readiness(self._readiness), self._now()
        with self._lock:
            self._observe_ready(ready)
            zero = self._sweep(now, ready)
            if self._closed or not ready:
                response, publish = _error(ERROR_CONTROL_UNAVAILABLE), None
            elif self._lease is None or (self._owner, self._lease) != (owner, lease):
                response, publish = _error(ERROR_CONTROL_EXPIRED), None
            else:
                if self._direction is None:
                    self._direction = direction  # first heartbeat fixes direction
                self._deadline = now + LEASE_TTL_SECONDS
                response, publish = {"ok": True}, self._direction
        if zero:
            self._publish_zero()
        if publish is not None:
            result = self._publish_motion(owner, lease, publish)
            if result is False:
                # A failed command must never leave the lease alive: revoke
                # first, then attempt the zero stop and report unavailable.
                with self._lock:
                    if self._lease == lease and self._owner == owner:
                        self._clear()
                self._publish_zero()
                response = _error(ERROR_CONTROL_UNAVAILABLE)
            elif result is None:
                response = _error(ERROR_CONTROL_EXPIRED)
        return response

    def release(self, owner: Any, lease: Any) -> dict:
        if not _owner(owner) or not _token(lease):
            return _error(ERROR_BAD_REQUEST)
        with self._lock:
            zero = self._lease is not None and (self._owner, self._lease) == (owner, lease)
            if zero:
                zero = self._clear()
        if zero and not self._publish_zero():
            return _error(ERROR_CONTROL_UNAVAILABLE)
        return {"ok": True}

    def stop(self) -> dict:
        with self._lock:
            zero, self._generation = self._clear(), self._new_generation()
        if zero and not self._publish_zero():
            return _error(ERROR_CONTROL_UNAVAILABLE)
        return {"ok": True}

    def tick(self, now: Optional[float] = None) -> None:
        ready = _readiness(self._readiness)
        with self._lock:
            if self._closed:
                return
            self._observe_ready(ready)
            zero = self._sweep(self._now() if now is None else now, ready)
        if zero:
            self._publish_zero()

    def shutdown(self) -> None:
        with self._lock:
            if self._closed:
                return
            self._closed = True
            zero = self._clear()
            self._generation = self._new_generation()
        if zero:
            self._publish_zero()

    def _observe_ready(self, ready: bool) -> None:
        previous, self._last_ready = self._last_ready, ready
        if previous is True and not ready:
            # Fence claim snapshots taken before the robot became unsafe.
            self._generation = self._new_generation()

    def _now(self) -> float:
        return float(self._clock.monotonic())

    def _sweep(self, now: float, ready: bool) -> bool:
        return self._clear() if self._lease is not None and (now >= self._deadline or not ready) else False

    def _clear(self) -> bool:
        moving = self._direction is not None
        self._owner = self._lease = self._direction = None
        self._deadline = 0.0
        return moving

    def _publish_zero(self) -> bool:
        with self._publish_lock:
            return self._emit(ZERO_COMMAND)

    def _publish_motion(self, owner: str, lease: str, direction: str):
        with self._publish_lock:
            with self._lock:
                valid = (self._lease == lease and self._owner == owner
                         and self._direction == direction and self._now() < self._deadline)
            if not valid:
                return None
            return self._emit(DIRECTION_COMMANDS[direction])

    def _emit(self, command: VelocityCommand) -> bool:
        try:
            return self._publisher(command) is not False
        except Exception:
            return False


class Watchdog:
    def __init__(self, control, *, interval=WATCHDOG_INTERVAL_SECONDS):
        if not 0 < interval <= MAX_WATCHDOG_INTERVAL_SECONDS:
            raise ValueError("watchdog interval must be in (0, 0.05]")
        self._control, self._interval = control, interval
        self._stop, self._thread = threading.Event(), None

    def start(self) -> None:
        if self._thread is None or not self._thread.is_alive():
            self._stop.clear()
            self._thread = threading.Thread(target=self._run, daemon=True)
            self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        thread, self._thread = self._thread, None
        if thread is not None and thread is not threading.current_thread():
            thread.join(timeout=max(0.5, self._interval * 4))

    def _run(self) -> None:
        while not self._stop.wait(self._interval):
            try:
                self._control.tick()
            except Exception:
                pass


class SocketSetupError(RuntimeError):
    pass


def _validate_path(path: str) -> str:
    if not isinstance(path, str) or not path or not os.path.isabs(path):
        raise SocketSetupError("socket path must be an absolute path")
    if path.endswith(os.sep) or len(os.fsencode(path)) >= 108:
        raise SocketSetupError("socket path must name a short AF_UNIX file")
    return path


def _validate_parent(path: str) -> None:
    try:
        info = os.lstat(os.path.dirname(path))
    except OSError as exc:
        raise SocketSetupError(f"socket directory is not accessible: {exc}") from exc
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid():
        raise SocketSetupError("socket parent must be a directory owned by us")
    if info.st_mode & 0o077:
        raise SocketSetupError("socket directory must be owner-only (0700 or stricter)")
    if (info.st_mode & 0o300) != 0o300:
        raise SocketSetupError("socket directory needs owner write+execute")


def _strict_object(pairs: Iterable[tuple[str, Any]]) -> dict:
    result: dict = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate JSON key")
        result[key] = value
    return result


class _UnixHandler(socketserver.BaseRequestHandler):
    def handle(self) -> None:
        server, deadline = self.server, time.monotonic() + self.server.io_timeout
        state, line = server.read_line(self.request, deadline)
        if state != "incomplete":  # empty/partial is never a command
            response = _error(ERROR_BAD_REQUEST) if state == "oversized" else server.process(line)
            server.send_response(self.request, response, deadline)


class ControlServer(socketserver.UnixStreamServer):
    """Serial Unix-stream server; socket I/O never holds the state lock."""

    def __init__(self, control, path, *, io_timeout=DEFAULT_IO_TIMEOUT_SECONDS,
                 max_message_bytes=MAX_MESSAGE_BYTES):
        self._control, self.path = control, _validate_path(path)
        if io_timeout <= 0 or max_message_bytes < 2:
            raise ValueError("invalid server bounds")
        self.io_timeout, self.max_message_bytes = float(io_timeout), int(max_message_bytes)
        self._identity, self._thread = None, None
        super().__init__(path, _UnixHandler, bind_and_activate=False)

    def bind(self) -> None:
        if self._identity is not None:
            return
        try:
            _validate_parent(self.path)
            if os.path.lexists(self.path):
                raise FileExistsError(f"refusing to replace {self.path}")
        except Exception:
            self.server_close()
            raise
        old = os.umask(0o177)
        try:
            self.server_bind()
            info = os.lstat(self.path)
            if not stat.S_ISSOCK(info.st_mode):
                raise SocketSetupError("bound path is not a socket")
            self._identity = (info.st_dev, info.st_ino)
            os.chmod(self.path, 0o600)
            if stat.S_IMODE(os.lstat(self.path).st_mode) != 0o600:
                raise SocketSetupError("could not enforce 0600")
            self.server_activate()
        except Exception:
            self.server_close()
            raise
        finally:
            os.umask(old)

    def start(self) -> None:
        self.bind()
        if self._thread is None or not self._thread.is_alive():
            self._thread = threading.Thread(
                target=self.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
            self._thread.start()

    def stop(self) -> None:
        thread, self._thread = self._thread, None
        if thread is not None and thread.is_alive():
            self.shutdown()
            thread.join(timeout=max(1.0, self.io_timeout * 2))
        self.server_close()

    close = stop

    def server_close(self) -> None:
        try:
            super().server_close()
        finally:
            self._cleanup()

    def handle_error(self, request, client_address) -> None:
        pass

    def read_line(self, connection, deadline):
        buffer = bytearray()
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return "incomplete", b""
            size = min(1024, self.max_message_bytes + 1 - len(buffer))
            if size <= 0:
                return "oversized", b""
            connection.settimeout(remaining)
            try:
                chunk = connection.recv(size)
            except (socket.timeout, OSError):
                return "incomplete", b""
            if not chunk:
                return "incomplete", b""
            buffer.extend(chunk)
            newline = buffer.find(b"\n")
            if newline >= 0:
                line = bytes(buffer[:newline])
                return ("oversized" if len(line) > self.max_message_bytes else "line"), line
            if len(buffer) > self.max_message_bytes:
                return "oversized", b""

    def process(self, line: bytes) -> dict:
        if not line:
            return _error(ERROR_BAD_REQUEST)
        try:
            request = json.loads(line.decode("utf-8"), object_pairs_hook=_strict_object)
        except (UnicodeDecodeError, json.JSONDecodeError, ValueError, RecursionError):
            return _error(ERROR_BAD_REQUEST)
        try:
            return self._control.dispatch(request)
        except Exception:
            return _error(ERROR_BAD_REQUEST)

    def send_response(self, connection, response, deadline) -> None:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return
        payload = json.dumps(response, separators=(",", ":")).encode("utf-8") + b"\n"
        connection.settimeout(remaining)
        try:
            connection.sendall(payload)
        except OSError:
            pass

    def _cleanup(self) -> None:
        identity, self._identity = self._identity, None
        if identity is None:
            return
        try:
            info = os.lstat(self.path)
        except OSError:
            return
        if stat.S_ISSOCK(info.st_mode) and (info.st_dev, info.st_ino) == identity:
            try:
                os.unlink(self.path)
            except OSError:
                pass


def _field(endpoint: Any, name: str, default: Any = None) -> Any:
    return endpoint.get(name, default) if isinstance(endpoint, dict) else getattr(endpoint, name, default)


def _namespace(value: Any) -> str:
    return "/" if value in (None, "") else str(value)


def _qos_compatible(endpoint: Any) -> bool:
    qos = _field(endpoint, "qos_profile", None) or _field(endpoint, "qos", None)
    durability = _field(qos, "durability", None) if qos is not None else None
    name = getattr(durability, "name", durability)
    return not (isinstance(name, str) and name.upper() in {"TRANSIENT_LOCAL", "UNKNOWN"})


def evaluate_readiness(subscribers, publishers, *, own_node_name,
                       own_namespace=MOTOR_CONTROLLER_NAMESPACE) -> bool:
    """Ready only with a compatible Twist motor_controller subscriber and exactly
    one /cmd_vel publisher: our own named Twist publisher."""
    publishers = list(publishers)
    motors = [ep for ep in subscribers
              if _field(ep, "node_name") == MOTOR_CONTROLLER_NODE_NAME
              and _namespace(_field(ep, "node_namespace", "/")) == MOTOR_CONTROLLER_NAMESPACE
              and _field(ep, "topic_type") == TWIST_TYPE]
    if not motors or not any(_qos_compatible(ep) for ep in motors):
        return False
    own_ns = _namespace(own_namespace)
    own = [ep for ep in publishers
           if _field(ep, "node_name") == own_node_name
           and _namespace(_field(ep, "node_namespace", "/")) == own_ns]
    return len(publishers) == 1 and len(own) == 1 and _field(own[0], "topic_type") == TWIST_TYPE


class RosBackend:
    """rclpy adapter; missing ROS or graph errors keep it unavailable."""

    def __init__(self, *, node_name=None, topic=CMD_VEL_TOPIC):
        self._node_name = node_name or "workspace_manual_control_" + secrets.token_hex(4)
        self._topic = topic
        self._lock = threading.RLock()
        self._available, self._owns_context = False, False
        self._node = self._publisher = self._twist = self._rclpy = None

    @property
    def available(self) -> bool:
        with self._lock:
            return self._available

    def start(self) -> bool:
        try:
            import rclpy
            from geometry_msgs.msg import Twist
            from rclpy.duration import Duration
            from rclpy.node import Node
            from rclpy.qos import DurabilityPolicy, QoSProfile, ReliabilityPolicy
            from rclpy.signals import SignalHandlerOptions
        except Exception:
            return False
        node, owns = None, False
        try:
            try:
                rclpy.init(args=[], signal_handler_options=SignalHandlerOptions.NO)
                owns = True
            except Exception:
                if not rclpy.ok():
                    raise
            node = Node(self._node_name)
            qos = QoSProfile(depth=1, reliability=ReliabilityPolicy.RELIABLE,
                             durability=DurabilityPolicy.VOLATILE,
                             lifespan=Duration(seconds=LEASE_TTL_SECONDS))
            publisher = node.create_publisher(Twist, self._topic, qos)
        except Exception:
            if node is not None:
                node.destroy_node()
            if owns:
                rclpy.shutdown()
            return False
        with self._lock:
            self._rclpy, self._node, self._publisher = rclpy, node, publisher
            self._twist, self._owns_context, self._available = Twist, owns, True
        return True

    def close(self) -> None:
        with self._lock:
            self._available = False
            node, rclpy, owns = self._node, self._rclpy, self._owns_context
            self._node = self._publisher = self._twist = self._rclpy = None
        if node is not None:
            try:
                node.destroy_node()
            except Exception:
                pass
        if rclpy is not None and owns:
            try:
                rclpy.shutdown()
            except Exception:
                pass

    def is_ready(self) -> bool:
        with self._lock:
            if not self._available:
                return False
            try:
                if self._publisher.get_subscription_count() < 1:
                    return False
                node = self._node
                return evaluate_readiness(
                    node.get_subscriptions_info_by_topic(self._topic),
                    node.get_publishers_info_by_topic(self._topic),
                    own_node_name=node.get_name(),
                    own_namespace=node.get_namespace(),
                )
            except Exception:
                return False

    def publish(self, command: VelocityCommand) -> bool:
        with self._lock:
            if not self._available:
                return False
            try:
                message = self._twist()
                message.linear.x, message.linear.y, message.linear.z = (
                    command.linear_x, command.linear_y, command.linear_z)
                message.angular.x, message.angular.y, message.angular.z = (
                    command.angular_x, command.angular_y, command.angular_z)
                self._publisher.publish(message)
                return True
            except Exception:
                return False


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="manual-control adapter")
    parser.add_argument("--socket", required=True)
    args = parser.parse_args(argv)
    try:
        _validate_path(args.socket)
        _validate_parent(args.socket)
    except SocketSetupError as exc:
        print(f"manual_control: {exc}", file=sys.stderr)
        return 2
    backend = RosBackend()
    control = ManualControl(backend.is_ready, backend.publish)
    server = ControlServer(control, args.socket)
    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    signal.signal(signal.SIGINT, lambda *_: stop.set())
    try:
        server.bind()
    except Exception as exc:
        print(f"manual_control: cannot bind socket: {exc}", file=sys.stderr)
        return 2
    if not backend.start():
        print("manual_control: ROS unavailable; control unavailable", file=sys.stderr)
    watchdog = Watchdog(control)
    # Re-assert our handlers after rclpy initialization.
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    signal.signal(signal.SIGINT, lambda *_: stop.set())
    try:
        server.start()
        watchdog.start()
        stop.wait()
    except KeyboardInterrupt:
        pass
    finally:
        control.shutdown()
        watchdog.stop()
        server.stop()
        backend.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
