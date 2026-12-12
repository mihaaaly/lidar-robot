"""Exercise the actual motor callback without ROS or GPIO hardware."""

import runpy
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace as NS
from unittest.mock import Mock, patch

from manual_control import DIRECTION_COMMANDS


class MotorCommands(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        modules = {'rclpy': Mock(), 'rclpy.node': NS(Node=object),
                   'geometry_msgs.msg': NS(Twist=object), 'lgpio': None}
        with patch.dict(sys.modules, modules):
            cls.controller = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'src' / 'motor_controller.py'))['MotorController']

    def setUp(self):
        motor = self.controller.__new__(self.controller)
        motor.IN1, motor.IN2, motor.IN3, motor.IN4 = motor.pins = (27, 17, 23, 22)
        motor.supervised = True
        motor.max_speed, motor.min_pwm, motor.cmd_timeout = 0.5, 35.0, 0.3
        motor.received_command = motor.is_moving = False
        motor.last_motion_log = 0.0
        motor.get_logger = Mock()
        self.duties = {}
        motor._set_pin_pwm = self.duties.__setitem__
        self.motor = motor

    def drive(self, x, z):
        self.motor.cmd_vel_callback(NS(linear=NS(x=x), angular=NS(z=z)))
        return tuple(self.duties[pin] for pin in self.motor.pins)

    def test_recorded_stalled_arc_and_mirror(self):
        for sign in (-1, 1):
            left, left_reverse, right, right_reverse = self.drive(0.120, sign * 0.350)
            self.assertEqual((left_reverse, right_reverse), (0, 0))
            self.assertAlmostEqual(left, 35 + (0.120 - sign * 0.02275) / 0.5 * 65)
            self.assertAlmostEqual(right, 35 + (0.120 + sign * 0.02275) / 0.5 * 65)

    def test_manual_commands_unchanged(self):
        for key, expected in [('forward', (61, 0, 61, 0)), ('backward', (0, 61, 0, 61)),
                              ('left', (0, 67.5, 67.5, 0)), ('right', (67.5, 0, 0, 67.5))]:
            cmd = DIRECTION_COMMANDS[key]
            self.assertEqual(self.drive(cmd.linear_x, cmd.angular_z), expected)

    def test_pivot_to_arc_to_straight_and_stop(self):
        self.assertEqual(self.drive(0, -0.5), (67.5, 0, 0, 67.5))
        left, lr, right, rr = self.drive(0.2, -0.35)
        self.assertGreater(left, right)
        self.assertGreater(right, 0)
        self.assertEqual((lr, rr), (0, 0))
        self.assertEqual(self.drive(0.2, 0), (61, 0, 61, 0))
        self.assertEqual(self.drive(0, 0), (0, 0, 0, 0))
        self.assertFalse(self.motor.is_moving)

    def test_watchdog_stops_arc(self):
        self.drive(0.12, 0.35)
        self.motor.last_cmd_time -= 0.31
        self.motor.watchdog_callback()
        self.assertFalse(any(self.duties.values()))
        self.assertFalse(self.motor.is_moving)

    def test_unrelated_cmd_vel_profile_unchanged(self):
        self.motor.supervised = False
        self.assertEqual(self.drive(0.2, 0.2), (48, 0, 74, 0))
