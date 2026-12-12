#!/usr/bin/env python3
import os
import glob
import fcntl
import struct
import threading
import time
import rclpy
from rclpy.node import Node
from geometry_msgs.msg import Twist

try:
    import lgpio
    HAS_LGPIO = True
except ImportError:
    HAS_LGPIO = False


def find_rp1_gpiochip() -> str:
    """Find the GPIO controller for the Raspberry Pi 5 header (pinctrl-rp1)."""
    for label_path in sorted(glob.glob('/sys/bus/gpio/devices/gpiochip*/label')):
        try:
            with open(label_path, 'r', encoding='utf-8') as f:
                if 'rp1' in f.read().strip().lower():
                    chip_name = os.path.basename(os.path.dirname(label_path))
                    dev_path = f'/dev/{chip_name}'
                    if os.path.exists(dev_path):
                        return dev_path
        except OSError:
            continue

    for dev in ['/dev/gpiochip4', '/dev/gpiochip0', '/dev/gpiochip10', '/dev/gpiochip11']:
        if os.path.exists(dev):
            return dev

    raise RuntimeError('No usable /dev/gpiochip device found.')


class KernelGpioPwm:
    """Linux kernel GPIO PWM controller using ioctl without external packages."""
    GPIOHANDLE_REQUEST_OUTPUT = 0x02
    GPIO_GET_LINEHANDLE_IOCTL = 0xC16CB403
    GPIOHANDLE_SET_LINE_VALUES_IOCTL = 0xC040B409

    def __init__(self, dev_path: str, pins: list):
        self.pins = pins
        self.duties = [0.0] * len(pins)
        self.running = True
        self.chip_fd = os.open(dev_path, os.O_RDONLY)
        self.line_fd = None

        offsets = list(pins) + [0] * (64 - len(pins))
        defaults = [0] * 64
        req = struct.pack(
            '64II64B32sIi',
            *offsets,
            self.GPIOHANDLE_REQUEST_OUTPUT,
            *defaults,
            b'drv8833_motor',
            len(pins),
            0
        )
        res = fcntl.ioctl(self.chip_fd, self.GPIO_GET_LINEHANDLE_IOCTL, req)
        self.line_fd = struct.unpack_from('i', res, 360)[0]

        self.thread = threading.Thread(target=self._pwm_loop, daemon=True)
        self.thread.start()

    def set_duty(self, pin: int, duty: float):
        idx = self.pins.index(pin)
        self.duties[idx] = max(0.0, min(100.0, float(duty)))

    def _write_values(self, vals: list):
        buf = bytearray(64)
        for i, v in enumerate(vals):
            buf[i] = 1 if v else 0
        fcntl.ioctl(self.line_fd, self.GPIOHANDLE_SET_LINE_VALUES_IOCTL, buf)

    def _pwm_loop(self):
        period = 0.005  # 200 Hz PWM
        steps = 20
        step_dt = period / steps
        tick = 0
        last_vals = [-1] * len(self.pins)

        while self.running:
            thresh = (tick / steps) * 100.0
            vals = [1 if d > thresh else 0 for d in self.duties]
            if vals != last_vals:
                self._write_values(vals)
                last_vals = vals
            tick = (tick + 1) % steps
            time.sleep(step_dt)

    def close(self):
        self.running = False
        if self.line_fd is not None:
            try:
                self._write_values([0] * len(self.pins))
                os.close(self.line_fd)
            except OSError:
                pass
        if self.chip_fd is not None:
            try:
                os.close(self.chip_fd)
            except OSError:
                pass


# Approximate centre-to-centre distance of the two driven wheels.
TRACK_WIDTH_M = 0.13
# Preserve the existing open-loop pivot command, including manual left/right.
PIVOT_GAIN = 0.5


