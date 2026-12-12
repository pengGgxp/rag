"""题库工作台插件的本地 unittest。

覆盖范围：
* 题目创建、读取、更新（版本冲突）、删除；
* 关键词检索、标签与难度过滤；
* 幂等创建/更新/删除/试卷；
* 不可变试卷快照与哈希校验；
* DOCX 结构、内容与可复现导出；
* HTTP 页面与 JSON API；
* CLI JSON 输出与退出码。

运行方式（在插件根目录）::

    python -m unittest discover -s tests -v
"""

from __future__ import annotations

import hashlib
import http.client
import importlib.util
import io
import json
import subprocess
import sys
import tempfile
import threading
import unittest
import zipfile
from pathlib import Path
from xml.etree import ElementTree

PLUGIN_ROOT = Path(__file__).resolve().parent.parent
if str(PLUGIN_ROOT) not in sys.path:
    sys.path.insert(0, str(PLUGIN_ROOT))

from app.core import QWError, QuestionWorkbench  # noqa: E402
from app.docx_export import build_paper_docx, docx_filename  # noqa: E402
from app.server import create_server  # noqa: E402

DOCX_NS = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
DOCX_CONTENT_TYPE = (
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
)


class WorkbenchTestCase(unittest.TestCase):
    """为每个测试准备独立数据目录的基类。"""

    def setUp(self) -> None:
        self._tempdir = tempfile.TemporaryDirectory(prefix="qw-test-")
        self.addCleanup(self._tempdir.cleanup)
        self.data_dir = Path(self._tempdir.name) / "data"
        self.workbench = QuestionWorkbench(self.data_dir)

    def create_question(self, **overrides):
        """创建一道便于断言的测试题目。"""
        payload = {
            "title": "勾股定理",
            "stem": "勾股定理的适用条件是什么？",
            "answer": "直角三角形两条直角边的平方和等于斜边的平方。",
            "analysis": "a²+b²=c²，其中 c 为斜边。",
            "tags": ["数学", "几何"],
            "difficulty": 3,
            "source": "八年级数学讲义 第 12 页",
        }
        payload.update(overrides)
        return self.workbench.create_question(payload)["question"]

    def create_paper(self, question_ids, **overrides):
        """创建一份测试试卷快照。"""
        payload = {
            "title": "八年级数学期中测试",
            "instructions": "闭卷，60 分钟。",
            "question_ids": question_ids,
        }
        payload.update(overrides)
        return self.workbench.create_paper(payload)["paper"]

    def assert_qw_error(self, code, func, *args, **kwargs):
        """断言调用抛出指定业务错误，并返回错误对象。"""
        with self.assertRaises(QWError) as context:
            func(*args, **kwargs)
        self.assertEqual(context.exception.code, code)
        return context.exception


class QuestionCrudTest(WorkbenchTestCase):
    """题目 CRUD 与版本控制。"""

    def test_create_get_and_reload_from_disk(self):
        question = self.create_question()
        self.assertEqual(question["version"], 1)
        self.assertTrue(question["id"].startswith("q_"))
        self.assertEqual(question["tags"], ["数学", "几何"])

        fetched = self.workbench.get_question(question["id"])
        self.assertEqual(fetched["stem"], question["stem"])

        reloaded = QuestionWorkbench(self.data_dir)
        self.assertEqual(reloaded.get_question(question["id"])["answer"], question["answer"])

    def test_create_requires_stem_and_rejects_unknown_fields(self):
        self.assert_qw_error("invalid_request", self.workbench.create_question,
                             {"stem": "   "})
        self.assert_qw_error("invalid_request", self.workbench.create_question,
                             {"stem": "有效题干", "unexpected": "x"})
        self.assert_qw_error("invalid_request", self.workbench.create_question,
                             {"stem": "含控制字符\x00"})

    def test_update_increments_version(self):
        question = self.create_question()
        result = self.workbench.update_question(
            question["id"], {"answer": "新的答案"}, expected_version=1,
        )
        self.assertFalse(result["replayed"])
        updated = result["question"]
        self.assertEqual(updated["version"], 2)
        self.assertEqual(updated["answer"], "新的答案")
        self.assertEqual(updated["created_at"], question["created_at"])
        self.assertEqual(self.workbench.get_question(question["id"])["version"], 2)

    def test_update_version_conflict_leaves_data_unchanged(self):
        question = self.create_question()
        self.workbench.update_question(question["id"], {"answer": "v2"}, expected_version=1)
        error = self.assert_qw_error(
            "version_conflict", self.workbench.update_question,
            question["id"], {"answer": "过期写入"}, expected_version=1,
        )
        self.assertEqual(error.status, 409)
        self.assertEqual(error.details["current_version"], 2)
        self.assertEqual(self.workbench.get_question(question["id"])["answer"], "v2")

    def test_update_requires_expected_version(self):
        question = self.create_question()
        self.assert_qw_error("invalid_request", self.workbench.update_question,
                             question["id"], {"answer": "x"}, expected_version=0)

    def test_delete_checks_version_then_removes(self):
        question = self.create_question()
        self.assert_qw_error("version_conflict", self.workbench.delete_question,
                             question["id"], expected_version=9)
        result = self.workbench.delete_question(question["id"], expected_version=1)
        self.assertEqual(result["deleted"]["id"], question["id"])
        self.assert_qw_error("not_found", self.workbench.get_question, question["id"])

    def test_health(self):
        self.create_question()
        health = self.workbench.health()
        self.assertEqual(health["status"], "ok")
        self.assertEqual(health["question_count"], 1)
        self.assertEqual(health["paper_count"], 0)
        self.assertIn(health["storage_lock"], {"file", "in-process"})


