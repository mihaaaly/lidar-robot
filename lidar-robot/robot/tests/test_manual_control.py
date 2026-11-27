"""Tests for robot/manual_control.py.

    cd lidar-robot && PYTHONDONTWRITEBYTECODE=1 \
        python3 -m unittest discover -s robot/tests -v
"""

from __future__ import annotations

import contextlib, importlib.util, json, os, re, shutil, socket, stat, subprocess
import sys, tempfile, threading, time, unittest
from unittest.mock import Mock

ROBOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
LIDAR_DIR = os.path.dirname(ROBOT_DIR)
if ROBOT_DIR not in sys.path:
    sys.path.insert(0, ROBOT_DIR)

import manual_control as mc  # noqa: E402

OWNER_A, OWNER_B = "a" * 64, "b" * 64
TOKEN_RE = re.compile(r"\A[0-9a-f]{32}\Z")


class Clock:
    def __init__(self, value=1000.0):
        self.value, self.lock = value, threading.Lock()

    def monotonic(self):
        with self.lock:
            return self.value

    def advance(self, seconds):
        with self.lock:
            self.value += seconds


class Readiness:
    def __init__(self, ready=True):
        self.ready, self.lock = ready, threading.Lock()

    def __call__(self):
        with self.lock:
            return self.ready

    def set(self, ready):
        with self.lock:
            self.ready = ready


class Publisher:
    def __init__(self, fail=False):
        self.commands, self.fail, self.lock = [], fail, threading.Lock()

    def __call__(self, command):
        if self.fail:
            raise RuntimeError("publish failure")
        with self.lock:
            self.commands.append(command)

    @property
    def last(self):
        with self.lock:
            return self.commands[-1] if self.commands else None

    def clear(self):
        with self.lock:
            self.commands.clear()


class MotionFailPublisher(Publisher):
    def __call__(self, command):
        if command != mc.ZERO_COMMAND:
            raise RuntimeError("motion publish failure")
        super().__call__(command)


class ZeroFailPublisher(Publisher):
    def __init__(self, mode):
        super().__init__()
        self.mode = mode

    def __call__(self, command):
        if command == mc.ZERO_COMMAND:
            if self.mode == "raise":
                raise RuntimeError("zero publish failure")
            return False
        super().__call__(command)


def make_control(*, ready=True, publisher=None, clock=None):
    clock, publisher = clock or Clock(), publisher or Publisher()
    return mc.ManualControl(Readiness(ready), publisher, clock=clock), clock, publisher


def lease_for(control, owner=OWNER_A):
    response = control.claim(owner, control.status()["generation"])
    assert "lease" in response, response
    return response["lease"]


