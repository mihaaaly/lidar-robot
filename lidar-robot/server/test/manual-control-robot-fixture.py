#!/usr/bin/env python3
"""Simulate the adapter output without ever loading ROS or motor libraries."""

import json
from pathlib import Path
import signal
import sys
import threading

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "robot"))
from manual_control import ControlServer, ManualControl, Watchdog


def main():
    stopped = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stopped.set())
    signal.signal(signal.SIGINT, lambda *_: stopped.set())

    def publish(command):
        print(json.dumps([command.linear_x, command.angular_z]), flush=True)

    control = ManualControl(lambda: True, publish)
    server = ControlServer(control, sys.argv[1])
    watchdog = Watchdog(control)
    server.start()
    watchdog.start()
    print("ready", flush=True)
    try:
        stopped.wait()
    finally:
        control.shutdown()
        watchdog.stop()
        server.stop()


if __name__ == "__main__":
    main()
