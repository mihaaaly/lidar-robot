"""Static invariants: no actuator API or shell, even in the stationary profile.

Parsed with :mod:`ast`, so docstrings and comments (which legitimately *name*
the forbidden things) never trip these checks.
"""

from __future__ import annotations

import ast
import re
import unittest
from pathlib import Path

from preview import api, modes, telemetry

PACKAGE = Path(__file__).resolve().parent.parent
FORBIDDEN_CALLS = {
    "eval", "exec", "os.system", "os.popen",
    "subprocess.call", "subprocess.check_call", "subprocess.check_output",
}


def trees() -> dict[str, ast.Module]:
    return {
        path.name: ast.parse(path.read_text(encoding="utf-8"))
        for path in sorted(PACKAGE.glob("*.py"))
    }


def code_strings(tree: ast.Module) -> list[str]:
    """String literals minus docstrings (comments never reach the AST)."""

    skip = set()
    for node in ast.walk(tree):
        if isinstance(node, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
            body = node.body
            if (body and isinstance(body[0], ast.Expr)
                    and isinstance(body[0].value, ast.Constant)
                    and isinstance(body[0].value.value, str)):
                skip.add(id(body[0].value))
    return [
        node.value for node in ast.walk(tree)
        if isinstance(node, ast.Constant) and isinstance(node.value, str) and id(node) not in skip
    ]


class InvariantTests(unittest.TestCase):
    def test_no_publishers(self):
        for name, tree in trees().items():
            for node in ast.walk(tree):
                if isinstance(node, ast.Call):
                    self.assertNotIn("create_publisher", ast.unparse(node.func), name)

    def test_no_shell_or_dynamic_code(self):
        for name, tree in trees().items():
            for node in ast.walk(tree):
                if isinstance(node, ast.Call):
                    self.assertNotIn(ast.unparse(node.func), FORBIDDEN_CALLS, name)
                    for keyword in node.keywords:
                        if keyword.arg == "shell":
                            self.assertIsNot(keyword.value.value, True, name)

    def test_navigation_action_is_confined_to_the_stationary_adapter(self):
        for name, tree in trees().items():
            if name == "modes.py":
                continue  # holds the deny-list and the stationary command table
            actions = [text for text in code_strings(tree) if "navigate_to_pose" in text.lower()]
            self.assertEqual(actions, ["/navigate_to_pose"] if name == "stationary_navigation.py" else [], name)
        self.assertIn("navigate_to_pose", modes.FORBIDDEN)
        self.assertIn("/compute_path_to_pose", code_strings(trees()["ros.py"]))

    def test_topic_allowlist(self):
        self.assertEqual(len(telemetry.TOPICS), len(set(telemetry.TOPICS)))
        self.assertEqual(set(telemetry.FRESHNESS), set(telemetry.TOPICS))
        for topic in telemetry.TOPICS:
            self.assertTrue(topic.startswith("/"), topic)
            self.assertNotIn("cmd_vel", topic)
            self.assertNotIn("goal", topic)

    def test_no_motion_components_in_the_mode_table(self):
        blob = " ".join(
            " ".join(f"{row[2]} {' '.join(row[5])}" for row in rows).lower()
            for rows in modes.MODE_TABLE.values()
        )
        for component in ("controller_server", "bt_navigator", "behavior_server",
                          "motor", "cmd_vel", "navigate_to_pose"):
            self.assertNotIn(component, blob)

    def test_http_layer_never_sends_cors_headers(self):
        source = (PACKAGE / "api.py").read_text(encoding="utf-8")
        self.assertIsNone(re.search(r"send_header\(\s*[\"']Access-Control", source))
        self.assertIn('("127.0.0.1", int(port))', source)

    def test_children_are_started_without_a_shell(self):
        source = (PACKAGE / "modes.py").read_text(encoding="utf-8")
        self.assertIn("start_new_session=True", source)
        self.assertNotIn("shell=True", source)


if __name__ == "__main__":
    unittest.main()
