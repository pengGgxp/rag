"""题库工作台存储安全加固的回归测试。

覆盖范围：
* 拒绝 U+FFFE/U+FFFF/孤立代理项，CLI/HTTP 均返回结构化错误；
* 文件系统不支持文件锁时拒绝写入（``storage_error``），health 明确报告；
* 试卷快照索引提交失败时回滚文件，health 报告未被索引的孤儿快照；
* ``state.json`` 被其他进程改写后，拒绝用过期内存状态覆盖。

运行方式（在插件根目录）::

    python -m unittest discover -s tests -v
"""

from __future__ import annotations

import copy
import errno
import http.client
import json
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

PLUGIN_ROOT = Path(__file__).resolve().parent.parent
if str(PLUGIN_ROOT) not in sys.path:
    sys.path.insert(0, str(PLUGIN_ROOT))

from app import core, journal  # noqa: E402
from app.core import QWError, QuestionWorkbench  # noqa: E402
from app.server import create_server  # noqa: E402

# XML 1.0 不允许的非字符与无法编码为 UTF-8 的孤立代理项。
UNSAFE_CHARACTERS = ("\ufffe", "\uffff", "\ud800", "\udfff")


def _assert_safe_text(testcase: unittest.TestCase, value: str) -> None:
    """断言文本不含会被 JSON/UTF-8/XML 拒绝的字符。"""
    for char in str(value):
        codepoint = ord(char)
        testcase.assertFalse(
            0xD800 <= codepoint <= 0xDFFF,
            f"文本仍包含孤立代理项 U+{codepoint:04X}：{value!r}",
        )
        testcase.assertNotIn(
            codepoint, (0xFFFE, 0xFFFF),
            f"文本仍包含非字符 U+{codepoint:04X}：{value!r}",
        )


class StorageHardeningTestCase(unittest.TestCase):
    """为每个测试准备独立数据目录的基类。"""

    def setUp(self) -> None:
        self._tempdir = tempfile.TemporaryDirectory(prefix="qw-storage-")
        self.addCleanup(self._tempdir.cleanup)
        self.data_dir = Path(self._tempdir.name) / "data"
        self.workbench = QuestionWorkbench(self.data_dir)

    def create_question(self, **overrides):
        """创建一道便于断言的测试题目。"""
        payload = {
            "title": "勾股定理",
            "stem": "勾股定理的适用条件是什么？",
            "answer": "直角三角形两条直角边的平方和等于斜边的平方。",
            "tags": ["数学", "几何"],
            "difficulty": 3,
        }
        payload.update(overrides)
        return self.workbench.create_question(payload)["question"]

    def create_paper(self, question_ids, **overrides):
        """创建一份测试试卷快照。"""
        payload = {"title": "存储测试试卷", "question_ids": list(question_ids)}
        payload.update(overrides)
        return self.workbench.create_paper(payload)["paper"]

    def assert_qw_error(self, code, func, *args, **kwargs):
        """断言调用抛出指定业务错误，并返回错误对象。"""
        with self.assertRaises(QWError) as context:
            func(*args, **kwargs)
        self.assertEqual(context.exception.code, code)
        return context.exception

    def run_cli(self, *arguments, data_dir=None):
        """以子进程运行 CLI，返回 ``(退出码, JSON, stderr)``。"""
        command = [
            sys.executable,
            str(PLUGIN_ROOT / "app" / "cli.py"),
            "--data-dir",
            str(data_dir or self.data_dir),
            *arguments,
        ]
        result = subprocess.run(
            command, cwd=str(PLUGIN_ROOT), capture_output=True, text=True,
            encoding="utf-8", timeout=60,
        )
        payload = json.loads(result.stdout) if result.stdout.strip() else None
        return result.returncode, payload, result.stderr

    @staticmethod
    def _patch_unsupported_lock():
        """模拟文件系统不支持文件锁（errno.ENOLCK）。"""
        return mock.patch.object(
            core._FileLock, "_acquire",
            side_effect=OSError(errno.ENOLCK, "测试模拟：文件系统不支持文件锁"),
        )

    def _orphan_paper_path(self, paper_id: str = "p_ffffffffffffffff") -> Path:
        return self.data_dir / "papers" / f"{paper_id}.json"


