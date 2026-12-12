"""Synthetic, asymmetric scan with a rear-facing laser. No ROS required."""
import importlib.util
import math
import unittest

from preview.localization import match_scan


@unittest.skipUnless(importlib.util.find_spec('numpy'), 'live planning requires numpy')
class LocalizationTests(unittest.TestCase):
    def test_recovers_rotated_pose_and_rejects_missing_geometry(self):
        width = 90
        grid = {'info': {'width': width, 'height': width, 'resolution': 0.05,
                         'origin': {'orientation': {'z': 0}, 'position': {'x': -2, 'y': -2}}},
                'data': [0] * width**2}
        scan = {'header': {'frame_id': 'laser'}, 'angle_min': 0, 'angle_increment': math.pi/180,
                'range_min': 0.1, 'range_max': 8, 'ranges': []}
        static = {'transforms': [{'header': {'frame_id': 'base_link'}, 'child_frame_id': 'laser',
                                  'transform': {'translation': {'x': 0, 'y': 0},
                                                'rotation': {'z': 1, 'w': 0}}}]}
        for deg in range(360):
            theta = math.radians(deg)
            distance = 24 + 6*math.cos(3*theta) + 4*math.sin(5*theta) + 3*math.sin(theta)
            scan['ranges'].append(distance * 0.05)
            angle = theta + math.pi + math.radians(72)
            x, y = 44 + round(distance*math.cos(angle)), 38 + round(distance*math.sin(angle))
            grid['data'][y*width+x] = 100
        x, y, yaw = match_scan(grid, scan, static)
        self.assertAlmostEqual(x, 0.225, delta=0.03)
        self.assertAlmostEqual(y, -0.075, delta=0.03)
        self.assertAlmostEqual(yaw, math.radians(72), delta=0.04)
        grid['data'] = [0] * width**2
        with self.assertRaises(ValueError):
            match_scan(grid, scan, static)