class CoreTests(unittest.TestCase):
    def test_status_claim_and_competing_owner(self):
        control, clock, publisher = make_control()
        status = control.status()
        self.assertEqual(set(status), {"ready", "busy", "generation"})
        self.assertTrue(status["ready"])
        self.assertFalse(status["busy"])
        self.assertRegex(status["generation"], TOKEN_RE)
        self.assertEqual(publisher.commands, [])

        lease = lease_for(control)
        self.assertRegex(lease, TOKEN_RE)
        self.assertEqual(publisher.commands, [])  # claim never moves
        self.assertTrue(control.status()["busy"])
        self.assertEqual(control.claim(OWNER_B, status["generation"]),
                         {"error": mc.ERROR_CONTROL_BUSY})
        self.assertEqual(control.claim(OWNER_A, "0" * 32),
                         {"error": mc.ERROR_CONTROL_EXPIRED})
        self.assertEqual(control.heartbeat(OWNER_B, lease, "forward")["error"],
                         mc.ERROR_CONTROL_EXPIRED)
        self.assertEqual(control.heartbeat(OWNER_A, lease, "forward"), {"ok": True})

    def test_fixed_vectors_and_first_direction_wins(self):
        expected = {
            "forward": mc.VelocityCommand(linear_x=0.2),
            "backward": mc.VelocityCommand(linear_x=-0.2),
            "left": mc.VelocityCommand(angular_z=0.5),
            "right": mc.VelocityCommand(angular_z=-0.5),
        }
        for direction, command in expected.items():
            with self.subTest(direction=direction):
                control, _clock, publisher = make_control()
                lease = lease_for(control)
                self.assertEqual(control.heartbeat(OWNER_A, lease, direction), {"ok": True})
                self.assertEqual(publisher.last, command)
                self.assertEqual((publisher.last.linear_y, publisher.last.linear_z,
                                  publisher.last.angular_x, publisher.last.angular_y),
                                 (0.0, 0.0, 0.0, 0.0))
                publisher.clear()
                control.heartbeat(OWNER_A, lease, "left" if direction != "left" else "right")
                self.assertEqual(publisher.commands, [command])  # direction is fixed

    def test_expiry_extends_with_heartbeat_and_never_revives(self):
        control, clock, publisher = make_control()
        lease = lease_for(control)
        clock.advance(0.3)
        control.heartbeat(OWNER_A, lease, "forward")
        clock.advance(0.3)  # 0.6 s after claim, 0.3 s after heartbeat
        control.tick()
        self.assertTrue(control.status()["busy"])
        self.assertEqual(publisher.last, mc.DIRECTION_COMMANDS["forward"])

        clock.advance(mc.LEASE_TTL_SECONDS)
        control.tick()
        self.assertFalse(control.status()["busy"])
        self.assertEqual(publisher.last, mc.ZERO_COMMAND)
        count = len(publisher.commands)
        self.assertEqual(control.heartbeat(OWNER_A, lease, "forward"),
                         {"error": mc.ERROR_CONTROL_EXPIRED})
        control.tick()
        self.assertEqual(len(publisher.commands), count)

        publisher.clear()
        self.assertIn("lease", control.claim(OWNER_B, control.status()["generation"]))
        self.assertEqual(publisher.commands, [])  # a new claim still does not move

    def test_release_is_scoped_and_idempotent(self):
        control, _clock, publisher = make_control()
        lease = lease_for(control)
        control.heartbeat(OWNER_A, lease, "forward")
        self.assertEqual(control.release(OWNER_B, lease), {"ok": True})
        self.assertTrue(control.status()["busy"])
        self.assertEqual(publisher.last, mc.DIRECTION_COMMANDS["forward"])
        self.assertEqual(control.release(OWNER_A, "f" * 32), {"ok": True})
        self.assertTrue(control.status()["busy"])
        self.assertEqual(control.release(OWNER_A, lease), {"ok": True})
        self.assertFalse(control.status()["busy"])
        self.assertEqual(publisher.last, mc.ZERO_COMMAND)
        count = len(publisher.commands)
        self.assertEqual(control.release(OWNER_A, lease), {"ok": True})
        self.assertEqual(len(publisher.commands), count)
        self.assertEqual(control.release(OWNER_A, "1" * 32), {"ok": True})

    def test_stop_rotates_generation_and_blocks_replay(self):
        control, _clock, publisher = make_control()
        generation_one = control.status()["generation"]
        lease = lease_for(control)
        control.heartbeat(OWNER_A, lease, "backward")
        self.assertEqual(control.stop(), {"ok": True})
        generation_two = control.status()["generation"]
        self.assertNotEqual(generation_one, generation_two)
        self.assertRegex(generation_two, TOKEN_RE)
        self.assertFalse(control.status()["busy"])
        self.assertEqual(publisher.last, mc.ZERO_COMMAND)
        self.assertEqual(control.claim(OWNER_A, generation_one),
                         {"error": mc.ERROR_CONTROL_EXPIRED})
        self.assertEqual(control.heartbeat(OWNER_A, lease, "backward"),
                         {"error": mc.ERROR_CONTROL_EXPIRED})
        self.assertIn("lease", control.claim(OWNER_A, generation_two))
        before = control.status()["generation"]
        self.assertEqual(control.stop(), {"ok": True})
        self.assertNotEqual(before, control.status()["generation"])

    def test_offline_and_readiness_loss_never_auto_resume(self):
        control, _clock, publisher = make_control(ready=False)
        status = control.status()
        self.assertFalse(status["ready"])
        self.assertEqual(control.claim(OWNER_A, status["generation"]),
                         {"error": mc.ERROR_CONTROL_UNAVAILABLE})
        self.assertFalse(control.status()["busy"])
        self.assertEqual(publisher.commands, [])

        control, _clock, publisher = make_control()
        ready = control._readiness
        lease = lease_for(control)
        control.heartbeat(OWNER_A, lease, "right")
        generation_before_loss = control.status()["generation"]
        ready.set(False)
        control.tick()
        self.assertFalse(control.status()["busy"])
        self.assertEqual(publisher.last, mc.ZERO_COMMAND)
        generation_after_loss = control.status()["generation"]
        self.assertNotEqual(generation_before_loss, generation_after_loss)
        self.assertEqual(control.heartbeat(OWNER_A, lease, "right")["error"],
                         mc.ERROR_CONTROL_UNAVAILABLE)
        ready.set(True)
        status = control.status()
        self.assertTrue(status["ready"])
        self.assertFalse(status["busy"])  # no auto-resume
        self.assertEqual(control.heartbeat(OWNER_A, lease, "right"),
                         {"error": mc.ERROR_CONTROL_EXPIRED})
        self.assertEqual(control.claim(OWNER_A, generation_before_loss),
                         {"error": mc.ERROR_CONTROL_EXPIRED})
        self.assertIn("lease", control.claim(OWNER_A, generation_after_loss))

    def test_readiness_loss_without_motion_does_not_publish(self):
        control, _clock, _publisher = make_control()
        lease_for(control)
        control._readiness.set(False)
        control.tick()
        self.assertFalse(control.status()["busy"])
        self.assertEqual(_publisher.commands, [])

    def test_shutdown_stops_only_if_moving_and_rejects_claims(self):
        idle, _clock, idle_publisher = make_control()
        idle.shutdown()
        self.assertEqual(idle_publisher.commands, [])
        self.assertEqual(idle.claim(OWNER_A, idle.status()["generation"]),
                         {"error": mc.ERROR_CONTROL_UNAVAILABLE})

        control, _clock, publisher = make_control()
        lease = lease_for(control)
        control.heartbeat(OWNER_A, lease, "forward")
        control.shutdown()
        self.assertEqual(publisher.last, mc.ZERO_COMMAND)
        count = len(publisher.commands)
        control.shutdown()
        self.assertEqual(len(publisher.commands), count)
        self.assertFalse(control.status()["ready"])
        self.assertFalse(control.status()["busy"])
        self.assertEqual(control.claim(OWNER_A, control.status()["generation"]),
                         {"error": mc.ERROR_CONTROL_UNAVAILABLE})

    def test_publisher_and_probe_fail_closed(self):
        motion_fail = MotionFailPublisher()
        control, _clock, _publisher = make_control(publisher=motion_fail)
        lease = lease_for(control)
        self.assertEqual(control.heartbeat(OWNER_A, lease, "forward"),
                         {"error": mc.ERROR_CONTROL_UNAVAILABLE})
        self.assertFalse(control.status()["busy"])
        self.assertEqual(motion_fail.commands, [mc.ZERO_COMMAND])  # zero attempted
        self.assertEqual(control.release(OWNER_A, lease), {"ok": True})

        control = mc.ManualControl(Readiness(), lambda command: False, clock=Clock())
        lease = lease_for(control)
        self.assertEqual(control.heartbeat(OWNER_A, lease, "left"),
                         {"error": mc.ERROR_CONTROL_UNAVAILABLE})
        self.assertFalse(control.status()["busy"])

        def broken():
            raise RuntimeError("graph unavailable")

        control = mc.ManualControl(broken, Publisher(), clock=Clock())
        status = control.status()
        self.assertFalse(status["ready"])
        self.assertEqual(control.claim(OWNER_A, status["generation"]),
                         {"error": mc.ERROR_CONTROL_UNAVAILABLE})

    def test_stop_and_release_report_failed_zero(self):
        for mode in ("raise", "false"):
            with self.subTest(mode=mode):
                publisher = ZeroFailPublisher(mode)
                control = mc.ManualControl(Readiness(), publisher, clock=Clock())
                lease = lease_for(control)
                self.assertEqual(control.heartbeat(OWNER_A, lease, "forward"),
                                 {"ok": True})
                self.assertEqual(control.release(OWNER_A, lease),
                                 {"error": mc.ERROR_CONTROL_UNAVAILABLE})
                self.assertFalse(control.status()["busy"])

                lease = lease_for(control)
                self.assertEqual(control.heartbeat(OWNER_A, lease, "left"),
                                 {"ok": True})
                old_generation = control.status()["generation"]
                self.assertEqual(control.stop(),
                                 {"error": mc.ERROR_CONTROL_UNAVAILABLE})
                self.assertFalse(control.status()["busy"])
                self.assertEqual(control.claim(OWNER_A, old_generation),
                                 {"error": mc.ERROR_CONTROL_EXPIRED})
                self.assertIn("lease", control.claim(OWNER_A, control.status()["generation"]))

    def test_bad_requests_never_change_state(self):
        control, _clock, publisher = make_control()
        generation = control.status()["generation"]
        bad = [
            None, [], "status", 42, {}, {"action": "nope"},
            {"action": "status", "extra": 1},
            {"action": "claim", "owner": OWNER_A},
            {"action": "claim", "owner": OWNER_A, "generation": "0" * 32, "x": 1},
            {"action": "claim", "owner": OWNER_A.upper(), "generation": generation},
            {"action": "claim", "owner": "a" * 63, "generation": generation},
            {"action": "claim", "owner": OWNER_A, "generation": "0" * 31},
            {"action": "claim", "owner": OWNER_A, "generation": generation.upper()},
            {"action": "heartbeat", "owner": OWNER_A, "lease": "1" * 32},
            {"action": "heartbeat", "owner": OWNER_A, "lease": "1" * 32, "direction": "up"},
            {"action": "release", "owner": OWNER_A},
            {"action": "release", "owner": OWNER_A, "lease": "1" * 31},
            {"action": "stop", "x": 1},
        ]
        for request in bad:
            with self.subTest(request=request):
                self.assertEqual(control.dispatch(request), {"error": mc.ERROR_BAD_REQUEST})
        self.assertFalse(control.status()["busy"])
        self.assertEqual(publisher.commands, [])
        self.assertEqual(set(control.dispatch({"action": "status"})),
                         {"ready", "busy", "generation"})
        self.assertEqual(control.dispatch({"action": "stop"}), {"ok": True})

    def test_watchdog_bounds_and_lifecycle(self):
        self.assertLess(mc.DEFAULT_IO_TIMEOUT_SECONDS, 0.2)
        self.assertLessEqual(mc.WATCHDOG_INTERVAL_SECONDS,
                             mc.MAX_WATCHDOG_INTERVAL_SECONDS)
        self.assertLessEqual(mc.MAX_WATCHDOG_INTERVAL_SECONDS, 0.05)
        control, _clock, publisher = make_control()
        for interval in (0, 0.051):
            with self.assertRaises(ValueError):
                mc.Watchdog(control, interval=interval)
        watchdog = mc.Watchdog(control, interval=0.01)
        watchdog.start()
        watchdog.start()
        watchdog.stop()
        self.assertEqual(publisher.commands, [])