class IdempotencyTest(WorkbenchTestCase):
    """幂等请求语义。"""

    def test_create_replay_and_payload_conflict(self):
        payload = {"stem": "幂等创建题目", "tags": ["幂等"]}
        first = self.workbench.create_question(payload, idempotency_key="create-1")
        second = self.workbench.create_question(payload, idempotency_key="create-1")
        self.assertFalse(first["replayed"])
        self.assertTrue(second["replayed"])
        self.assertEqual(first["question"]["id"], second["question"]["id"])
        self.assertEqual(len(self.workbench.list_questions()["items"]), 1)

        self.assert_qw_error("idempotency_conflict", self.workbench.create_question,
                             {"stem": "不同内容"}, idempotency_key="create-1")

    def test_update_replay_returns_first_result(self):
        question = self.create_question()
        first = self.workbench.update_question(
            question["id"], {"answer": "第一次更新"}, expected_version=1,
            idempotency_key="update-1",
        )
        replay = self.workbench.update_question(
            question["id"], {"answer": "第一次更新"}, expected_version=1,
            idempotency_key="update-1",
        )
        self.assertEqual(first["question"]["version"], 2)
        self.assertTrue(replay["replayed"])
        self.assertEqual(replay["question"]["version"], 2)
        self.assertEqual(self.workbench.get_question(question["id"])["version"], 2)

    def test_embedded_idempotency_key_in_payload(self):
        payload = {"stem": "请求体内的幂等键", "idempotency_key": "embedded-1"}
        first = self.workbench.create_question(payload)
        replay = self.workbench.create_question(payload)
        self.assertFalse(first["replayed"])
        self.assertTrue(replay["replayed"])
        self.assertEqual(first["question"]["id"], replay["question"]["id"])

    def test_delete_replay(self):
        question = self.create_question()
        first = self.workbench.delete_question(question["id"], expected_version=1,
                                               idempotency_key="delete-1")
        replay = self.workbench.delete_question(question["id"], expected_version=1,
                                                idempotency_key="delete-1")
        self.assertFalse(first["replayed"])
        self.assertTrue(replay["replayed"])
        self.assertEqual(replay["deleted"]["id"], question["id"])


