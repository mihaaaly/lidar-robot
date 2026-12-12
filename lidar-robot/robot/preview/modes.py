"""The finite process table of each mode, and the supervisor that runs it.

Every mode is a tuple of complete rows ``(role, package, executable, node,
lifecycle, args)`` - there is no plugin mechanism and no user input. Base
rows are checked against :data:`FORBIDDEN`. The opt-in stationary extension
has two fixed rows and no driver or actuator topic.

``Supervisor`` owns exactly one runtime on one thread.  A request only queues;
the thread stops the previous runtime (lifecycle ``deactivate``, ``SIGINT``,
``SIGTERM``, ``SIGKILL``, reaping every child), renews the telemetry epoch,
starts the rows, ``configure``s/``activate``s the lifecycle nodes and then
watches the children.  A newer request aborts a startup in progress.
"""

from __future__ import annotations

import logging
import os
import signal
import subprocess
import sys
import threading
import time
from dataclasses import replace
from pathlib import Path
from typing import Any, Iterable, NamedTuple

from .telemetry import Telemetry

MODES = ("idle", "mapping", "planning")
IDLE, STARTING, READY, ERROR = "idle", "starting", "ready", "error"
CONFIGURE, ACTIVATE, DEACTIVATE = 1, 3, 4

BASE_FRAME, LIDAR_FRAME, IMU_FRAME = "base_link", "laser", "imu_link"
LIDAR_Z, LIDAR_YAW, IMU_Z = "0.10", "3.14159", "0.05"
PLANNER_ID = "GridBased"
OPTIONAL = ("imu",)  # may die without taking the mode down
FORBIDDEN = ("cmd_vel", "controller_server", "bt_navigator", "behavior_server",
             "navigate_to_pose", "motor")

_ROS = "--ros-args"


def _p(*values: str) -> tuple:
    """``-p name:=value`` pairs, so a row stays readable on few lines."""

    return tuple(item for value in values for item in ("-p", value))


# Verified stack on the Pi: static TF + LiDAR + IMU + RF2O + EKF in both modes.
STACK = (
    ("tf_laser", "tf2_ros", "static_transform_publisher", None, False,
     ("--x", "0", "--y", "0", "--z", LIDAR_Z, "--roll", "0", "--pitch", "0",
      "--yaw", LIDAR_YAW, "--frame-id", BASE_FRAME, "--child-frame-id", LIDAR_FRAME)),
    ("tf_imu", "tf2_ros", "static_transform_publisher", None, False,
     ("--x", "0", "--y", "0", "--z", IMU_Z, "--roll", "0", "--pitch", "0",
      "--yaw", "0", "--frame-id", BASE_FRAME, "--child-frame-id", IMU_FRAME)),
    ("lidar", "rplidar_ros", "rplidar_composition", "rplidar_composition", False,
     (_ROS, "-r", "__node:=rplidar_composition", *_p(
         "serial_port:={serial}", "serial_baudrate:=115200", "frame_id:=laser",
         "angle_compensate:=true"))),
    ("imu", None, "mpu6050_node.py", "mpu6050_node", False,
     (_ROS, "-r", "__node:=mpu6050_node")),
    ("rf2o", "rf2o_laser_odometry", "rf2o_laser_odometry_node",
     "rf2o_laser_odometry_node", False,
     (_ROS, "-r", "__node:=rf2o_laser_odometry_node", *_p(
         "laser_scan_topic:=/scan", "odom_topic:=/odom_rf2o",
         # empty on purpose: RF2O must not seed a fake initial pose
         "init_pose_from_topic:=''", "freq:=10.0", "publish_tf:=false",
         "base_frame_id:=base_link", "odom_frame_id:=odom"))),
    ("ekf", "robot_localization", "ekf_node", "ekf_filter_node", False,
     (_ROS, "-r", "__node:=ekf_filter_node", "--params-file", "{ekf_params}",
      "-r", "odometry/filtered:=/odom")),  # EKF output remapped to /odom
)

