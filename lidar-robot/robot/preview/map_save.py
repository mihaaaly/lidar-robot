"""Persist a SLAM snapshot for Nav2 and register it in the Node-RED catalog."""

from __future__ import annotations

import hashlib
import os
import shutil
import sqlite3
import tempfile
from contextlib import closing
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .api import Grid

# Jazzy slam_toolbox publishes every 5 s with the stock async mapper config.
MAX_MAP_AGE = 15.0


class DuplicateName(Exception):
    pass


def valid_name(name: object) -> bool:
    return (isinstance(name, str) and 1 <= len(name) <= 80 and name == name.strip() and
            not any(ord(c) < 32 or 127 <= ord(c) <= 159 or 0xD800 <= ord(c) <= 0xDFFF for c in name))


def _image(grid: Grid) -> bytes:
    """Nav2 Jazzy trinary PGM, with ROS bottom-first rows written top-first."""
    pixels = bytearray()
    for index in range(len(grid.data) - grid.width, -1, -grid.width):
        for cell in grid.data[index:index + grid.width]:
            if type(cell) is not int or not -1 <= cell <= 100:
                raise ValueError("invalid map cell")
            pixels.append(0 if cell >= 65 else 254 if 0 <= cell <= 25 else 205)
    return f"P5\n{grid.width} {grid.height}\n255\n".encode("ascii") + pixels


def _write(path: Path, contents: bytes) -> None:
    with path.open("xb") as stream:
        stream.write(contents)
        stream.flush()
        os.fsync(stream.fileno())


def _sync_dir(path: Path) -> None:
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


class MapStore:
    def __init__(self, directory: Path, database: Path) -> None:
        self.directory, self.database = directory, database

    def lookup(self, catalog_id: str) -> Path | None:
        """Resolve only local, catalogued YAMLs; no paths from the HTTP client."""
        with closing(sqlite3.connect(self.database.as_uri() + "?mode=ro", uri=True, timeout=1)) as db:
            for name, file in db.execute("SELECT map_name, map_file FROM maps"):
                if not isinstance(name, str) or not isinstance(file, str):
                    continue
                if "catalog-" + hashlib.sha256(name.encode()).hexdigest() != catalog_id:
                    continue
                path = Path(file).resolve()
                roots = (self.directory.resolve(), (Path.home() / "lidar-maps").resolve())
                if (path.suffix == ".yaml" and path.is_file() and
                        any(path.is_relative_to(root) for root in roots)):
                    return path
        return None

    def save(self, name: str, grid: Grid) -> str:
        pgm = _image(grid)
        # Do not silently create a second catalog if the configured DB is missing.
        uri = self.database.as_uri() + "?mode=rw"
        folder = None
        try:
            with closing(sqlite3.connect(uri, uri=True, timeout=1.5)) as db, db:
                # Serialize even against another process using the same DB. The
                # legacy schema may not have a UNIQUE constraint on map_name.
                db.execute("BEGIN IMMEDIATE")
                if db.execute("SELECT 1 FROM maps WHERE map_name = ? LIMIT 1", (name,)).fetchone():
                    raise DuplicateName
                folder = Path(tempfile.mkdtemp(prefix="map-", dir=self.directory))
                image = folder.name + ".pgm"
                yaml = folder / (folder.name + ".yaml")
                _write(folder / image, pgm)
                _write(yaml, (
                    f"image: {image}\nmode: trinary\nresolution: {grid.resolution!r}\n"
                    f"origin: [{grid.origin_x!r}, {grid.origin_y!r}, 0.0]\n"
                    # Loader thresholds differ from the input cell cutoffs:
                    # 1 - 205/255 is just above 0.196, so gray reloads as unknown.
                    "negate: 0\noccupied_thresh: 0.65\nfree_thresh: 0.196\n"
                ).encode("ascii"))
                _sync_dir(folder)
                _sync_dir(self.directory)
                # Publish the catalog row only after both files are in place.
                db.execute("INSERT INTO maps (map_name, map_file, home_x, home_y, home_theta, is_active) "
                           "VALUES (?, ?, NULL, NULL, NULL, 0)", (name, str(yaml)))
        except (OSError, sqlite3.Error):
            if folder is not None:
                shutil.rmtree(folder, ignore_errors=True)
            raise
        return yaml.name