class Endpoint:
    def __init__(self, name, namespace="/", qos=None, topic_type=mc.TWIST_TYPE):
        self.node_name, self.node_namespace = name, namespace
        self.qos_profile, self.topic_type = qos, topic_type


class Qos:
    def __init__(self, durability="VOLATILE"):
        self.durability, self.reliability = durability, "RELIABLE"


class ReadinessTests(unittest.TestCase):
    def test_backend_requires_a_matched_subscription_as_well_as_the_graph(self):
        backend = mc.RosBackend(node_name="manual_control")
        backend._available = True
        backend._node = Mock()
        backend._node.get_name.return_value = "manual_control"
        backend._node.get_namespace.return_value = "/"
        backend._node.get_subscriptions_info_by_topic.return_value = [Endpoint("motor_controller")]
        backend._node.get_publishers_info_by_topic.return_value = [Endpoint("manual_control")]
        backend._publisher = Mock()
        backend._publisher.get_subscription_count.return_value = 0
        self.assertFalse(backend.is_ready())
        backend._publisher.get_subscription_count.return_value = 1
        self.assertTrue(backend.is_ready())
        backend._node.get_subscriptions_info_by_topic.return_value = [Endpoint("diagnostics")]
        self.assertFalse(backend.is_ready())

    def test_motor_controller_identity(self):
        own = Endpoint("manual_control")
        motor = Endpoint("motor_controller", "/", Qos())
        self.assertFalse(mc.evaluate_readiness([], [own], own_node_name="manual_control"))
        self.assertFalse(mc.evaluate_readiness([motor], [], own_node_name="manual_control"))
        self.assertTrue(mc.evaluate_readiness([motor], [own], own_node_name="manual_control"))
        self.assertFalse(mc.evaluate_readiness(
            [Endpoint("motor_controller2", "/", Qos())], [own], own_node_name="manual_control"))
        self.assertFalse(mc.evaluate_readiness(
            [Endpoint("motor_controller", "/robot", Qos())], [own], own_node_name="manual_control"))
        self.assertFalse(mc.evaluate_readiness(
            [Endpoint("motor_controller", "/", Qos(), "std_msgs/msg/String")], [own],
            own_node_name="manual_control"))
        self.assertTrue(mc.evaluate_readiness(
            [Endpoint("motor_controller", "", Qos())], [own], own_node_name="manual_control"))

    def test_no_other_publisher_and_unique_own_name(self):
        motor, own = Endpoint("motor_controller", "/", Qos()), Endpoint("manual_control")
        other = Endpoint("teleop")
        self.assertTrue(mc.evaluate_readiness([motor], [own], own_node_name="manual_control"))
        self.assertFalse(mc.evaluate_readiness([motor], [own, other], own_node_name="manual_control"))
        self.assertFalse(mc.evaluate_readiness([motor], [other], own_node_name="manual_control"))
        self.assertFalse(mc.evaluate_readiness(
            [motor], [own, Endpoint("manual_control")], own_node_name="manual_control"))
        self.assertFalse(mc.evaluate_readiness(
            [motor], [Endpoint("manual_control", "/", topic_type="std_msgs/msg/String")],
            own_node_name="manual_control"))

    def test_qos_and_dict_endpoints(self):
        own = Endpoint("manual_control")
        for durability in ("TRANSIENT_LOCAL", "UNKNOWN"):
            self.assertFalse(mc.evaluate_readiness(
                [Endpoint("motor_controller", "/", Qos(durability))], [own],
                own_node_name="manual_control"))
        self.assertTrue(mc.evaluate_readiness(
            [{"node_name": "motor_controller", "node_namespace": "/",
              "topic_type": mc.TWIST_TYPE,
              "qos_profile": {"durability": "VOLATILE"}}],
            [{"node_name": "manual_control", "node_namespace": "/",
              "topic_type": mc.TWIST_TYPE}],
            own_node_name="manual_control"))


