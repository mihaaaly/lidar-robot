"""Mode table invariants and supervisor transitions (fake spawn/lifecycle)."""

from __future__ import annotations

import logging
import math
import signal
import time
import unittest
from pathlib import Path

from preview import modes
from preview.telemetry import Telemetry

from .support import FakeLifecycle, FakeProcess, deployment, fake_ament, grid


class TableTests(unittest.TestCase):
    def setUp(self):
        self._tmp = __import__("tempfile").TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.tmp = Path(self._tmp.name)
        self.config = deployment(self.tmp)
        self.prefix, self.lookup = fake_ament(self.tmp)

    def build(self, mode):
        return modes.commands(mode, self.config, self.lookup, "/usr/bin/python3")

    def test_live_planning_adds_planner_to_slam_without_fixed_grid_or_amcl(self):
        from dataclasses import replace
        config = replace(self.config, live_planning=True, map_yaml=None)
        roles = [cmd.role for cmd in modes.commands("planning", config, self.lookup)]
        self.assertEqual(roles, [cmd.role for cmd in self.build("mapping")] + ["planner_server"])

    def test_catalog_profile_only_adds_motion_nodes_to_saved_planning(self):
        from dataclasses import replace
        config = replace(self.config, live_planning=True, supervised_drive=True, manual_socket='/tmp/unused.sock')
        for mode in ("mapping", "planning"):
            live = modes.commands(mode, replace(config, map_yaml=None), self.lookup)
            self.assertFalse({"controller_server", "bt_navigator"} & {cmd.role for cmd in live})
        saved = {cmd.role: cmd.argv for cmd in modes.commands("planning", config, self.lookup)}
        self.assertIn("bt_navigator", saved)
        self.assertIn("/cmd_vel:=/supervised_input", saved["controller_server"])
        self.assertIn("FollowPath.approach_velocity_scaling_dist:=0.20", saved["controller_server"])
        for param in ("controller_frequency:=10.0", "FollowPath.desired_linear_vel:=0.20",
                      "FollowPath.rotate_to_heading_angular_vel:=0.50", "FollowPath.max_angular_accel:=5.0",
                      "FollowPath.use_collision_detection:=true", "FollowPath.use_rotate_to_heading:=true", "FollowPath.allow_reversing:=false",
                      "workspace_progress.plugin:=nav2_controller::PoseProgressChecker"):
            self.assertIn(param, saved["controller_server"])

    def test_position_only_and_wider_arc_are_catalog_only(self):
        from dataclasses import replace
        config = replace(self.config, supervised_drive=True)

        def controller(profile):
            argv = next(cmd.argv for cmd in modes.commands("planning", profile, self.lookup)
                        if cmd.role == "controller_server")
            return dict(arg.split(":=", 1) for arg in argv if ":=" in arg)

        turn = "FollowPath.rotate_to_heading_min_angle"
        yaw = "general_goal_checker.yaw_goal_tolerance"
        saved = controller(replace(config, live_planning=True, manual_socket="/tmp/unused.sock"))
        self.assertAlmostEqual(math.degrees(float(saved[turn])), 60)
        self.assertGreaterEqual(float(saved[yaw]), math.pi)
        self.assertNotIn("general_goal_checker.xy_goal_tolerance", saved)
        for profile in (config, replace(config, short_goal=True),
                        replace(self.config, stationary_navigation=True)):
            params = controller(profile)
            self.assertNotIn(turn, params)
            self.assertNotIn(yaw, params)

    def test_modes_are_finite(self):
        self.assertEqual(modes.MODES, ("idle", "mapping", "planning"))
        self.assertEqual(set(modes.MODE_TABLE), set(modes.MODES))
        self.assertEqual(self.build("idle"), [])

    def test_mapping_and_planning_process_lists(self):
        self.assertEqual(
            [command.role for command in self.build("mapping")],
            ["tf_laser", "tf_imu", "lidar", "imu", "rf2o", "ekf", "slam"],
        )
        self.assertEqual(
            [command.role for command in self.build("planning")],
            ["tf_laser", "tf_imu", "lidar", "imu", "rf2o", "ekf",
             "map_server", "amcl", "planner_server"],
        )

    def test_verified_stack_parameters(self):
        by_role = {command.role: command.argv for command in self.build("planning")}
        laser = by_role["tf_laser"]
        self.assertEqual((laser[laser.index("--z") + 1], laser[laser.index("--yaw") + 1]),
                         ("0.10", "3.14159"))
        self.assertEqual(laser[laser.index("--frame-id") + 1], "base_link")
        self.assertEqual(laser[laser.index("--child-frame-id") + 1], "laser")
        imu_tf = by_role["tf_imu"]
        self.assertEqual(imu_tf[imu_tf.index("--z") + 1], "0.05")
        self.assertEqual(imu_tf[imu_tf.index("--child-frame-id") + 1], "imu_link")
        self.assertIn("serial_port:=" + self.config.serial, by_role["lidar"])
        self.assertIn("serial_baudrate:=115200", by_role["lidar"])
        self.assertIn("angle_compensate:=true", by_role["lidar"])
        for expected in ("laser_scan_topic:=/scan", "odom_topic:=/odom_rf2o",
                         "init_pose_from_topic:=''", "freq:=10.0", "publish_tf:=false",
                         "base_frame_id:=base_link", "odom_frame_id:=odom"):
            self.assertIn(expected, by_role["rf2o"])
        self.assertEqual(Path(by_role["ekf"][0]).name, "ekf_node")
        self.assertIn("__node:=ekf_filter_node", by_role["ekf"])
        self.assertIn(f"yaml_filename:={self.config.map_yaml}", by_role["map_server"])
        self.assertIn("GridBased.allow_unknown:=false", by_role["planner_server"])
        self.assertIn("GridBased.tolerance:=0.0", by_role["planner_server"])
        for role in ("slam", "map_server", "amcl", "planner_server"):
            command = {c.role: c for c in self.build("planning" if role != "slam" else "mapping")}[role]
            self.assertTrue(command.lifecycle, role)

    def test_commands_are_read_only_and_shell_free(self):
        for mode in ("mapping", "planning"):
            for command in self.build(mode):
                blob = " ".join(command.argv).lower()
                for forbidden in modes.FORBIDDEN:
                    self.assertNotIn(forbidden, blob, f"{mode}/{command.role}")
                self.assertIsInstance(command.argv, list)
        self.assertNotIn("compute_path_to_pose", " ".join(
            arg for mode in ("mapping", "planning") for c in self.build(mode) for arg in c.argv
        ))

    def test_ament_paths_and_environment(self):
        commands = self.build("mapping")
        self.assertEqual(
            commands[0].argv[0], str(self.prefix / "lib" / "tf2_ros" / "static_transform_publisher")
        )
        self.assertEqual(commands[3].argv[:2], ["/usr/bin/python3", str(self.config.imu_node)])
        env = modes.child_env(self.config)
        self.assertEqual(env["ROS_DOMAIN_ID"], "77")
        self.assertEqual(env["ROS_AUTOMATIC_DISCOVERY_RANGE"], "LOCALHOST")

    def test_loopback_udp_environment(self):
        from dataclasses import replace

        env = modes.child_env(replace(self.config, domain_id=78, loopback_udp=True))
        self.assertEqual(env["ROS_DOMAIN_ID"], "78")
        self.assertEqual(env["ROS_AUTOMATIC_DISCOVERY_RANGE"], "SYSTEM_DEFAULT")
        self.assertEqual(env["RMW_IMPLEMENTATION"], "rmw_fastrtps_cpp")
        self.assertTrue(Path(env["FASTRTPS_DEFAULT_PROFILES_FILE"]).is_file())
        self.assertNotIn("ROS_STATIC_PEERS", env)
        self.assertNotIn("FASTDDS_BUILTIN_TRANSPORTS", env)

    def test_prerequisites(self):
        no_serial = deployment(self.tmp / "a", serial=None)
        with self.assertRaises(modes.ModeError):
            modes.commands("mapping", no_serial, self.lookup)
        no_map = deployment(self.tmp / "b", map_yaml=None)
        with self.assertRaises(modes.ModeError):
            modes.commands("planning", no_map, self.lookup)
        broken = deployment(self.tmp / "c")
        (broken.robot_root / "config" / "ekf.yaml").unlink()
        with self.assertRaises(modes.ModeError):
            modes.commands("mapping", broken, self.lookup)
        with self.assertRaises(modes.ModeError):
            modes.commands("navigate", self.config, self.lookup)

    def test_optional_imu_is_dropped_when_missing(self):
        config = deployment(self.tmp / "d")
        config.imu_node.unlink()
        roles = [command.role for command in modes.commands("mapping", config, self.lookup)]
        self.assertNotIn("imu", roles)


