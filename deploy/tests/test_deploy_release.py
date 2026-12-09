import hashlib
import contextlib
import io
import json
import shutil
import tempfile
import unittest
import dataclasses
from types import SimpleNamespace
from pathlib import Path
from unittest.mock import Mock, call, patch

import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import deploy_release
import check_health


DIGEST = "sha256:" + "a" * 64
IMAGE = "registry.example.test/org/zhiku-api@" + DIGEST


def manifest(version="v1.2.3", policy="automatic-app-rollback"):
    return {
        "schema_version": 1,
        "version": version,
        "commit": "a" * 40,
        "built_at": "2026-11-10T00:00:00+00:00",
        "images": {name: IMAGE for name in ("api", "worker", "web")},
        "config_contract": 1,
        "alembic_head": "0063_deployment_maintenance",
        "database_rollback": policy,
        "database_backup_strategy": "full",
    }


def make_release(root: Path, payload: dict | None = None) -> Path:
    payload = payload or manifest()
    source = Path(__file__).resolve().parents[1]
    for name in ("check_health.py", "deploy_release.py", "payment_proxy.py", "maintenance.py", "alembic_head.py",
                 "alembic_protection.py",
                 "run_release.sh", "bootstrap.sh", "validate_config.py", "app.env.example",
                 "deployment.env.example", "production.env.reference.md", "prune_registry.py"):
        shutil.copy2(source / name, root / name)
    (root / "release.json").write_text(json.dumps(payload), encoding="utf-8")
    (root / "compose.yml").write_text("services: {}\n", encoding="utf-8")
    for name in ("alembic.ini", "release-policy.json"):
        (root / name).write_text("# test\n", encoding="utf-8")
    (root / "alembic").mkdir(exist_ok=True)
    (root / "alembic" / "versions").mkdir(exist_ok=True)
    (root / "alembic" / "versions" / "head.py").write_text(
        'revision = "0063_deployment_maintenance"\n'
        "down_revision = None\n"
        "branch_labels = depends_on = None\n",
        encoding="utf-8",
    )
    (root / "nginx").mkdir(exist_ok=True)
    shutil.copy2(source / "nginx" / "zk.str1ct.top.conf", root / "nginx" / "zk.str1ct.top.conf")
    shutil.copy2(source / "nginx" / "http-preview.conf", root / "nginx" / "http-preview.conf")
    (root / "bin").mkdir(exist_ok=True)
    for name in (
        "deploy-release",
        "health",
        "maintenance",
        "prune-images",
        "rollback",
        "retain-releases",
    ):
        shutil.copy2(source / "bin" / name, root / "bin" / name)
    sums = []
    for path in sorted(root.rglob("*")):
        if not path.is_file():
            continue
        if path == root / "SHA256SUMS":
            continue
        relative = path.relative_to(root).as_posix()
        sums.append(f"{hashlib.sha256(path.read_bytes()).hexdigest()}  {relative}")
    (root / "SHA256SUMS").write_text("\n".join(sums) + "\n", encoding="utf-8")
    return root


def protected_app_env(*extra: str) -> str:
    """构造最小可用的受保护 app.env。"""
    return "\n".join(
        [
            "DATABASE_URL=postgresql+psycopg://rag:secret@db:5432/rag",
            "REDIS_URL=redis://redis:6379/0",
            "AUTH_SECRET_KEY=" + "a" * 40,
            "SITE_CONFIG_ENCRYPTION_KEY=" + "b" * 40,
            "MCP_CREDENTIAL_KEY=" + "c" * 40,
            "NEXT_PUBLIC_API_URL=https://zk.str1ct.top/api",
            "FRONTEND_URL=https://zk.str1ct.top",
            "API_PUBLIC_URL=https://zk.str1ct.top/api",
            "AUTH_COOKIE_SECURE=true",
            "PREVIEW_ENABLED=true",
            "PREVIEW_DOMAIN=preview.str1ct.top",
            *extra,
            "",
        ]
    )


class ManifestTests(unittest.TestCase):
    def test_health_probe_sets_stable_user_agent(self):
        response = Mock()
        response.status = 200
        response.read.return_value = b'{"status":"ok"}'
        response.__enter__ = Mock(return_value=response)
        response.__exit__ = Mock(return_value=False)
        with patch.object(check_health.urllib.request, "urlopen", return_value=response) as open_url:
            result = check_health.probe(
                "https://example.test/health",
                attempts=1,
                delay=0,
                expect_json=True,
                require_status=True,
            )
        self.assertEqual(result, {"status": "ok"})
        request = open_url.call_args.args[0]
        self.assertEqual(request.get_header("User-agent"), check_health.HEALTH_USER_AGENT)

    def test_running_image_uses_container_config_image_not_repo_digests(self):
        with tempfile.TemporaryDirectory() as tmp:
            release = make_release(Path(tmp))
            images = {
                "api": IMAGE,
                "preview": IMAGE,
                "worker": IMAGE,
                "web": IMAGE,
            }
            calls = iter(
                item
                for service in images
                for item in (f"{service}-container-id\n", images[service] + "\n")
            )
            runner = SimpleNamespace(
                run=Mock(side_effect=lambda _args: next(calls))
            )
            with patch.object(
                deploy_release,
                "compose_args",
                return_value=["docker", "compose"],
            ), patch.object(
                deploy_release,
                "load_manifest",
                return_value=manifest(),
            ):
                deploy_release.verify_running_digests(release, runner)
        inspect_command = runner.run.call_args_list[1].args[0]
        self.assertEqual(inspect_command[-1], "{{.Config.Image}}")

    def test_running_image_mismatch_fails_closed(self):
        with tempfile.TemporaryDirectory() as tmp:
            release = make_release(Path(tmp))
            calls = iter(
                item
                for service in ("api", "preview", "worker", "web")
                for item in (
                    f"{service}-container-id\n",
                    "registry.example.test/org/zhiku-api:latest\n",
                )
            )
            runner = SimpleNamespace(
                run=Mock(side_effect=lambda _args: next(calls))
            )
            with patch.object(
                deploy_release,
                "compose_args",
                return_value=["docker", "compose"],
            ), patch.object(
                deploy_release,
                "load_manifest",
                return_value=manifest(),
            ):
                with self.assertRaises(deploy_release.ReleaseError):
                    deploy_release.verify_running_digests(release, runner)

    def test_accepts_digest_pinned_release(self):
        with tempfile.TemporaryDirectory() as tmp:
            release = make_release(Path(tmp))
            deploy_release.verify_checksums(release)
            self.assertEqual(deploy_release.load_manifest(release)["version"], "v1.2.3")

    def test_rejects_tagged_image(self):
        with tempfile.TemporaryDirectory() as tmp:
            payload = manifest()
            payload["images"]["api"] = "registry.example.test/org/zhiku-api:v1.2.3"
            with self.assertRaises(deploy_release.ReleaseError):
                deploy_release.load_manifest(make_release(Path(tmp), payload))

    def test_rejects_release_without_full_database_backup_policy(self):
        with tempfile.TemporaryDirectory() as tmp:
            payload = manifest()
            payload["database_backup_strategy"] = "unsafe"
            with self.assertRaises(deploy_release.ReleaseError):
                deploy_release.load_manifest(make_release(Path(tmp), payload))

    def test_rejects_modified_release_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            release = make_release(Path(tmp))
            (release / "compose.yml").write_text("changed\n", encoding="utf-8")
            with self.assertRaises(deploy_release.ReleaseError):
                deploy_release.verify_checksums(release)

    def test_rejects_release_without_rollback_wrapper_coverage(self):
        """wrapper 必须被 SHA256SUMS 精确覆盖，不能因文件存在而放行。"""
        with tempfile.TemporaryDirectory() as tmp:
            release = make_release(Path(tmp))
            sums = release / "SHA256SUMS"
            lines = [
                line
                for line in sums.read_text(encoding="utf-8").splitlines()
                if not line.endswith("  bin/rollback")
            ]
            sums.write_text("\n".join(lines) + "\n", encoding="utf-8")
            with self.assertRaisesRegex(
                deploy_release.ReleaseError, "missing: bin/rollback"
            ):
                deploy_release.verify_checksums(release)

    def test_rejects_invalid_version(self):
        with tempfile.TemporaryDirectory() as tmp:
            payload = manifest(version="v1.2.3-rc1")
            with self.assertRaises(deploy_release.ReleaseError):
                deploy_release.load_manifest(make_release(Path(tmp), payload))

    def test_accepts_alembic_head_marker_suffix(self):
        with tempfile.TemporaryDirectory() as tmp:
            release = make_release(Path(tmp))
            runner = SimpleNamespace(
                run=lambda _args: "0063_deployment_maintenance (head)\n"
            )
            with patch.object(
                deploy_release,
                "compose_args",
                return_value=["docker", "compose"],
            ):
                deploy_release.verify_migration_heads(release, runner)

    def test_legacy_producer_commands_only_name_existing_services(self):
        runner = SimpleNamespace(run=Mock())
        deploy_release.stop_legacy_producers(runner)
        deploy_release.start_legacy_producers(runner)
        commands = [call.args[0] for call in runner.run.call_args_list]
        self.assertEqual(commands[0][-3:], ["stop", "worker", "preview"])
        self.assertEqual(commands[1][-2:], ["start", "worker"])
        self.assertEqual(commands[2][-2:], ["start", "preview"])