class SocketFixture:
    def __init__(self, *, io_timeout=0.5):
        self.clock, self.readiness, self.publisher = Clock(), Readiness(), Publisher()
        self.control = mc.ManualControl(self.readiness, self.publisher, clock=self.clock)
        self.tmp = tempfile.mkdtemp(prefix="manual-control-test-")
        os.chmod(self.tmp, 0o700)
        self.path = os.path.join(self.tmp, "control.sock")
        self.server = mc.ControlServer(self.control, self.path, io_timeout=io_timeout)
        try:
            self.server.start()
        except Exception:
            shutil.rmtree(self.tmp, ignore_errors=True)
            raise

    def close(self):
        self.server.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()

    @contextlib.contextmanager
    def connection(self, timeout=2.0):
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(timeout)
        try:
            sock.connect(self.path)
            yield sock
        finally:
            sock.close()

    def raw(self, payload, timeout=2.0):
        with self.connection(timeout) as sock:
            if payload:
                try:
                    sock.sendall(payload)
                except (BrokenPipeError, ConnectionResetError):
                    pass
            chunks = []
            while True:
                try:
                    chunk = sock.recv(4096)
                except (socket.timeout, ConnectionResetError):
                    return None
                if not chunk:
                    break
                chunks.append(chunk)
                if b"\n" in chunk:
                    break
            data = b"".join(chunks)
            return json.loads(data.split(b"\n", 1)[0].decode()) if data else None

    def request(self, request, timeout=2.0):
        return self.raw(json.dumps(request, separators=(",", ":")).encode() + b"\n", timeout)