class SearchTest(WorkbenchTestCase):
    """关键词与标签检索。"""

    def test_keyword_tag_difficulty_and_and_semantics(self):
        self.create_question()
        self.create_question(
            title="光合作用",
            stem="绿色植物如何把光能转化为化学能？",
            answer="通过叶绿体进行光合作用。",
            tags=["生物"],
            difficulty=2,
            source="生物教材",
        )

        by_keyword = self.workbench.list_questions(query="勾股")
        self.assertEqual(by_keyword["total"], 1)
        self.assertEqual(by_keyword["items"][0]["title"], "勾股定理")

        by_tag = self.workbench.list_questions(tags=["生物"])
        self.assertEqual(by_tag["total"], 1)
        self.assertEqual(by_tag["items"][0]["title"], "光合作用")

        by_difficulty = self.workbench.list_questions(difficulty=3)
        self.assertEqual(by_difficulty["total"], 1)

        both_words = self.workbench.list_questions(query="勾股 光合")
        self.assertEqual(both_words["total"], 0)

        all_items = self.workbench.list_questions(limit=10)
        self.assertEqual(all_items["total"], 2)
        self.assertEqual(len(all_items["items"]), 2)

    def test_pagination_and_invalid_params(self):
        for index in range(3):
            self.create_question(title=f"题目 {index}", stem=f"第 {index} 道测试题")
        page = self.workbench.list_questions(limit=2, offset=0)
        self.assertEqual(page["total"], 3)
        self.assertEqual(len(page["items"]), 2)
        self.assertEqual(page["offset"], 0)
        self.assert_qw_error("invalid_request", self.workbench.list_questions, limit=0)


class PaperTest(WorkbenchTestCase):
    """不可变试卷快照。"""

    def test_snapshot_survives_question_edit_and_delete(self):
        first = self.create_question(title="第一题", stem="第一题的旧题干")
        second = self.create_question(title="第二题", stem="第二题的题干")
        paper = self.create_paper([first["id"], second["id"]])
        self.assertEqual(paper["question_count"], 2)
        paper_path = self.data_dir / "commits" / f"{self.workbench.health()['commit_head']}.json"
        original_bytes = paper_path.read_bytes()

        self.workbench.update_question(first["id"], {"stem": "第一题的新题干"},
                                       expected_version=1)
        self.workbench.delete_question(second["id"], expected_version=1)

        stored = self.workbench.get_paper(paper["id"])
        self.assertEqual(stored["questions"][0]["stem"], "第一题的旧题干")
        self.assertEqual(stored["questions"][0]["version"], 1)
        self.assertEqual(stored["questions"][1]["stem"], "第二题的题干")
        self.assertEqual(paper_path.read_bytes(), original_bytes)

        new_paper = self.create_paper([first["id"]])
        self.assertEqual(new_paper["questions"][0]["stem"], "第一题的新题干")

    def test_snapshot_hash_is_verifiable(self):
        question = self.create_question()
        paper = self.create_paper([question["id"]])
        self.assertEqual(len(paper["sha256"]), 64)
        path = self.data_dir / "commits" / f"{self.workbench.health()['commit_head']}.json"
        loaded = json.loads(path.read_text(encoding="utf-8"))
        self.assertEqual(loaded["state"]["papers"][0]["snapshot"]["sha256"], paper["sha256"])

    def test_tampered_snapshot_is_rejected(self):
        question = self.create_question()
        paper = self.create_paper([question["id"]])
        with self.workbench._locked(write=True):
            state = self.workbench._load_state()
            tampered = state["papers"][0]["snapshot"]
            tampered["title"] = "被手工改过的标题"
            self.workbench._save_state(state)
        error = self.assert_qw_error("storage_error", self.workbench.get_paper,
                                     paper["id"])
        self.assertIn("校验失败", error.message)

    def test_missing_question_rejected(self):
        self.create_question()
        self.assert_qw_error("not_found", self.workbench.create_paper,
                             {"title": "缺题", "question_ids": ["q_ffffffffffffffff"]})

    def test_paper_idempotency(self):
        question = self.create_question()
        payload = {"title": "幂等试卷", "question_ids": [question["id"]]}
        first = self.workbench.create_paper(payload, idempotency_key="paper-1")
        replay = self.workbench.create_paper(payload, idempotency_key="paper-1")
        self.assertFalse(first["replayed"])
        self.assertTrue(replay["replayed"])
        self.assertEqual(first["paper"]["id"], replay["paper"]["id"])
        self.assertEqual(self.workbench.list_papers()["total"], 1)

    def test_list_papers(self):
        question = self.create_question()
        self.create_paper([question["id"]], title="第一份")
        self.create_paper([question["id"]], title="第二份")
        listing = self.workbench.list_papers()
        self.assertEqual(listing["total"], 2)
        self.assertEqual(listing["items"][0]["question_count"], 1)


