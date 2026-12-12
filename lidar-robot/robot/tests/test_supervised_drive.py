import math
import unittest
from concurrent.futures import Future
from preview.tests.support import path
from types import SimpleNamespace as NS
from unittest.mock import Mock

from preview.tests import test_stationary_navigation as bench
from preview.api import Api
from supervised_drive import SupervisedDrive, WorkspaceDrive


def twist(x=0.0, z=0.0):
    return NS(linear=NS(x=x), angular=NS(z=z))


class DriveTests(unittest.TestCase):
    def setUp(self):
        bench.NavigationTests.setUp(self)
        self.node = Mock()
        self.node.get_subscriptions_info_by_topic.return_value = [NS(node_name='motor_controller')]
        self.node.get_publishers_info_by_topic.return_value = [NS(node_name='controller_server')]
        self.node.count_publishers.return_value = 1
        self.output = self.node.create_publisher.return_value
        self.output.get_subscription_count.return_value = 1
        self.nav = SupervisedDrive(self.store, self.supervisor, self.backend, self.node,
                                   clock=lambda: self.now, twist=twist)
        self.addCleanup(self.nav.close)
        self.api = Api(None, self.store, self.supervisor, navigation=self.nav)
        status = self.api.telemetry()[1]['navigation']
        self.assertTrue(status['drive'])
        self.ticket = self.start_request['ticket'] = status['ticket']

    def update_odom(self, x=0, y=0, yaw=0):
        self.store.update('/odom', {'pose': {'pose': {
            'position': {'x': x, 'y': y},
            'orientation': {'x': 0, 'y': 0, 'z': math.sin(yaw / 2), 'w': math.cos(yaw / 2)}
        }}})

    def refresh_sensors(self):
        self.store.update('/scan', {'ranges': [1.0]})
        self.update_odom()

    start = bench.NavigationTests.start
    stop = bench.NavigationTests.stop
    accept = bench.NavigationTests.accept

    def integrated(self):
        self.supervisor.planning_map_id = 'catalog-' + 'b' * 64
        self.nav = WorkspaceDrive(self.store, self.supervisor, self.backend, self.node,
                                  '/tmp/unused.sock', clock=lambda: self.now, twist=twist)
        self.addCleanup(self.nav.close)
        self.api = Api(NS(live_planning=True, manual_socket='/tmp/unused.sock', plan_timeout=1),
                       self.store, self.supervisor, ros=Mock(), navigation=self.nav)
        self.plan(0.6, 0.3)
        return dict(action='claim', owner='c' * 64,
                    generation=self.nav.dispatch({'action': 'status'})['generation'])

    def plan(self, x, y):
        pose = self.backend.localization
        self.api._ros.compute_path.return_value = path([(pose['x'], pose['y']), (x, y)])
        code, reply = self.api.plan(dict(x=x, y=y))
        self.assertEqual(code, 200, reply)
        self.ticket = reply['path']['ticket']
        self.start_request.update(ticket=self.ticket, x=x, y=y)

    def test_all_bearings_and_repeat_without_reloading(self):
        self.integrated()
        self.backend.localization.update(x=2, y=2, yaw=1.3)
        for i in range(8):
            angle = i * math.pi / 4
            old = self.ticket
            self.plan(2 + math.cos(angle), 2 + math.sin(angle))
            self.assertNotEqual(old, self.ticket)
            self.assertEqual(self.start(drive=True, ticket=old)[0], 409)
            self.assertEqual(self.start(drive=True, x=4)[0], 409)
            self.backend.result = Future()
            self.assertEqual(self.start(drive=True)[0], 200)
            self.assertAlmostEqual(math.cos(self.backend.goals[-1][2] - angle), 1)
            goal = self.accept()
            turn = 0.5 if math.sin(angle - self.backend.localization['yaw']) > 0 else -0.5
            self.nav.velocity(twist(0, turn))
            self.output.publish.assert_called_with(twist(0, turn))
            self.nav.velocity(twist(0.2))
            self.output.publish.assert_called_with(twist(0.2))
            self.nav.velocity(twist(0.12))
            self.output.publish.assert_called_with(twist(0.12))
            goal.result.set_result('succeeded')
            self.output.publish.assert_called_with(twist())
            self.assertEqual(self.start(drive=True)[0], 409)

    def test_curved_approaches_preserve_radius_and_stop_without_final_turn(self):
        self.integrated()
        self.backend.localization.update(x=2, y=2, yaw=0)
        for sign in (-1, 1):
            self.plan(2.5, 2 + sign * 0.5)
            self.backend.result = Future()
            self.assertEqual(self.start(drive=True)[0], 200)
            goal = self.accept()
            # Mock a Nav2 arc. The drive may slow it down but never tighten it.
            for step in range(46):
                self.now += 0.1
                angle = step * 0.035
                self.refresh_sensors()
                self.update_odom(x=0.5 * math.sin(angle), y=sign * 0.5 * (1 - math.cos(angle)),
                                 yaw=sign * angle)
                if step % 5 == 0:
                    bench.NavigationTests.keepalive(self)
                self.nav.velocity(twist(0.20, sign * 0.40))
                command = self.output.publish.call_args.args[0]
                self.assertGreater(command.linear.x, 0)
                self.assertAlmostEqual(command.angular.z, sign * 0.35)
                self.assertAlmostEqual(command.linear.x / command.angular.z, sign * 0.5)
            self.assertEqual(goal.cancels, 0)
            goal.result.set_result('succeeded')
            self.nav.velocity(twist(0, sign * 0.5))
            self.output.publish.assert_called_with(twist())

    def test_workspace_limits_preserve_slow_commands_and_stop(self):
        self.integrated()
        self.assertEqual(self.start(drive=True)[0], 200)
        goal = self.accept()
        for x, z, expected in [(0, 0.8, twist(0, 0.5)), (0, -0.8, twist(0, -0.5)),
                               (0, 0.08, twist(0, 0.08)), (0.4, 0.2, twist(0.2, 0.1)),
                               (0.2, 0.7, twist(0.1, 0.35)), (0, 0, twist())]:
            self.nav.velocity(twist(x, z))
            self.output.publish.assert_called_with(expected)
        with self.assertLogs("preview.stationary", level="INFO") as logs:
            self.stop()
        self.assertIn("client STOP", logs.output[-1])
        self.assertEqual(goal.cancels, 1)
        self.nav.velocity(twist(0.2))
        self.output.publish.assert_called_with(twist())

    def test_workspace_sensor_loss_during_turn(self):
        self.integrated()
        self.assertEqual(self.start(drive=True)[0], 200)
        goal = self.accept()
        with self.assertLogs("preview.stationary", level="INFO") as logs:
            for i in range(6):
                self.now = i / 10
                self.update_odom()
                self.nav.velocity(twist(0, 0.5))
        self.assertIn("stale or missing /scan", logs.output[-1])
        self.assertEqual(goal.cancels, 1)
        self.output.publish.assert_called_with(twist())

    def test_manual_claim_during_calculation_invalidates_route(self):
        claim = self.integrated()
        def claim_during_plan(*args):
            self.nav.dispatch(claim)
            return path([(0.2, 0.25), (1, 1)])
        self.api._ros.compute_path.side_effect = claim_during_plan
        self.assertEqual(self.api.plan(dict(x=1, y=1))[0], 409)
        self.assertEqual(self.start(drive=True)[0], 409)

    def test_unknown_acceptance_blocks_both_modes(self):
        claim = self.integrated()
        self.assertEqual(self.start(drive=True)[0], 200)
        with self.assertLogs("preview.stationary", level="ERROR"):
            self.backend.result.set_exception(RuntimeError())
        self.assertEqual(self.api.plan(dict(x=1, y=1))[0], 409)
        self.assertIn('error', self.nav.dispatch(claim))

    def test_stalled_turn_after_progress_and_wraparound(self):
        self.integrated()
        self.assertEqual(self.start(drive=True)[0], 200)
        goal = self.accept()
        with self.assertLogs("preview.stationary", level="INFO") as logs:
            for step in range(31):
                self.now = step / 10
                self.refresh_sensors()
                self.update_odom(yaw=-3.0 - min(20, step) * 0.04)
                if step % 5 == 0 and step < 30:
                    bench.NavigationTests.keepalive(self)
                self.nav.velocity(twist(0, -0.5))
                if step < 30:
                    self.assertEqual(goal.cancels, 0)
        self.assertIn("no turn progress", logs.output[-1])
        self.assertEqual(goal.cancels, 1)
        self.output.publish.assert_called_with(twist())
        self.nav.velocity(twist(0, -0.5))
        self.output.publish.assert_called_with(twist())
        self.assertEqual(self.start(drive=True)[0], 409)

    def test_forward_progress_then_stall_despite_sideways_drift(self):
        self.integrated()
        self.assertEqual(self.start(drive=True)[0], 200)
        goal = self.accept()
        with self.assertLogs("preview.stationary", level="INFO") as logs:
            for step in range(31):
                self.now = step / 10
                self.refresh_sensors()
                self.update_odom(x=step * 0.01, y=min(step, 20) * 0.015, yaw=math.pi / 2)
                if step % 5 == 0 and step < 30:
                    bench.NavigationTests.keepalive(self)
                self.nav.velocity(twist(0.15))
                if step < 30:
                    self.assertEqual(goal.cancels, 0)
        self.assertIn("no forward progress", logs.output[-1])
        self.assertEqual(goal.cancels, 1)
        self.output.publish.assert_called_with(twist())

    def test_wrong_direction_does_not_count_as_turn_progress(self):
        self.integrated()
        self.start(drive=True)
        goal = self.accept()
        for step in range(11):
            self.now = step / 10
            self.refresh_sensors()
            self.update_odom(yaw=-self.now * 0.3)
            self.nav.velocity(twist(0, 0.5))
        self.assertEqual(goal.cancels, 1)
        self.output.publish.assert_called_with(twist())

    def test_invalid_odometry_blocks_motion(self):
        self.integrated()
        self.start(drive=True)
        goal = self.accept()
        self.store.update('/odom', {'pose': None})
        self.nav.velocity(twist(0.2))
        self.assertEqual(goal.cancels, 1)
        self.output.publish.assert_called_once_with(twist())

    def test_near_scan_logged_without_modifying_input(self):
        self.integrated()
        self.start(drive=True)
        self.accept()
        ranges = [None, 0.01, 0.155, 0.155, 0.6]
        self.store.update('/scan', {'range_min': 0.15, 'ranges': ranges})
        with self.assertLogs("preview.stationary", level="INFO") as logs:
            for _ in range(3):
                self.nav.velocity(twist(0, 0.5))
        self.assertEqual(len(logs.output), 1)
        self.assertIn("count=2 nearest=0.155 m", logs.output[0])
        self.assertEqual(self.store.get('/scan')['ranges'], ranges)

    def test_long_turn_and_confirmed_cancel(self):
        self.integrated()
        self.plan(0.2, 2)
        self.assertEqual(self.start(drive=True)[0], 200)
        goal = self.accept()
        for step in range(101):
            self.now = step / 10
            self.refresh_sensors()
            self.update_odom(yaw=self.now * 0.35)
            if step % 5 == 0:
                bench.NavigationTests.keepalive(self)
            self.nav.velocity(twist(0, 0.35))
        self.assertEqual(goal.cancels, 0)
        self.stop()
        self.assertEqual(self.api.plan(dict(x=1, y=1))[0], 409)
        goal.result.set_result('canceled')
        self.plan(0.21, 0.26)
        self.assertEqual(self.start(drive=True)[0], 422)

    def test_live_slam_cannot_drive_even_with_valid_ticket(self):
        self.integrated()
        self.supervisor.planning_map_id = None
        self.assertNotIn('navigation', self.api.telemetry()[1])
        self.assertEqual(self.start(drive=True)[0], 409)
        self.output.publish.assert_not_called()

    def test_shared_manual_and_goal_exclusion(self):
        claim = self.integrated()
        lease = self.nav.dispatch(claim)['lease']
        self.assertEqual(self.start(drive=True)[0], 409)
        self.nav.dispatch(dict(action='heartbeat', owner=claim['owner'], lease=lease, direction='forward'))
        self.output.publish.assert_called_with(twist(0.2))
        self.nav.dispatch(dict(action='release', owner=claim['owner'], lease=lease))
        self.output.publish.assert_called_with(twist())
        self.assertEqual(self.start(drive=True)[0], 409)
        self.plan(0.6, 0.3)
        self.assertEqual(self.start(drive=True)[0], 200)
        self.assertIn('error', self.nav.dispatch(claim))
        goal = self.accept()
        self.nav.velocity(twist(0.2))
        self.assertFalse(self.nav.dispatch({'action': 'status'})['ready'])
        self.nav.dispatch({'action': 'stop'})
        self.output.publish.assert_called_with(twist())
        self.assertEqual(goal.cancels, 1)
        self.assertIn('error', self.nav.dispatch(claim))
        goal.result.set_result('canceled')
        self.assertIn('error', self.nav.dispatch(claim))
        self.assertTrue(self.nav.dispatch({'action': 'status'})['ready'])

    def test_reselect_after_success_requires_new_ticket(self):
        self.integrated()
        self.supervisor.request = Mock(return_value=True)
        self.api._map_store = Mock()
        select = {'mode': 'planning', 'mapId': self.supervisor.planning_map_id}
        self.assertEqual(self.start(drive=True)[0], 200)
        self.assertEqual(self.api.mode(select)[0], 409)
        self.supervisor.request.assert_not_called()
        self.accept().result.set_result('succeeded')
        self.assertEqual(self.start(drive=True)[0], 409)
        self.assertEqual(self.api.mode(select)[0], 200)
        self.supervisor.request.assert_called_once_with('planning', map_yaml=self.api._map_store.lookup.return_value,
                                                        map_id=select['mapId'])
        self.assertNotEqual(self.api.telemetry()[1]['navigation']['ticket'], self.ticket)
        self.assertEqual(self.start(drive=True)[0], 409)

    def moving(self):
        self.assertEqual(self.start(drive=True)[0], 200)
        goal = self.accept()
        self.nav.velocity(twist(0.2, 0.4))
        self.output.publish.assert_called_with(twist(0.1, 0.2))
        return goal

    def test_explicit_confirmation_and_acceptance(self):
        self.assertEqual(self.start()[0], 422)
        self.assertEqual(self.start(drive=1)[0], 422)
        self.assertEqual(self.start(drive=True)[0], 200)
        self.nav.velocity(twist(0.2))
        self.output.publish.assert_not_called()
        self.stop()
        self.assertEqual(self.accept().cancels, 1)
        self.nav.velocity(twist(0.2))
        self.output.publish.assert_called_with(twist())

    def test_stop_before_result(self):
        goal = self.moving()
        self.stop()
        self.assertEqual(goal.cancels, 1)
        self.nav.velocity(twist(0.2))
        self.output.publish.assert_called_with(twist())

    def test_success_and_one_shot(self):
        goal = self.moving()
        goal.result.set_result('succeeded')
        self.nav.velocity(twist(0.2))
        self.output.publish.assert_called_with(twist())
        self.assertEqual(self.start(drive=True)[0], 409)

    def test_controller_timeout(self):
        goal = self.moving()
        self.now = 0.26
        self.nav.tick()
        self.assertEqual(goal.cancels, 1)
        self.output.publish.assert_called_with(twist())

    def test_lost_browser_with_continuous_commands(self):
        goal = self.moving()
        for step in range(1, 17):
            self.now = step / 10
            self.refresh_sensors()
            self.nav.velocity(twist(0.1))
        self.assertEqual(goal.cancels, 1)
        self.output.publish.assert_called_with(twist())

    def test_scan_timeout(self):
        goal = self.moving()
        self.nav.velocity(twist())
        self.now = 0.46
        self.nav.velocity(twist(0.1))
        self.assertEqual(goal.cancels, 1)
        self.output.publish.assert_called_with(twist())

    def test_competing_output(self):
        goal = self.moving()
        self.node.count_publishers.return_value = 2
        self.nav.tick()
        self.assertEqual(goal.cancels, 1)
        self.output.publish.assert_called_with(twist())

    def test_short_goal_bounds_and_timeout(self):
        self.nav._short_goal = True
        self.assertEqual(self.start(drive=True, x=1.0)[0], 422)
        self.assertEqual(self.start(drive=True, x=-0.2)[0], 422)
        self.assertEqual(self.start(drive=True)[0], 200)
        goal = self.accept()
        for step in range(29):
            self.now = step / 10
            self.refresh_sensors()
            if step % 5 == 0:
                bench.NavigationTests.keepalive(self)
            self.nav.velocity(twist(0.20, 0.12))
            self.output.publish.assert_called_with(twist(0.20, 0.12))
        self.now = 2.91
        self.nav.tick()
        self.assertEqual(goal.cancels, 1)
        self.output.publish.assert_called_with(twist())

    def test_probe_does_not_extend(self):
        self.nav._probe = True
        self.start(drive=True)
        goal = self.accept()
        for step in range(5):
            self.now = step / 10
            self.nav.velocity(twist(0.13, 0.01))
            self.output.publish.assert_called_with(twist(0.2))
        self.now = 0.5
        self.refresh_sensors()
        self.nav.tick()
        self.assertEqual(goal.cancels, 1)
        self.nav.velocity(twist(0.15))
        self.output.publish.assert_called_with(twist())

    def test_probe_refuses_turn(self):
        self.nav._probe = True
        self.start(drive=True)
        goal = self.accept()
        self.nav.velocity(twist(0.12, 0.4))
        self.assertEqual(goal.cancels, 1)
        self.output.publish.assert_called_with(twist())

    def test_invalid_command(self):
        goal = self.moving()
        self.nav.velocity(twist(float('nan')))
        self.assertEqual(goal.cancels, 1)
        self.output.publish.assert_called_with(twist())