class RollbackTests(unittest.TestCase):
    def setUp(self):
        self.runner = deploy_release.CommandRunner()
        proxy = patch.object(deploy_release, "verify_payment_proxy")
        proxy.start()
        self.addCleanup(proxy.stop)

    def test_deploy_renders_release_environment_before_migration_head_check(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            paths = deploy_release.Paths(root=root)
            incoming = paths.incoming / "v1.2.3"
            incoming.mkdir(parents=True)
            make_release(incoming)
            current = paths.releases / "v1.2.2"
            current.mkdir(parents=True)
            paths.current.symlink_to(current.resolve(), target_is_directory=True)
            events = []

            def render(release, _paths):
                events.append("render")
                (release / ".env.release").write_text("API_IMAGE=test\n", encoding="utf-8")

            def verify(release, _runner):
                self.assertTrue((release / ".env.release").is_file())
                events.append("migration-head")

            with patch.object(deploy_release, "verify_checksums"), \
                 patch.object(deploy_release, "load_manifest", return_value=manifest()), \
                 patch.object(deploy_release, "render_environment", side_effect=render), \
                 patch.object(deploy_release, "ensure_release_images", side_effect=lambda *_: events.append("images")), \
                 patch.object(deploy_release, "verify_migration_heads", side_effect=verify), \
                 patch.object(deploy_release, "transactional_deploy") as transaction:
                deploy_release.deploy_release(paths, incoming, self.runner)

            self.assertEqual(events, ["render", "images", "migration-head"])
            transaction.assert_called_once()

    def _transaction(self, root, *, policy="automatic-app-rollback", takeover=False, migration=True):
        release = root / "releases" / "v1.2.3"
        release.mkdir(parents=True)
        make_release(release, manifest(policy=policy))
        (release / "app.env").write_text("DEPLOY_CONTROL_TOKEN=" + "a" * 50 + "\n", encoding="utf-8")
        paths = deploy_release.Paths(root=root)
        events = []
        if not takeover:
            paths.current.symlink_to((root / "releases" / "v1.2.2").resolve(), target_is_directory=True)
            (root / "releases" / "v1.2.2").mkdir()
        state = deploy_release.MigrationState("0062_old", "0063_deployment_maintenance", migration)
        calls = SimpleNamespace(maintenance_on=0, maintenance_off=0, drain=0, rehearse=0,
                                migrate=0, health=0, nginx=0, compose=0, rollback=0)
        patches = {
            "load_manifest": patch.object(deploy_release, "load_manifest", return_value=manifest(policy=policy)),
            "verify_checksums": patch.object(deploy_release, "verify_checksums"),
            "render_environment": patch.object(deploy_release, "render_environment"),
            "backup_host_config": patch.object(deploy_release, "backup_host_config"),
            "backup_nginx": patch.object(deploy_release, "backup_nginx", return_value={"main": "old"}),
            "write_legacy_release": patch.object(deploy_release, "write_legacy_release"),
            "drain_workers": patch.object(deploy_release, "drain_workers", side_effect=lambda *_: events.append("drain")),
            "set_nginx_maintenance": patch.object(deploy_release, "set_nginx_maintenance", side_effect=lambda *_: events.append("nginx-on")),
            "finish_first_takeover_maintenance": patch.object(deploy_release, "finish_first_takeover_maintenance", side_effect=lambda *_: events.append("nginx-finish")),
            "stop_legacy_producers": patch.object(deploy_release, "stop_legacy_producers", side_effect=lambda *_: events.append("legacy-stop")),
            "start_legacy_producers": patch.object(deploy_release, "start_legacy_producers", side_effect=lambda *_: events.append("legacy-start")),
            "restore_legacy_nginx": patch.object(deploy_release, "restore_legacy_nginx"),
            "restore_nginx": patch.object(deploy_release, "restore_nginx"),
            "install_nginx": patch.object(deploy_release, "install_nginx", side_effect=lambda *_: events.append("nginx-install")),
            "migration_state": patch.object(deploy_release, "migration_state", return_value=state),
            "create_backup": patch.object(deploy_release, "create_backup", return_value=release / "backup.dump"),
            "verify_backup_copy": patch.object(deploy_release, "verify_backup_copy"),
            "verify_migration_heads": patch.object(deploy_release, "verify_migration_heads"),
            "switch_links": patch.object(deploy_release, "switch_links", return_value=root / "releases" / "v1.2.2"),
            "compose_up": patch.object(deploy_release, "compose_up"),
            "write_evidence": patch.object(deploy_release, "write_evidence"),
            "rollback": patch.object(deploy_release, "rollback", side_effect=lambda *_: events.append("rollback")),
        }
        for p in patches.values():
            p.start()
        try:
            def check(_):
                events.append("health")
                return {"status": "ok"}
            deploy_release.transactional_deploy(
                paths,
                release,
                self.runner,
                health_check=check,
                maintenance_on=lambda _: events.append("maintenance-on"),
                maintenance_off=lambda *_args, **_kwargs: events.append("maintenance-off"),
                migrate=lambda _: events.append("migrate"),
                rehearse=lambda *_args: events.append("rehearse"),
                has_migration=migration,
                takeover=takeover,
            )
        finally:
            for p in reversed(list(patches.values())):
                p.stop()
        return events

    def test_transaction_installs_verified_rollback_wrapper_before_changes(self):
        """生产事务在维护/迁移前安装 release 内已校验的 wrapper。"""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._transaction(root)
            installed = root / "bin" / "rollback"
            expected = root / "releases" / "v1.2.3" / "bin" / "rollback"
            self.assertEqual(installed.read_bytes(), expected.read_bytes())
            self.assertEqual(installed.stat().st_mode & 0o777, 0o700)

    def test_binary_backup_is_byte_exact_and_checksummed(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            release = root / "releases" / "v1.2.3"
            release.mkdir(parents=True)
            payload = bytes(range(256))
            runner = Mock()
            runner.run_bytes.return_value = payload
            with patch.object(deploy_release, "compose_args", return_value=["docker", "compose"]):
                backup = deploy_release.create_backup(release, runner)
            self.assertEqual(backup.read_bytes(), payload)
            checksum = backup.with_name(backup.name + ".sha256").read_text(encoding="utf-8")
            self.assertEqual(checksum, hashlib.sha256(payload).hexdigest() + "  " + backup.name + "\n")

    def test_migration_jobs_enable_the_migration_profile(self):
        with tempfile.TemporaryDirectory() as tmp:
            release = Path(tmp)
            release.mkdir(exist_ok=True)
            (release / "app.env").write_text("DATABASE_URL=test\n", encoding="utf-8")
            runner = Mock()
            runner.run.return_value = "0063_deployment_maintenance\n"
            with patch.object(
                deploy_release,
                "compose_args",
                return_value=["docker", "compose"],
            ), patch.object(
                deploy_release,
                "load_manifest",
                return_value=manifest(),
            ):
                deploy_release.migrate_production(release, runner)
            command = runner.run.call_args_list[0].args[0]
            self.assertIn("--profile", command)
            self.assertIn("migration", command)

    def test_rehearsal_runs_before_production_migration(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            events = self._transaction(root)
            self.assertLess(events.index("rehearse"), events.index("migrate"))
            self.assertLess(events.index("nginx-install"), events.index("maintenance-off"))
            self.assertLess(events.index("maintenance-off"), events.index("health"))

    def test_compose_start_does_not_wait_for_health_checks(self):
        runner = Mock()
        paths = deploy_release.Paths(root=Path("/tmp/zhiku-test"))
        with patch.object(
            deploy_release,
            "current_compose_args",
            return_value=["docker", "compose"],
        ), patch.object(deploy_release, "confirm_running_digests"):
            with patch.object(deploy_release, "ensure_release_images"):
                deploy_release.compose_up(paths, runner)
        start_command = runner.run.call_args_list[0].args[0]
        self.assertIn("up", start_command)
        self.assertIn("--pull", start_command)
        self.assertEqual(start_command[start_command.index("--pull") + 1], "never")
        self.assertNotIn("pull", start_command)
        self.assertNotIn("--wait", start_command)
        self.assertNotIn("--wait-timeout", start_command)

    def test_cached_release_and_rollback_images_do_not_contact_any_registry(self):
        runner = Mock()
        with patch.object(deploy_release, "load_manifest", return_value=manifest()):
            deploy_release.ensure_release_images(Path("/release"), runner)
        runner.run.assert_called_once_with(
            ["docker", "image", "inspect", IMAGE, "--format", "{{.Id}}"]
        )

    def test_missing_release_image_pulls_only_its_pinned_reference(self):
        runner = Mock()
        runner.run.side_effect = [deploy_release.ReleaseError("not cached"), ""]
        with patch.object(deploy_release, "load_manifest", return_value=manifest()):
            deploy_release.ensure_release_images(Path("/release"), runner)
        self.assertEqual(runner.run.call_args_list, [
            call(["docker", "image", "inspect", IMAGE, "--format", "{{.Id}}"]),
            call(["docker", "pull", IMAGE]),
        ])

    def test_unavailable_release_image_stops_preflight_before_transaction(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            paths = deploy_release.Paths(root=root)
            incoming = paths.incoming / "v1.2.3"
            incoming.mkdir(parents=True)
            make_release(incoming)
            with patch.object(deploy_release, "render_environment"), \
                 patch.object(deploy_release, "ensure_release_images", side_effect=deploy_release.ReleaseError("registry unavailable")), \
                 patch.object(deploy_release, "transactional_deploy") as transaction:
                with self.assertRaisesRegex(deploy_release.ReleaseError, "registry unavailable"):
                    deploy_release.deploy_release(paths, incoming, Mock())
            transaction.assert_not_called()
            self.assertFalse((paths.releases / "v1.2.3").exists())

    def test_successful_compatible_deployment_turns_maintenance_off(self):
        with tempfile.TemporaryDirectory() as tmp:
            events = self._transaction(Path(tmp))
            self.assertEqual(events.count("maintenance-on"), 1)
            self.assertEqual(events.count("maintenance-off"), 1)

    def test_compatible_release_restarts_drained_workers(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            release = root / "releases" / "v1.2.3"
            release.mkdir(parents=True)
            make_release(release)
            paths = deploy_release.Paths(root=root)
            paths.current.symlink_to(
                (root / "releases" / "v1.2.2").resolve(),
                target_is_directory=True,
            )
            (root / "releases" / "v1.2.2").mkdir()
            with patch.object(deploy_release, "load_manifest", return_value=manifest()), \
                 patch.object(deploy_release, "verify_checksums"), \
                 patch.object(deploy_release, "render_environment"), \
                 patch.object(deploy_release, "backup_host_config"), \
                 patch.object(deploy_release, "maintenance_request"), \
                 patch.object(deploy_release, "drain_workers"), \
                 patch.object(deploy_release, "migration_state", return_value=deploy_release.MigrationState("0063_deployment_maintenance", "0063_deployment_maintenance", False)), \
                 patch.object(deploy_release, "changed_services", return_value=("web",)), \
                 patch.object(deploy_release, "switch_links", return_value=root / "releases" / "v1.2.2"), \
                 patch.object(deploy_release, "compose_up") as start, \
                 patch.object(deploy_release, "health_check", return_value={"status": "ok"}), \
                 patch.object(deploy_release, "verify_migration_heads"), \
                 patch.object(deploy_release, "install_nginx"), \
                 patch.object(deploy_release, "write_evidence"):
                deploy_release.transactional_deploy(
                    paths,
                    release,
                    deploy_release.CommandRunner(),
                    health_check=lambda _: {"status": "ok"},
                    maintenance_on=lambda _: None,
                    maintenance_off=lambda *args, **kwargs: None,
                    migrate=lambda _: None,
                    has_migration=False,
                )
            start.assert_called_once()
            self.assertTrue(start.call_args.kwargs["force_workers"])

    def test_first_takeover_stops_legacy_producers_before_switch(self):
        with tempfile.TemporaryDirectory() as tmp:
            events = self._transaction(Path(tmp), takeover=True, migration=True)
            self.assertLess(events.index("legacy-stop"), events.index("rehearse"))
            self.assertIn("nginx-install", events)
            self.assertIn("nginx-finish", events)

    def test_failed_first_takeover_does_not_restart_legacy_producers_after_replacement(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            incoming = root / "incoming" / "v1.2.3"
            incoming.mkdir(parents=True)
            make_release(incoming)
            paths = deploy_release.Paths(root=root)
            calls = []
            with patch.object(deploy_release, "shadow_release"), \
                 patch.object(deploy_release, "verify_checksums"), \
                 patch.object(deploy_release, "load_manifest", return_value=manifest()), \
                 patch.object(deploy_release, "expected_alembic_head"), \
                 patch.object(deploy_release, "transactional_deploy", side_effect=RuntimeError("failed")) as transaction:
                with self.assertRaises(RuntimeError):
                    deploy_release.takeover_release(
                        paths, incoming, deploy_release.CommandRunner()
                    )
            self.assertFalse(calls)
            self.assertEqual(transaction.call_count, 1)

    def takeover_failure(
        self,
        root: Path,
        *,
        state: deploy_release.MigrationState,
        failure: str,
        migrate_raises: bool = False,
        versions: dict[str, tuple[str | None, bool]] | None = None,
    ):
        release = root / "releases" / "v1.2.3"
        release.mkdir(parents=True)
        make_release(release)
        if versions is not None:
            write_versions(release, versions)
        paths = deploy_release.Paths(root=root)
        events = []
        patches = {
            "load_manifest": patch.object(
                deploy_release, "load_manifest", return_value=manifest()
            ),
            "verify_checksums": patch.object(deploy_release, "verify_checksums"),
            "render_environment": patch.object(
                deploy_release, "render_environment"
            ),
            "verify_payment_proxy": patch.object(
                deploy_release, "verify_payment_proxy"
            ),
            "backup_host_config": patch.object(
                deploy_release, "backup_host_config"
            ),
            "write_legacy_release": patch.object(
                deploy_release, "write_legacy_release"
            ),
            "backup_nginx": patch.object(
                deploy_release, "backup_nginx", return_value={"main": "old"}
            ),
            "set_nginx_maintenance": patch.object(
                deploy_release, "set_nginx_maintenance"
            ),
            "stop_legacy_producers": patch.object(
                deploy_release, "stop_legacy_producers",
                side_effect=lambda *_: events.append("legacy-stop"),
            ),
            "start_legacy_producers": patch.object(
                deploy_release, "start_legacy_producers",
                side_effect=lambda *_: events.append("legacy-start"),
            ),
            "restore_legacy_nginx": patch.object(
                deploy_release, "restore_legacy_nginx"
            ),
            "migration_state": patch.object(
                deploy_release, "migration_state", return_value=state
            ),
            "create_backup": patch.object(
                deploy_release, "create_backup", return_value=release / "backup.dump"
            ),
            "verify_backup_copy": patch.object(
                deploy_release, "verify_backup_copy"
            ),
            "rehearse_migration": patch.object(
                deploy_release, "rehearse_migration"
            ),
            "changed_services": patch.object(
                deploy_release, "changed_services",
                side_effect=lambda *_: (_ for _ in ()).throw(
                    deploy_release.ReleaseError(failure)
                ),
            ),
            "write_evidence": patch.object(
                deploy_release, "write_evidence"
            ),
        }
        for item in patches.values():
            item.start()
        try:
            def migrate(_release):
                if migrate_raises:
                    raise deploy_release.ReleaseError("migration command failed")
                events.append("migrate")

            with self.assertRaises(deploy_release.ReleaseError):
                deploy_release.transactional_deploy(
                    paths,
                    release,
                    deploy_release.CommandRunner(),
                    health_check=lambda _: {"status": "ok"},
                    maintenance_on=lambda _: None,
                    maintenance_off=lambda *_args, **_kwargs: None,
                    migrate=migrate,
                    rehearse=lambda *_args: events.append("rehearse"),
                    has_migration=state.has_migration,
                    takeover=True,
                )
        finally:
            for item in reversed(list(patches.values())):
                item.stop()
        return release, events

    def test_first_takeover_migration_failure_does_not_restart_legacy(self):
        """正式迁移已发起但结果未知时，禁止重启兼容旧 schema 的生产者。"""
        with tempfile.TemporaryDirectory() as tmp:
            release, events = self.takeover_failure(
                Path(tmp),
                state=deploy_release.MigrationState(
                    "0083_skill_presets",
                    "0084_remove_question_workbench",
                    True,
                    "restore-backup-required",
                    "alembic",
                ),
                failure="migration response lost",
                versions={
                    "0083_skill_presets": (None, False),
                    "0084_remove_question_workbench": ("0083_skill_presets", True),
                },
            )
            self.assertIn("migrate", events)
            self.assertNotIn("legacy-start", events)
            self.assertTrue((release / "migration-commit-unknown.txt").is_file())

    def test_first_takeover_migrate_command_failure_does_not_restart_legacy(self):
        """migrate 命令自身失败时，提交状态也可能未知，同样禁止重启。"""
        with tempfile.TemporaryDirectory() as tmp:
            release, events = self.takeover_failure(
                Path(tmp),
                state=deploy_release.MigrationState(
                    "0083_skill_presets",
                    "0084_remove_question_workbench",
                    True,
                    "restore-backup-required",
                    "alembic",
                ),
                failure="unreachable",
                migrate_raises=True,
                versions={
                    "0083_skill_presets": (None, False),
                    "0084_remove_question_workbench": ("0083_skill_presets", True),
                },
            )
            self.assertNotIn("legacy-start", events)
            self.assertTrue((release / "migration-commit-unknown.txt").is_file())

    def test_first_takeover_backup_failure_before_migration_restarts_legacy(self):
        """迁移尚未发起时仍可回退到旧生产者，标记不能提前置位。"""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            release = root / "releases" / "v1.2.3"
            release.mkdir(parents=True)
            make_release(release)
            write_versions(
                release,
                {
                    "0062_old": (None, False),
                    "0063_deployment_maintenance": ("0062_old", False),
                },
            )
            paths = deploy_release.Paths(root=root)
            state = deploy_release.MigrationState(
                "0062_old",
                "0063_deployment_maintenance",
                True,
                "automatic-app-rollback",
                "manifest",
            )
            with patch.object(deploy_release, "load_manifest", return_value=manifest()), \
                 patch.object(deploy_release, "verify_checksums"), \
                 patch.object(deploy_release, "render_environment"), \
                 patch.object(deploy_release, "verify_payment_proxy"), \
                 patch.object(deploy_release, "backup_host_config"), \
                 patch.object(deploy_release, "write_legacy_release"), \
                 patch.object(deploy_release, "backup_nginx", return_value={"main": "old"}), \
                 patch.object(deploy_release, "set_nginx_maintenance"), \
                 patch.object(deploy_release, "stop_legacy_producers"), \
                 patch.object(deploy_release, "start_legacy_producers") as start, \
                 patch.object(deploy_release, "restore_legacy_nginx"), \
                 patch.object(deploy_release, "migration_state", return_value=state), \
                 patch.object(deploy_release, "create_backup", side_effect=deploy_release.ReleaseError("backup failed")), \
                 patch.object(deploy_release, "write_evidence"):
                with self.assertRaises(deploy_release.ReleaseError):
                    deploy_release.transactional_deploy(
                        paths,
                        release,
                        deploy_release.CommandRunner(),
                        health_check=lambda _: {"status": "ok"},
                        maintenance_on=lambda _: None,
                        maintenance_off=lambda *_args, **_kwargs: None,
                        migrate=lambda _: None,
                        has_migration=True,
                        takeover=True,
                    )
            start.assert_called_once()
            self.assertFalse(
                (release / "migration-commit-unknown.txt").exists()
            )

    def test_first_takeover_restore_policy_blocks_legacy_restart_even_at_head(self):
        """current==head 且回退目标不兼容时也不能重启旧生产者。"""
        with tempfile.TemporaryDirectory() as tmp:
            release, events = self.takeover_failure(
                Path(tmp),
                state=deploy_release.MigrationState(
                    "0084_remove_question_workbench",
                    "0084_remove_question_workbench",
                    False,
                    "restore-backup-required",
                    "alembic",
                ),
                failure="switch preparation failed",
                versions={
                    "0083_skill_presets": (None, False),
                    "0084_remove_question_workbench": ("0083_skill_presets", True),
                },
            )
            self.assertNotIn("migrate", events)
            self.assertNotIn("legacy-start", events)
            self.assertTrue((release / "migration-commit-unknown.txt").is_file())

    def test_incompatible_database_does_not_rollback(self):
        calls = []
        current = Path("/opt/zhiku/current")
        previous = Path("/opt/zhiku/releases/v1.2.2")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            release = root / "releases" / "v1.2.3"
            release.mkdir(parents=True)
            make_release(release, manifest(policy="restore-backup-required"))
            (release / "app.env").write_text("DEPLOY_CONTROL_TOKEN=" + "a" * 50 + "\n", encoding="utf-8")
            paths = deploy_release.Paths(root=root)
            paths.current.symlink_to((root / "releases" / "v1.2.2").resolve(), target_is_directory=True)
            (root / "releases" / "v1.2.2").mkdir()
            with patch.object(deploy_release, "load_manifest", return_value=manifest(policy="restore-backup-required")), \
                 patch.object(deploy_release, "verify_checksums"), \
                 patch.object(deploy_release, "render_environment"), \
                 patch.object(deploy_release, "backup_host_config"), \
                 patch.object(deploy_release, "maintenance_request"), \
                 patch.object(deploy_release, "drain_workers"), \
                 patch.object(deploy_release, "migration_state", return_value=deploy_release.MigrationState("0062_old", "0063_deployment_maintenance", True)), \
                 patch.object(deploy_release, "create_backup", return_value=release / "backup.dump"), \
             patch.object(deploy_release, "verify_backup_copy"), \
                 patch.object(deploy_release, "rehearse_migration"), \
                 patch.object(deploy_release, "switch_links", side_effect=RuntimeError("switch failed")), \
                 patch.object(deploy_release, "rollback", side_effect=lambda *args: calls.append("rollback")), \
                 patch.object(deploy_release, "write_evidence"):
                with self.assertRaises(RuntimeError):
                    deploy_release.transactional_deploy(
                        paths,
                        release,
                        deploy_release.CommandRunner(),
                        health_check=lambda _: None,
                        maintenance_on=lambda _: None,
                        maintenance_off=lambda *args, **kwargs: None,
                        migrate=lambda _: None,
                        has_migration=True,
                    )
        self.assertFalse(calls)

    def test_compatible_manifest_uses_automatic_policy(self):
        with tempfile.TemporaryDirectory() as tmp:
            release = make_release(Path(tmp))
            self.assertEqual(
                deploy_release.load_manifest(release)["database_rollback"],
                "automatic-app-rollback",
            )

    def test_checksum_tampering_does_not_stage_release(self):
        with tempfile.TemporaryDirectory() as tmp:
            release = Path(tmp) / "v1.2.3"
            release.mkdir()
            make_release(release)
            (release / "compose.yml").write_text("tampered\n", encoding="utf-8")
            with self.assertRaises(deploy_release.ReleaseError):
                deploy_release.verify_checksums(release)

    def test_release_requires_complete_package(self):
        with tempfile.TemporaryDirectory() as tmp:
            release = make_release(Path(tmp))
            (release / "nginx" / "http-preview.conf").unlink()
            with self.assertRaises(deploy_release.ReleaseError):
                deploy_release.verify_checksums(release)

    def test_takeover_requires_shadow_and_no_current(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            incoming = root / "incoming" / "v1.2.3"
            incoming.mkdir(parents=True)
            make_release(incoming)
            paths = deploy_release.Paths(root=root)
            calls = []
            with patch.object(
                deploy_release, "shadow_release",
                side_effect=lambda *args, **kwargs: calls.append("shadow"),
            ):
                with self.assertRaises(deploy_release.ReleaseError):
                    deploy_release.takeover_release(
                        paths, incoming, deploy_release.CommandRunner()
                    )
            self.assertEqual(calls, ["shadow"])

    def test_environment_compose_file_does_not_copy_app_secrets(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            release = root / "releases" / "v1.2.3"
            release.mkdir(parents=True)
            make_release(release)
            config = root / "config"
            config.mkdir()
            (config / "app.env").write_text(
                "\n".join(
                    [
                        "DATABASE_URL=postgresql+psycopg://rag:secret@db:5432/rag",
                        "REDIS_URL=redis://redis:6379/0",
                        "AUTH_SECRET_KEY=" + "a" * 40,
                        "SITE_CONFIG_ENCRYPTION_KEY=" + "b" * 40,
                        "MCP_CREDENTIAL_KEY=" + "c" * 40,
                        "NEXT_PUBLIC_API_URL=https://zk.str1ct.top/api",
                        "FRONTEND_URL=https://zk.str1ct.top",
                        "API_PUBLIC_URL=https://zk.str1ct.top/api",
                        "AUTH_COOKIE_SECURE=true",
                        "PREVIEW_ENABLED=true",
                        "PREVIEW_DOMAIN=preview.str1ct.top",
                        "S3_ACCESS_KEY=rustfs",
                        "S3_SECRET_KEY=rustfs-secret",
                        "",
                    ]
                ),
                encoding="utf-8",
            )
            values = deploy_release.render_environment(
                release, deploy_release.Paths(root=root)
            )
            compose_env = (release / ".env.release").read_text(encoding="utf-8")
            self.assertIn("API_IMAGE=", compose_env)
            self.assertNotIn("AUTH_SECRET_KEY", compose_env)
            self.assertNotIn("postgresql+psycopg", compose_env)
            self.assertIn("DEPLOY_CONTROL_TOKEN", values)
            self.assertEqual(values["DATABASE_URL"], "postgresql+psycopg://rag:secret@db:5432/rag")

    def test_release_renders_without_any_workbench_bridge(self):
        """活跃 release 不生成桥接文件，也不把三个历史键传给任何服务。"""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            release = root / "releases" / "v1.2.3"
            release.mkdir(parents=True)
            make_release(release)
            config = root / "config"
            config.mkdir()
            source_app = "\ufeff# generated fixture\n" + protected_app_env(
                "export   QUESTION_WORKBENCH_URL=https://q.str1ct.top",
                "\tQUESTION_WORKBENCH_API_URL=http://question-workbench-api:8100",
                "  export QUESTION_WORKBENCH_SECRET=" + "d" * 40,
            )
            (config / "app.env").write_text(source_app, encoding="utf-8")
            source_workbench = (
                "QUESTION_WORKBENCH_URL=https://q.str1ct.top\n"
                "QUESTION_WORKBENCH_API_URL=http://question-workbench-api:8100\n"
                "QUESTION_WORKBENCH_SECRET=" + "d" * 40 + "\n"
            )
            (config / ".env.question-workbench").write_text(
                source_workbench, encoding="utf-8"
            )

            deploy_release.render_environment(
                release, deploy_release.Paths(root=root)
            )

            self.assertFalse((release / ".env.question-workbench").exists())
            for name in ("app.env", ".env.release"):
                text = (release / name).read_text(encoding="utf-8")
                for key in deploy_release.LEGACY_WORKBENCH_KEYS:
                    self.assertNotIn(key, text)
            # 服务器原始文件和已有受保护文件保持不动，供旧站回滚和证据核对。
            source_after = (config / "app.env").read_text(encoding="utf-8")
            for key in deploy_release.LEGACY_WORKBENCH_KEYS:
                self.assertIn(key + "=", source_after)
            self.assertEqual(
                (config / ".env.question-workbench").read_text(encoding="utf-8"),
                source_workbench,
            )

    def test_env_key_removal_accepts_export_whitespace_and_bom(self):
        text = (
            "\ufeffKEEP_FIRST=1\n"
            "  export QUESTION_WORKBENCH_URL=https://q.str1ct.top\n"
            "\texport   QUESTION_WORKBENCH_SECRET=" + "d" * 40 + "\n"
            "QUESTION_WORKBENCH_API_URL=http://question-workbench-api:8100\n"
            "KEEP_LAST=2\n"
        )
        result = deploy_release._remove_env_keys(
            text, deploy_release.LEGACY_WORKBENCH_KEYS
        )
        self.assertEqual(result, "\ufeffKEEP_FIRST=1\nKEEP_LAST=2\n")

    def test_release_without_workbench_configuration_still_renders(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            release = root / "releases" / "v1.2.3"
            release.mkdir(parents=True)
            make_release(release)
            config = root / "config"
            config.mkdir()
            (config / "app.env").write_text(protected_app_env(), encoding="utf-8")
            values = deploy_release.render_environment(
                release, deploy_release.Paths(root=root)
            )
            for key in deploy_release.LEGACY_WORKBENCH_KEYS:
                self.assertNotIn(key, values)
            self.assertFalse((release / ".env.question-workbench").exists())

    def test_legacy_rollback_materials_are_archived_not_deleted(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            legacy = root / "legacy"
            legacy.mkdir()
            bridge = legacy / ".env.question-workbench"
            bridge.write_text(
                "QUESTION_WORKBENCH_SECRET=" + "f" * 40 + "\n", encoding="utf-8"
            )
            compose = legacy / "question-workbench.compose.yml"
            compose.write_text("services:\n  api: {}\n", encoding="utf-8")
            release = root / "releases" / "v1.2.3"
            release.mkdir(parents=True)
            paths = deploy_release.Paths(root=root)
            with patch.object(
                deploy_release,
                "LEGACY_HOST_CONFIG",
                (bridge, compose),
            ), patch.object(
                deploy_release,
                "LEGACY_COMPOSE_FILES",
                (compose,),
            ):
                deploy_release.backup_host_config(paths, release)
                deploy_release.write_legacy_release(
                    paths, release, Mock(run=Mock(return_value="")),
                )
            archived = release / "legacy-config"
            self.assertTrue((archived / ".env.question-workbench").is_file())
            self.assertTrue((archived / "question-workbench.compose.yml").is_file())
            self.assertTrue(bridge.is_file())
            self.assertTrue(compose.is_file())
            listed = (release / "legacy-running" / "compose-files.txt").read_text(
                encoding="utf-8"
            )
            self.assertIn(str(compose), listed)

    def test_nginx_gate_blocks_all_public_api_writes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            nginx = root / "nginx"
            nginx.mkdir()
            original = """server {
    location /api/ {
        proxy_pass http://127.0.0.1:8000/;
    }
}
"""
            (nginx / "zk.str1ct.top.conf").write_text(original, encoding="utf-8")
            runner = Mock()
            paths = dataclasses.replace(
                deploy_release.Paths(root=root),
                nginx_root=nginx,
            )
            with patch.object(deploy_release, "NGINX_FILES", ("zk.str1ct.top.conf",)):
                deploy_release.set_nginx_maintenance(paths, runner, True)
            text = (nginx / "zk.str1ct.top.conf").read_text(encoding="utf-8")
            self.assertEqual(text.count("location"), 2)
            self.assertIn("location = /api/health", text)
            self.assertIn("location /api/", text)
            self.assertIn("return 503", text)
            self.assertIn('add_header Retry-After 60 always;', text)

    def test_first_takeover_recovery_requires_legacy_previous(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            current = root / "releases" / "v1.2.3"
            current.mkdir(parents=True)
            paths = deploy_release.Paths(root=root)
            paths.current.symlink_to(current.resolve(), target_is_directory=True)
            paths.previous.symlink_to(current.resolve(), target_is_directory=True)
            with self.assertRaises(deploy_release.ReleaseError):
                deploy_release.recover_first_takeover(
                    paths, current, deploy_release.CommandRunner()
                )

    def test_first_takeover_recovery_rechecks_runtime_and_rewrites_evidence(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            current = root / "releases" / "v1.2.3"
            legacy = current / "legacy-running"
            legacy.mkdir(parents=True)
            make_release(current, manifest(policy="restore-backup-required"))
            paths = deploy_release.Paths(root=root)
            paths.current.symlink_to(current.resolve(), target_is_directory=True)
            paths.previous.symlink_to(legacy.resolve(), target_is_directory=True)
            runner = deploy_release.CommandRunner()
            with patch.object(deploy_release, "verify_running_digests") as digests, \
                 patch.object(deploy_release, "verify_migration_heads") as migration, \
                 patch.object(
                     deploy_release,
                     "health_check",
                     return_value={"status": "ok"},
                 ) as health, \
                 patch.object(deploy_release, "install_nginx") as nginx, \
                 patch.object(
                     deploy_release,
                     "query_alembic",
                     return_value="0063_deployment_maintenance",
                 ), \
                 patch.object(deploy_release, "write_evidence") as evidence:
                deploy_release.recover_first_takeover(paths, current, runner)
            digests.assert_called_once_with(current, runner)
            migration.assert_called_once_with(current, runner)
            health.assert_called_once_with(paths)
            nginx.assert_called_once_with(paths, current, runner)
            self.assertEqual(evidence.call_args.kwargs["status"], "healthy")
            self.assertEqual(
                evidence.call_args.kwargs["migration"].rollback_policy,
                "restore-backup-required",
            )

    def test_retention_keeps_only_current_and_previous_release(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            releases = root / "releases"
            releases.mkdir()
            for version in ("v1.2.1", "v1.2.2", "v1.2.3"):
                (releases / version).mkdir()
            paths = deploy_release.Paths(root=root)
            paths.current.symlink_to((releases / "v1.2.3").resolve(), target_is_directory=True)
            paths.previous.symlink_to((releases / "v1.2.2").resolve(), target_is_directory=True)
            retained = deploy_release.retain_releases(paths, releases / "v1.2.3")
            self.assertEqual({path.name for path in retained}, {"v1.2.2", "v1.2.3"})
            self.assertFalse((releases / "v1.2.1").exists())
            self.assertTrue((releases / "v1.2.2").exists())
            self.assertTrue((releases / "v1.2.3").exists())

    def test_retention_accepts_first_takeover_legacy_previous(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            releases = root / "releases"
            current = releases / "v1.2.3"
            legacy = current / "legacy-running"
            obsolete = releases / "v1.2.1"
            legacy.mkdir(parents=True)
            obsolete.mkdir()
            (legacy / "containers.txt").write_text("legacy evidence\n", encoding="utf-8")
            paths = deploy_release.Paths(root=root)
            paths.current.symlink_to(current.resolve(), target_is_directory=True)
            paths.previous.symlink_to(legacy.resolve(), target_is_directory=True)
            retained = deploy_release.retain_releases(paths, current)
            self.assertEqual({path.name for path in retained}, {"v1.2.3", "legacy-running"})
            self.assertFalse(obsolete.exists())
            self.assertTrue((legacy / "containers.txt").is_file())

    def test_drain_waits_for_active_tasks_before_stopping_workers(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            current = root / "releases" / "v1.2.2"
            current.mkdir(parents=True)
            paths = deploy_release.Paths(root=root)
            paths.current.symlink_to(current.resolve(), target_is_directory=True)
            runner = Mock()
            states = iter([1, 0])

            def active(*_args):
                try:
                    return next(states)
                except StopIteration:
                    return 0

            with patch.object(deploy_release, "celery_active_tasks", side_effect=active), patch.object(deploy_release.time, "sleep") as sleep, patch.object(
                deploy_release, "stop_current_workers"
            ) as stop:
                deploy_release.drain_workers(paths, runner)
            self.assertEqual(sleep.call_count, 1)
            stop.assert_called_once_with(paths, runner)

    def test_running_digest_check_rejects_mismatched_container(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            release = root / "releases" / "v1.2.3"
            release.mkdir(parents=True)
            make_release(release)
            paths = deploy_release.Paths(root=root)
            paths.current.symlink_to(release.resolve(), target_is_directory=True)
            runner = Mock()
            runner.run.side_effect = ["container-id", '["registry.example.test/org/zhiku-api@sha256:' + "b" * 64 + '"]']
            with patch.object(deploy_release, "current_compose_args", return_value=["docker", "compose"]):
                with self.assertRaises(deploy_release.ReleaseError):
                    deploy_release.confirm_running_digests(paths, runner)

    def _deploy_harness(self, root: Path, *, policy="automatic-app-rollback"):
        release = root / "releases" / "v1.2.3"
        release.mkdir(parents=True)
        payload = manifest(policy=policy)
        make_release(release, payload)
        previous = root / "releases" / "v1.2.2"
        previous.mkdir()
        make_release(previous, manifest(version="v1.2.2"))
        paths = deploy_release.Paths(root=root)
        paths.current.symlink_to(previous.resolve(), target_is_directory=True)
        return release, previous, paths, payload

    def test_maintenance_enable_failure_stops_before_migration_and_switch(self):
        with tempfile.TemporaryDirectory() as tmp:
            release, previous, paths, payload = self._deploy_harness(Path(tmp))
            with patch.object(deploy_release, "load_manifest", return_value=payload), \
                 patch.object(deploy_release, "verify_checksums"), \
                 patch.object(deploy_release, "render_environment"), \
                 patch.object(deploy_release, "backup_host_config"), \
                 patch.object(deploy_release, "drain_workers") as drain, \
                 patch.object(deploy_release, "migration_state") as migration, \
                 patch.object(deploy_release, "switch_links") as switch, \
                 patch.object(deploy_release, "compose_up") as compose, \
                 patch.object(deploy_release, "write_evidence"):
                with self.assertRaises(deploy_release.ReleaseError):
                    deploy_release.transactional_deploy(
                        paths,
                        release,
                        deploy_release.CommandRunner(),
                        health_check=lambda _: {"status": "ok"},
                        maintenance_on=lambda _: (_ for _ in ()).throw(
                            deploy_release.ReleaseError("maintenance unavailable")
                        ),
                        maintenance_off=lambda *_args, **_kwargs: None,
                        migrate=lambda _: None,
                        has_migration=True,
                    )
            drain.assert_not_called()
            migration.assert_not_called()
            switch.assert_not_called()
            compose.assert_not_called()
            self.assertEqual(paths.current.resolve(), previous.resolve())

    def test_rehearsal_failure_does_not_migrate_switch_or_clear_maintenance(self):
        with tempfile.TemporaryDirectory() as tmp:
            release, _, paths, payload = self._deploy_harness(Path(tmp))
            events = []
            with patch.object(deploy_release, "load_manifest", return_value=payload), \
                 patch.object(deploy_release, "verify_checksums"), \
                 patch.object(deploy_release, "render_environment"), \
                 patch.object(deploy_release, "backup_host_config"), \
                 patch.object(deploy_release, "drain_workers"), \
                 patch.object(deploy_release, "migration_state", return_value=deploy_release.MigrationState("0062_old", payload["alembic_head"], True)), \
                 patch.object(deploy_release, "create_backup", return_value=release / "backup.dump"), \
                 patch.object(deploy_release, "verify_backup_copy"), \
                 patch.object(deploy_release, "switch_links") as switch, \
                 patch.object(deploy_release, "compose_up") as compose, \
                 patch.object(deploy_release, "write_evidence"):
                with self.assertRaises(deploy_release.ReleaseError):
                    deploy_release.transactional_deploy(
                        paths,
                        release,
                        deploy_release.CommandRunner(),
                        health_check=lambda _: {"status": "ok"},
                        maintenance_on=lambda _: events.append("maintenance-on"),
                        maintenance_off=lambda *_args, **_kwargs: events.append("maintenance-off"),
                        migrate=lambda _: events.append("migrate"),
                        rehearse=lambda *_args: (_ for _ in ()).throw(
                            deploy_release.ReleaseError("rehearsal failed")
                        ),
                        has_migration=True,
                    )
            self.assertEqual(events, ["maintenance-on"])
            switch.assert_not_called()
            compose.assert_not_called()

    def test_compatible_health_failure_reopens_maintenance_and_checks_rollback(self):
        with tempfile.TemporaryDirectory() as tmp:
            release, previous, paths, payload = self._deploy_harness(Path(tmp))
            events = []
            health_calls = 0

            def switch(_paths, target):
                (root / "current").unlink()
                (root / "current").symlink_to(target.resolve(), target_is_directory=True)
                return previous

            def health(_paths):
                nonlocal health_calls
                health_calls += 1
                events.append(f"health-{health_calls}")
                if health_calls == 1:
                    raise deploy_release.ReleaseError("new release health failed")
                return {"status": "ok"}

            root = Path(tmp)
            with patch.object(deploy_release, "load_manifest", return_value=payload), \
                 patch.object(deploy_release, "verify_checksums"), \
                 patch.object(deploy_release, "render_environment"), \
                 patch.object(deploy_release, "backup_host_config"), \
                 patch.object(deploy_release, "drain_workers"), \
                 patch.object(deploy_release, "migration_state", return_value=deploy_release.MigrationState("0062_old", payload["alembic_head"], True)), \
                 patch.object(deploy_release, "create_backup", return_value=release / "backup.dump"), \
                 patch.object(deploy_release, "verify_backup_copy"), \
                 patch.object(deploy_release, "rehearse_migration"), \
                 patch.object(deploy_release, "switch_links", side_effect=switch), \
                 patch.object(deploy_release, "changed_services", return_value=("web",)), \
                 patch.object(deploy_release, "compose_up"), \
                 patch.object(deploy_release, "verify_migration_heads"), \
                 patch.object(deploy_release, "install_nginx"), \
                 patch.object(deploy_release, "rollback", side_effect=lambda *_args: events.append("rollback")), \
                 patch.object(deploy_release, "write_evidence") as evidence:
                with self.assertRaises(deploy_release.ReleaseError):
                    deploy_release.transactional_deploy(
                        paths,
                        release,
                        deploy_release.CommandRunner(),
                        health_check=health,
                        maintenance_on=lambda *_args: events.append("maintenance-on"),
                        maintenance_off=lambda *_args, **_kwargs: events.append("maintenance-off"),
                        migrate=lambda _: events.append("migrate"),
                        has_migration=True,
                    )
            self.assertIn("rollback", events)
            self.assertEqual(
                events,
                [
                    "maintenance-on",
                    "migrate",
                    "maintenance-off",
                    "health-1",
                    "maintenance-on",
                    "rollback",
                    "maintenance-off",
                    "health-2",
                ],
            )
            self.assertFalse((release / "manual-maintenance-release-required").exists())
            self.assertEqual(evidence.call_args_list[-1].kwargs["status"], "failed")

    def test_restore_backup_policy_health_failure_keeps_new_release_link(self):
        with tempfile.TemporaryDirectory() as tmp:
            release, previous, paths, payload = self._deploy_harness(
                Path(tmp), policy="restore-backup-required"
            )

            def switch(_paths, target):
                paths.current.unlink()
                paths.current.symlink_to(target.resolve(), target_is_directory=True)
                return previous

            with patch.object(deploy_release, "load_manifest", return_value=payload), \
                 patch.object(deploy_release, "verify_checksums"), \
                 patch.object(deploy_release, "render_environment"), \
                 patch.object(deploy_release, "backup_host_config"), \
                 patch.object(deploy_release, "drain_workers"), \
                 patch.object(deploy_release, "verify_migration_heads"), \
                 patch.object(deploy_release, "install_nginx"), \
                 patch.object(deploy_release, "migration_state", return_value=deploy_release.MigrationState(
                     "0062_old", payload["alembic_head"], True,
                     "restore-backup-required", "manifest",
                 )), \
                 patch.object(deploy_release, "create_backup", return_value=release / "backup.dump"), \
                 patch.object(deploy_release, "verify_backup_copy"), \
                 patch.object(deploy_release, "rehearse_migration"), \
                 patch.object(deploy_release, "switch_links", side_effect=switch), \
                 patch.object(deploy_release, "changed_services", return_value=("web",)), \
                 patch.object(deploy_release, "compose_up"), \
                 patch.object(deploy_release, "restore_previous_link") as restore, \
                 patch.object(deploy_release, "rollback") as rollback, \
                 patch.object(deploy_release, "write_evidence"):
                with self.assertRaises(deploy_release.ReleaseError):
                    deploy_release.transactional_deploy(
                        paths,
                        release,
                        deploy_release.CommandRunner(),
                        health_check=lambda _: (_ for _ in ()).throw(
                            deploy_release.ReleaseError("health failed")
                        ),
                        maintenance_on=lambda _: None,
                        maintenance_off=lambda *_args, **_kwargs: None,
                        migrate=lambda _: None,
                        has_migration=True,
                    )
            restore.assert_not_called()
            rollback.assert_not_called()
            self.assertEqual(paths.current.resolve(), release.resolve())
            self.assertTrue((release / "manual-recovery-required").is_file())

    def test_restore_policy_blocks_rollback_even_without_pending_migration(self):
        """current==head 时也必须服从本次部署的实际回滚策略。"""
        with tempfile.TemporaryDirectory() as tmp:
            release, previous, paths, payload = self._deploy_harness(Path(tmp))

            def switch(_paths, target):
                paths.current.unlink()
                paths.current.symlink_to(target.resolve(), target_is_directory=True)
                return previous

            with patch.object(deploy_release, "load_manifest", return_value=payload), \
                 patch.object(deploy_release, "verify_checksums"), \
                 patch.object(deploy_release, "render_environment"), \
                 patch.object(deploy_release, "backup_host_config"), \
                 patch.object(deploy_release, "drain_workers"), \
                 patch.object(
                     deploy_release,
                     "migration_state",
                     return_value=deploy_release.MigrationState(
                         payload["alembic_head"],
                         payload["alembic_head"],
                         False,
                         "restore-backup-required",
                         "alembic",
                     ),
                 ), \
                 patch.object(deploy_release, "changed_services", return_value=("web",)), \
                 patch.object(deploy_release, "switch_links", side_effect=switch), \
                 patch.object(deploy_release, "compose_up"), \
                 patch.object(deploy_release, "verify_migration_heads"), \
                 patch.object(deploy_release, "install_nginx"), \
                 patch.object(deploy_release, "restore_previous_link") as restore, \
                 patch.object(deploy_release, "rollback") as rollback, \
                 patch.object(deploy_release, "write_evidence"):
                with self.assertRaises(deploy_release.ReleaseError):
                    deploy_release.transactional_deploy(
                        paths,
                        release,
                        deploy_release.CommandRunner(),
                        health_check=lambda _: (_ for _ in ()).throw(
                            deploy_release.ReleaseError("health failed")
                        ),
                        maintenance_on=lambda _: None,
                        maintenance_off=lambda *_args, **_kwargs: None,
                        migrate=lambda _: None,
                        has_migration=False,
                    )
            rollback.assert_not_called()
            restore.assert_not_called()
            self.assertEqual(paths.current.resolve(), release.resolve())
            self.assertTrue((release / "manual-recovery-required").is_file())

    def test_nginx_install_failure_restores_prior_configuration_and_rolls_back(self):
        with tempfile.TemporaryDirectory() as tmp:
            release, previous, paths, payload = self._deploy_harness(Path(tmp))
            nginx_root = Path(tmp) / "nginx"
            nginx_root.mkdir()
            for name in deploy_release.NGINX_FILES:
                (nginx_root / name).write_text("# previous\n", encoding="utf-8")
            paths = dataclasses.replace(paths, nginx_root=nginx_root)
            events = []
            with patch.object(deploy_release, "load_manifest", return_value=payload), \
                 patch.object(deploy_release, "verify_checksums"), \
                 patch.object(deploy_release, "render_environment"), \
                 patch.object(deploy_release, "backup_host_config"), \
                 patch.object(deploy_release, "drain_workers"), \
                 patch.object(deploy_release, "migration_state", return_value=deploy_release.MigrationState(payload["alembic_head"], payload["alembic_head"], False)), \
                 patch.object(deploy_release, "changed_services", return_value=("web",)), \
                 patch.object(deploy_release, "switch_links", return_value=previous), \
                 patch.object(deploy_release, "compose_up"), \
                 patch.object(deploy_release, "health_check", return_value={"status": "ok"}), \
                 patch.object(deploy_release, "verify_migration_heads"), \
                 patch.object(deploy_release, "install_nginx", side_effect=deploy_release.ReleaseError("nginx failed")), \
                 patch.object(deploy_release, "restore_nginx", side_effect=lambda *_: events.append("nginx-restore")), \
                 patch.object(deploy_release, "rollback", side_effect=lambda *_: events.append("rollback")), \
                 patch.object(deploy_release, "write_evidence"):
                with self.assertRaises(deploy_release.ReleaseError):
                    deploy_release.transactional_deploy(
                        paths,
                        release,
                        deploy_release.CommandRunner(),
                        health_check=lambda _: {"status": "ok"},
                        maintenance_on=lambda _: None,
                        maintenance_off=lambda *_args, **_kwargs: None,
                        migrate=lambda _: None,
                        has_migration=False,
                    )
            self.assertEqual(events, ["nginx-restore", "rollback"])

    def test_duplicate_release_is_rejected_before_validation(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            incoming = root / "incoming" / "v1.2.3"
            incoming.mkdir(parents=True)
            make_release(incoming)
            (root / "releases" / "v1.2.3").mkdir(parents=True)
            paths = deploy_release.Paths(root=root)
            with patch.object(deploy_release, "verify_checksums") as verify:
                with self.assertRaises(deploy_release.ReleaseError):
                    deploy_release.deploy_release(
                        paths, incoming, deploy_release.CommandRunner()
                    )
            verify.assert_not_called()

    def test_protected_configuration_missing_fails_before_switch(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            release = root / "releases" / "v1.2.3"
            release.mkdir(parents=True)
            make_release(release)
            paths = deploy_release.Paths(root=root)
            with patch.object(deploy_release, "switch_links") as switch:
                with self.assertRaises(deploy_release.ReleaseError):
                    deploy_release.render_environment(release, paths)
            switch.assert_not_called()


def write_versions(release: Path, entries: dict[str, tuple[str | None, bool]]) -> None:
    """用最小 Alembic 文件替换 release 内的版本图，供回滚策略测试。"""
    versions = release / "alembic" / "versions"
    if versions.exists():
        shutil.rmtree(versions)
    versions.mkdir(parents=True)
    for revision, (down, marked) in entries.items():
        lines = [
            f'revision = "{revision}"',
            f"down_revision = {down!r}",
            "branch_labels = depends_on = None",
        ]
        if marked:
            lines.append("RESTORE_BACKUP_REQUIRED = True")
        (versions / f"{revision}.py").write_text(
            "\n".join(lines) + "\n", encoding="utf-8"
        )


class DestructiveMigrationPolicyTests(unittest.TestCase):
    def release_pair(self, root: Path, *, incoming_head: str, previous_head: str):
        incoming = root / "releases" / "v1.2.3"
        incoming.mkdir(parents=True)
        make_release(
            incoming, {**manifest(), "alembic_head": incoming_head}
        )
        previous = root / "releases" / "v1.2.2"
        previous.mkdir(parents=True)
        make_release(
            previous,
            {**manifest(version="v1.2.2"), "alembic_head": previous_head},
        )
        return incoming, previous

    def state(self, release: Path, previous: Path, current: str | None):
        with patch.object(deploy_release, "query_alembic", return_value=current):
            return deploy_release.migration_state(
                release, deploy_release.CommandRunner(), previous
            )

    def test_destructive_revision_pending_forces_restore(self):
        with tempfile.TemporaryDirectory() as tmp:
            incoming, previous = self.release_pair(
                Path(tmp),
                incoming_head="0084_remove_question_workbench",
                previous_head="0083_skill_presets",
            )
            write_versions(
                incoming,
                {
                    "0083_skill_presets": (None, False),
                    "0084_remove_question_workbench": ("0083_skill_presets", True),
                },
            )
            state = self.state(incoming, previous, "0083_skill_presets")
            self.assertTrue(state.has_migration)
            self.assertEqual(
                state.rollback_policy, "restore-backup-required"
            )

    def test_cross_version_release_still_detects_the_destructive_revision(self):
        with tempfile.TemporaryDirectory() as tmp:
            incoming, previous = self.release_pair(
                Path(tmp),
                incoming_head="0086_later",
                previous_head="0082_knowledge_originals",
            )
            write_versions(
                incoming,
                {
                    "0082_knowledge_originals": (None, False),
                    "0083_skill_presets": ("0082_knowledge_originals", False),
                    "0084_remove_question_workbench": (
                        "0083_skill_presets",
                        True,
                    ),
                    "0086_later": ("0084_remove_question_workbench", False),
                },
            )
            state = self.state(incoming, previous, "0082_knowledge_originals")
            self.assertEqual(
                state.rollback_policy, "restore-backup-required"
            )

    def test_later_additive_migration_allows_automatic_rollback(self):
        with tempfile.TemporaryDirectory() as tmp:
            incoming, previous = self.release_pair(
                Path(tmp),
                incoming_head="0085_additive",
                previous_head="0084_remove_question_workbench",
            )
            write_versions(
                incoming,
                {
                    "0083_skill_presets": (None, False),
                    "0084_remove_question_workbench": ("0083_skill_presets", True),
                    "0085_additive": ("0084_remove_question_workbench", False),
                },
            )
            state = self.state(
                incoming, previous, "0084_remove_question_workbench"
            )
            self.assertEqual(
                state.rollback_policy, "automatic-app-rollback"
            )

    def test_unknown_database_revision_fails_closed(self):
        with tempfile.TemporaryDirectory() as tmp:
            incoming, previous = self.release_pair(
                Path(tmp),
                incoming_head="0084_remove_question_workbench",
                previous_head="0083_skill_presets",
            )
            write_versions(
                incoming,
                {
                    "0083_skill_presets": (None, False),
                    "0084_remove_question_workbench": ("0083_skill_presets", True),
                },
            )
            for current in (None, "unknown_revision"):
                with self.subTest(current=current):
                    state = self.state(incoming, previous, current)
                    self.assertEqual(
                        state.rollback_policy, "restore-backup-required"
                    )

    def test_explicit_restore_policy_is_not_relaxed(self):
        with tempfile.TemporaryDirectory() as tmp:
            incoming, previous = self.release_pair(
                Path(tmp),
                incoming_head="0084_remove_question_workbench",
                previous_head="0084_remove_question_workbench",
            )
            payload = json.loads((incoming / "release.json").read_text())
            payload["database_rollback"] = "restore-backup-required"
            (incoming / "release.json").write_text(
                json.dumps(payload), encoding="utf-8"
            )
            write_versions(
                incoming,
                {
                    "0083_skill_presets": (None, False),
                    "0084_remove_question_workbench": ("0083_skill_presets", True),
                },
            )
            state = self.state(
                incoming, previous, "0084_remove_question_workbench"
            )
            self.assertEqual(
                state.rollback_policy, "restore-backup-required"
            )

    def test_evidence_records_the_effective_policy(self):
        with tempfile.TemporaryDirectory() as tmp:
            release = Path(tmp) / "release"
            release.mkdir()
            make_release(release)
            with patch.object(
                deploy_release, "runtime_evidence_for", return_value={}
            ):
                deploy_release.write_evidence(
                    release,
                    status="failed",
                    manifest=manifest(),
                    migration=deploy_release.MigrationState(
                        "0083_skill_presets",
                        "0084_remove_question_workbench",
                        True,
                        "restore-backup-required",
                    ),
                    backup=None,
                    nginx=None,
                    health=None,
                    error="migration failed",
                )
            evidence = json.loads(
                (release / "evidence.json").read_text(encoding="utf-8")
            )
            self.assertEqual(
                evidence["database_rollback"], "restore-backup-required"
            )
            self.assertIsNone(evidence["rollback_commands"]["application"])
            self.assertIn("Restore", evidence["rollback_command"])


class ManualRollbackPolicyTests(unittest.TestCase):
    def release_pair(self, root: Path):
        failed = root / "releases" / "v1.2.3"
        failed.mkdir(parents=True)
        make_release(
            failed,
            {**manifest(), "alembic_head": "0084_remove_question_workbench"},
        )
        write_versions(
            failed,
            {
                "0083_skill_presets": (None, False),
                "0084_remove_question_workbench": ("0083_skill_presets", True),
            },
        )
        previous = root / "releases" / "v1.2.2"
        previous.mkdir()
        make_release(
            previous,
            {**manifest(version="v1.2.2"), "alembic_head": "0083_skill_presets"},
        )
        (failed / "evidence.json").write_text(
            json.dumps(
                {
                    "database_rollback": "automatic-app-rollback",
                    "rollback_policy_source": "alembic",
                }
            ),
            encoding="utf-8",
        )
        return failed, previous

    def test_stale_automatic_evidence_cannot_bypass_recomputed_policy(self):
        with tempfile.TemporaryDirectory() as tmp:
            failed, previous = self.release_pair(Path(tmp))
            with patch.object(
                deploy_release,
                "query_alembic",
                return_value="0084_remove_question_workbench",
            ):
                with self.assertRaisesRegex(
                    deploy_release.ReleaseError,
                    "not at the previous release revision",
                ):
                    deploy_release.verify_manual_rollback(
                        failed, previous, deploy_release.CommandRunner()
                    )

    def test_marker_forced_restore_allows_rollback_after_db_restore(self):
        with tempfile.TemporaryDirectory() as tmp:
            failed, previous = self.release_pair(Path(tmp))
            with patch.object(
                deploy_release,
                "query_alembic",
                return_value="0083_skill_presets",
            ):
                deploy_release.verify_manual_rollback(
                    failed, previous, deploy_release.CommandRunner()
                )

    def test_manifest_restore_policy_is_never_relaxed(self):
        with tempfile.TemporaryDirectory() as tmp:
            failed, previous = self.release_pair(Path(tmp))
            payload = json.loads((failed / "release.json").read_text())
            payload["database_rollback"] = "restore-backup-required"
            (failed / "release.json").write_text(
                json.dumps(payload), encoding="utf-8"
            )
            with patch.object(
                deploy_release,
                "query_alembic",
                return_value="0083_skill_presets",
            ):
                with self.assertRaisesRegex(
                    deploy_release.ReleaseError,
                    "explicit database rollback policy",
                ):
                    deploy_release.verify_manual_rollback(
                        failed, previous, deploy_release.CommandRunner()
                    )

    def test_rollback_action_rejects_evidence_from_another_release(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            failed = root / "releases" / "v1.2.3"
            failed.mkdir(parents=True)
            make_release(failed)
            other = root / "releases" / "v1.2.2"
            other.mkdir()
            make_release(other, manifest(version="v1.2.2"))
            paths = deploy_release.Paths(root=root)
            paths.current.symlink_to(failed.resolve(), target_is_directory=True)
            paths.previous.symlink_to(other.resolve(), target_is_directory=True)
            stderr = io.StringIO()
            with patch.object(deploy_release, "Paths", return_value=paths), \
                 patch.object(
                     deploy_release, "verify_manual_rollback"
                 ) as verify, \
                 contextlib.redirect_stderr(stderr):
                code = deploy_release.main(
                    ["deploy_release.py", "rollback", str(other)]
                )
            self.assertEqual(code, 1)
            self.assertIn(
                "only valid for the current failed release", stderr.getvalue()
            )
            verify.assert_not_called()


if __name__ == "__main__":
    unittest.main()
