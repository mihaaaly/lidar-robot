/* ------------------------------------------------------------------
   LiDAR Autonomous Robot · workspace live map renderer

   Standalone canvas renderer for the sensor workspace; the caller owns ROS
   and TF. draw({ map, scan, pose, laser, path, goal, zoom, rotation }) takes
   a raw OccupancyGrid or null, a raw LaserScan or null, the robot pose in the
   map frame {x, y, yaw} or null, the scan-frame pose in the map frame or
   null, a [{x, y}] path, a {x, y} goal, the fit multiplier (1 = fit) and the
   rotation in radians. No laser transform is invented: without an explicit
   `laser` pose the scan is hidden, never drawn at the robot pose.

     create(canvas) -> { draw(frame), pick(clientX, clientY), isFree(x, y) }
     isFree(map, x, y) -> true | false | null   (raw map, tri-state; helpers:
     quaternionYaw, readMapInfo, cellValue, isNavigableValue, mapPointToCell,
     cellCenter, gridExtent, scanPointsInMap, signature, routeFree, createView,
     mapToScreen, screenToMap). true = mapped and free, false = mapped but not
     navigable (occupied or unknown), null = undecidable. `pick` uses it, so
     clicks and programmatic goal checks always agree.
   ------------------------------------------------------------------ */