class DocxTest(WorkbenchTestCase):
    """DOCX 生成（不依赖 python-docx）。"""

    def _paper(self):
        first = self.create_question()
        second = self.create_question(
            title="第二题", stem="第二题正文 <标签> & 符号",
            answer="第二题答案", analysis="第二题解析", tags=["测试"],
        )
        return self.create_paper([first["id"], second["id"]])

    def test_docx_is_valid_zip_with_expected_parts(self):
        paper = self._paper()
        filename, content = self.workbench.export_paper_docx(paper["id"])
        self.assertTrue(filename.endswith(".docx"))

        with zipfile.ZipFile(io.BytesIO(content)) as archive:
            names = set(archive.namelist())
            self.assertIn("[Content_Types].xml", names)
            self.assertIn("_rels/.rels", names)
            self.assertIn("word/document.xml", names)
            self.assertIn("word/styles.xml", names)
            document_xml = archive.read("word/document.xml").decode("utf-8")
            ElementTree.fromstring(document_xml.encode("utf-8"))

        self.assertIn("八年级数学期中测试", document_xml)
        self.assertIn("勾股定理的适用条件是什么？", document_xml)
        self.assertIn("答案：", document_xml)
        self.assertIn("解析：", document_xml)
        self.assertIn("&lt;标签&gt; &amp; 符号", document_xml)

        # 固定时间戳与条目顺序：同一快照导出字节稳定。
        second = build_paper_docx(paper, include_answers=True)
        self.assertEqual(hashlib.sha256(content).hexdigest(),
                         hashlib.sha256(second).hexdigest())

    def test_docx_without_answers(self):
        paper = self._paper()
        _filename, content = self.workbench.export_paper_docx(
            paper["id"], include_answers=False,
        )
        with zipfile.ZipFile(io.BytesIO(content)) as archive:
            document_xml = archive.read("word/document.xml").decode("utf-8")
        self.assertNotIn("答案：", document_xml)
        self.assertNotIn("解析：", document_xml)
        self.assertIn("勾股定理的适用条件是什么？", document_xml)

    def test_filename_sanitised(self):
        paper = self._paper()
        paper["title"] = 'a/b:c*?"<>| 试卷'
        name = docx_filename(paper)
        self.assertTrue(name.startswith("试卷-a-b-c"))
        self.assertTrue(name.endswith(".docx"))
        self.assertNotRegex(name, r'[\\/:*?"<>|]')

    @unittest.skipUnless(importlib.util.find_spec("docx") is not None,
                         "未安装 python-docx，跳过第三方解析交叉校验")
    def test_docx_opens_with_python_docx_when_available(self):
        import docx  # type: ignore

        paper = self._paper()
        _filename, content = self.workbench.export_paper_docx(paper["id"])
        document = docx.Document(io.BytesIO(content))
        text = "\n".join(paragraph.text for paragraph in document.paragraphs)
        self.assertIn("八年级数学期中测试", text)
        self.assertIn("勾股定理的适用条件是什么？", text)


class StorageTest(WorkbenchTestCase):
    """存储健壮性。"""

    def test_corrupt_state_is_reported_not_overwritten(self):
        self.create_question()
        state_path = self.data_dir / "state.json"
        broken = "{ not valid json"
        state_path.write_text(broken, encoding="utf-8")
        broken_backup = state_path.read_bytes()
        workbench = QuestionWorkbench(self.data_dir)
        self.assert_qw_error("storage_error", workbench.health)
        self.assertEqual(state_path.read_bytes(), broken_backup)

    def test_question_survives_reload_and_search_index(self):
        question = self.create_question()
        reloaded = QuestionWorkbench(self.data_dir)
        self.assertEqual(reloaded.list_questions(query="勾股")["total"], 1)
        self.assertEqual(reloaded.get_question(question["id"])["id"], question["id"])


