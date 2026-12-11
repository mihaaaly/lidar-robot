"""Isolated, stationary Workspace preview service (loopback HTTP only).

The default preview never drives the robot.  It starts at most one bounded
sensor stack (:mod:`preview.modes`), snapshots the newest message of a fixed
read-only topic list (:mod:`preview.telemetry`) and exposes that snapshot on
``127.0.0.1`` for the authenticated Node service to proxy (:mod:`preview.api`).
Its only write capability is asking Nav2's *planner* server for a path.

The separately opted-in stationary bench profile adds one bounded
``NavigateToPose`` test (:mod:`preview.stationary_navigation`).  Its controller
output is remapped to a diagnostic topic, and there is still no motor driver or
``/cmd_vel`` publisher in this package.

Every ROS import is lazy, so the package imports and tests on a plain Python
interpreter without ROS installed.
"""

__version__ = "1.0.0"
