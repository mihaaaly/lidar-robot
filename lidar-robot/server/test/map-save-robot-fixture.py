"""Real loopback save API and SQLite writer, with a synthetic SLAM grid."""

import sys
from pathlib import Path

from preview.api import Api, Server
from preview.map_save import MapStore
from preview.telemetry import Telemetry
from preview.tests.support import grid


class FakeSupervisor:
    def __init__(self, telemetry):
        self.telemetry = telemetry
        self.mode = "idle"

    def status(self):
        return self.mode, "idle" if self.mode == "idle" else "ready"

    def request(self, mode):
        self.telemetry.reset()
        if mode != "idle":
            self.telemetry.update("/map", grid([-1, 0, 100, 100, 0, -1], 3, 2, 0.05, (-0.2, 0.5)))
        self.mode = mode
        return True


telemetry = Telemetry()
supervisor = FakeSupervisor(telemetry)
store = MapStore(Path(sys.argv[1]), Path(sys.argv[2]))
with Server(Api(None, telemetry, supervisor, map_store=store), 0) as server:
    print(server.server_address[1], flush=True)
    server.serve_forever()
