"""Entry point: ``python3 -m preview --serial ... --map-yaml ...``.

Configuration is command line only. Requests cannot supply filesystem paths.
``--help`` works without ROS: every ROS import in this package is lazy.
"""

from __future__ import annotations

import argparse
import logging
import os
import re
import signal
import threading
from dataclasses import dataclass
from pathlib import Path

from . import modes
from .api import Api, Server
from .map_save import MapStore
from .ros import Ros, RosUnavailable
from .stationary_navigation import StationaryNavigation
from .telemetry import Telemetry

DEFAULT_PORT = 19190
DEFAULT_DOMAIN_ID = 77
_SERIAL = re.compile(r"^/dev/[A-Za-z0-9._+/-]{1,120}$")
_YAML = (".yaml", ".yml")
LOG_FORMAT = "%(asctime)s %(levelname)-7s %(name)s: %(message)s"


@dataclass(frozen=True)
class Config:
    robot_root: Path
    map_yaml: Path | None = None
    serial: str | None = None
    port: int = DEFAULT_PORT
    domain_id: int = DEFAULT_DOMAIN_ID
    loopback_udp: bool = False
    start_timeout: float = 30.0
    #: The proxy gives up at 12 s, so the planner call must answer before that.
    plan_timeout: float = 11.0
    stop_timeout: float = 6.0
    stationary_navigation: bool = False
    supervised_drive: bool = False
    start_probe: bool = False
    short_goal: bool = False
    save_maps_dir: Path | None = None
    maps_db: Path | None = None
    live_planning: bool = False
    manual_socket: str | None = None

    @property
    def ekf_params(self) -> Path:
        return self.robot_root / "config" / "ekf.yaml"

    @property
    def slam_params(self) -> Path:
        return self.robot_root / "config" / "mapper_params_online_async.yaml"

    @property
    def nav2_params(self) -> Path:
        return self.robot_root / "config" / "nav2_params.yaml"

    @property
    def imu_node(self) -> Path:
        return self.robot_root / "src" / "mpu6050_node.py"


def parse_args(argv: list[str] | None = None) -> Config:
    parser = argparse.ArgumentParser(
        prog="python3 -m preview",
        description=(
            "Isolated stationary Workspace preview: loopback telemetry snapshot and a "
            "Nav2 path preview. Physical drive requires explicit opt-in."
        ),
    )
    parser.add_argument("--robot-root", default=None,
                        help="deployment root holding config/ and src/ "
                             "(default: the current directory, like `cd <robot-root>`)")
    parser.add_argument("--map-yaml", default=None,
                        help="saved map for map_server (required for planning)")
    parser.add_argument("--serial", default=None,
                        help="RPLidar device, e.g. /dev/serial/by-id/usb-...-if00-port0")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT,
                        help="loopback HTTP port (default: %(default)s)")
    parser.add_argument("--ros-domain-id", type=int, choices=(DEFAULT_DOMAIN_ID, 78),
                        default=DEFAULT_DOMAIN_ID, help="dedicated local ROS domain (default: %(default)s)")
    parser.add_argument("--live-planning", action="store_true",
                        help="plan on current SLAM by default, or localize on an explicit catalog map")
    parser.add_argument("--loopback-udp", action="store_true",
                        help="use the bundled Fast DDS loopback-only UDP profile")
    parser.add_argument("--stationary-navigation", action="store_true",
                        help="one NavigateToPose test with diagnostic-only output; disconnect motor power")
    parser.add_argument("--short-goal", action="store_true", help="supervised short approach, three seconds maximum")
    parser.add_argument("--start-probe", action="store_true", help="limit supervised drive to one brief start test")
    parser.add_argument("--supervised-drive", action="store_true",
                        help="supervised saved-map navigation, domain 78 only")
    parser.add_argument("--manual-socket", help="share the motor output with manual control in catalog mode")
    parser.add_argument("--save-maps-dir", type=Path, help="existing directory for web-saved map files")
    parser.add_argument("--maps-db", type=Path, help="existing Node-RED SQLite map catalog")
    args = parser.parse_args(argv)
    if (args.save_maps_dir is None) != (args.maps_db is None):
        parser.error("--save-maps-dir and --maps-db must be configured together")
    if args.live_planning and (args.map_yaml or args.stationary_navigation or not args.maps_db):
        parser.error("--live-planning requires a catalog and excludes fixed map / stationary navigation")
    if args.short_goal and (not args.supervised_drive or args.start_probe):
        parser.error("--short-goal requires --supervised-drive and excludes --start-probe")
    if args.start_probe and not args.supervised_drive:
        parser.error("--start-probe requires --supervised-drive")
    if args.manual_socket is not None and not (args.manual_socket and args.live_planning and args.supervised_drive
                                              and not args.short_goal and not args.start_probe):
        parser.error("--manual-socket requires live planning and supervised drive without probe flags")
    if args.supervised_drive and (args.stationary_navigation or args.ros_domain_id != 78 or
                                  not (args.serial and args.loopback_udp and (args.map_yaml or args.manual_socket))):
        parser.error("--supervised-drive requires fixed map or shared catalog mode, serial, loopback UDP and domain 78")
    if args.stationary_navigation and not (args.serial and args.map_yaml and args.loopback_udp):
        parser.error("--stationary-navigation requires --serial, --map-yaml and --loopback-udp")

    root = Path(args.robot_root or Path.cwd()).expanduser()
    if not root.is_absolute():
        root = (Path.cwd() / root).resolve()
    if not root.is_dir():
        parser.error(f"--robot-root is not a directory: {root}")
    if args.serial is not None and not _SERIAL.match(args.serial):
        parser.error("--serial must be an absolute /dev/ device path")
    map_yaml = None
    if args.map_yaml is not None:
        map_yaml = Path(args.map_yaml).expanduser()
        if not map_yaml.is_absolute():
            map_yaml = (root / map_yaml).resolve()
        if map_yaml.suffix.lower() not in _YAML or not map_yaml.is_file():
            parser.error(f"--map-yaml must be an existing .yaml/.yml file: {map_yaml}")
    if not 1 <= args.port <= 65535:
        parser.error("--port must be 1..65535")
    save_dir, maps_db = (
        (root / path.expanduser()).resolve() if path is not None else None
        for path in (args.save_maps_dir, args.maps_db)
    )
    return Config(robot_root=root, map_yaml=map_yaml, serial=args.serial,
                  port=args.port, domain_id=args.ros_domain_id, loopback_udp=args.loopback_udp,
                  supervised_drive=args.supervised_drive, start_probe=args.start_probe, short_goal=args.short_goal,
                  stationary_navigation=args.stationary_navigation, save_maps_dir=save_dir, maps_db=maps_db,
                  live_planning=args.live_planning, manual_socket=args.manual_socket)


