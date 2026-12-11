"""The contract end to end: operations, then the loopback HTTP transport."""

from __future__ import annotations

import http.client
import json
import threading
import unittest
from pathlib import Path

from preview import api as api_module
from preview.api import Api, Server, parse_target
from preview.ros import PlanError
from preview.telemetry import Telemetry

from .support import deployment, grid, path


class StubSupervisor:
    def __init__(self, mode="idle", state="idle", accept=True):
        self.mode, self.state, self.accept = mode, state, accept
        self.requests: list[str] = []

    def status(self):
        return self.mode, self.state

    def request(self, mode):
        self.requests.append(mode)
        return self.accept


class StubRos:
    def __init__(self, result=None, error=None):
        self.result, self.error = result, error
        self.calls: list[tuple] = []

    def compute_path(self, x, y, timeout):
        self.calls.append((x, y, timeout))
        if self.error:
            raise PlanError(self.error)
        return self.result


class ApiTestCase(unittest.TestCase):
    def setUp(self):
        self._tmp = __import__("tempfile").TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.config = deployment(Path(self._tmp.name))
        self.telemetry = Telemetry()
        self.supervisor = StubSupervisor()
        self.ros = StubRos(result=path([(0.2, 0.2), (0.6, 0.6)]))
        self.api = Api(self.config, self.telemetry, self.supervisor, self.ros)

    def planning(self):
        self.supervisor.mode, self.supervisor.state = "planning", "ready"
        self.telemetry.update("/map", grid())

    # -- telemetry ---------------------------------------------------------
    def test_envelope(self):
        self.telemetry.update("/odom", {"twist": {"linear": {"x": float("inf")}}})
        status, body = self.api.telemetry()
        self.assertEqual(status, 200)
        self.assertEqual(
            set(body), {"configured", "epoch", "revision", "mode", "state", "messages"}
        )
        self.assertIs(body["configured"], True)
        self.assertEqual((body["mode"], body["state"]), ("idle", "idle"))
        self.assertEqual(body["messages"][0]["topic"], "/odom")
        self.assertIsNone(body["messages"][0]["msg"]["twist"]["linear"]["x"])
        json.loads(api_module.dumps(body))

    def test_after_and_epoch(self):
        self.telemetry.update("/odom", {"x": 1})
        _status, first = self.api.telemetry()
        _status, second = self.api.telemetry(first["revision"], first["epoch"])
        self.assertEqual((second["messages"], second["epoch"]), ([], first["epoch"]))

    # -- mode --------------------------------------------------------------
    def test_mode_queues_and_answers(self):
        self.assertEqual(self.api.mode({"mode": "mapping"}), (200, {"mode": "mapping"}))
        self.assertEqual(self.supervisor.requests, ["mapping"])

    def test_mode_rejections(self):
        self.assertEqual(self.api.mode({"mode": "drive"}), (422, {"error": "invalid_mode"}))
        self.assertEqual(self.api.mode([]), (422, {"error": "invalid_body"}))
        self.supervisor.accept = False
        self.assertEqual(self.api.mode({"mode": "idle"}), (503, {"error": "shutting_down"}))

    # -- plan --------------------------------------------------------------
    def test_plan_needs_ready_planning(self):
        for mode, state in (("idle", "idle"), ("planning", "starting"), ("mapping", "ready")):
            self.supervisor.mode, self.supervisor.state = mode, state
            self.assertEqual(self.api.plan({"x": 0.2, "y": 0.2}), (409, {"error": "not_ready"}))
        self.assertEqual(self.ros.calls, [])

    def test_plan_needs_a_map(self):
        self.supervisor.mode, self.supervisor.state = "planning", "ready"
        self.assertEqual(self.api.plan({"x": 0.2, "y": 0.2}), (409, {"error": "not_ready"}))

    def test_plan_busy(self):
        self.planning()
        self.api._plan_lock.acquire()
        try:
            self.assertEqual(self.api.plan({"x": 0.2, "y": 0.2}), (409, {"error": "busy"}))
        finally:
            self.api._plan_lock.release()

    def test_target_validation(self):
        self.planning()
        for payload in ({}, {"x": 1}, {"x": "1", "y": 2}, {"x": True, "y": 0}, None):
            self.assertEqual(self.api.plan(payload), (422, {"error": "invalid_target"}))
        self.assertEqual(parse_target({"x": 1e9, "y": 0}), None)
        self.assertEqual(
            self.api.plan({"x": 50.0, "y": 1.0}), (422, {"error": "target_out_of_bounds"})
        )

    def test_target_must_be_known_free(self):
        self.planning()
        self.telemetry.update("/map", grid([-1] * 100))
        self.assertEqual(self.api.plan({"x": 0.2, "y": 0.2}), (422, {"error": "target_unknown"}))
        self.telemetry.update("/map", grid([100] * 100))
        self.assertEqual(self.api.plan({"x": 0.2, "y": 0.2}), (422, {"error": "target_occupied"}))

    def test_plan_success(self):
        self.planning()
        status, body = self.api.plan({"x": 0.6, "y": 0.6})
        self.assertEqual(status, 200)
        self.assertEqual(list(body), ["path"])
        self.assertEqual(self.ros.calls[0][:2], (0.6, 0.6))
        self.assertEqual(self.ros.calls[0][2], self.config.plan_timeout)

    def test_plan_failures_are_normalised(self):
        self.planning()
        self.ros.error = "unreachable"
        self.assertEqual(self.api.plan({"x": 0.6, "y": 0.6}), (422, {"error": "unreachable"}))
        self.ros.error = None
        self.ros.result = None
        self.assertEqual(self.api.plan({"x": 0.6, "y": 0.6}), (422, {"error": "unreachable"}))

    def test_path_through_unknown_is_refused(self):
        self.planning()
        cells = [0] * 100
        cells[2 * 10 + 2] = -1
        self.telemetry.update("/map", grid(cells))
        self.ros.result = path([(0.2, 0.2), (1.2, 1.2)])
        self.assertEqual(self.api.plan({"x": 0.2, "y": 0.2}), (422, {"error": "unreachable"}))

    def test_path_limits(self):
        self.planning()
        self.ros.result = path([(0.2, 0.2)] * (api_module.MAX_POSES + 1))
        self.assertEqual(self.api.plan({"x": 0.2, "y": 0.2}), (422, {"error": "path_too_large"}))
        self.ros.result = path([(0.2, 0.2)] * 2500)
        status, _body = self.api.plan({"x": 0.2, "y": 0.2})
        self.assertEqual(status, 422)  # > 256 KiB of JSON

    def test_runtime_change_during_the_call(self):
        self.planning()

        class Vanishing(StubRos):
            def compute_path(self, x, y, timeout):
                supervisor.state = "error"
                return path([(0.2, 0.2)])

        supervisor = self.supervisor
        api = Api(self.config, self.telemetry, supervisor, Vanishing())
        self.assertEqual(api.plan({"x": 0.2, "y": 0.2}), (409, {"error": "not_ready"}))