class UnicodeHardeningTest(StorageHardeningTestCase):
    """非法 Unicode 字符必须在入口被拒绝。"""

    def test_rejects_unsafe_characters_in_question_text_fields(self):
        for field in ("title", "stem", "answer", "analysis", "source"):
            for bad in UNSAFE_CHARACTERS:
                payload = {field: f"内容{bad}"}
                if field != "stem":
                    payload["stem"] = "合法题干"
                error = self.assert_qw_error(
                    "invalid_request", self.workbench.create_question, payload,
                )
                self.assertEqual(error.status, 400)
                self.assertEqual(error.details["field"], field)
                self.assertRegex(error.details["codepoint"], r"^U\+[0-9A-F]{4}$")
        # 所有非法输入都应被拒绝，不能留下题目或坏字符。
        self.assertEqual(self.workbench.list_questions()["total"], 0)
        # 状态以不可变提交保存：逐条确认提交文件里都没有坏字符。
        commits = sorted((self.data_dir / "commits").glob("*.json"))
        self.assertTrue(commits)
        for commit in commits:
            state_text = commit.read_text(encoding="utf-8")
            json.loads(state_text)
            _assert_safe_text(self, state_text)

    def test_rejects_unsafe_characters_in_tags(self):
        for tags in (["数学\ufffe"], ["数学", "几何\ud800"], "数学,几何\uffff"):
            error = self.assert_qw_error(
                "invalid_request", self.workbench.create_question,
                {"stem": "合法题干", "tags": tags},
            )
            self.assertEqual(error.details["field"], "tags")
        self.assertEqual(self.workbench.list_questions()["total"], 0)

    def test_rejects_unsafe_character_in_unknown_field_name(self):
        error = self.assert_qw_error(
            "invalid_request", self.workbench.create_question,
            {"stem": "合法题干", "\ud800": 1},
        )
        # 错误信息本身必须可安全编码，不能把代理项原样回显给调用方。
        message = error.message
        _assert_safe_text(self, message)
        for name in error.details["fields"]:
            _assert_safe_text(self, name)
        encoded = json.dumps(error.as_error(), ensure_ascii=False).encode("utf-8")
        self.assertIn(b"invalid_request", encoded)

    def test_rejects_unsafe_characters_in_paper_and_search_inputs(self):
        question = self.create_question()
        for field, value in (
            ("title", "试卷\ufffe"),
            ("instructions", "说明\ud800"),
            ("question_ids", ["\uffff"]),
        ):
            payload = {"title": "合法标题", "question_ids": [question["id"]]}
            payload[field] = value
            error = self.assert_qw_error(
                "invalid_request", self.workbench.create_paper, payload,
            )
            self.assertEqual(error.status, 400)
        self.assertEqual(self.workbench.list_papers()["total"], 0)
        self.assertEqual(list((self.data_dir / "papers").glob("*.json")), [])

        for bad in UNSAFE_CHARACTERS:
            self.assert_qw_error("invalid_request", self.workbench.list_questions,
                                 query=f"关键词{bad}")

    def test_existing_state_with_unsafe_characters_is_storage_error(self):
        question = self.create_question()
        # 旧版 state.json 不再被写入，但它的可读性仍必须被校验：把一份带坏字符的
        # 旧文件放回数据目录，相当于用户手工回退或外部编辑。
        state_path = self.data_dir / "state.json"
        broken = json.dumps({
            "schema_version": 1,
            "questions": [{"id": question["id"], "stem": "勾股\ufffe"}],
            "papers": [],
            "idempotency": {},
        }, ensure_ascii=True)
        state_path.write_text(broken, encoding="utf-8")
        broken_bytes = state_path.read_bytes()
        workbench = QuestionWorkbench(self.data_dir)
        error = self.assert_qw_error("storage_error", workbench.health)
        self.assertIn("不可用", error.message)
        self.assert_qw_error("storage_error", workbench.list_questions)
        self.assert_qw_error("storage_error", workbench.get_question, question["id"])
        self.assertEqual(state_path.read_bytes(), broken_bytes)

    def test_cli_returns_structured_errors_for_unsafe_unicode(self):
        cases = [
            '{"stem": "题目\\ud800"}',
            '{"stem": "题目\\uffff"}',
            '{"stem": "合法题干", "\\ud800": 1}',
        ]
        for payload_text in cases:
            code, payload, stderr = self.run_cli(
                "question", "create", "--payload", payload_text,
            )
            self.assertEqual(code, 2, stderr)
            self.assertFalse(payload["ok"])
            self.assertEqual(payload["error"]["code"], "invalid_request")
            _assert_safe_text(self, payload["error"]["message"])

        code, payload, stderr = self.run_cli("question", "list")
        self.assertEqual(code, 0, stderr)
        self.assertEqual(payload["data"]["total"], 0)

    def test_http_returns_structured_errors_for_unsafe_unicode(self):
        server = create_server("127.0.0.1", 0, self.workbench)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()

        def request(method, path, body=None):
            connection = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
            raw = json.dumps(body, ensure_ascii=True).encode("utf-8") if body is not None else None
            headers = {"Content-Type": "application/json; charset=utf-8"} if raw else {}
            try:
                connection.request(method, path, body=raw, headers=headers)
                response = connection.getresponse()
                response_raw = response.read()
                return response.status, json.loads(response_raw.decode("utf-8"))
            finally:
                connection.close()

        try:
            attempts = [
                ("POST", "/api/questions", {"stem": "题目\ud800"}),
                ("POST", "/api/questions", {"stem": "题目\uffff"}),
                ("POST", "/api/questions", {"stem": "合法题干", "\ud800": 1}),
                ("POST", "/api/papers", {"title": "试卷\ufffe",
                                          "question_ids": ["q_0000000000000000"]}),
                ("GET", "/api/questions?q=%EF%BF%BE", None),
            ]
            for method, path, body in attempts:
                status, payload = request(method, path, body=body)
                self.assertEqual(status, 400, (method, path))
                self.assertFalse(payload["ok"])
                self.assertEqual(payload["error"]["code"], "invalid_request")
                _assert_safe_text(self, payload["error"]["message"])

            status, payload = request("GET", "/api/health")
            self.assertEqual(status, 200)
            self.assertEqual(payload["data"]["status"], "ok")
            self.assertEqual(payload["data"]["question_count"], 0)
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=5)