MODE_TABLE = {
    "idle": (),
    "mapping": STACK + (
        ("slam", "slam_toolbox", "async_slam_toolbox_node", "slam_toolbox", True,
         (_ROS, "-r", "__node:=slam_toolbox", "--params-file", "{slam_params}",
          *_p("use_lifecycle_manager:=false"))),
    ),
    "planning": STACK + (
        ("map_server", "nav2_map_server", "map_server", "map_server", True,
         (_ROS, "-r", "__node:=map_server", "--params-file", "{nav2_params}",
          *_p("yaml_filename:={map_yaml}", "use_sim_time:=false"))),
        ("amcl", "nav2_amcl", "amcl", "amcl", True,
         (_ROS, "-r", "__node:=amcl", "--params-file", "{nav2_params}")),
        ("planner_server", "nav2_planner", "planner_server", "planner_server", True,
         (_ROS, "-r", "__node:=planner_server", "--params-file", "{nav2_params}",
          # never plan through unknown space, reach the requested cell exactly
          *_p(f"{PLANNER_ID}.allow_unknown:=false", f"{PLANNER_ID}.tolerance:=0.0"))),
    ),
}

# Opt-in bench profile for the Pi's existing Nav2 parameters. No behavior
# server, recovery actions, bridge, motor driver or actuator subscriber.
STATIONARY_ROWS = (
    ("controller_server", "nav2_controller", "controller_server", "controller_server", True,
     (_ROS, "-r", "__node:=controller_server", "--params-file", "{nav2_params}",
      "-r", "/cmd_vel:=/workspace_stationary/velocity",
      *_p("use_sim_time:=false", "enable_stamped_cmd_vel:=false", "failure_tolerance:=0.0",
          "FollowPath.allow_reversing:=false"))),
    ("bt_navigator", "nav2_bt_navigator", "bt_navigator", "bt_navigator", True,
     (_ROS, "-r", "__node:=bt_navigator", "--params-file", "{nav2_params}",
      *_p("use_sim_time:=false", "navigators:=[navigate_to_pose]", "global_frame:=map",
          "robot_base_frame:=base_link", "default_nav_to_pose_bt_xml:={stationary_tree}"))),
)


class Command(NamedTuple):
    role: str
    argv: list[str]
    lifecycle: bool
    node: str | None


class ModeError(RuntimeError):
    """The mode cannot be started; the message is operator facing."""


def commands(mode: str, config: Any, prefix_of=None, python: str = sys.executable) -> list[Command]:
    """Validate ``mode`` and return its ready-to-spawn command lines."""

    if mode not in MODE_TABLE:
        raise ModeError(f"unknown mode: {mode!r}")
    rows = list(MODE_TABLE[mode])
    if not rows:
        return []
    if not config.serial:
        raise ModeError("--serial is required for mapping and planning")
    _require(config.ekf_params)
    if mode == "planning" and config.live_planning and config.map_yaml is None:
        _require(config.slam_params)
        _require(config.nav2_params)
        rows = [*MODE_TABLE["mapping"], MODE_TABLE["planning"][-1]]
    elif mode == "mapping":
        _require(config.slam_params)
    else:
        _require(config.nav2_params)
        if config.map_yaml is None:
            raise ModeError("--map-yaml is required for planning")
        _require(config.map_yaml)
    if not config.imu_node.is_file():
        rows = [row for row in rows if row[0] not in OPTIONAL]

    tree = None
    if mode == "planning" and (config.stationary_navigation or (config.supervised_drive and config.map_yaml is not None)):
        from .stationary_navigation import TREE

        _require(TREE)
        tree = str(TREE)
        rows.extend(STATIONARY_ROWS)

    resolved = []
    for role, package, executable, node, lifecycle, tail in rows:
        args = [_fill(arg, config).replace("{stationary_tree}", tree) if tree is not None
                else _fill(arg, config) for arg in tail]
        if config.supervised_drive and role == "controller_server":
            args[args.index("/cmd_vel:=/workspace_stationary/velocity")] = "/cmd_vel:=/supervised_input"
            if config.manual_socket:
                # Turn in place before following a path behind the robot. Count
                # angular progress during a long turn, not only displacement.
                # RPP limits each turn command relative to measured odometry.
                # At rest a 10 Hz loop needs 5 rad/s² to request 0.5 rad/s.
                args.extend(_p("controller_frequency:=10.0",
                               "FollowPath.use_rotate_to_heading:=true",
                               "FollowPath.rotate_to_heading_angular_vel:=0.50",
                               "FollowPath.max_angular_accel:=5.0",
                               # Let RPP collision-check and follow arcs up to ~60°.
                               # A destination specifies a position, not a parking heading.
                               "FollowPath.rotate_to_heading_min_angle:=1.0471975512",
                               "general_goal_checker.yaw_goal_tolerance:=3.141593",
                               "FollowPath.use_collision_detection:=true",
                               "progress_checker_plugins:=[workspace_progress]",
                               "workspace_progress.plugin:=nav2_controller::PoseProgressChecker",
                               "workspace_progress.required_movement_radius:=0.10",
                               "workspace_progress.required_movement_angle:=0.15",
                               "workspace_progress.movement_time_allowance:=10.0"))
            if config.short_goal or config.manual_socket:
                args.extend(_p("FollowPath.desired_linear_vel:=0.20",
                               "FollowPath.approach_velocity_scaling_dist:=0.20"))
        if package is None:  # deployed script under <robot-root>/src
            argv = [python, os.fspath(config.imu_node), *args]
        else:
            prefix_of = prefix_of or _ament_prefix
            path = os.path.join(prefix_of(package), "lib", package, executable)
            if not os.access(path, os.X_OK):
                raise ModeError(f"{role}: executable not found: {executable}")
            argv = [path, *args]
        if tree is None or role not in ("controller_server", "bt_navigator"):
            _assert_read_only(role, argv)
        resolved.append(Command(role, argv, lifecycle, node))
    return resolved


