"""Test-only helpers: a throwaway deployment, fake processes, fake messages."""

from __future__ import annotations

import os
import time
from pathlib import Path

from preview.app import Config


def message(**fields):
    """A fake ROS message: the two features ``sanitize`` relies on."""

    names = tuple(fields)

    class FakeMessage:
        __slots__ = names

        @classmethod
        def get_fields_and_field_types(cls):
            return {name: "x" for name in cls.__slots__}

    instance = FakeMessage()
    for name, value in fields.items():
        setattr(instance, name, value)
    return instance


def _write(path: Path, text: str = "k: v\n") -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return path


def deployment(tmp_path: Path, **overrides) -> Config:
    """A complete, valid deployment layout inside ``tmp_path``."""

    root = tmp_path / "robot"
    _write(root / "config" / "ekf.yaml")
    _write(root / "config" / "nav2_params.yaml")
    _write(root / "config" / "mapper_params_online_async.yaml")
    _write(root / "src" / "mpu6050_node.py", "print('imu')\n")
    _write(root / "maps" / "test.yaml", "image: test.pgm\n")
    config = Config(
        robot_root=root,
        map_yaml=root / "maps" / "test.yaml",
        serial="/dev/serial/by-id/usb-test-if00-port0",
    )
    return config.__class__(**{**config.__dict__, **overrides})


PACKAGES = {
    "tf2_ros": ("static_transform_publisher",),
    "rplidar_ros": ("rplidar_composition",),
    "rf2o_laser_odometry": ("rf2o_laser_odometry_node",),
    "robot_localization": ("ekf_node",),
    "slam_toolbox": ("async_slam_toolbox_node",),
    "nav2_map_server": ("map_server",),
    "nav2_amcl": ("amcl",),
    "nav2_planner": ("planner_server",),
    "nav2_controller": ("controller_server",),
    "nav2_bt_navigator": ("bt_navigator",),
}


def fake_ament(tmp_path: Path) -> tuple[Path, dict]:
    """Create ``<prefix>/lib/<package>/<exe>`` stubs and a lookup function."""

    prefix = tmp_path / "ros"
    for package, executables in PACKAGES.items():
        for executable in executables:
            path = prefix / "lib" / package / executable
            _write(path, "#!/bin/sh\nexit 0\n")
            os.chmod(path, 0o755)
    return prefix, {package: str(prefix) for package in PACKAGES}.__getitem__


class FakeProcess:
    """Mimics the two ``Popen`` methods the supervisor uses."""

    def __init__(self, argv, cwd, env):
        self.argv = list(argv)
        self.cwd = cwd
        self.env = dict(env)
        self.pid = None  # makes os.killpg fall back to send_signal
        self.signals: list[int] = []
        self.returncode: int | None = None

    def poll(self):
        return self.returncode

    def send_signal(self, signum):
        self.signals.append(signum)
        if self.returncode is None:
            self.returncode = -signum

    def exit(self, code: int = 0):
        self.returncode = code


class FakeLifecycle:
    """Records ``configure``/``activate``/``deactivate`` and can misbehave."""

    def __init__(self, log, name, fail_on=None, appear=True, delay=0.0):
        self.log, self.name = log, name
        self.fail_on, self.appear, self.delay = fail_on, appear, delay

    def wait(self, timeout):
        if self.delay:
            time.sleep(min(self.delay, timeout))
        self.log.append(("wait", self.name))
        return self.appear

    def change_state(self, transition, timeout):
        self.log.append(("change", self.name, transition))
        return transition != self.fail_on


def grid(cells=None, width=10, height=10, resolution=0.5, origin=(0.0, 0.0), frame="map"):
    """JSON form of a ``nav_msgs/OccupancyGrid``."""

    return {
        "header": {"stamp": {"sec": 1, "nanosec": 0}, "frame_id": frame},
        "info": {
            "resolution": resolution,
            "width": width,
            "height": height,
            "origin": {"position": {"x": origin[0], "y": origin[1], "z": 0.0}},
        },
        "data": [0] * (width * height) if cells is None else list(cells),
    }


def path(points, frame="map"):
    """JSON form of a ``nav_msgs/Path`` through ``points``."""

    return {
        "header": {"stamp": {"sec": 2, "nanosec": 0}, "frame_id": frame},
        "poses": [
            {
                "header": {"stamp": {"sec": 2, "nanosec": 0}, "frame_id": frame},
                "pose": {
                    "position": {"x": float(x), "y": float(y), "z": 0.0},
                    "orientation": {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0},
                },
            }
            for x, y in points
        ],
    }
