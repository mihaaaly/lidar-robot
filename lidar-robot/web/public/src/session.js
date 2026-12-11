/* ------------------------------------------------------------------
   LiDAR Autonomous Robot · session helpers

   Two modes:

   1. Server mode (`server/`, the Node auth service): the real gate is the
      server-side session in the HttpOnly `lidar_session` cookie. This module
      keeps only a UX hint in localStorage/sessionStorage. The Node service
      marks the HTML it serves so cookies shared across ports cannot make
      a static demo mistake itself for the backend.
   2. Static demo (python http.server / plain static hosting): there is no
      backend, so the client-side gate below is the only gate and is NOT a
      security control. Anyone can read/forge localStorage, skip the guard or
      disable JavaScript.

   Storage schema:
     lidar.session  -> { v: 1, email, name, createdAt, expiresAt, remember }
     lidar.demoMode -> "1" | "0"
   ------------------------------------------------------------------ */
/* global window */
(function (window) {
    "use strict";

    var SESSION_KEY = "lidar.session";
    var DEMO_KEY = "lidar.demoMode";
    var HINT_COOKIE = "lidar_auth";
    var DAY_MS = 24 * 60 * 60 * 1000;
    var REMEMBER_MS = 7 * DAY_MS;
    var SESSION_MS = 1 * DAY_MS;

    function store(kind) {
        try {
            return window[kind];
        } catch (error) {
            return null;
        }
    }

    function readStore(kind) {
        var storage = store(kind);
        var raw;
        var session;

        if (!storage) {
            return null;
        }

        try {
            raw = storage.getItem(SESSION_KEY);
        } catch (error) {
            return null;
        }

        if (!raw) {
            return null;
        }

        try {
            session = JSON.parse(raw);
        } catch (error) {
            removeKey(storage);
            return null;
        }

        if (!session || typeof session.email !== "string") {
            removeKey(storage);
            return null;
        }

        if (session.expiresAt && session.expiresAt <= Date.now()) {
            removeKey(storage);
            return null;
        }

        return session;
    }

    function removeKey(storage) {
        try {
            storage.removeItem(SESSION_KEY);
        } catch (error) {
            /* storage unavailable — nothing else to do */
        }
    }

    function getSession() {
        var local = readStore("localStorage");
        var temporary = readStore("sessionStorage");

        if (local && temporary) {
            return (temporary.expiresAt || 0) > (local.expiresAt || 0) ? temporary : local;
        }

        return local || temporary || null;
    }

    function setSession(data, remember) {
        var targetKind = remember ? "localStorage" : "sessionStorage";
        var otherKind = remember ? "sessionStorage" : "localStorage";
        var target = store(targetKind);
        var other = store(otherKind);
        var now = Date.now();
        var session;

        if (!target) {
            return false;
        }

        session = {
            v: 1,
            email: String(data.email || ""),
            name: String(data.name || ""),
            createdAt: now,
            expiresAt: now + (remember ? REMEMBER_MS : SESSION_MS),
            remember: !!remember
        };

        try {
            target.setItem(SESSION_KEY, JSON.stringify(session));
        } catch (error) {
            return false;
        }

        if (other) {
            removeKey(other);
        }

        return true;
    }

    function clearSession() {
        var local = store("localStorage");
        var temporary = store("sessionStorage");

        if (local) {
            removeKey(local);
        }

        if (temporary) {
            removeKey(temporary);
        }
    }

    function isAuthenticated() {
        return !!getSession();
    }

    function cookieValue(name) {
        var pairs;
        var i;
        var index;

        try {
            pairs = String(window.document.cookie || "").split(";");
        } catch (error) {
            return null;
        }

        for (i = 0; i < pairs.length; i += 1) {
            index = pairs[i].indexOf("=");

            if (index < 0) {
                continue;
            }

            if (pairs[i].slice(0, index).trim() === name) {
                try {
                    return decodeURIComponent(pairs[i].slice(index + 1).trim());
                } catch (error) {
                    return pairs[i].slice(index + 1).trim();
                }
            }
        }

        return null;
    }

    function hasBackend() {
        var marker = window.document.querySelector('meta[name="lidar-served-by"]');
        return !!marker && marker.content === "server";
    }

    /* Readable companion of the HttpOnly session cookie. The server clears it
       together with the session; it is used only to avoid redirect loops. */
    function hasServerHint() {
        return cookieValue(HINT_COOKIE) === "1";
    }

    function clearServerHint() {
        try {
            window.document.cookie = HINT_COOKIE + "=; Max-Age=0; Path=/; SameSite=Lax";
        } catch (error) {
            /* cookies unavailable — nothing to do */
        }
    }

    async function api(path, body, options) {
        var settings = options || {};
        var controller = new AbortController();
        var timer = window.setTimeout(function () { controller.abort(); }, settings.timeout || 10000);

        try {
            var response = await window.fetch(path, {
                method: settings.method || "POST",
                credentials: "same-origin",
                cache: "no-store",
                redirect: "error",
                keepalive: Boolean(settings.keepalive),
                signal: controller.signal,
                headers: body === undefined ? { Accept: "application/json" } :
                    { Accept: "application/json", "Content-Type": "application/json" },
                body: body === undefined ? undefined : JSON.stringify(body)
            });
            var data = await response.json().catch(function () { return null; });

            return {
                ok: response.ok,
                status: response.status,
                data: data,
                retryAfter: response.headers.get("Retry-After")
            };
        } finally {
            window.clearTimeout(timer);
        }
    }

    function logout() {
        if (!hasBackend()) {
            return Promise.resolve(true);
        }

        return api("/api/auth/logout", {}, { keepalive: true, timeout: 5000 }).then(function (result) {
            /* An already expired server session can safely be treated as signed out. */
            var signedOut = (result.ok && result.data && result.data.ok === true) || result.status === 401;
            if (signedOut) { clearServerHint(); }
            return Boolean(signedOut);
        }, function () {
            return false;
        });
    }

    function requireAuth() {
        if (!hasBackend() && !isAuthenticated()) {
            window.location.replace("auth.html#/auth");
            return false;
        }

        return true;
    }

    function getDemoMode() {
        if (!hasBackend()) { return true; }
        var storage = store("localStorage");
        var raw;

        if (!storage) {
            return true;
        }

        try {
            raw = storage.getItem(DEMO_KEY);
        } catch (error) {
            return true;
        }

        return raw !== "0";
    }

    function setDemoMode(value) {
        var storage = store("localStorage");

        if (!storage) {
            return false;
        }

        try {
            storage.setItem(DEMO_KEY, value ? "1" : "0");
        } catch (error) {
            return false;
        }

        return true;
    }

    window.Session = {
        key: SESSION_KEY,
        demoKey: DEMO_KEY,
        hintCookie: HINT_COOKIE,
        getSession: getSession,
        setSession: setSession,
        clearSession: clearSession,
        isAuthenticated: isAuthenticated,
        hasBackend: hasBackend,
        hasServerHint: hasServerHint,
        clearServerHint: clearServerHint,
        api: api,
        logout: logout,
        requireAuth: requireAuth,
        getDemoMode: getDemoMode,
        setDemoMode: setDemoMode
    };
})(window);
