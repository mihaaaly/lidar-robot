"""One fixed-map Nav2 goal; never replay a velocity or resume after Stop."""

import math
import time

from manual_control import ControlServer, DIRECTION_COMMANDS, ManualControl, Watchdog

from preview.stationary_navigation import StationaryNavigation

INPUT = '/supervised_input'
OUTPUT = '/supervised_drive'


def odom_pose(sample):
    """Use continuous odometry, not map corrections, to measure actual progress."""
    try:
        pose = sample['pose']['pose']
        p, q = pose['position'], pose['orientation']
        x, y = p['x'], p['y']
        a, b, c, d = (q[key] for key in ('x', 'y', 'z', 'w'))
        if not all(type(v) in (float, int) and math.isfinite(v) for v in (x, y, a, b, c, d)):
            return None
        if not 0.99 <= a*a + b*b + c*c + d*d <= 1.01:
            return None
        return x, y, math.atan2(2*(d*c + a*b), 1 - 2*(b*b + c*c))
    except (KeyError, TypeError, OverflowError):
        return None


class SupervisedDrive(StationaryNavigation):
    _linear_limit = 0.10
    _turn_limit = 0.35

    def __init__(self, telemetry, supervisor, backend, node, *, clock=time.monotonic, twist=None, probe=False, short_goal=False):
        super().__init__(telemetry, supervisor, backend, clock=clock)
        qos = 1
        if twist is None:
            from geometry_msgs.msg import Twist as twist
            from rclpy.duration import Duration
            from rclpy.qos import QoSProfile
            qos = QoSProfile(depth=1, lifespan=Duration(seconds=0.25))
        self._short_goal = short_goal
        self._probe = probe
        self._probe_end = None
        self._twist = twist
        self._node = node
        self._out = node.create_publisher(twist, OUTPUT, qos)
        self._input = node.create_subscription(twist, INPUT, self.velocity, 1)
        self._last_motion = None

    def _motor_ready(self):
        subscribers = self._node.get_subscriptions_info_by_topic(OUTPUT)
        return (len(subscribers) == 1 and self._out.get_subscription_count() == 1
                and subscribers[0].node_name == 'motor_controller'
                and self._node.count_publishers(OUTPUT) == 1)

    def _connected(self):
        sources = self._node.get_publishers_info_by_topic(INPUT)
        return len(sources) == 1 and sources[0].node_name == 'controller_server' and self._motor_ready()

    def _observe(self):
        context, grid, pose = super()._observe()
        for topic in ('/scan', '/odom'):
            if self._telemetry.get(topic, max_age=0.45) is None:
                self._observation_error = f'stale or missing {topic}'
                return context, grid, None
        if not self._connected():
            self._observation_error = 'drive endpoints changed'
            return context, grid, None
        return context, grid, pose

    def status(self, epoch, map_revision):
        return {**super().status(epoch, map_revision), 'drive': True}

    def command(self, raw):
        if isinstance(raw, dict) and raw.get('op') == 'start':
            raw = raw.copy()
            if raw.pop('drive', None) is not True:
                return 422, {'error': 'invalid_navigation_command'}
        return super().command(raw)

    def _target_error(self, grid, pose, x, y):
        if self._short_goal:
            dx, dy = x - pose['x'], y - pose['y']
            bearing = math.atan2(dy, dx) - pose['yaw']
            if not (0.20 <= math.hypot(dx, dy) <= 0.50 and math.cos(bearing) >= math.cos(0.35)):
                return 'invalid_navigation_command'
        return super()._target_error(grid, pose, x, y)

    def _zero(self):
        self._last_motion = None
        try:
            self._out.publish(self._twist())
        except Exception:
            self._log.exception('Zero command failed; motor watchdog required')

    def _stop_locked(self, reason):
        self._probe_end = None
        self._zero()
        super()._stop_locked(reason)

    def _on_result(self, future):
        with self._lock:
            self._probe_end = None
            self._zero()
            super()._on_result(future)

    def tick(self):
        with self._lock:
            if self._probe_end is not None and self._clock() >= self._probe_end:
                self._stop_locked('probe timeout')
                return
            if self._last_motion is not None and self._clock() - self._last_motion >= 0.25:
                self._stop_locked('controller command timeout')
            super().tick()

    def velocity(self, message):
        with self._lock:
            if self._state != 'accepted':
                return
            self.tick()
            if self._state != 'accepted':
                return
            x, z = message.linear.x, message.angular.z
            if not (math.isfinite(x) and math.isfinite(z) and x >= 0):
                self._stop_locked('invalid or reverse command')
                return
            # Preserve curvature, cap command magnitudes (not measured speed).
            if self._short_goal and (x or z) and self._probe_end is None:
                self._probe_end = self._clock() + 2.9
            turn_limit = self._turn_limit if x == 0 else 0.35
            linear_limit = 0.20 if self._short_goal else self._linear_limit
            scale = max(1.0, x / linear_limit, abs(z) / turn_limit)
            output = self._twist()
            output.linear.x, output.angular.z = x / scale, z / scale
            if self._probe and (x or z):
                # Only test a clear straight-ahead command. No turn or restart.
                if x < 0.08 or abs(z) > 0.15:
                    self._stop_locked('probe direction rejected')
                    return
                if self._probe_end is None:
                    self._probe_end = self._clock() + 0.5
                output.linear.x, output.angular.z = 0.2, 0.0
            self._last_motion = self._clock() if x or z else None
            try:
                self._publish_velocity(output)
            except Exception:
                self._log.exception('Drive output failed')
                self._stop_locked('publish failed')


    def _publish_velocity(self, output):
        self._out.publish(output)