(function (window) {
    "use strict";

    var MAX_CELLS = 4e6;      // larger occupancy payloads are rejected outright
    var MAX_SCAN = 20000;     // scan returns per frame; bigger scans are strided
    var MAX_DPR = 2;          // canvas backing-store cap on hi-dpi screens
    var FALLBACK_SCALE = 40;  // px per metre when no map is known
    var PADDING = 0.94;       // margin around the fitted grid
    var OCCUPIED = 65;        // OccupancyGrid: >=65 occupied, <0 unknown

    var COLORS = {
        free: [30, 43, 52], occupied: [198, 222, 234],
        scan: "rgba(91, 217, 237, 0.85)", path: "rgba(228, 185, 109, 0.9)",
        goal: "#e4b96d", robot: "#edf2f5", heading: "#5bd9ed"
    };
    function num(value, fallback) {
        return typeof value === "number" && Number.isFinite(value) ? value : fallback;
    }
    function toPoint(value) {
        return value && Number.isFinite(num(value.x, NaN)) && Number.isFinite(num(value.y, NaN))
            ? { x: value.x, y: value.y } : null;
    }
    function toPose(value) {
        var point = toPoint(value);
        return point ? { x: point.x, y: point.y, yaw: num(value.yaw, 0) } : null;
    }
    /* Affine helpers, same layout as canvas setTransform. */
    function multiply(m, n) {
        return {
            a: m.a * n.a + m.c * n.b, b: m.b * n.a + m.d * n.b,
            c: m.a * n.c + m.c * n.d, d: m.b * n.c + m.d * n.d,
            e: m.a * n.e + m.c * n.f + m.e, f: m.b * n.e + m.d * n.f + m.f
        };
    }

    /* ---- ROS messages ---------------------------------------------- */
    /* Yaw of a geometry_msgs quaternion (scaled input tolerated); 0 if junk. */
    function quaternionYaw(quaternion) {
        var x = num(quaternion && quaternion.x, 0), y = num(quaternion && quaternion.y, 0),
            z = num(quaternion && quaternion.z, 0), w = num(quaternion && quaternion.w, 0);
        var norm = Math.sqrt(x * x + y * y + z * z + w * w);
        if (!(norm > 1e-9)) { return 0; }
        x /= norm; y /= norm; z /= norm; w /= norm;
        return Math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z));
    }

    /* Normalised OccupancyGrid metadata, or null when it cannot be drawn. */
    function readMapInfo(map) {
        var info = map && map.info, data = map && map.data;
        if (!info || typeof info !== "object" || !data || typeof data.length !== "number") { return null; }
        var resolution = num(info.resolution, 0);
        var width = Math.floor(num(info.width, 0)), height = Math.floor(num(info.height, 0));
        /* Hard cap: reject absurd grids before any allocation (1 px per cell). */
        if (!(resolution > 0) || !(width > 0) || !(height > 0) ||
                width * height > MAX_CELLS || data.length < width * height) {
            return null;
        }
        var origin = (info.origin && info.origin.position) || {};
        return {
            resolution: resolution, width: width, height: height,
            originX: num(origin.x, 0), originY: num(origin.y, 0),
            originYaw: quaternionYaw(info.origin && info.origin.orientation), data: data
        };
    }

    /* Occupancy value of a cell: -1 unknown, 0..64 free, >=65 occupied. */
    function cellValue(info, u, v) {
        if (!info || u % 1 !== 0 || v % 1 !== 0 || !(u >= 0) || !(v >= 0) ||
                u >= info.width || v >= info.height) {
            return null;
        }
        return num(info.data[v * info.width + u], null);
    }
    function isNavigableValue(value) {
        return num(value, -1) >= 0 && num(value, -1) < OCCUPIED;
    }
    /* Tri-state navigability of a map-frame point; see the header. */
    function isFree(map, x, y) {
        var info = readMapInfo(map);
        var cell = info && mapPointToCell(info, num(x, NaN), num(y, NaN));
        return cell ? isNavigableValue(cellValue(info, cell.u, cell.v)) : null;
    }

    /* Identity of a grid: geometry plus the occupancy payload. A live SLAM
       publisher republishes the same grid at ~1 Hz with a new header.stamp
       only, so an identical grid must hash the same and never count as a
       replaced map. Returns null for a grid that cannot be drawn. */
    function signature(map) {
        var info = readMapInfo(map);
        if (!info) { return null; }
        var data = map.data, size = info.width * info.height, hash = 0x811c9dc5, i, value;
        for (i = 0; i < size; i += 1) {
            value = num(data[i], -1);
            hash ^= (value | 0) & 0xff;
            hash = Math.imul(hash, 0x01000193);
        }
        return [info.resolution, info.width, info.height, info.originX, info.originY,
            info.originYaw, (hash >>> 0).toString(16)].join("|");
    }

    /* True when every cell under the map-frame polyline `points` is mapped
       and free on `map`. Segments are sampled at half a cell, so a route
       cannot step over an occupied cell, and one unknown cell is enough to
       answer false: a changed grid only keeps a route when it is provably
       still clear. */
    function routeFree(map, points) {
        var info = readMapInfo(map);
        if (!info || !Array.isArray(points) || points.length === 0) { return false; }
        var from = toPoint(points[0]), to, steps, k, x, y, i;
        if (!from || isFree(map, from.x, from.y) !== true) { return false; }
        for (i = 1; i < points.length; i += 1) {
            to = toPoint(points[i]);
            if (!to) { return false; }
            steps = Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / (info.resolution / 2));
            for (k = 1; k <= steps; k += 1) {
                x = from.x + (to.x - from.x) * (k / steps);
                y = from.y + (to.y - from.y) * (k / steps);
                if (isFree(map, x, y) !== true) { return false; }
            }
            from = to;
        }
        return true;
    }

    /* Map point -> grid cell: undo the origin yaw; raster row 0 = lowest y. */
    function mapPointToCell(info, x, y) {
        if (!info || !Number.isFinite(num(x, NaN)) || !Number.isFinite(num(y, NaN))) { return null; }
        var dx = x - info.originX, dy = y - info.originY;
        var cos = Math.cos(info.originYaw), sin = Math.sin(info.originYaw);
        var u = Math.floor((dx * cos + dy * sin) / info.resolution);
        var v = Math.floor((-dx * sin + dy * cos) / info.resolution);
        return !(u >= 0) || !(v >= 0) || u >= info.width || v >= info.height ? null : { u: u, v: v };
    }

    /* Centre (never the corner) of a cell, in map coordinates. */
    function cellCenter(info, u, v) {
        if (!info || !(u >= 0) || !(v >= 0) || u >= info.width || v >= info.height) { return null; }
        var lx = (u + 0.5) * info.resolution, ly = (v + 0.5) * info.resolution;
        var cos = Math.cos(info.originYaw), sin = Math.sin(info.originYaw);
        return { x: info.originX + lx * cos - ly * sin, y: info.originY + lx * sin + ly * cos };
    }

    /* Axis-aligned map bounds of the (possibly rotated) grid. */
    function gridExtent(info) {
        var w = info.width * info.resolution, h = info.height * info.resolution;
        var cos = Math.cos(info.originYaw), sin = Math.sin(info.originYaw);
        var halfX = (w * Math.abs(cos) + h * Math.abs(sin)) / 2;
        var halfY = (w * Math.abs(sin) + h * Math.abs(cos)) / 2;
        var centerX = info.originX + (w / 2) * cos - (h / 2) * sin;
        var centerY = info.originY + (w / 2) * sin + (h / 2) * cos;
        return {
            minX: centerX - halfX, maxX: centerX + halfX,
            minY: centerY - halfY, maxY: centerY + halfY,
            width: 2 * halfX, height: 2 * halfY, centerX: centerX, centerY: centerY
        };
    }

    /* LaserScan -> map-frame points, using the scan origin pose in the map. */
    function scanPointsInMap(scan, origin) {
        if (!scan || !scan.ranges || !(num(scan.ranges.length, 0) > 0)) { return []; }
        var ranges = scan.ranges;
        var angleMin = num(scan.angle_min, 0), increment = num(scan.angle_increment, 0);
        var rangeMin = num(scan.range_min, 0), rangeMax = num(scan.range_max, Infinity);
        if (!Number.isFinite(angleMin) || !Number.isFinite(increment)) { return []; }
        if (!(rangeMax > rangeMin)) {   /* malformed bounds must not drop every return */
            rangeMin = 0;
            rangeMax = Infinity;
        }
        var pose = toPose(origin) || { x: 0, y: 0, yaw: 0 };
        var cos = Math.cos(pose.yaw), sin = Math.sin(pose.yaw), points = [];
        var step = ranges.length > MAX_SCAN ? Math.ceil(ranges.length / MAX_SCAN) : 1;
        for (var i = 0; i < ranges.length; i += step) {
            var range = num(ranges[i], 0);
            if (!(range > 0) || range < rangeMin || range > rangeMax) { continue; }
            var angle = angleMin + increment * i;
            var lx = range * Math.cos(angle), ly = range * Math.sin(angle);
            points.push({ x: pose.x + lx * cos - ly * sin, y: pose.y + lx * sin + ly * cos });
        }
        return points;
    }

    /* ---- projection ------------------------------------------------ */
    /* Map frame -> CSS px. The grid is fitted and centred, then zoom and
       rotation (radians, counter-clockwise on screen) are applied and ROS
       y-up is flipped to canvas y-down. `focus` only matters without a map. */
    function createView(info, viewport, zoom, rotation, focus) {
        var width = num(viewport && viewport.width, 0), height = num(viewport && viewport.height, 0);
        var factor = num(zoom, 1), angle = num(rotation, 0), extent, point;
        var centerX = 0, centerY = 0, scale;
        if (!(width > 0) || !(height > 0)) { return null; }
        factor = factor > 0 ? factor : 1;
        scale = FALLBACK_SCALE * factor;
        if (info) {
            extent = gridExtent(info);
            scale = Math.min(width / Math.max(extent.width, info.resolution),
                height / Math.max(extent.height, info.resolution)) * PADDING * factor;
            centerX = extent.centerX;
            centerY = extent.centerY;
        } else if ((point = toPoint(focus))) {
            centerX = point.x;
            centerY = point.y;
        }
        if (!(scale > 0) || !Number.isFinite(scale)) { scale = FALLBACK_SCALE; }
        return { width: width, height: height, scale: scale, rotation: angle,
            centerX: centerX, centerY: centerY };
    }
    /* Round trip through the map frame; both reject an unusable view/point. */
    function mapToScreen(view, point) {
        var source = toPoint(point), dx, dy, cos, sin;
        if (!view || !(view.scale > 0) || !source) { return null; }
        dx = (source.x - view.centerX) * view.scale; dy = (source.y - view.centerY) * view.scale;
        cos = Math.cos(view.rotation); sin = Math.sin(view.rotation);
        return { x: view.width / 2 + dx * cos - dy * sin, y: view.height / 2 - dx * sin - dy * cos };
    }
    function screenToMap(view, x, y) {
        var u, v, cos, sin;
        if (!view || !(view.scale > 0) || !Number.isFinite(num(x, NaN)) || !Number.isFinite(num(y, NaN))) {
            return null;
        }
        u = (x - view.width / 2) / view.scale; v = (view.height / 2 - y) / view.scale;
        cos = Math.cos(view.rotation); sin = Math.sin(view.rotation);
        return { x: view.centerX + u * cos + v * sin, y: view.centerY - u * sin + v * cos };
    }
    /* canvas setTransform for the occupancy bitmap (map units -> CSS px). */
    function viewMatrix(view) {
        var cos = Math.cos(view.rotation), sin = Math.sin(view.rotation), k = view.scale;
        return {
            a: k * cos, b: -k * sin, c: -k * sin, d: -k * cos,
            e: view.width / 2 - k * (cos * view.centerX - sin * view.centerY),
            f: view.height / 2 + k * (sin * view.centerX + cos * view.centerY)
        };
    }

    /* ---- occupancy bitmap: 1 px per cell, cached per map object ------ */
    var bitmaps = new WeakMap();
    function buildBitmap(info) {
        var doc = window.document;
        if (!doc || typeof doc.createElement !== "function") {
            return null;    /* no DOM (unit tests): the overlays still draw */
        }
        var canvas = doc.createElement("canvas"), image, pixels, value, row, base, u, v, t, index;
        var low = COLORS.free, high = COLORS.occupied;
        canvas.width = info.width; canvas.height = info.height;
        var ctx = canvas.getContext("2d");
        if (!ctx || typeof ctx.createImageData !== "function") { return null; }
        image = ctx.createImageData(info.width, info.height); pixels = image.data;
        for (v = 0; v < info.height; v += 1) {
            row = v * info.width;
            base = (info.height - 1 - v) * info.width * 4;   /* row 0 = lowest y */
            for (u = 0; u < info.width; u += 1) {
                value = num(info.data[row + u], -1);
                if (value < 0) { continue; }   /* unknown stays transparent */
                t = Math.min(100, value) / 100; index = base + u * 4;
                pixels[index] = low[0] + (high[0] - low[0]) * t;
                pixels[index + 1] = low[1] + (high[1] - low[1]) * t;
                pixels[index + 2] = low[2] + (high[2] - low[2]) * t;
                pixels[index + 3] = 255;
            }
        }
        ctx.putImageData(image, 0, 0);
        /* Bitmap coordinate -> map frame: y flip, then the grid origin yaw;
           a pixel centre sits at +0.5 on both axes. */
        var step = info.resolution, cos = Math.cos(info.originYaw), sin = Math.sin(info.originYaw);
        var top = info.height * step;
        return {
            canvas: canvas,
            matrix: {
                a: step * cos, b: step * sin, c: step * sin, d: -step * cos,
                e: info.originX - sin * top, f: info.originY + cos * top
            }
        };
    }
    /* One bitmap per map payload; an updated grid replaces it. */
    function bitmapFor(map, info) {
        var key = [info.width, info.height, info.resolution, info.originX,
            info.originY, info.originYaw].join("|");
        var cached = bitmaps.get(map);
        if (cached && cached.key === key && cached.data === info.data) { return cached.bitmap; }
        var bitmap = buildBitmap(info);
        bitmaps.set(map, { key: key, data: info.data, bitmap: bitmap });
        return bitmap;
    }

    /* ---- canvas plumbing ------------------------------------------- */
    function viewportOf(canvas) {
        var rect = canvas && typeof canvas.getBoundingClientRect === "function"
            ? canvas.getBoundingClientRect() : null;
        var width = rect ? num(rect.width, 0) : 0, height = rect ? num(rect.height, 0) : 0;
        return !(width > 0) || !(height > 0) ? null : {
            width: Math.round(width), height: Math.round(height),
            left: num(rect.left, 0), top: num(rect.top, 0)
        };
    }

    /* ---- overlays (CSS px; draw() already set the ratio transform) -- */
    function drawGrid(ctx, view, map, info, ratio) {
        var bitmap = map && info ? bitmapFor(map, info) : null;
        var matrix;
        if (!bitmap) { return; }
        matrix = multiply({ a: ratio, b: 0, c: 0, d: ratio, e: 0, f: 0 },
            multiply(viewMatrix(view), bitmap.matrix));
        ctx.save();
        ctx.imageSmoothingEnabled = view.scale * info.resolution < 1;
        ctx.setTransform(matrix.a, matrix.b, matrix.c, matrix.d, matrix.e, matrix.f);
        ctx.drawImage(bitmap.canvas, 0, 0);
        ctx.restore();
    }
    function drawPath(ctx, view, path) {
        var started = false, screen;
        if (!Array.isArray(path) || path.length < 2) { return; }
        ctx.beginPath();
        ctx.strokeStyle = COLORS.path; ctx.lineWidth = 2; ctx.lineJoin = "round";
        ctx.setLineDash([7, 5]);
        for (var i = 0; i < path.length && i < 10000; i += 1) {
            screen = mapToScreen(view, path[i]);
            if (!screen) { continue; }
            if (started) { ctx.lineTo(screen.x, screen.y); }
            else { ctx.moveTo(screen.x, screen.y); started = true; }
        }
        if (started) { ctx.stroke(); }
        ctx.setLineDash([]);
    }
    function drawScan(ctx, view, points, viewport) {
        ctx.fillStyle = COLORS.scan;
        for (var i = 0; i < points.length; i += 1) {
            var screen = mapToScreen(view, points[i]);
            if (!screen) { continue; }
            if (screen.x > -2 && screen.y > -2 &&
                    screen.x < viewport.width + 2 && screen.y < viewport.height + 2) {
                ctx.fillRect(screen.x - 0.9, screen.y - 0.9, 1.8, 1.8);   /* 1.8 px dot */
            }
        }
    }
    function drawGoal(ctx, view, goal) {
        var screen = mapToScreen(view, goal);
        if (!screen) { return; }
        ctx.strokeStyle = ctx.fillStyle = COLORS.goal; ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.arc(screen.x, screen.y, 9, 0, Math.PI * 2); ctx.stroke();
        ctx.beginPath(); ctx.arc(screen.x, screen.y, 1.6, 0, Math.PI * 2); ctx.fill();
    }
    function drawRobot(ctx, view, pose) {
        var origin = pose ? mapToScreen(view, pose) : null, ahead, dx, dy, length;
        if (!origin) { return; }
        ahead = mapToScreen(view, { x: pose.x + Math.cos(pose.yaw), y: pose.y + Math.sin(pose.yaw) });
        dx = ahead ? ahead.x - origin.x : 0; dy = ahead ? ahead.y - origin.y : 0;
        length = Math.sqrt(dx * dx + dy * dy);
        if (!(length > 1e-6)) { return; }
        ctx.beginPath(); ctx.arc(origin.x, origin.y, 8, 0, Math.PI * 2);
        ctx.fillStyle = "rgba(237, 242, 245, 0.14)"; ctx.fill();
        ctx.strokeStyle = COLORS.robot; ctx.lineWidth = 1.6; ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(origin.x, origin.y);
        ctx.lineTo(origin.x + (dx / length) * 22, origin.y + (dy / length) * 22);
        ctx.strokeStyle = COLORS.heading; ctx.lineWidth = 2.4; ctx.lineCap = "round";
        ctx.stroke();
    }

    /* ---- frame ------------------------------------------------------ */
    function draw(ctx, canvas, state, frame) {
        var input = frame && typeof frame === "object" ? frame : {};
        var map = input.map && typeof input.map === "object" ? input.map : null;
        var info = readMapInfo(map), pose = toPose(input.pose), laser = toPose(input.laser);
        var zoom = num(input.zoom, 1), viewport = viewportOf(canvas), ratio, view, width, height;
        state.last = { map: map, zoom: zoom > 0 ? zoom : 1, rotation: num(input.rotation, 0), pose: pose };
        state.scan = null;
        if (!viewport) { return; }
        ratio = Math.min(num(window.devicePixelRatio, 1) || 1, MAX_DPR);
        width = Math.max(1, Math.round(viewport.width * ratio));
        height = Math.max(1, Math.round(viewport.height * ratio));
        if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
        view = createView(info, viewport, state.last.zoom, state.last.rotation, pose);
        ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
        ctx.clearRect(0, 0, viewport.width, viewport.height);
        if (!view) { return; }
        drawGrid(ctx, view, map, info, ratio);
        drawPath(ctx, view, input.path);
        /* No explicit scan-frame pose: hide the scan rather than pretending the
           robot pose is the laser pose. */
        if (input.scan && laser) {
            state.scan = scanPointsInMap(input.scan, laser);
            drawScan(ctx, view, state.scan, viewport);
        }
        drawGoal(ctx, view, input.goal);
        drawRobot(ctx, view, pose);
    }

    /* Map coordinates of the free cell centre under a pointer, or null. */
    function pick(canvas, state, clientX, clientY) {
        var last = state.last, info = readMapInfo(last && last.map), viewport = viewportOf(canvas);
        var x = num(clientX, NaN), y = num(clientY, NaN), localX, localY, point, cell;
        if (!info || !viewport || !Number.isFinite(x) || !Number.isFinite(y)) { return null; }
        localX = x - viewport.left; localY = y - viewport.top;
        if (!(localX >= 0) || !(localY >= 0) || localX > viewport.width || localY > viewport.height) { return null; }
        /* Recomputed from the live rect, so the hit test survives a resize. */
        point = screenToMap(createView(info, viewport, last.zoom, last.rotation, last.pose),
            localX, localY);
        if (!point || isFree(last.map, point.x, point.y) !== true) { return null; }
        cell = mapPointToCell(info, point.x, point.y);
        return cell ? cellCenter(info, cell.u, cell.v) : null;
    }
    function create(canvas) {
        if (!canvas || typeof canvas.getContext !== "function") { throw new TypeError("create needs a canvas"); }
        var ctx = canvas.getContext("2d");
        if (!ctx) { throw new TypeError("WorkspaceLiveMap.create needs a 2d context"); }
        var state = { last: null, scan: null };
        return {
            draw: function (frame) { draw(ctx, canvas, state, frame); },
            pick: function (x, y) { return pick(canvas, state, x, y); },
            /* Same tri-state as the raw isFree, on the last drawn map. */
            isFree: function (x, y) { return isFree(state.last ? state.last.map : null, x, y); }
        };
    }

    window.WorkspaceLiveMap = {
        create: create, isFree: isFree, quaternionYaw: quaternionYaw,
        readMapInfo: readMapInfo, cellValue: cellValue, isNavigableValue: isNavigableValue,
        mapPointToCell: mapPointToCell, cellCenter: cellCenter, gridExtent: gridExtent,
        scanPointsInMap: scanPointsInMap, signature: signature, routeFree: routeFree,
        createView: createView, mapToScreen: mapToScreen, screenToMap: screenToMap
    };
})(window);
