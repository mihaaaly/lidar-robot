"""Opt-in, one-shot Nav2 integration for a physically unpowered drivetrain.

No motor driver or velocity forwarding lives here. Only this profile owns a
NavigateToPose client; its controller output is remapped to a diagnostic topic.
"""

from __future__ import annotations

import logging
import math
import re
import secrets
import threading
import time
from pathlib import Path
from typing import Any

from .api import Grid, MAX_AFTER, parse_target

TREE = Path(__file__).resolve().with_name("stationary_navigation.xml")
LEASE_SECONDS = 1.5
RUN_SECONDS = 30.0
ACTIVE = ("submitting", "accepted", "canceling")
_HEX32 = re.compile(r"[0-9a-f]{32}")
_EPOCH = re.compile(r"[0-9a-f]{16}")


def _matches(pattern, value) -> bool:
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def parse_command(payload: Any) -> dict | None:
    if not isinstance(payload, dict) or not _matches(_HEX32, payload.get("ticket")):
        return None
    op = payload.get("op")
    if op == "stop" and set(payload) == {"op", "ticket"}:
        return payload
    if not _matches(_HEX32, payload.get("owner")):
        return None
    if op == "keepalive" and set(payload) == {"op", "ticket", "owner"}:
        return payload
    if op != "start" or set(payload) != {"op", "ticket", "owner", "epoch", "mapRevision", "x", "y"}:
        return None
    revision = payload["mapRevision"]
    if not _matches(_EPOCH, payload["epoch"]) or type(revision) is not int or not 1 <= revision <= MAX_AFTER:
        return None
    if parse_target({"x": payload["x"], "y": payload["y"]}) is None:
        return None
    return payload


class StationaryNavigation:
    """Own exactly one goal. A spent ticket never starts or renews a run."""

    def __init__(self, telemetry, supervisor, backend, *, clock=time.monotonic):
        self._telemetry, self._supervisor, self._backend, self._clock = telemetry, supervisor, backend, clock
        self._log = logging.getLogger("preview.stationary")
        self._lock = threading.RLock()
        self._done = threading.Event()
        self._thread = None
        self._reset_ticket()

    def _reset_ticket(self):
        self._ticket = secrets.token_hex(16)
        self._state = self._goal = self._owner = self._context = None
        self._lease = self._deadline = 0.0

    def start_watchdog(self) -> None:
        self._thread = threading.Thread(target=self._watch, name="stationary-navigation", daemon=True)
        self._thread.start()

    def close(self) -> None:
        with self._lock:
            self._done.set()
            self._stop_locked("shutdown")
        if self._thread is not None:
            self._thread.join()

    def _watch(self) -> None:
        while not self._done.wait(0.1):
            self.tick()

    def _observe(self):
        epoch, revision, map_message = self._telemetry.map_sample()
        context = (epoch, revision)
        if (self._supervisor.status() != ("planning", "ready") or not revision
                or self._telemetry.get("/scan") is None or self._telemetry.get("/odom") is None):
            return context, None, None
        grid = Grid.from_message(map_message)
        pose = self._backend.pose() if grid is not None else None
        # The TF lookup can outlive the map snapshot. Re-read the exact identity
        # afterwards so a republish during the lookup cannot pair a stale map or
        # pose with the context the caller asked to use.
        epoch_after, revision_after, _ = self._telemetry.map_sample()
        if (epoch_after, revision_after) != context:
            return (epoch_after, revision_after), None, None
        return context, grid, pose

    def status(self, epoch: str, map_revision: int) -> dict:
        with self._lock:
            context, _grid, pose = self._observe()
            if context != (epoch, map_revision):
                pose = None
            state = self._state
            if state is None:
                state = "ready" if pose is not None and self._backend.ready() else "unavailable"
            return {"state": state, "ticket": self._ticket, "mapRevision": map_revision, "pose": pose}

    def active(self) -> bool:
        with self._lock:
            return self._state in ACTIVE

    def change_mode(self, mode: str) -> bool | None:
        """Serialize with goal submission; leave Nav2 alive to confirm cancellation."""
        with self._lock:
            if self._state in ACTIVE:
                return None
            return self._supervisor.request(mode)

    def command(self, raw: Any) -> tuple[int, dict]:
        payload = parse_command(raw)
        if payload is None:
            return 422, {"error": "invalid_navigation_command"}
        with self._lock:
            if self._done.is_set():
                return 503, {"error": "shutting_down"}
            if payload["ticket"] != self._ticket:
                return 409, {"error": "navigation_conflict"}
            if payload["op"] == "stop":
                self._stop_locked("client STOP")
            elif payload["op"] == "start":
                return self._start_locked(payload)
            else:
                self.tick()
                if self._owner != payload["owner"] or self._state not in ("submitting", "accepted"):
                    return 409, {"error": "navigation_conflict"}
                self._lease = self._clock() + LEASE_SECONDS
            return 200, {"state": self._state}

    def _start_locked(self, payload) -> tuple[int, dict]:
        context, grid, pose = self._observe()
        if (self._state is not None or context != (payload["epoch"], payload["mapRevision"])
                or pose is None or not self._backend.ready()):
            return 409, {"error": "navigation_conflict"}
        x, y = payload["x"], payload["y"]
        problem = self._target_error(grid, pose, x, y)
        if problem:
            return 422, {"error": problem}
        # The readiness check can also yield to the executor; do not submit
        # unless the caller's exact map/epoch context is still current.
        if self._telemetry.map_sample()[:2] != context:
            return 409, {"error": "navigation_conflict"}
        now = self._clock()
        self._state, self._owner, self._context = "submitting", payload["owner"], context
        yaw, duration = self._goal_parameters(pose)
        self._lease, self._deadline = now + LEASE_SECONDS, now + duration
        try:
            self._backend.submit(x, y, yaw).add_done_callback(self._on_goal)
        except Exception:
            self._log.exception("stationary goal submission failed")
            self._submission_unknown()
        return 200, {"state": self._state}

    def _goal_parameters(self, pose):
        return pose["yaw"], RUN_SECONDS

    def _target_error(self, grid, pose, x, y):
        return grid.target_error(x, y)

    def tick(self) -> None:
        with self._lock:
            if self._state not in ("submitting", "accepted"):
                return
            now = self._clock()
            if now >= min(self._lease, self._deadline):
                self._stop_locked("navigation deadline" if now >= self._deadline else "browser heartbeat timeout")
                return
            self._observation_error = "localization unavailable"
            try:
                context, _grid, pose = self._observe()
            except Exception:
                self._log.exception("stationary localization check failed")
                self._stop_locked("localization check failed")
                return
            if pose is None or context != self._context:
                self._stop_locked("map changed" if context != self._context else self._observation_error)

    def _stop_locked(self, reason: str) -> None:
        if self._state is None:
            # A Stop that arrives before a delayed Start still invalidates it.
            self._state = "stopped"
        elif self._state in ("submitting", "accepted"):
            self._state = "canceling"
            self._log.info("Navigation stop: %s", reason)
            self._cancel_goal()

    def _cancel_goal(self) -> None:
        if self._goal is not None:
            try:
                self._goal.cancel_goal_async()
            except Exception:
                # No terminal result: never report cancellation as confirmed.
                self._log.exception("stationary cancellation request failed")

    def _submission_unknown(self):
        self._state = "failed"

    def _on_goal(self, future) -> None:
        with self._lock:
            try:
                handle = future.result()
                if not handle.accepted:
                    self._state = "stopped" if self._state == "canceling" else "failed"
                    return
            except Exception:
                self._log.exception("stationary goal acceptance could not be confirmed")
                self._submission_unknown()
                return
            self.tick()  # A late acceptance must not undo Stop or a watchdog timeout.
            self._goal = handle
            if self._state == "canceling":
                self._cancel_goal()
            else:
                self._state = "accepted"
            try:
                handle.get_result_async().add_done_callback(self._on_result)
            except Exception:
                self._log.exception("stationary result request failed")
                self._stop_locked("result request failed")

    def _on_result(self, future) -> None:
        with self._lock:
            try:
                self._state = self._backend.result_state(future.result())
            except Exception:
                self._log.exception("stationary result could not be confirmed")
                self._stop_locked("unconfirmed result")