class HttpTests(unittest.TestCase):
    def setUp(self):
        self.supervisor = StubSupervisor()
        self.api = Api.__new__(Api)  # Stub the HTTP-independent operations.
        self.calls: list[tuple] = []

        def telemetry(after=0, epoch=None):
            self.calls.append(("telemetry", after, epoch))
            return 200, {"configured": True, "messages": []}

        self.api.telemetry = telemetry
        self.api.mode = lambda payload: (200, {"mode": payload.get("mode")})
        self.api.plan = lambda payload: (200, {"path": path([(0.2, 0.2)])})

        def navigation(payload):
            self.calls.append(("navigation", payload))
            return 200, {"state": "canceling"}

        self.api.navigation = navigation
        self.server = Server(self.api, 0)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(
            target=lambda: self.server.serve_forever(poll_interval=0.02), daemon=True
        )
        self.thread.start()
        self.addCleanup(self._stop)

    def _stop(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(5)

    def request(self, method, path_, body=None, headers=None):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            connection.request(method, path_, body=body, headers=headers or {})
            response = connection.getresponse()
            payload = response.read()
            return response, json.loads(payload) if payload else None
        finally:
            connection.close()

    def post(self, path_, document=None, raw=None, headers=None):
        payload = raw if raw is not None else json.dumps(document or {})
        base = {"Content-Type": "application/json"}
        base.update(headers or {})
        return self.request("POST", path_, payload, base)

    def test_binds_loopback_and_serves_telemetry(self):
        self.assertEqual(self.server.server_address[0], "127.0.0.1")  # loopback only
        response, body = self.request("GET", "/telemetry?after=7&epoch=abc")
        self.assertEqual(response.status, 200)
        self.assertEqual(response.getheader("Content-Type"), "application/json; charset=utf-8")
        self.assertEqual(response.getheader("Cache-Control"), "no-store")
        self.assertIsNone(response.getheader("Access-Control-Allow-Origin"))
        self.assertIs(body["configured"], True)
        self.assertEqual(self.calls[-1], ("telemetry", 7, "abc"))

    def test_invalid_query(self):
        for query in ("after=x", "after=-1", "after=10000000000", "epoch=" + "x" * 65):
            response, body = self.request("GET", "/telemetry?" + query)
            self.assertEqual((response.status, body), (400, {"error": "invalid_query"}))

    def test_routing(self):
        self.assertEqual(self.request("GET", "/mode")[0].status, 404)
        self.assertEqual(self.post("/navigate", {})[0].status, 404)
        self.assertEqual(self.request("PUT", "/mode", "{}")[0].status, 405)
        self.assertEqual(self.request("OPTIONS", "/mode")[0].status, 405)

    def test_command_endpoints(self):
        response, body = self.post("/mode", {"mode": "planning"})
        self.assertEqual((response.status, body), (200, {"mode": "planning"}))
        response, body = self.post("/plan", {"x": 1.0, "y": 2.0})
        self.assertEqual(response.status, 200)
        self.assertIn("path", body)

    def test_navigation_post_uses_the_same_guard_and_rejects_queries(self):
        fixture = {"op": "stop", "ticket": "a" * 32}
        response, body = self.post("/navigation", fixture, headers={"Origin": "http://example.test"})
        self.assertEqual((response.status, body), (403, {"error": "forbidden_origin"}))
        response, body = self.post("/navigation?x=1", fixture)
        self.assertEqual((response.status, body), (400, {"error": "invalid_query"}))
        self.assertEqual(self.calls, [])
        response, body = self.post("/navigation", fixture)
        self.assertEqual((response.status, body), (200, {"state": "canceling"}))
        self.assertEqual(self.calls, [("navigation", fixture)])

    def test_host_must_be_loopback(self):
        # DNS rebinding: an attacker hostname that resolves to 127.0.0.1.
        response, body = self.request("GET", "/telemetry", headers={"Host": "evil.example"})
        self.assertEqual((response.status, body), (403, {"error": "forbidden_host"}))
        for host in (f"evil.example:{self.port}", "127.0.0.1:1", "", "127.0.0.1"):
            self.assertEqual(self.request("GET", "/telemetry", headers={"Host": host})[0].status, 403)
        for host in (f"127.0.0.1:{self.port}", f"localhost:{self.port}"):
            self.assertEqual(self.request("GET", "/telemetry", headers={"Host": host})[0].status, 200)

    def test_missing_host_is_refused(self):
        import socket

        with socket.create_connection(("127.0.0.1", self.port), timeout=5) as raw:
            raw.sendall(b"GET /telemetry HTTP/1.1\r\nConnection: close\r\n\r\n")
            chunks = []
            while chunk := raw.recv(4096):
                chunks.append(chunk)
            self.assertIn(b"forbidden_host", b"".join(chunks))

    def test_browser_requests_are_refused(self):
        for headers in ({"Sec-Fetch-Site": "same-origin"}, {"Sec-Fetch-Mode": "cors"},
                        {"Sec-Fetch-Dest": "empty"}, {"Origin": "null"}):
            response, body = self.post("/mode", {"mode": "idle"}, headers=headers)
            self.assertEqual((response.status, body), (403, {"error": "forbidden_origin"}), headers)

    def test_guards(self):
        self.assertEqual(self.post("/mode", {"mode": "idle"},
                                   headers={"Origin": "http://evil"})[0].status, 403)
        self.assertEqual(self.post("/mode", {}, headers={"Content-Type": "text/plain"})[0].status, 415)
        self.assertEqual(self.post("/mode", raw="{nope")[0].status, 400)
        self.assertEqual(
            self.post("/mode", raw="x" * (api_module.MAX_BODY_BYTES + 1))[0].status, 413
        )
        self.assertEqual(
            self.post("/mode", raw="{}", headers={"Transfer-Encoding": "chunked"})[0].status, 400
        )


if __name__ == "__main__":
    unittest.main()
