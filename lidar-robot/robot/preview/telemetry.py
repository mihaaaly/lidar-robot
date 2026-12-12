"""Latest-per-topic snapshot of the read-only preview topics.

Turns ROS messages into *strict* JSON (non-finite floats become ``null``,
payloads are structurally bounded) and keeps the newest sample per topic with
the contract's revision/epoch bookkeeping: ``after=N`` returns only changed
topics, a mode change starts a new epoch and drops everything, and stale streams
are never replayed.

ROS messages are read through ``get_fields_and_field_types()`` only, so this
module imports and tests without ROS.
"""

from __future__ import annotations

import array
import base64
import json
import math
import secrets
import threading
import time
from typing import Any, NamedTuple

#: The complete set of topics the preview exposes (read-only by construction).
TOPICS = ("/map", "/scan", "/odom", "/imu/data_raw", "/amcl_pose", "/tf", "/tf_static")

#: Seconds a sample stays usable; ``None`` means latched for the whole epoch.
FRESHNESS = {
    "/map": None,          # map_server/SLAM publish latched maps
    "/scan": 2.0,
    "/odom": 2.0,
    "/imu/data_raw": 2.0,
    "/amcl_pose": 5.0,
    "/tf": 2.0,
    "/tf_static": None,    # latched, accumulated per frame pair
}

MAX_MAP_CELLS = 262_144  # 512x512 at 5 cm
MAX_SCAN_POINTS = 4096
MAX_TF_TRANSFORMS = 256
MAX_TF_STATIC_TRANSFORMS = 512
MAX_DEPTH = 24


def _fields(value: Any) -> list[str]:
    getter = getattr(type(value), "get_fields_and_field_types", None)
    if callable(getter):
        try:
            return list(getter().keys())
        except Exception:  # pragma: no cover - generated code is safe
            return []
    slots = getattr(type(value), "__slots__", ())
    if isinstance(slots, str):
        slots = (slots,)
    return [name for name in slots if not name.startswith("_")]


def sanitize(value: Any, depth: int = 0) -> Any:
    """Return a JSON-safe copy of a ROS value; non-finite floats become None."""

    if depth > MAX_DEPTH or value is None:
        return None
    if value is True or value is False or isinstance(value, str):
        return value
    if isinstance(value, int):
        return int(value)
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, (bytes, bytearray, memoryview)):
        return base64.b64encode(bytes(value)).decode("ascii")  # rosbridge convention
    if isinstance(value, dict):
        return {str(key): sanitize(item, depth + 1) for key, item in value.items()}
    if isinstance(value, (list, tuple, array.array)):
        return [sanitize(item, depth + 1) for item in value]
    tolist = getattr(value, "tolist", None)  # numpy arrays/scalars
    if callable(tolist):
        try:
            return sanitize(tolist(), depth)
        except Exception:
            return None
    names = _fields(value)
    if not names:
        return None  # never leak a repr() of an unknown object
    return {name: sanitize(getattr(value, name, None), depth + 1) for name in names}


#: Sequence fields that are truncated (they stay usable when shortened).
CAPS = {
    "/scan": (("ranges", MAX_SCAN_POINTS), ("intensities", MAX_SCAN_POINTS)),
    "/tf": (("transforms", MAX_TF_TRANSFORMS),),
    "/tf_static": (("transforms", MAX_TF_STATIC_TRANSFORMS),),
}


def prepare(topic: str, message: Any) -> dict | None:
    """Sanitise one message for ``topic`` and apply its bounds."""

    data = sanitize(message)
    if not isinstance(data, dict):
        return None
    if topic == "/map":
        cells = data.get("data")
        if not isinstance(cells, list) or len(cells) > MAX_MAP_CELLS:
            return None  # a truncated grid is meaningless, so drop it instead
        return data
    for field, limit in CAPS.get(topic, ()):
        items = data.get(field)
        if isinstance(items, list) and len(items) > limit:
            data[field] = items[:limit]
    return data


def dumps(document: Any) -> str:
    """Encode strictly: no NaN/Infinity token can ever leave the process."""

    return json.dumps(document, allow_nan=False, separators=(",", ":"), ensure_ascii=False)


class Snapshot(NamedTuple):
    epoch: str
    revision: int
    messages: list[dict]
    map_revision: int