class MotorController(Node):
    def __init__(self):
        super().__init__('motor_controller')

        # DRV8833 BCM GPIO pin assignments
        self.IN1 = 27  # Left forward
        self.IN2 = 17  # Left reverse
        self.IN3 = 23  # Right forward
        self.IN4 = 22  # Right reverse
        self.pins = [self.IN1, self.IN2, self.IN3, self.IN4]

        self.pwm_freq = 1000
        self.max_speed = 0.5
        self.min_pwm = 35.0
        self.supervised = self.resolve_topic_name("/cmd_vel") == "/supervised_drive"
        self.cmd_timeout = 0.3 if self.supervised else 2.0

        dev_path = find_rp1_gpiochip()
        chip_num = int(dev_path.replace('/dev/gpiochip', ''))

        self.h = None
        self.kernel_pwm = None

        if HAS_LGPIO:
            try:
                self.h = lgpio.gpiochip_open(chip_num)
                for pin in self.pins:
                    lgpio.gpio_claim_output(self.h, pin, 0)
                self.get_logger().info(f'DRV8833 started with lgpio ({dev_path}).')
            except Exception:
                self.h = None

        if self.h is None:
            self.kernel_pwm = KernelGpioPwm(dev_path, self.pins)
            self.get_logger().info(f'DRV8833 started with kernel GPIO PWM ({dev_path}).')

        self.last_cmd_time = time.monotonic()
        self.is_moving = False
        self.received_command = False
        self.last_motion_log = 0.0

        self.subscription = self.create_subscription(
            Twist,
            '/cmd_vel',
            self.cmd_vel_callback,
            1
        )
        self.watchdog_timer = self.create_timer(0.1, self.watchdog_callback)

    def _set_pin_pwm(self, pin: int, duty: float):
        if self.h is not None:
            lgpio.tx_pwm(self.h, pin, self.pwm_freq, duty)
        else:
            self.kernel_pwm.set_duty(pin, duty)

    def cmd_vel_callback(self, msg: Twist):
        self.last_cmd_time = time.monotonic()
        linear = msg.linear.x
        angular = msg.angular.z

        # A rolling arc needs a wheel speed difference of yaw_rate * track.
        # Only the shared drive emits forward arcs here; legacy profiles
        # and pure pivots retain their original motor mapping.
        gain = TRACK_WIDTH_M / 2 if self.supervised and linear > 0 else PIVOT_GAIN
        offset = angular * gain
        left_raw = (linear - offset) / self.max_speed
        right_raw = (linear + offset) / self.max_speed

        self.set_motor(self.IN1, self.IN2, left_raw)
        self.set_motor(self.IN3, self.IN4, right_raw)
        moving = abs(left_raw) >= 0.02 or abs(right_raw) >= 0.02
        if moving and (not self.is_moving or self.last_cmd_time - self.last_motion_log >= 1.0):
            self.last_motion_log = self.last_cmd_time
            self.get_logger().info(
                f'Motion output requested: linear={linear:.3f} angular={angular:.3f} '
                f'left_raw={left_raw:.3f} right_raw={right_raw:.3f}')
        elif not moving and (not self.received_command or self.is_moving):
            self.get_logger().info('Zero output requested')
        self.received_command = True
        self.is_moving = moving

    def set_motor(self, pin_fwd: int, pin_rev: int, norm_speed: float):
        norm_speed = max(min(norm_speed, 1.0), -1.0)
        mag = abs(norm_speed)

        if mag < 0.02:
            self._set_pin_pwm(pin_fwd, 0.0)
            self._set_pin_pwm(pin_rev, 0.0)
            return

        duty = min(self.min_pwm + mag * (100.0 - self.min_pwm), 100.0)

        if norm_speed > 0:
            self._set_pin_pwm(pin_rev, 0.0)
            self._set_pin_pwm(pin_fwd, duty)
        else:
            self._set_pin_pwm(pin_fwd, 0.0)
            self._set_pin_pwm(pin_rev, duty)

    def stop_all(self):
        for pin in self.pins:
            self._set_pin_pwm(pin, 0.0)
        self.is_moving = False

    def watchdog_callback(self):
        if self.is_moving and (time.monotonic() - self.last_cmd_time > self.cmd_timeout):
            self.stop_all()
            self.get_logger().warning('Motor watchdog: command timeout, output stopped')

    def destroy_node(self):
        self.stop_all()
        if self.h is not None:
            lgpio.gpiochip_close(self.h)
        if self.kernel_pwm is not None:
            self.kernel_pwm.close()
        super().destroy_node()


def main(args=None):
    rclpy.init(args=args)
    node = MotorController()
    try:
        rclpy.spin(node)
    except KeyboardInterrupt:
        pass
    finally:
        node.destroy_node()
        rclpy.try_shutdown()


if __name__ == '__main__':
    main()
