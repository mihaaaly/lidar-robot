"""Telemetry snapshot: strict JSON, bounds, revisions, epochs, TF accumulation."""

from __future__ import annotations

import array
import json
import unittest

from preview import telemetry as t

from .support import grid, message

LASER = {
    "header": {"frame_id": "base_link", "stamp": {"sec": 1, "nanosec": 0}},
    "child_frame_id": "laser",
    "transform": {"translation": {"x": 0.0, "y": 0.0, "z": 0.1}},
}
IMU = {**LASER, "child_frame_id": "imu_link", "transform": {"translation": {"z": 0.05}}}


class Clock:
    def __init__(self, now=1000.0):
        self.now = now

    def __call__(self):
        return self.now


class SanitizeTests(unittest.TestCase):
    def test_non_finite_floats_become_null(self):
        value = {"ranges": [1.0, float("inf"), float("nan")], "cov": [float("-inf")]}
        self.assertEqual(t.sanitize(value), {"ranges": [1.0, None, None], "cov": [None]})
        self.assertEqual(t.sanitize(array.array("f", [1.0, float("inf")])), [1.0, None])

    def test_message_objects_and_bytes(self):
        msg = message(header=message(frame_id="map", stamp=message(sec=3, nanosec=4)),
                      ranges=[1.0, float("inf")], data=b"\x00\x01")
        self.assertEqual(
            t.sanitize(msg),
            {"header": {"frame_id": "map", "stamp": {"sec": 3, "nanosec": 4}},
             "ranges": [1.0, None], "data": "AAE="},
        )

    def test_unknown_objects_and_depth_are_dropped(self):
        class Opaque:
            value = 1

        self.assertIsNone(t.sanitize(Opaque()))
        deep = current = {}
        for _ in range(t.MAX_DEPTH + 5):
            current["next"] = {}
            current = current["next"]
        self.assertIn("null", json.dumps(t.sanitize(deep)))

    def test_dumps_is_strict(self):
        self.assertEqual(t.dumps({"a": [None]}), '{"a":[null]}')
        with self.assertRaises(ValueError):
            t.dumps({"x": float("nan")})


class BoundsTests(unittest.TestCase):
    def test_sequences_are_truncated(self):
        self.assertEqual(len(t.prepare("/scan", {"ranges": [1.0] * 5000})["ranges"]),
                         t.MAX_SCAN_POINTS)
        self.assertEqual(len(t.prepare("/tf", {"transforms": [{}] * 300})["transforms"]),
                         t.MAX_TF_TRANSFORMS)
        self.assertEqual(
            len(t.prepare("/tf_static", {"transforms": [{}] * 600})["transforms"]),
            t.MAX_TF_STATIC_TRANSFORMS,
        )

    def test_oversized_and_malformed_messages_are_dropped(self):
        self.assertIsNone(t.prepare("/map", {"data": [0] * (t.MAX_MAP_CELLS + 1)}))
        self.assertIsNone(t.prepare("/map", {"info": {}}))
        self.assertIsNone(t.prepare("/scan", [1, 2, 3]))


class StoreTests(unittest.TestCase):
    def setUp(self):
        self.clock = Clock()
        self.store = t.Telemetry(self.clock)

    def test_latest_wins_and_after_filters(self):
        self.store.update("/odom", {"x": 1})
        self.store.update("/odom", {"x": 2})
        snapshot = self.store.collect()
        self.assertEqual(snapshot.revision, 2)
        self.assertEqual(snapshot.messages, [{"topic": "/odom", "msg": {"x": 2}}])
        self.assertEqual(self.store.collect(after=snapshot.revision).messages, [])

    def test_unknown_topic_is_refused(self):
        self.assertFalse(self.store.update("/cmd_vel", {"x": 1}))
        self.assertEqual(self.store.collect().messages, [])

    def test_streaming_topics_expire_but_latched_stay(self):
        self.store.update("/scan", {"ranges": [1.0]})
        self.store.update("/map", grid())
        self.clock.now += t.FRESHNESS["/scan"] + 0.1
        self.assertEqual([m["topic"] for m in self.store.collect().messages], ["/map"])
        self.assertIsNone(self.store.get("/scan"))

    def test_backwards_clock_resurrects_nothing(self):
        self.store.update("/odom", {"x": 1})
        self.clock.now -= 60
        self.assertEqual(self.store.collect().messages, [])

    def test_reset_starts_a_new_epoch(self):
        self.store.update("/map", grid())
        epoch = self.store.collect().epoch
        self.assertNotEqual(self.store.reset(), epoch)
        snapshot = self.store.collect(after=0, epoch=epoch)
        self.assertEqual((snapshot.revision, snapshot.messages), (0, []))

    def test_unknown_epoch_returns_the_full_snapshot(self):
        self.store.update("/odom", {"x": 1})
        snapshot = self.store.collect(after=99, epoch="deadbeef")
        self.assertEqual([m["topic"] for m in snapshot.messages], ["/odom"])

    def test_oversized_map_does_not_move_the_revision(self):
        self.assertFalse(self.store.update("/map", {"data": [0] * 300_000}))
        self.assertEqual(self.store.collect().revision, 0)

    def test_dynamic_edges_survive_separate_publishers_but_expire_independently(self):
        self.store.update("/tf", {"transforms": [LASER]})
        self.clock.now += 1.5
        self.store.update("/tf", {"transforms": [IMU]})
        self.assertEqual(self.store.collect().messages[0]["msg"]["transforms"], [LASER, IMU])
        self.clock.now += 0.6
        self.assertEqual(self.store.get("/tf")["transforms"], [IMU])
        self.store.reset()
        self.store.update("/tf", {"transforms": [LASER]})
        self.assertEqual(self.store.get("/tf")["transforms"], [LASER])

    def test_two_static_publishers_are_both_preserved(self):
        self.store.update("/tf_static", {"transforms": [LASER]})
        self.store.update("/tf_static", {"transforms": [IMU]})
        children = [item["child_frame_id"] for item in self.store.get("/tf_static")["transforms"]]
        self.assertEqual(children, ["imu_link", "laser"])

    def test_static_republish_replaces_only_its_own_frame_pair(self):
        self.store.update("/tf_static", {"transforms": [LASER, IMU]})
        moved = {**LASER, "transform": {"translation": {"z": 0.2}}}
        self.store.update("/tf_static", {"transforms": [moved]})
        transforms = self.store.get("/tf_static")["transforms"]
        self.assertEqual(len(transforms), 2)
        self.assertEqual(transforms[1]["transform"]["translation"]["z"], 0.2)
        self.assertEqual(transforms[0]["child_frame_id"], "imu_link")


if __name__ == "__main__":
    unittest.main()