class HttpApiTest(WorkbenchTestCase):
    """HTTP 页面与 JSON API。"""

    def setUp(self) -> None:
        super().setUp()
        self.server = create_server("127.0.0.1", 0, self.workbench)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self._stop_server)

    def _stop_server(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=5)

    def request(self, method, path, body=None, headers=None):
        """发起请求并返回 ``(status, headers, raw_bytes, json_or_none)``。"""
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        payload = None
        request_headers = dict(headers or {})
        if body is not None:
            payload = json.dumps(body, ensure_ascii=False).encode("utf-8")
            request_headers.setdefault("Content-Type", "application/json; charset=utf-8")
        connection.request(method, path, body=payload, headers=request_headers)
        response = connection.getresponse()
        raw = response.read()
        response_headers = response.getheaders()
        content_type = dict(response_headers).get("Content-Type", "")
        connection.close()
        parsed = None
        if "application/json" in content_type and raw:
            parsed = json.loads(raw.decode("utf-8"))
        return response.status, response_headers, raw, parsed

    def test_root_page_health_and_api_index(self):
        status, headers, raw, _ = self.request("GET", "/")
        self.assertEqual(status, 200)
        self.assertIn("text/html", dict(headers)["Content-Type"])
        self.assertIn("题库工作台".encode("utf-8"), raw)
        self.assertIn("/app.js".encode("utf-8"), raw)

        status, _headers, _raw, payload = self.request("GET", "/api/health")
        self.assertEqual(status, 200)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["data"]["status"], "ok")

        status, _headers, _raw, payload = self.request("GET", "/api")
        self.assertEqual(status, 200)
        self.assertGreaterEqual(len(payload["data"]["endpoints"]), 8)

    def test_question_crud_flow_with_version_conflict(self):
        status, _headers, _raw, payload = self.request(
            "POST", "/api/questions",
            {"stem": "HTTP 创建的题目", "tags": ["接口"]},
            {"Idempotency-Key": "http-create-1"},
        )
        self.assertEqual(status, 201)
        question = payload["data"]["question"]
        self.assertEqual(question["version"], 1)

        replay = self.request(
            "POST", "/api/questions",
            {"stem": "HTTP 创建的题目", "tags": ["接口"]},
            {"Idempotency-Key": "http-create-1"},
        )
        self.assertTrue(replay[3]["data"]["replayed"])
        self.assertEqual(replay[3]["data"]["question"]["id"], question["id"])

        status, _headers, _raw, payload = self.request(
            "GET", "/api/questions?q=HTTP&limit=10",
        )
        self.assertEqual(status, 200)
        self.assertEqual(payload["data"]["total"], 1)

        status, _headers, _raw, payload = self.request(
            "PUT", f"/api/questions/{question['id']}",
            {"answer": "v2", "expected_version": 1},
        )
        self.assertEqual(status, 200)
        self.assertEqual(payload["data"]["question"]["version"], 2)

        status, _headers, _raw, payload = self.request(
            "PUT", f"/api/questions/{question['id']}",
            {"answer": "stale", "expected_version": 1},
        )
        self.assertEqual(status, 409)
        self.assertEqual(payload["error"]["code"], "version_conflict")
        self.assertEqual(payload["error"]["details"]["current_version"], 2)

        status, _headers, _raw, payload = self.request(
            "DELETE", f"/api/questions/{question['id']}?expected_version=2",
        )
        self.assertEqual(status, 200)
        self.assertEqual(payload["data"]["deleted"]["id"], question["id"])

        status, _headers, _raw, payload = self.request(
            "GET", f"/api/questions/{question['id']}",
        )
        self.assertEqual(status, 404)
        self.assertEqual(payload["error"]["code"], "not_found")

    def test_paper_creation_and_docx_download(self):
        question = self.create_question()
        status, _headers, _raw, payload = self.request(
            "POST", "/api/papers",
            {"title": "HTTP 试卷", "question_ids": [question["id"]]},
            {"Idempotency-Key": "http-paper-1"},
        )
        self.assertEqual(status, 201)
        paper = payload["data"]["paper"]
        self.assertEqual(paper["question_count"], 1)

        status, headers, raw, _ = self.request(
            "GET", f"/api/papers/{paper['id']}/docx?answers=1",
        )
        self.assertEqual(status, 200)
        header_map = dict(headers)
        self.assertEqual(header_map["Content-Type"], DOCX_CONTENT_TYPE)
        self.assertIn("attachment;", header_map["Content-Disposition"])
        self.assertTrue(raw.startswith(b"PK"))
        with zipfile.ZipFile(io.BytesIO(raw)) as archive:
            self.assertIn("word/document.xml", archive.namelist())

        status, _headers, _raw, payload = self.request(
            "GET", f"/api/papers/{paper['id']}",
        )
        self.assertEqual(status, 200)
        self.assertEqual(payload["data"]["sha256"], paper["sha256"])

        status, _headers, _raw, payload = self.request("GET", "/api/papers")
        self.assertEqual(status, 200)
        self.assertEqual(payload["data"]["total"], 1)

    def test_http_error_responses(self):
        status, _headers, _raw, payload = self.request("GET", "/api/nope")
        self.assertEqual(status, 404)
        self.assertEqual(payload["error"]["code"], "not_found")

        status, _headers, _raw, payload = self.request(
            "POST", "/api/questions", {"nope": 1},
        )
        self.assertEqual(status, 400)
        self.assertEqual(payload["error"]["code"], "invalid_request")

        status, _headers, _raw, payload = self.request(
            "PUT", "/api/questions/q_ffffffffffffffff", {"answer": "x"},
        )
        self.assertEqual(status, 400)
        self.assertEqual(payload["error"]["code"], "invalid_request")

        # 直接发送非法 JSON。
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        connection.request("POST", "/api/questions", body=b"{broken",
                           headers={"Content-Type": "application/json"})
        response = connection.getresponse()
        raw = response.read()
        connection.close()
        self.assertEqual(response.status, 400)
        payload = json.loads(raw.decode("utf-8"))
        self.assertEqual(payload["error"]["code"], "invalid_request")


