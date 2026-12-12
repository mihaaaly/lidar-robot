"""rclpy adapter: read-only subscriptions, lifecycle calls, one planner action.

The normal adapter subscribes only to ``telemetry.TOPICS`` and owns the
``ComputePathToPose`` client. It has no publisher. The separately opted-in
stationary action adapter shares the executor, not the normal planning client.

ROS imports happen inside :meth:`Ros.start`, so this module (and the package)
imports without ROS.
"""

from __future__ import annotations

import logging
import threading
import time
from typing import Any

from .telemetry import TOPICS, Telemetry

PLAN_ACTION = "/compute_path_to_pose"
PLANNER_ID = "GridBased"
NODE_NAME = "workspace_preview"

#: latched = map/static TF; sensor = best-effort streams; reliable = TF, AMCL.
QOS = {
    "/map": ("latched", 1), "/scan": ("sensor", 5), "/odom": ("sensor", 10),
    "/imu/data_raw": ("sensor", 10), "/amcl_pose": ("reliable", 1),
    "/tf": ("reliable", 100), "/tf_static": ("latched", 100),
}


class RosUnavailable(RuntimeError):
    """rclpy (or a message package) is not installed."""


class PlanError(RuntimeError):
    """Planner call failed; ``code`` is one of the fixed contract error codes."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


def _await(future: Any, deadline: float) -> Any:
    """Wait for an rclpy future without blocking the executor thread."""

    done = threading.Event()
    try:
        future.add_done_callback(lambda _future: done.set())
    except Exception:  # pragma: no cover - already completed
        done.set()
    if not done.wait(max(0.0, deadline - time.monotonic())):
        return None
    try:
        return future.result()
    except Exception:  # pragma: no cover - rejected/cancelled
        return None


class Ros:
    """Owns the preview node, its subscriptions, lifecycle clients and planner."""

    def __init__(self, telemetry: Telemetry, log: logging.Logger | None = None) -> None:
        self._telemetry = telemetry
        self._log = log or logging.getLogger("preview.ros")
        self._node = self._rclpy = self._executor = self._action = self._stationary = None
        self._thread: threading.Thread | None = None
        self._running = False
        self._lifecycle: dict[str, Lifecycle] = {}

    @property
    def available(self) -> bool:
        return self._node is not None

    def start(self, domain_id: int) -> None:
        try:
            import rclpy
            from geometry_msgs.msg import PoseWithCovarianceStamped
            from nav2_msgs.action import ComputePathToPose
            from nav_msgs.msg import OccupancyGrid, Odometry
            from rclpy.action import ActionClient
            from rclpy.executors import SingleThreadedExecutor
            from rclpy.qos import DurabilityPolicy, HistoryPolicy, QoSProfile, ReliabilityPolicy
            from sensor_msgs.msg import Imu, LaserScan
            from tf2_msgs.msg import TFMessage
        except ImportError as exc:
            raise RosUnavailable(str(exc)) from exc

        types = dict(zip(TOPICS, (OccupancyGrid, LaserScan, Odometry, Imu,
                                  PoseWithCovarianceStamped, TFMessage, TFMessage)))

        def qos(kind: str, depth: int):
            return QoSProfile(
                depth=depth, history=HistoryPolicy.KEEP_LAST,
                reliability=(ReliabilityPolicy.BEST_EFFORT if kind == "sensor"
                             else ReliabilityPolicy.RELIABLE),
                durability=(DurabilityPolicy.TRANSIENT_LOCAL if kind == "latched"
                            else DurabilityPolicy.VOLATILE))

        try:
            rclpy.init(args=[], domain_id=domain_id)
            self._rclpy = rclpy
            self._node = rclpy.create_node(NODE_NAME)
            for topic in TOPICS:
                kind, depth = QOS[topic]
                self._node.create_subscription(
                    types[topic], topic, self._callback(topic), qos(kind, depth))
            self._action = ActionClient(self._node, ComputePathToPose, PLAN_ACTION)
            self._executor = SingleThreadedExecutor()
            self._executor.add_node(self._node)
        except Exception as exc:  # pragma: no cover - depends on the install
            self.stop()
            raise RosUnavailable(str(exc)) from exc
        self._running = True
        self._thread = threading.Thread(target=self._spin, name="preview-ros", daemon=True)
        self._thread.start()
        self._log.info("ROS node %s up in domain %d (planner action %s)",
                       NODE_NAME, self._node.context.get_domain_id(), PLAN_ACTION)

    def _spin(self) -> None:
        while self._running:
            try:
                self._executor.spin_once(timeout_sec=0.05)
            except Exception:  # pragma: no cover - raised by the ROS executor
                if self._running:
                    self._log.exception("ROS executor stopped unexpectedly")
                return

    def publisher_counts(self, topics: list[str]) -> dict[str, int]:
        return {topic: self._node.count_publishers(topic) for topic in topics}

    @property
    def node(self):
        return self._node

    def enable_stationary_backend(self):
        from .stationary_navigation import StationaryRos

        try:
            self._stationary = StationaryRos(self._node)
        except Exception as exc:
            raise RosUnavailable(str(exc)) from exc
        return self._stationary

    def stop(self) -> None:
        self._running = False
        if self._thread is not None:
            self._thread.join(2.0)
            self._thread = None
        clients = (item.client for item in self._lifecycle.values())
        for handle in (*clients, self._stationary, self._action, self._executor, self._node):
            for method in ("destroy", "shutdown", "destroy_node"):
                if handle is not None and hasattr(handle, method):
                    try:
                        getattr(handle, method)()
                    except Exception:  # pragma: no cover
                        pass
                    break
        self._lifecycle.clear()
        self._stationary = self._action = self._executor = self._node = None
        if self._rclpy is not None:
            try:
                self._rclpy.try_shutdown()
            except Exception:  # pragma: no cover
                pass
            self._rclpy = None

    def _callback(self, topic: str):
        def handler(message: Any) -> None:
            try:
                self._telemetry.update(topic, message)
            except Exception:  # pragma: no cover - never kill the executor
                self._log.exception("failed to store %s", topic)

        return handler

    # -- lifecycle / planning ---------------------------------------------
    def lifecycle(self, node_name: str) -> "Lifecycle":
        if self._node is None:
            raise RosUnavailable("ROS runtime is not running")
        if node_name not in self._lifecycle:
            self._lifecycle[node_name] = Lifecycle(self._node, node_name)
        return self._lifecycle[node_name]

    def compute_path(self, x: float, y: float, timeout: float) -> Any:
        """Ask planner_server for a path; never sends a navigation goal."""

        if self._action is None:
            raise PlanError("planner_unavailable")
        deadline = time.monotonic() + timeout
        while not self._action.server_is_ready() and time.monotonic() < deadline:
            time.sleep(0.05)
        if not self._action.server_is_ready():
            raise PlanError("planner_unavailable")

        from nav2_msgs.action import ComputePathToPose

        goal = ComputePathToPose.Goal()
        goal.goal = pose_stamped(self._node, x, y)
        goal.use_start = False  # planner_server uses its own map->base_link TF
        goal.planner_id = PLANNER_ID
        handle = _await(self._action.send_goal_async(goal), deadline)
        if handle is None:
            raise PlanError("timeout")
        if not getattr(handle, "accepted", False):
            raise PlanError("unreachable")
        response = _await(handle.get_result_async(), deadline)
        if response is None:
            try:
                handle.cancel_goal_async()
            except Exception:  # pragma: no cover
                pass
            raise PlanError("timeout")
        return path_from(response)


def pose_stamped(node: Any, x: float, y: float) -> Any:
    from geometry_msgs.msg import PoseStamped

    pose = PoseStamped()
    pose.header.frame_id = "map"
    try:
        pose.header.stamp = node.get_clock().now().to_msg()
    except Exception:  # pragma: no cover - clock not ready
        pass
    pose.pose.position.x, pose.pose.position.y = float(x), float(y)
    pose.pose.orientation.w = 1.0
    return pose


def path_from(response: Any) -> Any:
    """Return the planned ``nav_msgs/Path`` or raise a fixed-code error."""

    from action_msgs.msg import GoalStatus

    result = getattr(response, "result", None)
    status = getattr(response, "status", None)
    if result is None or status not in (None, GoalStatus.STATUS_SUCCEEDED):
        raise PlanError("unreachable")
    if getattr(result, "error_code", 0) not in (0, None):
        raise PlanError("unreachable")
    path = getattr(result, "path", None)
    if path is None or not getattr(path, "poses", None):
        raise PlanError("unreachable")
    return path


class Lifecycle:
    """``lifecycle_msgs/srv/ChangeState`` client for one node."""

    def __init__(self, node: Any, node_name: str) -> None:
        from lifecycle_msgs.srv import ChangeState

        self.client = node.create_client(ChangeState, f"/{node_name}/change_state")
        self._type = ChangeState

    def wait(self, timeout: float) -> bool:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if self.client.service_is_ready():
                return True
            time.sleep(0.1)
        return False

    def change_state(self, transition: int, timeout: float) -> bool:
        request = self._type.Request()
        request.transition.id = transition
        request.transition.label = ""
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if not self.wait(min(1.0, max(0.1, deadline - time.monotonic()))):
                continue
            try:
                response = _await(self.client.call_async(request), deadline)
            except Exception:  # pragma: no cover
                return False
            if response is not None and getattr(response, "success", False):
                return True
            time.sleep(0.2)  # the node may still be initialising
        return False