class StationaryRos:
    """Read the exact TF used by Nav2 and submit goals with the no-retry BT."""

    def __init__(self, node):
        from nav2_msgs.action import NavigateToPose
        from rclpy.action import ActionClient
        from tf2_ros import Buffer, TransformListener

        self._node, self._action_type = node, NavigateToPose
        self._buffer = Buffer(node=node)
        self._listener = TransformListener(self._buffer, node, spin_thread=False)
        self._client = ActionClient(node, NavigateToPose, "/navigate_to_pose")

    def destroy(self) -> None:
        self._client.destroy()

    def ready(self) -> bool:
        return self._client.server_is_ready()

    def pose(self) -> dict | None:
        from rclpy.time import Time
        from tf2_ros import TransformException

        if self._node.count_publishers("/map") != 1:
            return None
        try:
            transform = self._buffer.lookup_transform("map", "base_link", Time())
        except TransformException:
            return None
        stamp = Time.from_msg(transform.header.stamp, clock_type=self._node.get_clock().clock_type)
        age = (self._node.get_clock().now() - stamp).nanoseconds / 1e9
        if not -1.0 <= age <= 1.0:
            return None
        t, q = transform.transform.translation, transform.transform.rotation
        if not all(math.isfinite(v) for v in (t.x, t.y, q.x, q.y, q.z, q.w)):
            return None
        yaw = math.atan2(2 * (q.w * q.z + q.x * q.y), 1 - 2 * (q.y**2 + q.z**2))
        return {"x": t.x, "y": t.y, "yaw": yaw}

    def submit(self, x, y, yaw):
        from .ros import pose_stamped

        goal = self._action_type.Goal()
        goal.pose = pose_stamped(self._node, x, y)
        goal.pose.pose.orientation.z = math.sin(yaw / 2)
        goal.pose.pose.orientation.w = math.cos(yaw / 2)
        goal.behavior_tree = str(TREE)
        return self._client.send_goal_async(goal)

    @staticmethod
    def result_state(response) -> str:
        from action_msgs.msg import GoalStatus

        if response.status == GoalStatus.STATUS_CANCELED:
            return "canceled"
        if response.status == GoalStatus.STATUS_SUCCEEDED and response.result.error_code == 0:
            return "succeeded"
        return "failed"
