/* Shared catalog loader for Map Selection and Sensor Workspace. */
/* global window */
(function (window) {
    "use strict";

    function usesServer() {
        // The marker selects the source, not the sensor mode or API health.
        return window.Session.hasBackend();
    }

    function catalogError(code) {
        var error = new Error(code);
        error.code = code;
        return error;
    }

    function adapt(map) {
        var pose = map && map.home_pose;

        if (!map || typeof map.id !== "string" || !map.id ||
                typeof map.map_name !== "string" || !map.map_name.trim() ||
                typeof map.map_file !== "string" || !map.map_file.trim() ||
                (pose !== null && (!pose || ![pose.x, pose.y, pose.theta].every(Number.isFinite)))) {
            throw catalogError("unavailable");
        }

        return {
            id: map.id,
            name: map.map_name,
            file: { name: map.map_file },
            baseCoordinates: pose ? pose.x + " / " + pose.y + " m · θ " + pose.theta + " rad" : null
        };
    }

    async function load() {
        if (!usesServer()) {
            return window.MAP_LIBRARY.maps.slice();
        }

        var result;

        try {
            result = await window.Session.api("/api/maps", undefined, { method: "GET" });
        } catch (error) {
            throw catalogError("unavailable");
        }

        if (result.status === 401) {
            throw catalogError("authentication_required");
        }

        if (!result.ok || !result.data || !Array.isArray(result.data.maps)) {
            throw catalogError("unavailable");
        }

        return result.data.maps.map(adapt);
    }

    window.MapLibrary = { usesServer: usesServer, load: load };
})(window);