def build(config: Config, spawnfn=None, log: logging.Logger | None = None):
    """Wire store, ROS adapter, supervisor and API (one runtime each)."""

    log = log or logging.getLogger("preview")
    telemetry = Telemetry()
    ros = Ros(telemetry)
    try:
        ros.start(config.domain_id)
    except RosUnavailable as exc:
        log.warning("ROS is unavailable (%s); telemetry stays empty", exc)
        ros.stop()
        ros = None
    backend = None
    if config.stationary_navigation or config.supervised_drive:
        if ros is None:
            raise RosUnavailable("the stationary action test requires ROS")
        try:
            backend = ros.enable_stationary_backend()
        except RosUnavailable:
            ros.stop()
            raise
        if config.supervised_drive:
            log.warning("Physical supervised drive enabled")
        else:
            log.warning("stationary navigation enabled: keep motor power physically disconnected")
    supervisor = modes.Supervisor(
        config, telemetry, ros, spawnfn=spawnfn or modes.spawn, log=logging.getLogger("preview.modes")
    )
    navigation = None
    if config.manual_socket:
        from supervised_drive import WorkspaceDrive
        navigation = WorkspaceDrive(telemetry, supervisor, backend, ros.node, config.manual_socket)
    elif config.supervised_drive:
        from supervised_drive import SupervisedDrive
        navigation = SupervisedDrive(telemetry, supervisor, backend, ros.node, probe=config.start_probe,
                                     short_goal=config.short_goal)
    elif config.stationary_navigation:
        navigation = StationaryNavigation(telemetry, supervisor, backend)
    if navigation is not None:
        navigation.start_watchdog()
    map_store = MapStore(config.save_maps_dir, config.maps_db) if config.save_maps_dir and config.maps_db else None
    api = Api(config, telemetry, supervisor, ros, log=logging.getLogger("preview.api"),
              navigation=navigation, map_store=map_store)
    return api, supervisor, ros


def main(argv: list[str] | None = None) -> int:
    logging.basicConfig(level=logging.INFO, format=LOG_FORMAT)
    log = logging.getLogger("preview")
    config = parse_args(argv)

    # The preview owns a dedicated domain and keeps discovery on loopback; the
    # same environment is handed to every child (see modes.child_env).
    try:
        ros_env = modes.child_env(config)
    except modes.ModeError as exc:
        log.error("%s", exc)
        return 1
    names = ("ROS_DOMAIN_ID", "ROS_AUTOMATIC_DISCOVERY_RANGE", "ROS_LOCALHOST_ONLY", "ROS_STATIC_PEERS")
    if config.loopback_udp:
        names += ("RMW_IMPLEMENTATION", "FASTRTPS_DEFAULT_PROFILES_FILE", "FASTDDS_BUILTIN_TRANSPORTS")
    for name in names:
        if name in ros_env:
            os.environ[name] = ros_env[name]
        else:
            os.environ.pop(name, None)

    try:
        api, supervisor, ros = build(config, log=log)
    except RosUnavailable as exc:
        log.error("stationary navigation unavailable: %s", exc)
        return 1
    server = Server(api, config.port)

    def handle_signal(signum, _frame):  # pragma: no cover - signal path
        log.info("received signal %s; shutting down", signum)
        threading.Thread(target=server.shutdown, daemon=True).start()

    for signum in (signal.SIGINT, signal.SIGTERM):
        signal.signal(signum, handle_signal)

    log.info("preview on http://127.0.0.1:%d (root=%s, map=%s, serial=%s)",
             config.port, config.robot_root, config.map_yaml or "-", config.serial or "-")
    try:
        server.serve_forever(poll_interval=0.2)
    finally:
        api.close()
        supervisor.close()
        server.server_close()
        if ros is not None:
            ros.stop()
        log.info("preview stopped")
    return 0