def _require(path) -> None:
    if not path.is_file():
        raise ModeError(f"missing deployment file: {path.name}")


def _fill(arg: str, config: Any) -> str:
    for name in ("serial", "ekf_params", "slam_params", "nav2_params", "map_yaml"):
        token = "{" + name + "}"
        if token in arg:
            value = getattr(config, name)
            if value is None:
                raise ModeError(f"missing value for {name}")
            arg = arg.replace(token, os.fspath(value))
    return arg


def _ament_prefix(package: str) -> str:
    try:
        from ament_index_python.packages import get_package_prefix
    except ImportError as exc:  # pragma: no cover - depends on the install
        raise ModeError("ament_index_python is unavailable") from exc
    return get_package_prefix(package)


def _assert_read_only(role: str, argv: Iterable[str]) -> None:
    tokens = [os.path.basename(argv[0]).lower()]
    for arg in argv[1:]:
        lowered = arg.lower()
        tokens.append(lowered)
        tokens.extend(piece for piece in lowered.split(":=") if piece)
    for token in tokens:
        for forbidden in FORBIDDEN:
            if forbidden in token:
                raise ModeError(f"{role}: refusing forbidden capability {forbidden!r}")


def child_env(config: Any) -> dict[str, str]:
    """Environment for every child: dedicated domain, loopback discovery."""

    env = dict(os.environ)
    env["ROS_DOMAIN_ID"] = str(config.domain_id)
    env["ROS_AUTOMATIC_DISCOVERY_RANGE"] = "LOCALHOST"
    if config.loopback_udp:
        profile = Path(__file__).resolve().with_name("fastdds-loopback.xml")
        if not profile.is_file():
            raise ModeError("Missing Fast DDS loopback profile")
        # Jazzy's Fast DDS LOCALHOST policy adds shared memory unconditionally.
        # SYSTEM_DEFAULT delegates both transport and discovery to this profile.
        env["ROS_AUTOMATIC_DISCOVERY_RANGE"] = "SYSTEM_DEFAULT"
        env["RMW_IMPLEMENTATION"] = "rmw_fastrtps_cpp"
        env["FASTRTPS_DEFAULT_PROFILES_FILE"] = os.fspath(profile)
        env.pop("FASTDDS_BUILTIN_TRANSPORTS", None)
    env.pop("ROS_LOCALHOST_ONLY", None)  # deprecated, superseded above
    env.pop("ROS_STATIC_PEERS", None)  # do not discover any external peers
    return env


def spawn(argv, cwd, env):
    """Start one node: argv list, no shell, own session, no stdin."""

    return subprocess.Popen(argv, cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                            start_new_session=True, close_fds=True)


def _signal(proc, signum: int) -> None:
    try:
        os.killpg(proc.pid, signum)  # children run in their own session
        return
    except (OSError, TypeError):
        pass
    try:
        proc.send_signal(signum)
    except Exception:  # pragma: no cover - already gone
        pass


class _Superseded(Exception):
    """A newer mode request arrived during this transition."""


