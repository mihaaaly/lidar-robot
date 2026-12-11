/* global window */
(function () {
    "use strict";

    var identity = Object.freeze({ x: 0, y: 0, yaw: 0 });

    function name(value) {
        return typeof value === "string" ? value.replace(/^\/+/, "") : "";
    }

    function pose(position, rotation) {
        if (!position || !rotation || !Number.isFinite(position.x) || !Number.isFinite(position.y)) {
            return null;
        }
        var length = Math.hypot(rotation.x, rotation.y, rotation.z, rotation.w);
        if (!Number.isFinite(length) || length < 0.0001) {
            return null;
        }
        var x = rotation.x / length;
        var y = rotation.y / length;
        var z = rotation.z / length;
        var w = rotation.w / length;
        return { x: position.x, y: position.y, yaw: Math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z)) };
    }

    // Compose A<-B and B<-C to obtain A<-C in the ROS ground plane.
    function compose(a, b) {
        var c = Math.cos(a.yaw);
        var s = Math.sin(a.yaw);
        return { x: a.x + c * b.x - s * b.y, y: a.y + s * b.x + c * b.y, yaw: a.yaw + b.yaw };
    }

    function inverse(p) {
        var c = Math.cos(p.yaw);
        var s = Math.sin(p.yaw);
        return { x: -c * p.x - s * p.y, y: s * p.x - c * p.y, yaw: -p.yaw };
    }

    function create(maxAgeMs) {
        var edges = new Map();

        function ingest(message, at, isStatic) {
            if (!message || !Array.isArray(message.transforms)) {
                return;
            }
            for (var item of message.transforms) {
                if (!item || !item.header || !item.transform) {
                    continue;
                }
                var parent = name(item.header.frame_id);
                var child = name(item.child_frame_id);
                var value = pose(item.transform.translation, item.transform.rotation);
                if (!value || !parent || !child || parent === child || (edges.size >= 256 && !edges.has(child))) {
                    continue;
                }
                edges.set(child, { parent: parent, value: value, at: at, isStatic: isStatic });
            }
        }

        function lookup(target, source, at) {
            target = name(target);
            source = name(source);
            if (!target || !source) {
                return null;
            }
            var queue = [{ frame: source, value: identity }];
            var seen = new Set([source]);
            function visit(frame, value) {
                if (!seen.has(frame)) {
                    seen.add(frame);
                    queue.push({ frame: frame, value: value });
                }
            }
            for (var entry of queue) {
                if (entry.frame === target) {
                    return entry.value;
                }
                for (var [child, edge] of edges) {
                    if (!edge.isStatic && at - edge.at > maxAgeMs) {
                        continue;
                    }
                    if (child === entry.frame) {
                        visit(edge.parent, compose(edge.value, entry.value));
                    } else if (edge.parent === entry.frame) {
                        visit(child, compose(inverse(edge.value), entry.value));
                    }
                }
            }
            return null;
        }

        return { ingest: ingest, lookup: lookup, clear: function () { edges.clear(); } };
    }

    window.WorkspaceFrames = { create: create, compose: compose, name: name, pose: pose };
})();
