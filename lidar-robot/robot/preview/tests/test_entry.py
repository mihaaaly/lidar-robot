"""Entry point: argument handling, ``--help`` without ROS, and a real server."""

from __future__ import annotations

import contextlib
import http.client
import io
import json
import logging
import subprocess
import sys
import threading
import time
import unittest
from pathlib import Path

from preview import app
from preview.api import Server

from .support import FakeProcess, deployment

ROBOT_DIR = Path(__file__).resolve().parent.parent.parent  # robot/


class ArgumentTests(unittest.TestCase):
    def setUp(self):
        self._tmp = __import__("tempfile").TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.tmp = Path(self._tmp.name)
        self.config = deployment(self.tmp)

    def test_defaults(self):
        config = app.parse_args([])
        self.assertEqual((config.port, config.domain_id), (19190, 77))
        self.assertEqual(config.plan_timeout, 11.0)
        self.assertIsNone(config.map_yaml)
        self.assertIsNone(config.serial)
        self.assertEqual(config.robot_root, Path.cwd())  # `cd <robot-root>`
        self.assertTrue(str(config.ekf_params).endswith("config/ekf.yaml"))
        self.assertTrue(str(config.imu_node).endswith("src/mpu6050_node.py"))

    def test_flags(self):
        config = app.parse_args([
            "--robot-root", str(self.config.robot_root),
            "--map-yaml", "maps/test.yaml",
            "--serial", self.config.serial,
            "--port", "1234",
            "--ros-domain-id", "78", "--loopback-udp",
            "--save-maps-dir", "data/saved-maps", "--maps-db", "data/robot.db",
        ])
        self.assertEqual((config.port, config.domain_id, config.loopback_udp), (1234, 78, True))
        self.assertEqual(config.map_yaml, self.config.robot_root / "maps" / "test.yaml")
        self.assertEqual(config.serial, self.config.serial)
        self.assertEqual(config.save_maps_dir, self.config.robot_root / "data" / "saved-maps")
        self.assertEqual(config.maps_db, self.config.robot_root / "data" / "robot.db")

    def test_bad_values(self):
        for argv in (
            ["--robot-root", str(self.tmp / "nope")],
            ["--serial", "ttyUSB0"],
            ["--serial", "/dev/ttyUSB0; rm -rf /"],
            ["--map-yaml", str(self.tmp / "missing.yaml")],
            ["--port", "0"],
            ["--ros-domain-id", "10"],
            ["--maps-db", "data/robot.db"],
            ["--save-maps-dir", "data/saved-maps"],
        ):
            with self.assertRaises(SystemExit) as caught, contextlib.redirect_stderr(io.StringIO()):
                app.parse_args(argv)
            self.assertEqual(caught.exception.code, 2, argv)

    def test_help_works_without_ros(self):
        finished = subprocess.run(
            [sys.executable, "-m", "preview", "--help"],
            cwd=ROBOT_DIR, capture_output=True, text=True, timeout=60,
        )
        self.assertEqual(finished.returncode, 0, finished.stderr)
        for flag in ("--robot-root", "--map-yaml", "--serial", "--port", "--ros-domain-id",
                     "--stationary-navigation"):
            self.assertIn(flag, finished.stdout)


class EndToEndTests(unittest.TestCase):
    """Wires the real objects; without ROS every mode fails closed."""

    def setUp(self):
        logging.disable(logging.CRITICAL)
        self._tmp = __import__("tempfile").TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.config = deployment(Path(self._tmp.name))
        self.procs: list[FakeProcess] = []

        def spawn(argv, cwd, env):
            process = FakeProcess(argv, cwd, env)
            self.procs.append(process)
            return process

        self.api, self.supervisor, self.ros = app.build(self.config, spawnfn=spawn)
        self.server = Server(self.api, 0)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(
            target=lambda: self.server.serve_forever(poll_interval=0.02), daemon=True
        )
        self.thread.start()
        self.addCleanup(self._stop)

    def _stop(self):
        self.supervisor.close()
        if self.ros is not None:
            self.ros.stop()
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(5)
        logging.disable(logging.NOTSET)

    def request(self, method, path, document=None):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        try:
            body = json.dumps(document) if document is not None else None
            headers = {"Content-Type": "application/json"} if body else {}
            connection.request(method, path, body=body, headers=headers)
            response = connection.getresponse()
            payload = response.read()
            return response.status, json.loads(payload) if payload else None
        finally:
            connection.close()

    def test_idle_telemetry(self):
        status, body = self.request("GET", "/telemetry")
        self.assertEqual(status, 200)
        self.assertIs(body["configured"], True)
        self.assertEqual((body["mode"], body["state"], body["messages"]), ("idle", "idle", []))

    def test_mode_answers_promptly_and_fails_closed(self):
        started = time.monotonic()
        status, body = self.request("POST", "/mode", {"mode": "mapping"})
        self.assertEqual((status, body), (200, {"mode": "mapping"}))
        self.assertLess(time.monotonic() - started, 1.5)  # proxy deadline is 3 s

        deadline = time.monotonic() + 10
        state = None
        while time.monotonic() < deadline:
            _status, telemetry = self.request("GET", "/telemetry")
            state = telemetry["state"]
            if state in ("ready", "error"):
                break
            time.sleep(0.05)
        self.assertIn(state, ("ready", "error"))
        if self.ros is None:
            self.assertEqual(state, "error")
            self.assertEqual(self.request("POST", "/plan", {"x": 1, "y": 1}),
                             (409, {"error": "not_ready"}))

    def test_invalid_mode(self):
        self.assertEqual(self.request("POST", "/mode", {"mode": "drive"}),
                         (422, {"error": "invalid_mode"}))


if __name__ == "__main__":
    unittest.main()
