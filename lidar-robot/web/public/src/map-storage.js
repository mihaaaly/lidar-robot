/* ------------------------------------------------------------------
   LiDAR Autonomous Robot · selected-map storage

   Single reader/writer for the `lidar.map` key shared by the map
   selection screen (index.html) and the sensor workspace.

   DOM-free on purpose: it can be unit tested by loading this file into a
   bare `vm` context with a fake storage object. Every failure mode
   (blocked storage, corrupt JSON, unknown map) resolves to `null` /
   `false` instead of throwing, so the screens keep working.
   ------------------------------------------------------------------ */
/* global window */
(function (window) {
    "use strict";

    var KEY = "lidar.map";
    /* Written into every record this version saves. An older deployment
       stored the first catalog map automatically, so a record without this
       marker is not an operator choice and must never reach the robot. */
    var VERSION = 2;
    /* Server catalog ids are "catalog-" + sha256(map name), built by the
       Node service (server/lib/maps.js). Demo ids ("MAP-001") never match,
       so a sample map can never travel as a robot map id. */
    var CATALOG_ID = /^catalog-[0-9a-f]{64}$/;

    function read(storage) {
        var raw;
        var data;

        try {
            raw = storage.getItem(KEY);
        } catch (error) {
            return null;
        }

        if (!raw) {
            return null;
        }

        try {
            data = JSON.parse(raw);
        } catch (error) {
            return null;
        }

        if (!data || typeof data !== "object" || typeof data.id !== "string" || !data.id) {
            return null;
        }

        return data;
    }

    function resolve(storage, maps) {
        var data = read(storage);
        var list = maps || [];
        var i;

        if (!data) {
            return null;
        }

        for (i = 0; i < list.length; i += 1) {
            if (list[i] && list[i].id === data.id) {
                return list[i];
            }
        }

        return null;
    }

    function save(storage, map) {
        try {
            storage.setItem(KEY, JSON.stringify({
                id: map.id,
                name: map.name,
                at: Date.now(),
                v: VERSION
            }));
        } catch (error) {
            return false;
        }

        return true;
    }

    /* Only a record tagged by this version counts as a choice. */
    function isChoice(record) {
        return Boolean(record) && typeof record === "object" && record.v === VERSION;
    }

    /* The stored record when it is an explicit choice, else null. A legacy
       (markerless) record reads as "nothing was chosen". */
    function chosen(storage) {
        var record = read(storage);

        return isChoice(record) ? record : null;
    }

    /* Like resolve, but only a record written by this version can match. */
    function resolveChosen(storage, maps) {
        var data = chosen(storage);
        var list = maps || [];
        var i;

        if (!data) {
            return null;
        }

        for (i = 0; i < list.length; i += 1) {
            if (list[i] && list[i].id === data.id) {
                return list[i];
            }
        }

        return null;
    }

    /* Forget the choice: the workspace then plans on live SLAM. */
    function clear(storage) {
        try {
            storage.removeItem(KEY);
        } catch (error) {
            return false;
        }

        return true;
    }

    /* Shape check only; whether the id still exists is the catalog's job. */
    function isCatalogId(value) {
        return typeof value === "string" && CATALOG_ID.test(value);
    }

    window.MapStorage = {
        KEY: KEY,
        VERSION: VERSION,
        read: read,
        resolve: resolve,
        resolveChosen: resolveChosen,
        isChoice: isChoice,
        chosen: chosen,
        save: save,
        clear: clear,
        isCatalogId: isCatalogId
    };
})(window);