class SupervisorTests(unittest.TestCase):
    def setUp(self):
        logging.disable(logging.CRITICAL)
        self._tmp = __import__("tempfile").TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.tmp = Path(self._tmp.name)
        self.config = deployment(self.tmp)
        self.prefix, self.lookup = fake_ament(self.tmp)
        self.telemetry = Telemetry()
        self.procs: list[FakeProcess] = []
        self.log: list[tuple] = []
        self.lifecycle_options: dict = {}
        self.supervisors: list[modes.Supervisor] = []

    def tearDown(self):
        for supervisor in self.supervisors:
            supervisor.close(timeout=5)
        logging.disable(logging.NOTSET)

    def supervisor(self, *, fail_spawn_at=None, prefix=None, feed=True):
        prefix = prefix or self.lookup

        def spawn(argv, cwd, env):
            if fail_spawn_at is not None and len(self.procs) == fail_spawn_at:
                raise FileNotFoundError(argv[0])
            process = FakeProcess(argv, cwd, env)
            self.procs.append(process)
            if feed and Path(argv[0]).name == "ekf_node":
                self.telemetry.update("/scan", {"ranges": [0.5]})
                self.telemetry.update("/odom", {})
                self.telemetry.update("/tf_static", {"transforms": [{"header": {"frame_id": "base_link"}, "child_frame_id": "laser"}]})
            return process

        class Lifecycle(FakeLifecycle):
            def change_state(_self, transition, timeout):
                ok = super().change_state(transition, timeout)
                if ok and transition == modes.ACTIVATE and _self.name in ("map_server", "slam_toolbox"):
                    self.telemetry.update("/map", grid())
                return ok

        class Ros:
            def publisher_counts(_self, topics):
                return dict.fromkeys(topics, 0)

            def lifecycle(_self, name):
                return Lifecycle(self.log, name, **self.lifecycle_options.get(name, {}))

        supervisor = modes.Supervisor(
            self.config,
            self.telemetry,
            Ros(),
            spawnfn=spawn,
            build=lambda mode: modes.commands(mode, self.config, self.lookup, "/usr/bin/python3"),
            settle=0.0,
            poll=0.01,
        )
        self.supervisors.append(supervisor)
        return supervisor

    def wait(self, supervisor, expected, timeout=5.0):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if supervisor.status() == expected:
                return
            time.sleep(0.01)
        self.fail(f"status {supervisor.status()} never became {expected}")

    def live(self):
        return [proc for proc in self.procs if proc.poll() is None]

    def test_idle_runs_nothing(self):
        supervisor = self.supervisor()
        supervisor.request("idle")
        self.wait(supervisor, ("idle", "idle"))
        self.assertEqual(self.procs, [])

    def test_mapping_reaches_ready_with_lifecycle_stages(self):
        supervisor = self.supervisor()
        epoch = self.telemetry.collect().epoch
        supervisor.request("mapping")
        self.wait(supervisor, ("mapping", "ready"))
        self.assertEqual(len(self.procs), 7)
        self.assertEqual(
            self.log,
            [("wait", "slam_toolbox"),
             ("change", "slam_toolbox", modes.CONFIGURE),
             ("change", "slam_toolbox", modes.ACTIVATE)],
        )
        self.assertNotEqual(self.telemetry.collect().epoch, epoch)
        for proc in self.procs:
            self.assertEqual(proc.env["ROS_DOMAIN_ID"], "77")

    def test_switching_stops_the_previous_runtime_first(self):
        supervisor = self.supervisor()
        supervisor.request("mapping")
        self.wait(supervisor, ("mapping", "ready"))
        mapping = list(self.procs)
        supervisor.request("planning")
        self.wait(supervisor, ("planning", "ready"))
        self.assertTrue(all(proc.poll() is not None for proc in mapping))
        self.assertTrue(all(signal.SIGINT in proc.signals for proc in mapping))
        self.assertIn(("change", "slam_toolbox", modes.DEACTIVATE), self.log)
        self.assertEqual(len(self.live()), len(self.procs) - len(mapping))

    def test_child_death_marks_error_and_cleans_up(self):
        supervisor = self.supervisor()
        supervisor.request("mapping")
        self.wait(supervisor, ("mapping", "ready"))
        self.telemetry.update("/map", grid())
        self.procs[0].exit(2)
        self.wait(supervisor, ("mapping", "error"))
        self.assertEqual(self.live(), [])
        self.assertEqual(self.telemetry.collect().messages, [])

    def test_lifecycle_failure_cleans_up(self):
        self.lifecycle_options["slam_toolbox"] = {"fail_on": modes.ACTIVATE}
        supervisor = self.supervisor()
        supervisor.request("mapping")
        self.wait(supervisor, ("mapping", "error"))
        self.assertEqual(self.live(), [])

    def test_spawn_failure_stops_started_children(self):
        supervisor = self.supervisor(fail_spawn_at=2)
        supervisor.request("mapping")
        self.wait(supervisor, ("mapping", "error"))
        self.assertEqual(self.live(), [])
        self.assertTrue(all(signal.SIGINT in proc.signals for proc in self.procs))

    def test_missing_sensor_data_fails_before_lifecycle_activation(self):
        from dataclasses import replace

        self.config = replace(self.config, start_timeout=0.08)
        supervisor = self.supervisor(feed=False)
        supervisor.request("mapping")
        self.wait(supervisor, ("mapping", "error"))
        self.assertEqual(self.log, [])
        self.assertEqual(self.live(), [])

    def test_missing_configuration_is_an_error_without_children(self):
        (self.config.robot_root / "config" / "mapper_params_online_async.yaml").unlink()
        supervisor = self.supervisor()
        supervisor.request("mapping")
        self.wait(supervisor, ("mapping", "error"))
        self.assertEqual(self.procs, [])

    def test_newer_request_supersedes_a_startup(self):
        self.lifecycle_options["slam_toolbox"] = {"delay": 0.4}
        supervisor = self.supervisor()
        supervisor.request("mapping")
        deadline = time.monotonic() + 2
        while not self.procs and time.monotonic() < deadline:
            time.sleep(0.01)
        supervisor.request("idle")
        self.wait(supervisor, ("idle", "idle"))
        self.assertEqual(self.live(), [])

    def test_restart_and_close(self):
        supervisor = self.supervisor()
        supervisor.request("mapping")
        self.wait(supervisor, ("mapping", "ready"))
        epoch = self.telemetry.collect().epoch
        supervisor.request("mapping")
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and len(self.procs) < 14:
            time.sleep(0.01)
        self.wait(supervisor, ("mapping", "ready"))
        self.assertNotEqual(self.telemetry.collect().epoch, epoch)
        supervisor.close(timeout=5)
        self.assertEqual(self.live(), [])
        self.assertEqual(supervisor.status(), ("idle", "idle"))
        self.assertFalse(supervisor.request("mapping"))


if __name__ == "__main__":
    unittest.main()