class SocketTests(unittest.TestCase):
    def test_roundtrip_and_permissions(self):
        with SocketFixture() as fx:
            info = os.lstat(fx.path)
            self.assertTrue(stat.S_ISSOCK(info.st_mode))
            self.assertEqual(stat.S_IMODE(info.st_mode), 0o600)
            generation = fx.request({"action": "status"})["generation"]
            lease = fx.request({"action": "claim", "owner": OWNER_A,
                                "generation": generation})["lease"]
            self.assertRegex(lease, TOKEN_RE)
            self.assertEqual(fx.publisher.commands, [])
            self.assertEqual(fx.request({"action": "heartbeat", "owner": OWNER_A,
                                         "lease": lease, "direction": "forward"}),
                             {"ok": True})
            self.assertEqual(fx.publisher.last, mc.DIRECTION_COMMANDS["forward"])
            self.assertTrue(fx.request({"action": "status"})["busy"])
            self.assertEqual(fx.request({"action": "release", "owner": OWNER_A,
                                         "lease": lease}), {"ok": True})
            self.assertEqual(fx.publisher.last, mc.ZERO_COMMAND)
            self.assertFalse(fx.request({"action": "status"})["busy"])

    def test_stop_roundtrip_rotates_generation(self):
        with SocketFixture() as fx:
            generation = fx.request({"action": "status"})["generation"]
            lease = fx.request({"action": "claim", "owner": OWNER_A,
                                "generation": generation})["lease"]
            fx.request({"action": "heartbeat", "owner": OWNER_A,
                        "lease": lease, "direction": "left"})
            self.assertEqual(fx.request({"action": "stop"}), {"ok": True})
            new_generation = fx.request({"action": "status"})["generation"]
            self.assertNotEqual(generation, new_generation)
            self.assertEqual(fx.request({"action": "claim", "owner": OWNER_A,
                                         "generation": generation}),
                             {"error": mc.ERROR_CONTROL_EXPIRED})
            self.assertIn("lease", fx.request({"action": "claim", "owner": OWNER_A,
                                               "generation": new_generation}))

    def test_server_closes_after_one_response(self):
        with SocketFixture() as fx:
            with fx.connection() as sock:
                sock.sendall(b'{"action":"status"}\n')
                first = sock.makefile("rb").readline()
                self.assertTrue(first.endswith(b"\n"))
                self.assertIn(b'"generation"', first)
                self.assertEqual(sock.recv(1), b"")

    def test_non_commands_are_bad_or_ignored(self):
        with SocketFixture() as fx:
            self.assertEqual(fx.raw(b"\n"), {"error": mc.ERROR_BAD_REQUEST})
            self.assertEqual(fx.raw(b"\xff\xfe\n"), {"error": mc.ERROR_BAD_REQUEST})
            self.assertEqual(fx.raw(b"{not json}\n"), {"error": mc.ERROR_BAD_REQUEST})
            self.assertEqual(fx.raw(b'{"action":"status","action":"status"}\n'),
                             {"error": mc.ERROR_BAD_REQUEST})
            self.assertEqual(fx.request({"action": "stop", "extra": True}),
                             {"error": mc.ERROR_BAD_REQUEST})
            oversized = b'{"action":"claim"}' + b" " * (mc.MAX_MESSAGE_BYTES + 32)
            self.assertEqual(fx.raw(oversized), {"error": mc.ERROR_BAD_REQUEST})
            self.assertFalse(fx.request({"action": "status"})["busy"])
            self.assertEqual(fx.publisher.commands, [])

    def test_partial_message_is_never_a_command(self):
        with SocketFixture() as fx:
            with fx.connection() as sock:
                sock.sendall(b'{"action":"claim","owner":"' + OWNER_A.encode()
                             + b'","generation":"')
                sock.shutdown(socket.SHUT_WR)
                self.assertEqual(sock.recv(4096), b"")
            self.assertFalse(fx.request({"action": "status"})["busy"])

    def test_slow_client_is_bounded(self):
        with SocketFixture(io_timeout=0.15) as fx:
            silent = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            try:
                silent.settimeout(2.0)
                silent.connect(fx.path)
                time.sleep(0.3)
                self.assertTrue(fx.request({"action": "status"}, timeout=2.0)["ready"])
            finally:
                silent.close()

    def test_socket_path_cleanup_and_fail_closed(self):
        fx = SocketFixture()
        path = fx.path
        self.assertTrue(os.path.lexists(path))
        fx.close()
        self.assertFalse(os.path.lexists(path))

        control = mc.ManualControl(Readiness(), Publisher(), clock=Clock())
        tmp = tempfile.mkdtemp(prefix="manual-control-existing-")
        os.chmod(tmp, 0o700)
        existing = os.path.join(tmp, "control.sock")
        try:
            with open(existing, "wb") as handle:
                handle.write(b"do-not-remove")
            with self.assertRaises(FileExistsError):
                mc.ControlServer(control, existing).bind()
            with open(existing, "rb") as handle:
                self.assertEqual(handle.read(), b"do-not-remove")
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_unsafe_paths_are_rejected(self):
        control = mc.ManualControl(Readiness(), Publisher(), clock=Clock())
        with self.assertRaises(mc.SocketSetupError):
            mc.ControlServer(control, "relative.sock")
        missing = os.path.join(tempfile.gettempdir(), "no-such-mc-dir", "s.sock")
        with self.assertRaises(mc.SocketSetupError):
            mc.ControlServer(control, missing).bind()
        for mode in (0o755, 0o500):
            tmp = tempfile.mkdtemp(prefix="manual-control-mode-")
            os.chmod(tmp, mode)
            path = os.path.join(tmp, "control.sock")
            try:
                with self.assertRaises(mc.SocketSetupError):
                    mc.ControlServer(control, path).bind()
                self.assertFalse(os.path.lexists(path))
            finally:
                os.chmod(tmp, 0o700)
                shutil.rmtree(tmp, ignore_errors=True)


