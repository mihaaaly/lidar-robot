/* ------------------------------------------------------------------
   LiDAR Autonomous Robot · workspace map context

   Shows the map selected on the map selection screen in the workspace
   page-context bar. The selection is read through MapStorage — the same
   `lidar.map` key the map screen writes — and resolved against the
   current catalog without substituting another map for a missing one.

   Every element lookup is guarded: missing markup must not throw.
   ------------------------------------------------------------------ */
/* global window, document */
(function (window, document) {
    "use strict";

    var EMPTY_NAME = "Live SLAM (default)";
    var EMPTY_LINK = "Choose map";
    var SELECTED_LINK = "Change map";

    function byId(id) {
        return document.getElementById(id);
    }

    function storage() {
        try {
            return window.localStorage;
        } catch (error) {
            /* Blocked storage (private mode) reads as "no selection". */
            return null;
        }
    }

    function facts(map) {
        var parts = [];

        if (map.dimensions) {
            parts.push(map.dimensions);
        }

        if (map.baseCoordinates) {
            parts.push("base " + map.baseCoordinates);
        }

        return parts.join(" · ");
    }

    function render(state, selected, message, action) {
        var box = byId("workspace-map");
        var name = byId("workspace-map-name");
        var id = byId("workspace-map-id");
        var detail = byId("workspace-map-facts");
        var link = byId("workspace-map-link");
        var retry = byId("workspace-map-retry");

        if (!box || !name || !id || !detail || !link || !retry) {
            return;
        }

        box.setAttribute("data-state", state);
        name.textContent = selected ? selected.name : message;
        id.textContent = selected && !window.MapLibrary.usesServer() ? selected.id : "";
        detail.textContent = selected ? facts(selected) : "";
        retry.hidden = state !== "error";
        link.textContent = action ? action.label : "Browse maps";
        link.href = action ? action.href : "./";
    }

    async function loadCatalog() {
        render("loading", null, "Loading maps…");
        var maps;

        try {
            maps = await window.MapLibrary.load();
        } catch (error) {
            if (error.code === "authentication_required") {
                render("signed-out", null, "Your session has ended", { label: "Sign in", href: "auth.html#/auth" });
            } else {
                render("error", null, "Could not load the map catalog");
            }
            return;
        }

        var selected = window.MapStorage.resolveChosen(storage(), maps);

        /* A stored id the catalog no longer offers, and a record an older
           deployment wrote by itself (no version marker), are stale: drop
           them, so planning falls back to live SLAM instead of naming a map
           the robot cannot load. */
        if (!selected && window.MapLibrary.usesServer() && storage() && window.MapStorage.read(storage())) {
            window.MapStorage.clear(storage());
        }
        render(selected ? "selected" : "empty", selected, EMPTY_NAME, {
            label: selected ? SELECTED_LINK : EMPTY_LINK,
            href: "./"
        });
    }

    var retry = byId("workspace-map-retry");
    if (retry) { retry.addEventListener("click", loadCatalog); }
    /* The workspace live controls clear the selection when the operator
       switches to live SLAM; the bar must follow immediately. */
    window.WorkspaceMap = { refresh: loadCatalog };
    loadCatalog();
})(window, document);
