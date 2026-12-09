import unittest
from pathlib import Path


class RollbackWrapperTests(unittest.TestCase):
    def setUp(self):
        self.deploy = Path(__file__).resolve().parents[1]
        self.wrapper = (self.deploy / "bin" / "rollback").read_text(
            encoding="utf-8"
        )

    def test_wrapper_only_dispatches_the_current_release(self):
        """旧版本参数不能得到不同 release 自带的 Python。"""
        self.assertIn('current=$(readlink -f /opt/zhiku/current)', self.wrapper)
        self.assertIn('[ "$release" != "$current" ]', self.wrapper)
        self.assertIn('rollback target is not the current release', self.wrapper)
        self.assertIn(
            '/usr/bin/python3 "$current/deploy_release.py" rollback "$current"',
            self.wrapper,
        )
        self.assertNotIn('"$release/deploy_release.py"', self.wrapper)

    def test_wrapper_rejects_path_like_versions(self):
        self.assertIn("^v[0-9]+\\.[0-9]+\\.[0-9]+$", self.wrapper)
        self.assertIn("invalid version", self.wrapper)

    def test_wrapper_guards_legacy_current_without_protection_module(self):
        """旧 current 无迁移保护时，只有 DB 仍等于其 head 才允许回切。"""
        self.assertIn('[ ! -f "$current/alembic_protection.py" ]', self.wrapper)
        self.assertIn("SELECT version_num FROM alembic_version", self.wrapper)
        self.assertIn('"$observed" != "$expected"', self.wrapper)

    def test_runner_does_not_install_the_wrapper(self):
        """既有主机不执行新包 run_release.sh，安装必须放在生产事务里。"""
        runner = (self.deploy / "run_release.sh").read_text(encoding="utf-8")
        self.assertNotIn(".rollback", runner)


if __name__ == "__main__":
    unittest.main()
