import unittest
import json
import tempfile
import ast
import subprocess
import sys
from pathlib import Path

import yaml

from deploy.validate_config import (
    APP_KEYS,
    LEGACY_APP_KEYS,
    audit_server_env,
    validate,
)


ROOT = Path(__file__).resolve().parents[1]


def protected_app_env() -> str:
    """构造可用于审计的完整 app.env，不含题库桥接键。"""
    values = (ROOT / "app.env.example").read_text(encoding="utf-8")
    return (
        values
        .replace("AUTH_SECRET_KEY=\n", "AUTH_SECRET_KEY=" + "a" * 40 + "\n")
        .replace(
            "SITE_CONFIG_ENCRYPTION_KEY=\n",
            "SITE_CONFIG_ENCRYPTION_KEY=" + "b" * 40 + "\n",
        )
        .replace("MCP_CREDENTIAL_KEY=\n", "MCP_CREDENTIAL_KEY=" + "c" * 40 + "\n")
    )


class ContractTests(unittest.TestCase):
    def test_api_start_commands_preserve_transport_peer(self):
        dockerfile = (ROOT.parent / "backend/Dockerfile").read_text()
        command = json.loads(next(line[4:] for line in dockerfile.splitlines() if line.startswith("CMD ")))
        self.assertIn("--no-proxy-headers", command)
        for path in ("compose.production.yml", "testing/compose.yml"):
            compose = yaml.safe_load((ROOT / path).read_text(encoding="utf-8"))
            self.assertIn("--no-proxy-headers", compose["services"]["api"]["command"])

    def test_production_contract(self):
        keys = validate(
            ROOT / "compose.production.yml",
            ROOT / "app.env.example",
            ROOT / "deployment.env.example",
        )
        self.assertIn("API_IMAGE", keys)
        self.assertIn("AUTH_SECRET_KEY", keys)
        self.assertIn("NEXT_PUBLIC_API_URL", keys)

    def test_catalog_matches_backend_settings(self):
        tree = ast.parse(
            (ROOT.parent / "backend/app/infra/config.py").read_text(encoding="utf-8")
        )
        settings = next(
            node for node in tree.body
            if isinstance(node, ast.ClassDef) and node.name == "Settings"
        )
        fields = {
            node.target.id.upper() for node in settings.body
            if isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name)
        }
        self.assertEqual(APP_KEYS, fields)

    def test_removed_workbench_keys_are_only_legacy_migration_keys(self):
        """已删除的三个题库键不得回到目录，也不得成为必需配置。"""
        for key in (
            "QUESTION_WORKBENCH_URL",
            "QUESTION_WORKBENCH_SECRET",
            "QUESTION_WORKBENCH_API_URL",
        ):
            with self.subTest(key=key):
                self.assertNotIn(key, APP_KEYS)
                self.assertIn(key, LEGACY_APP_KEYS)
        with tempfile.TemporaryDirectory() as tmp:
            app_env = Path(tmp) / "app.env"
            app_env.write_text(
                (ROOT / "app.env.example").read_text(encoding="utf-8"),
                encoding="utf-8",
            )
            validate(
                ROOT / "compose.production.yml",
                app_env,
                ROOT / "deployment.env.example",
            )
            # 旧文件残留该键时只作为迁移/剥离提示，不再算未知键。
            app_env.write_text(
                app_env.read_text(encoding="utf-8")
                + "QUESTION_WORKBENCH_API_URL=http://question-workbench-api:8100\n",
                encoding="utf-8",
            )
            report = audit_server_env(app_env)
            self.assertEqual(report["unknown"], [])
            self.assertEqual(
                report["legacy_workbench_in_app"],
                ["QUESTION_WORKBENCH_API_URL"],
            )

    def test_template_covers_optional_settings(self):
        with tempfile.TemporaryDirectory() as tmp:
            app_env = Path(tmp) / "app.env"
            app_env.write_text(
                (ROOT / "app.env.example").read_text(encoding="utf-8")
                .replace("S3_REGION=us-east-1\n", ""),
                encoding="utf-8",
            )
            with self.assertRaisesRegex(ValueError, "S3_REGION"):
                validate(
                    ROOT / "compose.production.yml", app_env,
                    ROOT / "deployment.env.example",
                )

    def test_database_password_has_no_default(self):
        compose = yaml.safe_load((ROOT / "compose.production.yml").read_text(encoding="utf-8"))
        self.assertEqual(
            compose["services"]["db"]["environment"]["POSTGRES_PASSWORD"],
            "${POSTGRES_PASSWORD:?POSTGRES_PASSWORD is required}",
        )

    def test_production_worker_is_limited_for_small_hosts(self):
        compose = yaml.safe_load((ROOT / "compose.production.yml").read_text(encoding="utf-8"))
        self.assertEqual(
            compose["services"]["worker"]["command"][-2:],
            ["--concurrency=5", "--max-tasks-per-child=20"],
        )

    def test_no_service_may_mount_the_legacy_workbench_environment(self):
        with tempfile.TemporaryDirectory() as tmp:
            compose = yaml.safe_load(
                (ROOT / "compose.production.yml").read_text(encoding="utf-8")
            )
            target = Path(tmp) / "compose.yml"
            mounts = (
                {"path": ".env.question-workbench", "required": False},
                {"path": "./config/.env.question-workbench", "required": False},
                {"path": "/opt/zhiku/config/.env.question-workbench"},
                "/etc/zhiku/.env.question-workbench",
            )
            for service in ("api", "worker", "preview"):
                for mount in mounts:
                    with self.subTest(service=service, mount=mount):
                        mutated = yaml.safe_load(
                            (ROOT / "compose.production.yml").read_text(
                                encoding="utf-8"
                            )
                        )
                        mutated["services"][service]["env_file"].append(mount)
                        target.write_text(
                            yaml.safe_dump(mutated), encoding="utf-8"
                        )
                        with self.assertRaisesRegex(
                            ValueError, "legacy question workbench env file"
                        ):
                            validate(
                                target, ROOT / "app.env.example",
                                ROOT / "deployment.env.example",
                            )

    def test_legacy_workbench_key_in_environment_list_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            compose = yaml.safe_load(
                (ROOT / "compose.production.yml").read_text(encoding="utf-8")
            )
            compose["services"]["worker"]["environment"] = [
                "SAFE_SETTING=1",
                "QUESTION_WORKBENCH_SECRET=" + "s" * 40,
            ]
            target = Path(tmp) / "compose.yml"
            target.write_text(yaml.safe_dump(compose), encoding="utf-8")
            with self.assertRaisesRegex(
                ValueError, "worker: legacy question workbench settings must not be passed"
            ):
                validate(
                    target, ROOT / "app.env.example",
                    ROOT / "deployment.env.example",
                )

    def test_legacy_workbench_api_url_must_not_be_passed_to_any_service(self):
        with tempfile.TemporaryDirectory() as tmp:
            compose = yaml.safe_load(
                (ROOT / "compose.production.yml").read_text(encoding="utf-8")
            )
            compose["services"]["worker"]["environment"][
                "QUESTION_WORKBENCH_API_URL"
            ] = "http://question-workbench-api:8100"
            target = Path(tmp) / "compose.yml"
            target.write_text(yaml.safe_dump(compose), encoding="utf-8")
            with self.assertRaisesRegex(
                ValueError, "worker: legacy question workbench settings must not be passed"
            ):
                validate(
                    target, ROOT / "app.env.example",
                    ROOT / "deployment.env.example",
                )

    def test_legacy_workbench_api_url_must_not_reach_the_api(self):
        with tempfile.TemporaryDirectory() as tmp:
            compose = yaml.safe_load(
                (ROOT / "compose.production.yml").read_text(encoding="utf-8")
            )
            compose["services"]["api"]["environment"][
                "QUESTION_WORKBENCH_API_URL"
            ] = "http://question-workbench-api:8100"
            target = Path(tmp) / "compose.yml"
            target.write_text(yaml.safe_dump(compose), encoding="utf-8")
            with self.assertRaisesRegex(
                ValueError, "api: legacy question workbench settings must not be passed"
            ):
                    validate(
                        target, ROOT / "app.env.example",
                        ROOT / "deployment.env.example",
                    )

    def test_active_workbench_settings_must_not_reach_any_service(self):
        with tempfile.TemporaryDirectory() as tmp:
            compose = yaml.safe_load(
                (ROOT / "compose.production.yml").read_text(encoding="utf-8")
            )
            compose["services"]["worker"]["environment"][
                "QUESTION_WORKBENCH_SECRET"
            ] = "s" * 40
            target = Path(tmp) / "compose.yml"
            target.write_text(yaml.safe_dump(compose), encoding="utf-8")
            with self.assertRaisesRegex(
                ValueError, "legacy question workbench settings must not be passed"
            ):
                validate(
                    target, ROOT / "app.env.example",
                    ROOT / "deployment.env.example",
                )

    def test_workbench_selectors_are_not_required_in_the_app_template(self):
        template = (ROOT / "app.env.example").read_text(encoding="utf-8")
        template_keys = {
            line.split("=", 1)[0].strip()
            for line in template.splitlines()
            if "=" in line and not line.lstrip().startswith("#")
        }
        for key in (
            "QUESTION_WORKBENCH_URL",
            "QUESTION_WORKBENCH_API_URL",
            "QUESTION_WORKBENCH_SECRET",
        ):
            self.assertNotIn(key, template_keys)
        # 未配置题库的服务器仍能通过核心配置校验。
        validate(
            ROOT / "compose.production.yml",
            ROOT / "app.env.example",
            ROOT / "deployment.env.example",
        )

    def test_legacy_workbench_selectors_in_app_template_remain_acceptable(self):
        with tempfile.TemporaryDirectory() as tmp:
            template = Path(tmp) / "app.env"
            template.write_text(
                (ROOT / "app.env.example").read_text(encoding="utf-8")
                + "QUESTION_WORKBENCH_URL=https://q.example.test\n"
                + "QUESTION_WORKBENCH_API_URL=http://question-workbench-api:8100\n",
                encoding="utf-8",
            )
            validate(
                ROOT / "compose.production.yml",
                template,
                ROOT / "deployment.env.example",
            )

    def test_audit_accepts_an_app_env_without_workbench_configuration(self):
        with tempfile.TemporaryDirectory() as tmp:
            app_env = Path(tmp) / "app.env"
            app_env.write_text(protected_app_env(), encoding="utf-8")
            report = audit_server_env(app_env)
            self.assertEqual(report["missing_required"], [])
            self.assertEqual(report["empty_required"], [])
            self.assertEqual(report["legacy_workbench_in_app"], [])
            self.assertNotIn(
                "QUESTION_WORKBENCH_URL", report["missing_optional"]
            )
            result = subprocess.run(
                [
                    sys.executable, str(ROOT / "validate_config.py"),
                    "--audit-app-env", str(app_env),
                ],
                capture_output=True, text=True,
            )
            self.assertEqual(result.returncode, 0, result.stderr)

    def test_audit_reports_legacy_workbench_keys_without_failing(self):
        with tempfile.TemporaryDirectory() as tmp:
            app_env = Path(tmp) / "app.env"
            app_env.write_text(
                protected_app_env()
                + "QUESTION_WORKBENCH_URL=https://q.example.test\n"
                + "QUESTION_WORKBENCH_SECRET=" + "s" * 40 + "\n"
                + "QUESTION_WORKBENCH_API_URL=http://question-workbench-api:8100\n",
                encoding="utf-8",
            )
            report = audit_server_env(app_env)
            self.assertEqual(
                report["legacy_workbench_in_app"],
                [
                    "QUESTION_WORKBENCH_API_URL",
                    "QUESTION_WORKBENCH_SECRET",
                    "QUESTION_WORKBENCH_URL",
                ],
            )
            self.assertEqual(report["unknown"], [])

    def test_repository_compose_is_not_production_contract(self):
        with self.assertRaises(ValueError):
            validate(
                Path(__file__).resolve().parents[2] / "docker-compose.yml",
                ROOT / "app.env.example",
                ROOT / "deployment.env.example",
            )

    def test_deployment_table_rejects_application_secrets(self):
        with tempfile.TemporaryDirectory() as tmp:
            deployment = Path(tmp) / "deployment.env"
            source = ROOT / "deployment.env.example"
            deployment.write_text(
                source.read_text(encoding="utf-8") + "AUTH_SECRET_KEY=leaked\n",
                encoding="utf-8",
            )
            with self.assertRaisesRegex(ValueError, "application keys"):
                validate(
                    ROOT / "compose.production.yml",
                    ROOT / "app.env.example",
                    deployment,
                )

    def test_application_table_rejects_unknown_keys(self):
        with tempfile.TemporaryDirectory() as tmp:
            app_env = Path(tmp) / "app.env"
            source = ROOT / "app.env.example"
            app_env.write_text(
                source.read_text(encoding="utf-8") + "UNKNOWN_SETTING=x\n",
                encoding="utf-8",
            )
            with self.assertRaisesRegex(ValueError, "undocumented keys"):
                validate(
                    ROOT / "compose.production.yml",
                    app_env,
                    ROOT / "deployment.env.example",
                )

    def test_audit_reports_only_keys_not_values(self):
        with tempfile.TemporaryDirectory() as tmp:
            app_env = Path(tmp) / "app.env"
            app_env.write_text(
                "DATABASE_URL=postgresql+psycopg://secret:secret@db/rag\n"
                "UNKNOWN_SECRET=do-not-print\n",
                encoding="utf-8",
            )
            report = audit_server_env(app_env)
            self.assertEqual(report["app_keys"], 2)
            self.assertIn("UNKNOWN_SECRET", report["unknown"])
            self.assertIn("AUTH_SECRET_KEY", report["missing_required"])
            self.assertNotIn("secret", str(report))
            self.assertNotIn("do-not-print", str(report))

    def test_audit_rejects_empty_required_and_incomplete_compose(self):
        with tempfile.TemporaryDirectory() as tmp:
            app_env = Path(tmp) / "app.env"
            deployment = Path(tmp) / ".env.release"
            app_env.write_text("AUTH_SECRET_KEY=\n", encoding="utf-8")
            deployment.write_text("POSTGRES_PASSWORD=private\n", encoding="utf-8")
            report = audit_server_env(app_env, deployment)
            self.assertEqual(report["empty_required"], ["AUTH_SECRET_KEY"])
            self.assertIn("API_IMAGE", report["deployment_missing"])
            result = subprocess.run(
                [sys.executable, str(ROOT / "validate_config.py"),
                 "--audit-app-env", str(app_env),
                 "--audit-deployment-env", str(deployment)],
                capture_output=True, text=True,
            )
            self.assertEqual(result.returncode, 1)
            self.assertNotIn("private", result.stdout + result.stderr)


if __name__ == "__main__":
    unittest.main()
