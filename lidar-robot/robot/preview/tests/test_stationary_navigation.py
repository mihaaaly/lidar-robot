"""Stationary goal lifecycle and isolation, without ROS or motor hardware."""

import contextlib
import io
import tempfile
import unittest
import xml.etree.ElementTree as ET
from concurrent.futures import Future
from pathlib import Path

from preview import app, modes
from preview.api import Api
from preview.stationary_navigation import LEASE_SECONDS, RUN_SECONDS, TREE, StationaryNavigation
from preview.telemetry import Telemetry

from .support import deployment, fake_ament, grid


class Supervisor:
    mode = ("planning", "ready")

    def status(self):
        return self.mode

    def request(self, mode):
        self.mode = (mode, "starting")
        return True


class Goal:
    def __init__(self, accepted=True):
        self.accepted = accepted
        self.cancels = 0
        self.result = Future()

    def get_result_async(self):
        return self.result

    def cancel_goal_async(self):
        self.cancels += 1


class Backend:
    def __init__(self):
        self.result = Future()
        self.goals = []
        self.localization = {"x": 0.2, "y": 0.25, "yaw": 0.4}
        self.online = True

    def ready(self):
        return self.online

    def pose(self):
        return self.localization

    def submit(self, x, y, yaw):
        self.goals.append((x, y, yaw))
        return self.result

    def result_state(self, response):
        return response