class ImportAndBackendTests(unittest.TestCase):
    def test_import_does_not_import_ros(self):
        code = ("import sys, manual_control\n"
                "assert 'rclpy' not in sys.modules\n"
                "assert 'geometry_msgs' not in sys.modules\nprint('ok')\n")
        result = subprocess.run(
            [sys.executable, "-c", code], cwd=ROBOT_DIR,
            env=dict(os.environ, PYTHONDONTWRITEBYTECODE="1"),
            capture_output=True, text=True, timeout=20)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), "ok")

    def test_unavailable_backend_is_fail_closed(self):
        backend = mc.RosBackend()
        self.assertFalse(backend.available)
        self.assertFalse(backend.is_ready())
        self.assertFalse(backend.publish(mc.DIRECTION_COMMANDS["forward"]))
        backend.close()

    def test_cli_argument_errors(self):
        env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1")
        relative = subprocess.run(
            [sys.executable, "robot/manual_control.py", "--socket", "relative.sock"],
            cwd=LIDAR_DIR, env=env, capture_output=True, text=True, timeout=20)
        self.assertEqual(relative.returncode, 2)
        self.assertIn("absolute", relative.stderr)
        missing = os.path.join(tempfile.gettempdir(), "no-such-mc-cli", "s.sock")
        result = subprocess.run(
            [sys.executable, "robot/manual_control.py", "--socket", missing],
            cwd=LIDAR_DIR, env=env, capture_output=True, text=True, timeout=20)
        self.assertEqual(result.returncode, 2)

    @unittest.skipIf(importlib.util.find_spec("rclpy") is not None,
                     "rclpy installed; avoid starting ROS in unit tests")
    def test_cli_starts_serves_and_cleans_up(self):
        tmp = tempfile.mkdtemp(prefix="manual-control-cli-")
        os.chmod(tmp, 0o700)
        path = os.path.join(tmp, "control.sock")
        process = subprocess.Popen(
            [sys.executable, "robot/manual_control.py", "--socket", path],
            cwd=LIDAR_DIR, env=dict(os.environ, PYTHONDONTWRITEBYTECODE="1"),
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        try:
            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline and not os.path.lexists(path):
                if process.poll() is not None:
                    break
                time.sleep(0.02)
            if not os.path.lexists(path):
                stderr = process.stderr.read() if process.poll() is not None else ""
                self.fail(f"socket was not created: {stderr}")
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
                sock.settimeout(3.0)
                sock.connect(path)
                sock.sendall(b'{"action":"status"}\n')
                response = json.loads(sock.makefile("rb").readline().decode())
            self.assertFalse(response["ready"])
            self.assertFalse(response["busy"])
            self.assertRegex(response["generation"], TOKEN_RE)
            process.terminate()
            self.assertEqual(process.wait(timeout=5.0), 0)
            self.assertFalse(os.path.lexists(path))
        finally:
            if process.poll() is None:
                process.kill()
                process.wait(timeout=5.0)
            if process.stdout:
                process.stdout.close()
            if process.stderr:
                process.stderr.close()
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