class Supervisor:
    """Own and serialise the single preview runtime."""

    def __init__(self, config: Any, telemetry: Telemetry, ros: Any = None, *,
                 spawnfn=spawn, build=None, log: logging.Logger | None = None,
                 settle: float = 0.5, poll: float = 0.2) -> None:
        self._config, self._telemetry, self._ros = config, telemetry, ros
        self._spawn = spawnfn
        self._build = build or (lambda mode: commands(mode, config))
        self._log = log or logging.getLogger("preview.modes")
        self._settle, self._poll = settle, poll
        self._cond = threading.Condition()
        self._mode, self._state = IDLE, IDLE
        self._pending: str | None = None
        self._pending_map = None
        self._selected = None
        self._pending_id = self.planning_map_id = None
        self._closed = False
        self._procs: list[list[Any]] = []  # [role, proc, lifecycle, node, handle]
        self._thread = threading.Thread(target=self._run, name="preview-modes", daemon=True)
        self._thread.start()

    def request(self, mode: str, *, map_yaml: Path | None = None, map_id: str | None = None) -> bool:
        """Queue ``mode``; ``False`` once the supervisor is closed."""

        if mode not in MODE_TABLE:
            raise ValueError(f"unknown mode: {mode!r}")
        with self._cond:
            if self._closed:
                return False
            self._pending = mode
            self._pending_map = map_yaml
            self._pending_id = map_id
            self._cond.notify_all()
            return True

    def status(self) -> tuple[str, str]:
        with self._cond:
            return (self._pending, STARTING) if self._pending is not None else (self._mode, self._state)

    def close(self, timeout: float = 25.0) -> None:
        with self._cond:
            self._closed = True
            self._cond.notify_all()
        self._thread.join(timeout)

    def _run(self) -> None:
        while True:
            with self._cond:
                while self._pending is None and not self._closed:
                    self._cond.wait(1.0)
                mode, self._pending = self._pending, None
                if mode is not None:
                    self._selected, self._pending_map = self._pending_map, None
                    self.planning_map_id, self._pending_id = self._pending_id, None
                    self._mode, self._state = mode, STARTING
            if self._closed:
                break
            try:
                self._apply(mode)
            except Exception:  # pragma: no cover - defensive
                self._log.exception("mode transition failed")
                self._fail(mode)
        self._stop()
        self._telemetry.reset()
        self._set(IDLE, IDLE)

    def _apply(self, mode: str) -> None:
        # Mapping -> live planning keeps the SLAM graph and the current pose.
        extend = (mode == "planning" and self._config.live_planning and self._selected is None
                  and any(p[0] == "slam" for p in self._procs)
                  and all(p[1].poll() is None for p in self._procs))
        stopped = extend or self._stop()
        if not extend:
            self._telemetry.reset()
        if not stopped:
            self._set(mode, ERROR)
            return
        if mode == IDLE:
            self._set(mode, IDLE)
            return
        try:
            if self._ros is None:
                raise ModeError("ROS is unavailable")
            if self._selected is not None:
                plan = commands(mode, replace(self._config, map_yaml=self._selected))
            else:
                plan = self._build(mode)
            if extend:
                running = {p[0] for p in self._procs}
                plan = [cmd for cmd in plan if cmd.role not in running]
        except Exception as exc:
            self._log.error("mode %s: %s", mode, exc)
            self._fail(mode)
            return
        try:
            saved_drive = (mode == "planning" and self._config.supervised_drive and
                           (self._selected is not None or self._config.map_yaml is not None))
            if self._selected is not None or saved_drive:
                # Read the selected grid and scan before starting AMCL. Avoid an
                # arbitrary origin estimate and never publish a motion goal.
                from .localization import match_scan
                split = next(i for i, cmd in enumerate(plan) if cmd.role == "amcl")
                self._launch(plan[:split])
                x, y, yaw = match_scan(self._telemetry.get("/map"), self._telemetry.get("/scan"),
                                       self._telemetry.get("/tf_static"), self._check)
                self._log.info("matched map pose x=%.3f y=%.3f yaw=%.3f", x, y, yaw)
                plan[split].argv.extend(_p("set_initial_pose:=true", f"initial_pose.x:={x:.8f}",
                                           f"initial_pose.y:={y:.8f}", f"initial_pose.yaw:={yaw:.8f}"))
                plan = plan[split:]
            if plan:
                self._launch(plan)
            if saved_drive:
                # The navigator's own TF buffer starts after AMCL and may
                # not yet cover the latest odometry stamp at activation.
                self._nap(2.0)
        except _Superseded:
            self._log.info("mode %s superseded by a newer request", mode)
            self._stop()
            return
        except Exception as exc:
            self._log.error("mode %s failed to start: %s", mode, exc)
            self._fail(mode)
            return
        self._set(mode, READY)
        self._log.info("mode %s ready", mode)
        self._watch(mode)

    def _launch(self, plan: list[Command]) -> None:
        first = len(self._procs)
        for command in plan:
            self._check()
            proc = self._spawn(command.argv, str(self._config.robot_root), child_env(self._config))
            self._procs.append([command.role, proc, command.lifecycle, command.node, None])
            self._log.info("started %s: %s", command.role, " ".join(command.argv))
        self._nap(self._settle)
        self._wait_for_topics(("/scan", "/odom", "/tf_static"))
        for entry in self._procs[first:]:
            if not entry[2]:
                continue
            self._check()
            handle = self._ros.lifecycle(entry[3]) if self._ros is not None else None
            if handle is None:
                raise RuntimeError("ROS is unavailable; cannot run lifecycle nodes")
            if not handle.wait(self._config.start_timeout):
                raise RuntimeError(f"{entry[0]}: lifecycle service never appeared")
            self._check()
            if not handle.change_state(CONFIGURE, self._config.start_timeout):
                raise RuntimeError(f"{entry[0]}: configure failed")
            self._check()
            if not handle.change_state(ACTIVATE, self._config.start_timeout):
                raise RuntimeError(f"{entry[0]}: activate failed")
            entry[4] = handle
        self._wait_for_topics(("/scan", "/odom", "/tf_static", "/map"))

    def _wait_for_topics(self, topics: tuple[str, ...]) -> None:
        deadline = time.monotonic() + self._config.start_timeout
        while True:
            self._check()
            for role, proc, *_ in self._procs:
                if role not in OPTIONAL and proc.poll() is not None:
                    raise RuntimeError(f"{role} exited during startup")
            missing = [topic for topic in topics if self._telemetry.get(topic) is None]
            if not missing:
                return
            if time.monotonic() >= deadline:
                counts = self._ros.publisher_counts(missing)
                sources = ", ".join(f"{topic} ({counts[topic]} publishers)" for topic in missing)
                raise RuntimeError(f"no telemetry on {sources}")
            self._nap(0.05)

    def _watch(self, mode: str) -> None:
        while True:
            with self._cond:
                if self._closed or self._pending is not None:
                    return
                self._cond.wait(self._poll)
            for entry in list(self._procs):
                if entry[1].poll() is None:
                    continue
                if entry[0] in OPTIONAL:
                    self._log.warning("optional %s exited; continuing", entry[0])
                    self._procs.remove(entry)
                    continue
                self._log.error("%s exited; stopping mode %s", entry[0], mode)
                self._fail(mode)
                return

    def _fail(self, mode: str) -> None:
        self._stop()
        self._telemetry.reset()  # never serve a half-live snapshot
        self._set(mode, ERROR)

    def _stop(self) -> bool:
        entries = self._procs
        if not entries:
            return True
        for _role, _proc, _lifecycle, _node, handle in reversed(entries):
            if handle is not None:
                try:
                    handle.change_state(DEACTIVATE, 2.0)  # best effort
                except Exception:  # pragma: no cover
                    pass
        for _role, proc, *_ in reversed(entries):
            _signal(proc, signal.SIGINT)
        self._reap([entry[1] for entry in entries], self._config.stop_timeout)
        for _role, proc, *_ in entries:
            if proc.poll() is None:
                _signal(proc, signal.SIGTERM)
        self._reap([entry[1] for entry in entries], 3.0)
        for role, proc, *_ in entries:
            if proc.poll() is None:
                self._log.error("%s did not stop; killing it", role)
                _signal(proc, signal.SIGKILL)
        self._reap([entry[1] for entry in entries], 2.0)
        self._procs = [entry for entry in entries if entry[1].poll() is None]
        return not self._procs

    def _reap(self, procs: list[Any], timeout: float) -> None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline and any(proc.poll() is None for proc in procs):
            time.sleep(0.05)

    def _nap(self, duration: float) -> None:
        deadline = time.monotonic() + duration
        while time.monotonic() < deadline:
            self._check()
            time.sleep(min(0.05, max(0.0, deadline - time.monotonic())))
        self._check()

    def _check(self) -> None:
        with self._cond:
            if self._closed or self._pending is not None:
                raise _Superseded()

    def _set(self, mode: str, state: str) -> None:
        with self._cond:
            self._mode, self._state = mode, state