class NavigationTests(unittest.TestCase):
    def setUp(self):
        self.now = 0.0
        self.store = Telemetry(clock=lambda: self.now)
        self.supervisor, self.backend = Supervisor(), Backend()
        self.nav = StationaryNavigation(self.store, self.supervisor, self.backend, clock=lambda: self.now)
        self.api = Api(None, self.store, self.supervisor, navigation=self.nav)
        self.store.update("/map", grid())
        self.refresh_sensors()
        packet = self.api.telemetry()[1]
        self.ticket = packet["navigation"]["ticket"]
        self.start_request = {"op": "start", "ticket": self.ticket, "owner": "a" * 32,
                              "epoch": packet["epoch"], "mapRevision": packet["navigation"]["mapRevision"],
                              "x": 0.6, "y": 0.3}
        self.addCleanup(self.nav.close)

    def refresh_sensors(self):
        self.store.update("/scan", {"ranges": [1.0]})
        self.store.update("/odom", {"header": {"frame_id": "odom"}})

    def start(self, **overrides):
        return self.api.navigation({**self.start_request, **overrides})

    def stop(self):
        return self.api.navigation({"op": "stop", "ticket": self.ticket})

    def keepalive(self, owner="a" * 32):
        return self.api.navigation({"op": "keepalive", "ticket": self.ticket, "owner": owner})

    def accept(self):
        goal = Goal()
        self.backend.result.set_result(goal)
        return goal

    def state(self):
        return self.api.telemetry()[1]["navigation"]["state"]

    def test_default_does_not_expose_navigation(self):
        default = Api(None, self.store, self.supervisor)
        self.assertNotIn("navigation", default.telemetry()[1])
        self.assertEqual(default.navigation(self.start_request)[0], 404)

    def test_submission_then_stop_waits_for_actual_cancellation(self):
        self.assertEqual(self.state(), "ready")
        self.assertEqual(self.start(), (200, {"state": "submitting"}))
        self.assertEqual(self.api.mode({"mode": "idle"})[0], 409)
        self.assertEqual(self.api.plan({"x": 0.6, "y": 0.3})[0], 409)
        goal = self.accept()
        self.assertEqual(self.backend.goals, [(0.6, 0.3, 0.4)])
        self.assertEqual(self.state(), "accepted")
        self.assertEqual(self.stop(), (200, {"state": "canceling"}))
        self.assertEqual(self.stop(), (200, {"state": "canceling"}))
        self.assertEqual(goal.cancels, 1)
        goal.result.set_result("canceled")
        self.assertEqual(self.state(), "canceled")
        self.assertEqual(self.api.mode({"mode": "idle"})[0], 200)
        self.assertEqual(self.start()[0], 409)
        self.assertEqual(self.keepalive()[0], 409)

    def test_stop_can_win_before_start_or_before_action_acceptance(self):
        self.assertEqual(self.stop(), (200, {"state": "stopped"}))
        self.assertEqual(self.start()[0], 409)
        self.assertEqual(self.backend.goals, [])

    def test_late_accepted_goal_is_canceled(self):
        self.assertEqual(self.start()[0], 200)
        self.stop()
        goal = self.accept()
        self.assertEqual(goal.cancels, 1)
        self.assertEqual(self.state(), "canceling")
        goal.result.set_result("canceled")
        self.assertEqual(self.state(), "canceled")

    def test_no_lease_resurrection_and_no_wrong_owner_extension(self):
        self.start()
        goal = self.accept()
        self.now = LEASE_SECONDS - 0.1
        self.refresh_sensors()
        self.assertEqual(self.keepalive(owner="b" * 32)[0], 409)
        self.now = LEASE_SECONDS
        self.assertEqual(self.keepalive()[0], 409)  # even if tick has not run yet
        self.assertEqual(goal.cancels, 1)

    def test_hard_deadline_even_with_continuous_lease(self):
        self.start()
        goal = self.accept()
        for sec in range(1, int(RUN_SECONDS)):
            self.now = float(sec)
            self.refresh_sensors()
            self.assertEqual(self.keepalive()[0], 200)
        self.now = RUN_SECONDS
        self.refresh_sensors()
        self.nav.tick()
        self.assertEqual(goal.cancels, 1)
        self.assertEqual(self.state(), "canceling")

    def test_map_revision_and_epoch_have_to_match_exactly(self):
        self.assertEqual(self.start(epoch="0" * 16)[0], 409)
        self.store.update("/map", grid())
        self.assertEqual(self.start()[0], 409)
        packet = self.api.telemetry()[1]
        self.assertEqual(self.start(mapRevision=packet["navigation"]["mapRevision"])[0], 200)
        goal = self.accept()
        self.store.reset()
        self.store.update("/map", grid())
        self.refresh_sensors()
        self.nav.tick()
        self.assertEqual(goal.cancels, 1)

    def test_map_republish_during_pose_lookup_blocks_start(self):
        original_pose = self.backend.pose

        def republish_then_lookup():
            self.store.update("/map", grid())
            return original_pose()

        self.backend.pose = republish_then_lookup
        self.assertEqual(self.start(), (409, {"error": "navigation_conflict"}))
        self.assertEqual(self.backend.goals, [])

    def test_map_republish_during_pose_lookup_cancels_an_active_run(self):
        self.start()
        goal = self.accept()
        original_pose = self.backend.pose

        def republish_then_lookup():
            self.store.update("/map", grid())
            return original_pose()

        self.backend.pose = republish_then_lookup
        self.nav.tick()
        self.assertEqual(goal.cancels, 1)
        self.assertEqual(self.state(), "canceling")

    def test_rejects_a_goal_without_valid_pose_map_or_sensors(self):
        self.assertEqual(self.start(x=-1)[0], 422)
        self.assertEqual(self.start(x=True)[0], 422)
        self.assertEqual(self.start(mapRevision=True)[0], 422)
        self.assertEqual(self.start(velocity=1)[0], 422)
        self.backend.localization = None
        self.assertEqual(self.start()[0], 409)
        self.backend.localization = {"x": 0.0, "y": 0.0, "yaw": 0.0}
        self.now = 20
        self.assertEqual(self.start()[0], 409)
        self.assertEqual(self.backend.goals, [])

    def test_wall_and_unknown_cells_cannot_start(self):
        cells = [0] * 100
        for occupancy, error in ((100, "target_occupied"), (-1, "target_unknown")):
            with self.subTest(occupancy=occupancy):
                cells[1] = occupancy  # target (0.6, 0.3) at resolution 0.5
                self.store.update("/map", grid(cells=cells))
                revision = self.api.telemetry()[1]["navigation"]["mapRevision"]
                self.assertEqual(self.start(mapRevision=revision), (422, {"error": error}))
        self.assertEqual(self.backend.goals, [])

    def test_tracking_loss_cancels_without_waiting_for_lease(self):
        self.start()
        goal = self.accept()
        self.backend.localization = None
        self.nav.tick()
        self.assertEqual(goal.cancels, 1)
        self.assertIsNone(self.api.telemetry()[1]["navigation"]["pose"])

    def test_rejection_and_success_are_not_automatically_retried(self):
        self.start()
        self.backend.result.set_result(Goal(accepted=False))
        self.assertEqual(self.state(), "failed")
        self.assertEqual(self.start()[0], 409)
        self.assertEqual(len(self.backend.goals), 1)

    def test_success_reports_nav2_result_and_spends_the_ticket(self):
        self.start()
        self.accept().result.set_result("succeeded")
        self.assertEqual(self.state(), "succeeded")
        self.assertEqual(self.start()[0], 409)
        self.assertEqual(self.stop(), (200, {"state": "succeeded"}))

    def test_start_must_not_race_an_inflight_manual_plan(self):
        with self.api._plan_lock:
            self.assertEqual(self.start()[0], 409)
            self.assertEqual(self.stop()[0], 200)  # Stop is not blocked by planning.
        self.assertEqual(self.backend.goals, [])