class Telemetry:
    """Thread-safe latest-per-topic store with epoch/revision bookkeeping."""

    def __init__(self, clock=time.monotonic) -> None:
        self._clock = clock
        self._lock = threading.Lock()
        self._epoch = secrets.token_hex(8)
        self._revision = 0
        self._latest: dict[str, tuple[int, float, dict]] = {}
        self._dynamic = {}
        self._static: dict[tuple[str, str], dict] = {}

    def reset(self) -> str:
        """Start a new epoch (mode change) and forget every sample."""

        with self._lock:
            self._epoch = secrets.token_hex(8)
            self._revision = 0
            self._latest.clear()
            self._static.clear()
            self._dynamic.clear()
            return self._epoch

    def update(self, topic: str, message: Any, now: float | None = None) -> bool:
        """Store the newest sample of ``topic``; unknown topics are refused."""

        if topic not in FRESHNESS:
            return False
        data = prepare(topic, message)
        if data is None:
            return False
        stamp = self._clock() if now is None else now
        with self._lock:
            if topic == "/tf":
                # AMCL (map -> odom) and EKF (odom -> base) publish separately.
                # Never refresh one edge's lifetime with another edge's update.
                self._dynamic = {k: v for k, v in self._dynamic.items()
                                 if self._fresh(topic, v[0], stamp)}
                for edge in data.get("transforms", []):
                    if not isinstance(edge, dict) or not isinstance(edge.get("header"), dict):
                        continue
                    key = (edge["header"].get("frame_id"), edge.get("child_frame_id"))
                    if all(isinstance(s, str) and s for s in key) and (
                            key in self._dynamic or len(self._dynamic) < MAX_TF_TRANSFORMS):
                        self._dynamic[key] = (stamp, edge)
                if self._dynamic:
                    data = {"transforms": [v[1] for v in self._dynamic.values()]}
            if topic == "/tf_static":
                data = self._merge_static(data)
                if data is None:
                    return False
            self._revision += 1
            self._latest[topic] = (self._revision, stamp, data)
            return True

    def _merge_static(self, data: dict) -> dict | None:
        """Keep every static frame pair, so both publishers survive."""

        transforms = data.get("transforms")
        if not isinstance(transforms, list):
            return None
        for transform in transforms:
            if not isinstance(transform, dict):
                continue
            header = transform.get("header")
            parent = header.get("frame_id") if isinstance(header, dict) else None
            child = transform.get("child_frame_id")
            if not parent or not child:
                continue
            key = (parent, child)
            if key not in self._static and len(self._static) >= MAX_TF_STATIC_TRANSFORMS:
                continue
            self._static[key] = transform
        if not self._static:
            return None
        return {"transforms": [self._static[key] for key in sorted(self._static)]}

    def get(self, topic: str, *, max_age=None) -> Any:
        """Current sample of ``topic`` if it is still fresh, else ``None``."""

        with self._lock:
            entry = self._latest.get(topic)
            if (entry is None or not self._fresh(topic, entry[1], self._clock())
                    or (max_age is not None and not 0 <= self._clock() - entry[1] <= max_age)):
                return None
            return self._sample(topic, entry, self._clock())

    def _sample(self, topic, entry, now):
        if topic == "/tf" and self._dynamic:
            return {"transforms": [edge for stamp, edge in self._dynamic.values()
                                   if self._fresh(topic, stamp, now)]}
        return entry[2]

    def map_sample(self, max_age: float | None = None) -> tuple[str, int, dict | None]:
        """Return the exact map identity and sample under one lock."""

        with self._lock:
            entry = self._latest.get("/map")
            if entry is None or (max_age is not None and not 0 <= self._clock() - entry[1] <= max_age):
                return self._epoch, 0, None
            return self._epoch, entry[0], entry[2]

    def collect(
        self, after: int = 0, epoch: str | None = None, now: float | None = None
    ) -> Snapshot:
        """Topics newer than revision ``after``; an unknown epoch means "all"."""

        stamp = self._clock() if now is None else now
        with self._lock:
            if epoch is not None and epoch != self._epoch:
                after = 0  # the client's revision baseline is meaningless
            messages = []
            for topic in TOPICS:
                entry = self._latest.get(topic)
                if entry is None or entry[0] <= after:
                    continue
                if not self._fresh(topic, entry[1], stamp):
                    continue
                messages.append({"topic": topic, "msg": self._sample(topic, entry, stamp)})
            map_entry = self._latest.get("/map")
            return Snapshot(self._epoch, self._revision, messages, map_entry[0] if map_entry else 0)

    @staticmethod
    def _fresh(topic: str, received: float, now: float) -> bool:
        freshness = FRESHNESS[topic]
        if freshness is None:
            return True
        return 0.0 <= now - received <= freshness  # a backwards clock resurrects nothing
