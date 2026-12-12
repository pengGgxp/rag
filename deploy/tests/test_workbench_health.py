"""确认发布健康检查不再探测或报告旧题库工作台桥接。"""
import contextlib
import io
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

from deploy import check_health

SOURCE = Path(__file__).resolve().parents[1] / "check_health.py"


class WorkbenchRemovalTests(unittest.TestCase):
    def test_health_module_has_no_workbench_probe(self):
        """旧站桥接的探测入口和配置常量已从健康检查删除。"""
        for name in (
            "verify_question_workbench",
            "container_environment",
            "env_values",
            "WORKBENCH_ENV_FILE",
            "WORKBENCH_KEYS",
            "LEGACY_WORKBENCH_KEYS",
        ):
            with self.subTest(name=name):
                self.assertFalse(hasattr(check_health, name))

    def test_health_script_does_not_reference_workbench(self):
        text = SOURCE.read_text(encoding="utf-8")
        self.assertNotIn("QUESTION_WORKBENCH", text)
        self.assertNotIn("question_workbench", text)
        self.assertNotIn(".env.question-workbench", text)

    def core_checks(self):
        with patch.object(check_health, "probe", return_value={"status": "ok"}), \
             patch.object(
                 check_health, "verify_maintenance_control",
                 return_value={"active": False},
             ), \
             patch.object(check_health, "verify_redis", return_value="ok"), \
             patch.object(check_health, "verify_storage", return_value="ok"), \
             patch.object(
                 check_health, "verify_worker_heartbeat", return_value="fresh"
             ):
            return check_health.check_all(
                "http://127.0.0.1",
                public_base_url="https://example.test",
            )

    def test_core_health_has_no_workbench_status(self):
        result = self.core_checks()
        self.assertNotIn("question_workbench", result)
        self.assertEqual(result["redis_ping"], "ok")
        self.assertEqual(result["storage"], "ok")
        self.assertEqual(result["worker"], "fresh")

    def test_cli_rejects_the_removed_require_flag(self):
        stderr = io.StringIO()
        with patch.object(
            sys, "argv",
            ["check_health.py", "--json", "--require-question-workbench"],
        ), contextlib.redirect_stderr(stderr), contextlib.redirect_stdout(io.StringIO()):
            with self.assertRaises(SystemExit) as raised:
                check_health.main()
        self.assertEqual(raised.exception.code, 2)
        self.assertIn("unrecognized arguments", stderr.getvalue())


if __name__ == "__main__":
    unittest.main()