class CliTest(WorkbenchTestCase):
    """CLI JSON 接口。"""

    def run_cli(self, *arguments):
        command = [sys.executable, str(PLUGIN_ROOT / "app" / "cli.py"),
                   "--data-dir", str(self.data_dir), *arguments]
        result = subprocess.run(
            command, cwd=str(PLUGIN_ROOT), capture_output=True, text=True,
            encoding="utf-8", timeout=60,
        )
        payload = json.loads(result.stdout) if result.stdout.strip() else None
        return result.returncode, payload, result.stderr

    def test_cli_json_create_list_update_export(self):
        code, payload, stderr = self.run_cli(
            "question", "create", "--stem", "CLI 创建的题目",
            "--answer", "答案", "--tags", "数学,接口",
        )
        self.assertEqual(code, 0, stderr)
        question = payload["data"]["question"]
        self.assertEqual(question["version"], 1)

        code, payload, _stderr = self.run_cli(
            "question", "list", "--query", "CLI",
        )
        self.assertEqual(code, 0)
        self.assertEqual(payload["data"]["total"], 1)

        code, payload, _stderr = self.run_cli(
            "question", "update", question["id"], "--expected-version", "9",
            "--answer", "冲突",
        )
        self.assertEqual(code, 4)
        self.assertEqual(payload["error"]["code"], "version_conflict")

        code, payload, _stderr = self.run_cli(
            "question", "update", question["id"], "--expected-version", "1",
            "--answer", "新答案",
        )
        self.assertEqual(code, 0)
        self.assertEqual(payload["data"]["question"]["version"], 2)

        code, payload, _stderr = self.run_cli(
            "paper", "create", "--title", "CLI 试卷",
            "--questions", question["id"],
        )
        self.assertEqual(code, 0)
        paper = payload["data"]["paper"]

        output = Path(self._tempdir.name) / "cli-paper.docx"
        code, payload, _stderr = self.run_cli(
            "paper", "export", paper["id"], "--out", str(output),
        )
        self.assertEqual(code, 0)
        self.assertTrue(output.exists())
        self.assertEqual(payload["data"]["size_bytes"], output.stat().st_size)
        self.assertTrue(output.read_bytes().startswith(b"PK"))

    def test_cli_errors_are_json(self):
        code, payload, _stderr = self.run_cli(
            "question", "get", "q_ffffffffffffffff",
        )
        self.assertEqual(code, 3)
        self.assertFalse(payload["ok"])
        self.assertEqual(payload["error"]["code"], "not_found")

        code, payload, _stderr = self.run_cli(
            "question", "create", "--stem", "   ",
        )
        self.assertEqual(code, 2)
        self.assertFalse(payload["ok"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
