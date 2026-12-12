"""Save gating, Nav2 file encoding and catalog failure handling without ROS."""

import hashlib
import sqlite3
from dataclasses import replace
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

from preview.api import Api
from preview.map_save import MAX_MAP_AGE, MapStore
from preview.telemetry import Telemetry

from .support import deployment, grid
from .test_api import StubSupervisor


class MapSaveTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.directory = self.root / "saved"
        self.directory.mkdir()
        self.database = self.root / "robot.db"
        with closing(sqlite3.connect(self.database)) as db, db:
            db.execute("CREATE TABLE maps (map_name TEXT, map_file TEXT, home_x REAL, home_y REAL, "
                       "home_theta REAL, is_active INTEGER)")
        self.clock = 30
        self.telemetry = Telemetry(clock=lambda: self.clock)
        self.supervisor = StubSupervisor("mapping", "ready")
        self.config = deployment(self.root)
        self.api = Api(self.config, self.telemetry, self.supervisor, map_store=MapStore(self.directory, self.database))
        self.payload = {"name": "Műhely / A", "epoch": self.telemetry.map_sample()[0]}

    def rows(self):
        with closing(sqlite3.connect(self.database)) as db:
            return db.execute("SELECT * FROM maps").fetchall()

    def test_only_selected_local_catalog_map_can_start_saved_planning(self):
        self.api._config = replace(self.config, live_planning=True)
        self.telemetry.update("/map", grid())
        self.assertEqual(self.api.save_map(self.payload)[0], 200)
        name, file, *_ = self.rows()[0]
        request = {"mode": "planning", "mapId": "catalog-" + hashlib.sha256(name.encode()).hexdigest()}
        with patch.object(self.supervisor, "request", return_value=True) as start:
            self.assertEqual(self.api.mode(request)[0], 200)
            start.assert_called_once_with("planning", map_yaml=Path(file), map_id=request["mapId"])
            self.assertEqual(self.api.mode({**request, "mapId": file})[0], 422)
            self.assertEqual(self.api.mode({**request, "mode": "mapping"})[0], 422)
            outside = self.root / "other.yaml"
            outside.touch()
            with closing(sqlite3.connect(self.database)) as db, db:
                db.execute("UPDATE maps SET map_file=?", (str(outside),))
            self.assertEqual(self.api.mode(request)[0], 422)
            self.assertEqual(start.call_count, 1)

    def test_saves_latest_scan_to_catalog_with_no_base_or_activation(self):
        self.telemetry.update("/map", grid())
        self.telemetry.update("/map", grid([-1, 25, 26, 64, 65, 100], 3, 2, 0.05, (-1.25, 2.5)))
        self.assertTrue(self.api.telemetry()[1]["mapSaveReady"])
        status, reply = self.api.save_map(self.payload)
        self.assertEqual(status, 200)
        [(name, file, x, y, theta, active)] = self.rows()
        yaml = Path(file)
        self.assertEqual((name, x, y, theta, active), ("Műhely / A", None, None, None, 0))
        self.assertEqual(yaml.parent.parent, self.directory)
        self.assertEqual(yaml.name, reply["map_file"])
        metadata = yaml.read_text()
        self.assertEqual(metadata, f"image: {yaml.stem}.pgm\nmode: trinary\nresolution: 0.05\n"
                         "origin: [-1.25, 2.5, 0.0]\nnegate: 0\noccupied_thresh: 0.65\nfree_thresh: 0.196\n")
        raster = yaml.with_suffix(".pgm")
        pixels = b"P5\n3 2\n255\n" + bytes((205, 0, 0, 205, 254, 205))
        self.assertEqual(raster.read_bytes(), pixels)
        # Mirror Nav2's trinary load rule and bottom-first row order. Unknown
        # must not turn into free space when this pair is used on the robot.
        free = float(metadata.split("free_thresh: ")[1])
        occupied = float(metadata.split("occupied_thresh: ")[1].splitlines()[0])
        probabilities = [1.0 - pixel / 255 for pixel in raster.read_bytes().split(b"\n", 3)[-1]]
        cells = [100 if p >= occupied else 0 if p <= free else -1 for p in probabilities]
        self.assertEqual(cells[3:] + cells[:3], [-1, 0, -1, -1, 100, 100])
        self.telemetry.update("/map", grid())
        self.assertEqual(self.api.save_map(self.payload), (409, {"error": "duplicate_name"}))
        self.assertEqual(raster.read_bytes(), pixels)
        self.assertEqual(len(list(self.directory.iterdir())), 1)
        self.assertEqual(self.supervisor.requests, [])

    def test_rejects_missing_stale_wrong_epoch_and_non_mapping_samples(self):
        self.assertFalse(self.api.telemetry()[1]["mapSaveReady"])
        self.assertEqual(self.api.save_map(self.payload)[0], 422)
        self.telemetry.update("/map", grid())
        self.clock += MAX_MAP_AGE + 1
        self.assertFalse(self.api.telemetry()[1]["mapSaveReady"])
        self.assertEqual(self.api.save_map(self.payload)[0], 422)
        self.telemetry.reset()
        self.telemetry.update("/map", grid())
        self.assertEqual(self.api.save_map(self.payload)[0], 422)
        self.payload["epoch"] = self.telemetry.map_sample()[0]
        for mode, state in (("idle", "idle"), ("planning", "ready"), ("mapping", "starting")):
            with self.subTest(mode=mode, state=state):
                self.supervisor.mode, self.supervisor.state = mode, state
                self.assertFalse(self.api.telemetry()[1]["mapSaveReady"])
                self.assertEqual(self.api.save_map(self.payload)[0], 422)
        self.assertEqual(self.rows(), [])

    def test_refuses_unconfigured_invalid_input_and_invalid_grid(self):
        disabled = Api(self.config, self.telemetry, self.supervisor)
        self.assertNotIn("mapSaveReady", disabled.telemetry()[1])
        self.assertEqual(disabled.save_map(self.payload)[0], 503)
        self.telemetry.update("/map", grid([101], 1, 1))
        for payload in ({**self.payload, "path": "/tmp/a"}, {**self.payload, "name": " a "}, self.payload):
            self.assertEqual(self.api.save_map(payload)[0], 422)
        self.assertEqual(self.rows(), [])
        self.assertEqual(list(self.directory.iterdir()), [])

    def test_failure_does_not_leave_files_or_publish_row(self):
        self.telemetry.update("/map", grid())
        with patch("preview.map_save._sync_dir", side_effect=OSError("disk error")), self.assertLogs("preview.api"):
            self.assertEqual(self.api.save_map(self.payload)[0], 503)
        self.assertEqual(self.rows(), [])
        self.assertEqual(list(self.directory.iterdir()), [])
        with closing(sqlite3.connect(self.database)) as db, db:
            db.execute("DROP TABLE maps")
        with self.assertLogs("preview.api"):
            self.assertEqual(self.api.save_map(self.payload)[0], 503)
        self.assertEqual(list(self.directory.iterdir()), [])
        self.database.unlink()
        with self.assertLogs("preview.api"):
            self.assertEqual(self.api.save_map(self.payload)[0], 503)
        self.assertFalse(self.database.exists())