class LockUnsupportedTest(StorageHardeningTestCase):
    """文件系统不支持文件锁时必须 fail-closed，而不是静默写入。"""

    def test_health_reports_unsupported_lock_and_writes_return_storage_error(self):
        question = self.create_question()
        commits_dir = self.data_dir / "commits"
        original_commits = {
            path.name: path.read_bytes() for path in commits_dir.glob("*.json")
        }
        self.assertTrue(original_commits)
        with self._patch_unsupported_lock():
            workbench = QuestionWorkbench(self.data_dir)
            health = workbench.health()
            self.assertEqual(health["status"], "degraded")
            self.assertEqual(health["storage_lock"], "unsupported")
            self.assertFalse(health["storage_writable"])
            self.assertTrue(health["storage_lock_reason"])
            self.assertTrue(health["state_file_present"])

            self.assert_qw_error("storage_error", workbench.create_question,
                                 {"stem": "不应写入"})
            self.assert_qw_error("storage_error", workbench.update_question,
                                 question["id"], {"answer": "不应写入"}, 1)
            self.assert_qw_error("storage_error", workbench.delete_question,
                                 question["id"], 1)
            self.assert_qw_error(
                "storage_error", workbench.create_paper,
                {"title": "不应写入", "question_ids": [question["id"]]},
            )
            # 只读路径仍可排查数据，但绝不能改动状态文件。
            self.assertEqual(workbench.list_questions()["total"], 1)
            self.assertEqual(
                {path.name: path.read_bytes() for path in commits_dir.glob("*.json")},
                original_commits,
            )
            self.assertEqual(list((self.data_dir / "papers").glob("*.json")), [])

    def test_fresh_data_dir_is_not_initialized_without_lock(self):
        versions_root = Path(self._tempdir.name) / "fresh-without-lock"
        with self._patch_unsupported_lock():
            workbench = QuestionWorkbench(versions_root)
            health = workbench.health()
            self.assertEqual(health["status"], "degraded")
            self.assertEqual(health["storage_lock"], "unsupported")
            self.assertFalse(health["storage_writable"])
            self.assertFalse(health["state_file_present"])
            self.assert_qw_error("storage_error", workbench.create_question,
                                 {"stem": "不应初始化"})
        # 锁不可用时连根提交都不能写：目录里不应出现任何提交文件。
        self.assertEqual(list((versions_root / "commits").glob("*.json")),
                         [] if (versions_root / "commits").exists() else [])

    def test_http_health_is_degraded_and_write_returns_storage_error(self):
        fresh_root = Path(self._tempdir.name) / "http-without-lock"
        with self._patch_unsupported_lock():
            workbench = QuestionWorkbench(fresh_root)
            server = create_server("127.0.0.1", 0, workbench)
            port = server.server_address[1]
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()

            def request(method, path, body=None):
                connection = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
                raw = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
                headers = {"Content-Type": "application/json; charset=utf-8"} if raw else {}
                try:
                    connection.request(method, path, body=raw, headers=headers)
                    response = connection.getresponse()
                    response_raw = response.read()
                    return response.status, json.loads(response_raw.decode("utf-8"))
                finally:
                    connection.close()

            try:
                status, payload = request("GET", "/api/health")
                self.assertEqual(status, 200)
                self.assertEqual(payload["data"]["status"], "degraded")
                self.assertEqual(payload["data"]["storage_lock"], "unsupported")
                self.assertFalse(payload["data"]["storage_writable"])

                status, payload = request("POST", "/api/questions", {"stem": "不应写入"})
                self.assertEqual(status, 500)
                self.assertEqual(payload["error"]["code"], "storage_error")

                status, payload = request("GET", "/api/questions")
                self.assertEqual(status, 200)
                self.assertEqual(payload["data"]["total"], 0)
            finally:
                server.shutdown()
                server.server_close()
                thread.join(timeout=5)
        self.assertEqual(list((fresh_root / "commits").glob("*.json")),
                         [] if (fresh_root / "commits").exists() else [])

    def test_cli_reports_degraded_health_and_storage_error(self):
        cli_root = Path(self._tempdir.name) / "cli-without-lock"
        script = "\n".join([
            "import errno, sys",
            "from unittest import mock",
            f"sys.path.insert(0, {str(PLUGIN_ROOT)!r})",
            "from app import core",
            "from app.cli import main",
            "with mock.patch.object(core._FileLock, '_acquire',",
            "                       side_effect=OSError(errno.ENOLCK, 'no lock')):",
            f"    raise SystemExit(main(['--data-dir', {str(cli_root)!r}, 'health']))",
        ])
        result = subprocess.run(
            [sys.executable, "-c", script], cwd=str(PLUGIN_ROOT),
            capture_output=True, text=True, encoding="utf-8", timeout=60,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        payload = json.loads(result.stdout)
        self.assertEqual(payload["data"]["status"], "degraded")
        self.assertEqual(payload["data"]["storage_lock"], "unsupported")

        script = "\n".join([
            "import errno, sys",
            "from unittest import mock",
            f"sys.path.insert(0, {str(PLUGIN_ROOT)!r})",
            "from app import core",
            "from app.cli import main",
            "with mock.patch.object(core._FileLock, '_acquire',",
            "                       side_effect=OSError(errno.ENOLCK, 'no lock')):",
            f"    raise SystemExit(main(['--data-dir', {str(cli_root)!r},",
            "                          'question', 'create', '--stem', 'x']))",
        ])
        result = subprocess.run(
            [sys.executable, "-c", script], cwd=str(PLUGIN_ROOT),
            capture_output=True, text=True, encoding="utf-8", timeout=60,
        )
        self.assertEqual(result.returncode, 5, result.stderr)
        payload = json.loads(result.stdout)
        self.assertEqual(payload["error"]["code"], "storage_error")
        self.assertEqual(list((cli_root / "commits").glob("*.json")),
                         [] if (cli_root / "commits").exists() else [])


class PaperCommitRecoveryTest(StorageHardeningTestCase):
    """试卷快照文件与 state.json 索引必须保持一致。"""

    def test_snapshot_file_rolled_back_when_state_commit_fails(self):
        question = self.create_question()
        with mock.patch.object(
            self.workbench, "_save_state",
            side_effect=QWError("storage_error", "模拟索引提交失败", 500),
        ):
            error = self.assert_qw_error(
                "storage_error", self.workbench.create_paper,
                {"title": "回滚测试", "question_ids": [question["id"]]},
            )
        self.assertEqual(error.message, "模拟索引提交失败")
        self.assertEqual(list((self.data_dir / "papers").glob("*.json")), [])
        self.assertEqual(self.workbench.list_papers()["total"], 0)
        self.assertEqual(self.workbench.health()["orphan_paper_count"], 0)

    def test_uncertain_commit_raises_and_retries_with_same_receipt(self):
        question = self.create_question()
        body = {"title": "快照", "question_ids": [question["id"]]}
        with mock.patch("app.core.os.fsync",
                        side_effect=OSError(errno.ENOSPC, "模拟磁盘已满")):
            self.assert_qw_error(
                "storage_error", self.workbench.create_paper, body, "retry-paper",
            )
        self.assertEqual(list((self.data_dir / "papers").glob("*.json")), [])
        # 模拟错误前完整字节已可读：重开后用原键核对，不能再生成一份。
        reopened = QuestionWorkbench(self.data_dir)
        self.assertTrue(reopened.create_paper(body, "retry-paper")["replayed"])
        self.assertEqual(reopened.list_papers()["total"], 1)

    def test_committed_snapshot_is_not_deleted_after_late_failure(self):
        question = self.create_question()
        original_save = self.workbench._save_state

        def save_then_fail(state):
            """先真实提交索引，再模拟提交后的异常。"""
            original_save(state)
            raise QWError("storage_error", "模拟提交后异常", 500)

        with mock.patch.object(self.workbench, "_save_state",
                               side_effect=save_then_fail):
            self.assert_qw_error(
                "storage_error", self.workbench.create_paper,
                {"title": "已提交后异常", "question_ids": [question["id"]]},
            )
        # 索引已经写盘，快照文件不能被回滚删除，否则会留下指向缺失文件的索引。
        papers = self.workbench.list_papers()
        self.assertEqual(papers["total"], 1)
        paper = self.workbench.get_paper(papers["items"][0]["id"])
        self.assertEqual(paper["id"], papers["items"][0]["id"])
        self.assertEqual(self.workbench.health()["orphan_paper_count"], 0)

    def test_health_reports_orphan_snapshot_file(self):
        question = self.create_question()
        paper = self.create_paper([question["id"]])
        orphan_path = self._orphan_paper_path()
        orphan_path.write_text("{}", encoding="utf-8")

        health = self.workbench.health()
        self.assertEqual(health["status"], "degraded")
        self.assertEqual(health["orphan_paper_count"], 1)
        self.assertEqual(health["orphan_paper_files"], [orphan_path.name])
        # 孤儿文件不能影响正常快照读取与后续创建。
        self.assertEqual(self.workbench.get_paper(paper["id"])["id"], paper["id"])
        second = self.create_paper([question["id"]], title="后续试卷")
        self.assertEqual(len(self.workbench.list_papers()["items"]), 2)
        self.assertEqual(self.workbench.health()["orphan_paper_count"], 1)
        self.assertNotEqual(second["id"], orphan_path.stem)


class StaleStateGuardTest(StorageHardeningTestCase):
    """过期内存状态不得覆盖其他进程写入的新状态。"""

    def test_stale_state_is_not_written_over_external_change(self):
        question = self.create_question()
        stale_workbench = QuestionWorkbench(self.data_dir)
        stale_state = stale_workbench._load_state()

        # 另一个进程（这里是新工作台实例）提交了新状态，链条因此前进。
        other = QuestionWorkbench(self.data_dir)
        other.update_question(question["id"], {"answer": "其他进程写入的新答案"},
                              expected_version=1)
        commits_before = {
            path.name: path.read_bytes()
            for path in (self.data_dir / "commits").glob("*.json")
        }

        # 过期写入发生在写事务内，才能证明拦截靠的是链头校验而不是缺锁。
        with stale_workbench._locked(write=True):
            self.assert_qw_error("storage_error", stale_workbench._save_state,
                                 stale_state)
        # 过期写入被拒绝后，既有提交一个字节都不能变。
        self.assertEqual(
            {path.name: path.read_bytes()
             for path in (self.data_dir / "commits").glob("*.json")},
            commits_before,
        )
        # 重新读取后能看到外部修改，证明旧内存状态没有覆盖新数据。
        reloaded = QuestionWorkbench(self.data_dir)
        self.assertEqual(reloaded.get_question(question["id"])["answer"],
                         "其他进程写入的新答案")
        # 正常事务在重新读取后仍可继续，不会被一次过期写入卡死。
        self.assertEqual(reloaded.get_question(question["id"])["version"], 2)
        updated = reloaded.update_question(
            question["id"], {"answer": "重新读取后更新"}, expected_version=2,
        )
        self.assertEqual(updated["question"]["version"], 3)


class PaperSingleCommitTest(StorageHardeningTestCase):
    """试卷提交必须是单事务：快照文件自带全部内容，索引可由它派生。"""

    def _snapshot_path(self, paper_id: str) -> Path:
        return self.data_dir / "papers" / f"{paper_id}.json"

    def _drop_index_entry(self, paper_id: str) -> None:
        """只去掉索引条目、保留完整快照，模拟崩溃现场。

        状态不可变，因此这里通过“提交一个新状态，其中不含该索引”来复现
        “快照已落盘、索引没写进去”的现场，而不是就地改写某个状态文件。
        """
        workbench = self.workbench
        # 提交必须发生在写事务内（持有文件锁），与生产调用路径一致。
        with workbench._locked(write=True):
            state = workbench._load_state()
            state["papers"] = [entry for entry in state["papers"]
                               if entry["id"] != paper_id]
            workbench._save_state(state)
        self.assertEqual(workbench.list_papers()["total"], 0)

    def test_index_is_rebuilt_from_snapshot_after_crash(self):
        question = self.create_question()
        paper = self.create_paper([question["id"]], title="崩溃恢复试卷")
        self._snapshot_path(paper["id"]).write_text(json.dumps(paper), encoding="utf-8")
        original_bytes = self._snapshot_path(paper["id"]).read_bytes()
        self._drop_index_entry(paper["id"])

        # 重启进程即按快照补齐索引：快照本身一行都不变，仍是同一份不可变试卷。
        recovered = QuestionWorkbench(self.data_dir)
        papers = recovered.list_papers()
        self.assertEqual(papers["total"], 1)
        self.assertEqual(papers["items"][0]["id"], paper["id"])
        self.assertEqual(recovered.get_paper(paper["id"])["sha256"], paper["sha256"])
        self.assertEqual(self._snapshot_path(paper["id"]).read_bytes(), original_bytes)
        final_health = recovered.health()
        self.assertEqual(final_health["status"], "ok")
        self.assertEqual(final_health["index_pending_paper_count"], 0)
        self.assertEqual(final_health["orphan_paper_count"], 0)

    def test_no_extra_protocol_files_are_created(self):
        """快照、索引与收据一起提交，无附加快照文件。"""
        question = self.create_question()
        before = self.workbench.health()["commit_count"]
        paper = self.create_paper([question["id"]])
        self.assertFalse(self._snapshot_path(paper["id"]).exists())
        self.assertFalse((self.data_dir / "journal").exists())
        health = self.workbench.health()
        self.assertEqual(health["commit_count"], before + 1)
        self.assertEqual(health["index_pending_paper_count"], 0)
        self.assertEqual(health["orphan_paper_count"], 0)
        self.assertEqual(
            sorted(path.name for path in (self.data_dir / "papers").glob("*.json")),
            [],
        )

    def test_incomplete_snapshot_is_never_indexed(self):
        """半截文件不能变成一份“不可变试卷”，也不该阻塞后续创建。"""
        question = self.create_question()
        broken = self.data_dir / "papers" / "p_00000000deadbeef.json"
        broken.write_text('{"id": "p_00000000deadbeef", "sha256": "',
                          encoding="utf-8")

        rebuilt = QuestionWorkbench(self.data_dir)
        self.assertEqual(rebuilt.list_papers()["total"], 0)
        health = rebuilt.health()
        self.assertEqual(health["status"], "degraded")
        self.assertEqual(health["orphan_paper_count"], 1)
        self.assertEqual(health["index_pending_paper_count"], 0)
        # 坏文件不参与索引，正常提交仍然可用。
        paper = self.create_paper([question["id"]])
        self.assertEqual(rebuilt.get_paper(paper["id"])["id"], paper["id"])

    def test_tampered_snapshot_is_not_promoted_to_index(self):
        question = self.create_question()
        paper = self.create_paper([question["id"]])
        snapshot = self._snapshot_path(paper["id"])
        payload = dict(paper)
        payload["title"] = "被篡改的标题"
        snapshot.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        self._drop_index_entry(paper["id"])

        # 哈希自校验失败：绝不把改过的内容当作原试卷重新入册。
        rebuilt = QuestionWorkbench(self.data_dir)
        self.assertEqual(rebuilt.list_papers()["total"], 0)
        health = rebuilt.health()
        self.assertEqual(health["index_pending_paper_count"], 0)
        self.assertEqual(health["orphan_paper_count"], 1)
        self.assertEqual(health["orphan_paper_files"], [snapshot.name])


if __name__ == "__main__":
    unittest.main(verbosity=2)