class ProfileTests(unittest.TestCase):
    def test_profile_requires_explicit_map_serial_and_loopback(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            map_yaml = root / "map.yaml"
            map_yaml.touch()
            args = ["--robot-root", tmp, "--stationary-navigation", "--serial", "/dev/test",
                    "--map-yaml", str(map_yaml), "--loopback-udp"]
            config = app.parse_args(args)
            self.assertTrue(config.stationary_navigation)
            self.assertFalse(app.parse_args([]).stationary_navigation)
            for missing in ("--serial", "--map-yaml", "--loopback-udp"):
                with self.subTest(missing=missing):
                    variant = list(args)
                    if missing == "--loopback-udp":
                        variant.remove(missing)
                    else:
                        index = variant.index(missing)
                        del variant[index:index + 2]
                    with contextlib.redirect_stderr(io.StringIO()):
                        with self.assertRaises(SystemExit) as caught:
                            app.parse_args(variant)
                    self.assertEqual(caught.exception.code, 2)

    def test_only_planning_starts_the_two_stationary_nodes_and_never_a_driver(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            config = deployment(root, stationary_navigation=True)
            _, lookup = fake_ament(root)
            self.assertEqual(modes.commands("idle", config, lookup), [])
            self.assertEqual(len(modes.commands("mapping", config, lookup)), len(modes.MODE_TABLE["mapping"]))
            planning = modes.commands("planning", config, lookup)
            self.assertEqual([c.role for c in planning[-2:]], ["controller_server", "bt_navigator"])
            self.assertTrue(all(c.lifecycle for c in planning[-2:]))
            controller, navigator = (c.argv for c in planning[-2:])
            self.assertIn("/cmd_vel:=/workspace_stationary/velocity", controller)
            self.assertIn("FollowPath.allow_reversing:=false", controller)
            self.assertIn("failure_tolerance:=0.0", controller)
            self.assertIn(f"default_nav_to_pose_bt_xml:={TREE}", navigator)
            self.assertIn("navigators:=[navigate_to_pose]", navigator)
            self.assertFalse(any("motor" in c.role or "behavior" in c.role for c in planning))

    def test_tree_has_one_plan_and_follow_sequence_only(self):
        tree = ET.parse(TREE)
        self.assertEqual([element.tag for element in tree.iter()],
                         ["root", "BehaviorTree", "Sequence", "ComputePathToPose", "FollowPath"])