class WorkspaceDrive(SupervisedDrive):
    """One publisher. Serialize manual claims/heartbeats and goal admission."""

    _linear_limit = DIRECTION_COMMANDS['forward'].linear_x
    _turn_limit = DIRECTION_COMMANDS['left'].angular_z

    def __init__(self, telemetry, supervisor, backend, node, socket_path, **kwargs):
        super().__init__(telemetry, supervisor, backend, node, **kwargs)
        self._route = None
        self._uncertain = False
        self._progress = None
        self._next_scan_log = 0.0
        self._manual = ManualControl(self._manual_ready, self._publish_manual)
        self._server = ControlServer(self, socket_path)
        self._manual_watchdog = Watchdog(self._manual)

    def start_watchdog(self):
        self._server.start()
        self._manual_watchdog.start()
        super().start_watchdog()

    def close(self):
        self._server.stop()
        self._manual_watchdog.stop()
        self._manual.shutdown()
        super().close()

    def _zero(self):
        self._progress = None
        self._next_scan_log = 0.0
        super()._zero()

    def _publish_velocity(self, output):
        x, z = output.linear.x, output.angular.z
        if not (x or z):
            self._progress = None
        else:
            pose = odom_pose(self._telemetry.get('/odom', max_age=0.45))
            if pose is None:
                self._stop_locked('invalid odometry pose')
                return
            # A change in command alone is not progress. Keep the existing
            # deadline even when Nav2 switches between turning and advancing.
            since, origin = self._progress[:2] if self._progress else (self._clock(), pose)
            self._progress = (since, origin, x, z)
        super()._publish_velocity(output)

    def tick(self):
        with self._lock:
            super().tick()
            if self._state != 'accepted' or self._progress is None:
                return
            now = self._clock()
            pose = odom_pose(self._telemetry.get('/odom', max_age=0.45))
            if pose is None:
                self._stop_locked('invalid odometry pose')
                return
            since, (x, y, yaw), linear, angular = self._progress
            if linear:
                distance = (pose[0] - x) * math.cos(yaw) + (pose[1] - y) * math.sin(yaw)
                advanced = distance >= 0.02
            else:
                turn = math.remainder(pose[2] - yaw, math.tau)
                advanced = turn * math.copysign(1, angular) >= 0.05
            if advanced:
                self._progress = (now, pose, linear, angular)
            elif now - since >= 1.0:
                self._stop_locked('no forward progress' if linear else 'no turn progress')
                return
            self._log_near_scan(now)

    def _log_near_scan(self, now):
        # Diagnostic only: the scan supplied to Nav2 is never modified.
        if now < self._next_scan_log:
            return
        scan = self._telemetry.get('/scan', max_age=0.45) or {}
        ranges = scan.get('ranges')
        minimum = scan.get('range_min')
        if not isinstance(ranges, list) or not isinstance(minimum, (float, int)):
            return
        near = [r for r in ranges if type(r) in (float, int) and 0 < r <= 0.25 and r >= minimum]
        if near:
            self._next_scan_log = now + 1.0
            self._log.info('Near LiDAR returns: count=%d nearest=%.3f m', len(near), min(near))

    def _manual_ready(self):
        return not self._uncertain and not self.active() and self._motor_ready()

    def _publish_manual(self, command):
        message = self._twist()
        message.linear.x, message.angular.z = command.linear_x, command.angular_z
        self._out.publish(message)

    def dispatch(self, request):
        with self._lock:
            if request == {'action': 'stop'} and self.active():
                self._stop_locked('manual STOP')
            reply = self._manual.dispatch(request)
            if 'lease' in reply or (request == {'action': 'stop'} and not self.active()):
                # Manual driving changes the starting pose; a delayed Start
                # from before a manual claim or STOP must never move the robot.
                self._route = None
                if not self._uncertain:
                    self._reset_ticket()
            return reply

    def _observe(self):
        context, grid, pose = super()._observe()
        if not self._supervisor.planning_map_id:
            return context, grid, None
        return context, grid, pose

    def status(self, epoch, map_revision):
        with self._lock:
            status = super().status(epoch, map_revision)
            if status['state'] == 'ready' and self._manual.status()['busy']:
                status['state'] = 'unavailable'
            return status

    def _submission_unknown(self):
        # A transport failure is not proof that Nav2 rejected the goal.
        self._uncertain = True
        super()._submission_unknown()

    def planning_ticket(self):
        with self._lock:
            if self._uncertain or self.active() or self._manual.status()['busy']:
                return None
            return self._ticket

    def prepare_route(self, ticket, context, target, poses):
        """Bind one validated preview to one start, even across browser tabs."""
        points = [item['pose']['position'] for item in poses]
        segments = [(b['x'] - a['x'], b['y'] - a['y']) for a, b in zip(points, points[1:])]
        length = sum(math.hypot(dx, dy) for dx, dy in segments)
        if not length:
            return None
        # The final approach may differ from the direct bearing around a wall.
        dx, dy = next((dx, dy) for dx, dy in reversed(segments) if dx or dy)
        with self._lock:
            if (not ticket or ticket != self.planning_ticket() or self._done.is_set()
                    or self._telemetry.map_sample()[:2] != context
                    or self._supervisor.status() != ('planning', 'ready')):
                return None
            self._reset_ticket()
            self._route = (context, target)
            self._yaw = math.atan2(dy, dx)
            # Budget for turning and slow approaches, with a hard upper limit.
            self._duration = min(300.0, 30.0 + length / 0.05)
            return self._ticket

    def _goal_parameters(self, pose):
        return self._yaw, self._duration

    def _target_error(self, grid, pose, x, y):
        if math.hypot(x - pose['x'], y - pose['y']) < 0.20:
            return 'invalid_navigation_command'
        return super()._target_error(grid, pose, x, y)

    def _start_locked(self, payload):
        route = ((payload['epoch'], payload['mapRevision']), (payload['x'], payload['y']))
        if self._route != route or self._manual.status()['busy']:
            return 409, {'error': 'navigation_conflict'}
        result = super()._start_locked(payload)
        if result[0] == 200:
            self._manual.stop()  # fence delayed claims from before this goal
        return result

    def change_mode(self, mode, **selection):
        with self._lock:
            if self.active():
                return None
            queued = self._supervisor.request(mode, **selection)
            if queued:
                # The supervisor reports starting immediately. Re-entry requires
                # a fresh map/epoch, ticket, route and explicit confirmation.
                self._reset_ticket()
                self._route = None
                self._uncertain = False
            return queued
