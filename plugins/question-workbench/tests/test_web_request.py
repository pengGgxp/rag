"""题库工作台 Web 写入校验与幂等重试的回归测试。

覆盖知库 ``start_preview`` 预览代理的实际转发约定（见
``docs/cloud-http-preview.md``、``backend/app/preview_gateway.py`` 和
``backend/app/cloud_computer/adapter.py``）：

* 健康检查、页面与读取接口不受写入校验影响；
* 恶意 ``Origin``/``Referer`` 和 DNS 重绑定主机名的写请求被拒绝；
* 没有 ``Origin``/``Referer`` 的 CLI/Agent 调用可以写入并按 ``Idempotency-Key``
  幂等重放；
* 预览页面形态（预览 Host + 供应商入口 Origin）与同源直连页面都能正常写入；
* 浏览器表单只能发送 text/plain、urlencoded、multipart，不能伪造成 JSON 写入。

运行方式（在插件根目录）::

    python -m unittest discover -s tests -v
"""

from __future__ import annotations

import http.client
import json
import sys
import tempfile
import threading
import unittest
from pathlib import Path

PLUGIN_ROOT = Path(__file__).resolve().parent.parent
if str(PLUGIN_ROOT) not in sys.path:
    sys.path.insert(0, str(PLUGIN_ROOT))

from app.core import QuestionWorkbench  # noqa: E402
from app.server import create_server  # noqa: E402

# 预览入口形如 https://<32 位预览 ID>.<预览域名>，与 preview_gateway.identifier 一致。
PREVIEW_ID = "0123456789abcdef0123456789abcdef"
PREVIEW_HOST = f"{PREVIEW_ID}.preview.example.test"
# 预览网关把同源 Origin 改写成上游入口；上游主机必须通过
# preview_gateway.check_grant 的 ".<region>.sandbox.aliyuncs.com" 后缀校验。
INGRESS_ORIGIN = "https://51000-abc123.cn-hangzhou.sandbox.aliyuncs.com"
# 网关改写 Origin 时用的是上游主机，本进程实际收到的 Host 由平台入口决定，
# 因此这里刻意让二者不同，验证判定不依赖 Host 形态。
UPSTREAM_HOST = "51000-abc123.cn-hangzhou.sandbox.aliyuncs.com"
QUESTION = {
    "stem": "勾股定理的适用条件是什么？",
    "answer": "直角三角形两条直角边的平方和等于斜边的平方。",
    "tags": ["数学"],
    "difficulty": 3,
}


class WebRequestTestCase(unittest.TestCase):
    """在随机端口启动真实 HTTP 服务的测试基类。

    缺省按本地部署形态启动（回环监听，``preview_mode`` 由监听地址推导为
    ``False``）；需要模拟平台预览的用例改为 ``preview_mode = True``，等价于
    ``start_preview`` 的 ``--host 0.0.0.0``。
    """

    preview_mode = False

    def setUp(self) -> None:
        self._tempdir = tempfile.TemporaryDirectory(prefix="qw-web-test-")
        self.addCleanup(self._tempdir.cleanup)
        self.workbench = QuestionWorkbench(Path(self._tempdir.name) / "data")
        self.server = create_server("127.0.0.1", 0, self.workbench,
                                    preview_mode=self.preview_mode)
        self.port = self.server.server_address[1]
        self._thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self._thread.start()
        self.addCleanup(self._stop_server)

    def _stop_server(self) -> None:
        """关闭测试服务并等待服务线程退出。"""
        self.server.shutdown()
        self.server.server_close()
        self._thread.join(timeout=5)

    def request(self, method: str, path: str, body=None, raw_body=None,
                headers=None, content_type="application/json; charset=utf-8"):
        """发送一次 HTTP 请求并返回状态码、响应头与解析后的 JSON。

        Args:
            method: HTTP 方法。
            path: 请求路径（可带查询串）。
            body: Python 对象；传入时按 JSON 编码。
            raw_body: 原始字节请求体，用于模拟浏览器表单。
            headers: 额外请求头（可覆盖 Host、Origin、Idempotency-Key）。
            content_type: 请求体类型；传 ``None`` 表示不发送该头。
        """
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        payload = raw_body
        request_headers = dict(headers or {})
        if body is not None:
            payload = json.dumps(body, ensure_ascii=False).encode("utf-8")
        if content_type:
            request_headers.setdefault("Content-Type", content_type)
        try:
            connection.request(method, path, body=payload, headers=request_headers)
            response = connection.getresponse()
            raw = response.read()
            status = response.status
            response_headers = {name.lower(): value for name, value in response.getheaders()}
        finally:
            connection.close()
        parsed = None
        if raw:
            try:
                parsed = json.loads(raw.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                parsed = None
        return status, response_headers, parsed

    def create_question(self):
        """直接通过领域层创建一道题，避免测试依赖写接口。"""
        return self.workbench.create_question(dict(QUESTION))["question"]


class PreviewWebRequestTestCase(WebRequestTestCase):
    """模拟平台预览形态（等价于 ``start_preview --host 0.0.0.0``）。"""

    preview_mode = True


class PreviewReadTest(PreviewWebRequestTestCase):
    """健康检查和读取接口在预览 Host 下保持可用。"""

    def test_page_health_and_reads_survive_preview_proxy(self):
        status, headers, _ = self.request("GET", "/", headers={"Host": PREVIEW_HOST})
        self.assertEqual(status, 200)
        self.assertIn("text/html", headers["content-type"])
        self.assertEqual(headers["x-content-type-options"], "nosniff")
        self.assertEqual(headers["referrer-policy"], "no-referrer")
        self.assertIn("frame-ancestors 'none'", headers["content-security-policy"])

        status, _, payload = self.request("GET", "/api/health", headers={"Host": PREVIEW_HOST})
        self.assertEqual(status, 200)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["data"]["question_count"], 0)

        status, headers, _ = self.request("HEAD", "/", headers={"Host": PREVIEW_HOST})
        self.assertEqual(status, 200)
        self.assertIn("text/html", headers["content-type"])
        self.assertNotEqual(headers["content-length"], "0")

        status, _, payload = self.request("GET", "/api/questions", headers={"Host": PREVIEW_HOST})
        self.assertEqual(status, 200)
        self.assertEqual(payload["data"]["total"], 0)


class CrossSiteWriteTest(WebRequestTestCase):
    """恶意来源和 DNS 重绑定主机名不能写入。"""

    def test_malicious_origin_or_referer_write_rejected(self):
        attempts = [
            {"Origin": "https://evil.example"},
            {"Origin": "null"},
            {"Referer": "https://evil.example/attack.html"},
            {"Origin": "https://evil.example", "Referer": "https://evil.example/attack.html"},
            {"Origin": "https://51000-abc.evil.example"},
        ]
        for extra in attempts:
            headers = {"Idempotency-Key": "evil-create", **extra}
            status, _, payload = self.request("POST", "/api/questions",
                                              body=dict(QUESTION), headers=headers)
            self.assertEqual(status, 403, extra)
            self.assertEqual(payload["error"]["code"], "cross_site_request")
        self.assertEqual(self.workbench.list_questions()["total"], 0)

    def test_cross_site_update_and_delete_rejected(self):
        question = self.create_question()
        status, _, payload = self.request(
            "PUT", f"/api/questions/{question['id']}",
            body={"stem": "被篡改的题干", "expected_version": 1},
            headers={"Origin": "https://evil.example"},
        )
        self.assertEqual(status, 403)
        self.assertEqual(payload["error"]["code"], "cross_site_request")
        status, _, _ = self.request(
            "DELETE", f"/api/questions/{question['id']}?expected_version=1",
            headers={"Referer": "https://evil.example/attack.html"},
        )
        self.assertEqual(status, 403)
        self.assertEqual(self.workbench.get_question(question["id"])["version"], 1)

    def test_dns_rebinding_hostname_write_rejected(self):
        # DNS 重绑定页面的 Origin 与 Host 相同，只能靠主机名形态识别。
        headers = {
            "Host": "rebind.evil.example",
            "Origin": "http://rebind.evil.example",
            "Idempotency-Key": "rebind-create",
        }
        status, _, payload = self.request("POST", "/api/questions",
                                          body=dict(QUESTION), headers=headers)
        self.assertEqual(status, 403)
        self.assertEqual(payload["error"]["code"], "cross_site_request")
        self.assertEqual(self.workbench.list_questions()["total"], 0)


class OriginlessApiWriteTest(WebRequestTestCase):
    """没有 Origin/Referer 的 CLI、Agent 调用可以写入并幂等重放。"""

    def test_origin_less_write_and_replay(self):
        create_headers = {"Idempotency-Key": "cli-create-1"}
        status, _, created = self.request("POST", "/api/questions",
                                          body=dict(QUESTION), headers=create_headers)
        self.assertEqual(status, 201)
        self.assertFalse(created["data"]["replayed"])
        question = created["data"]["question"]

        status, _, replay = self.request("POST", "/api/questions",
                                         body=dict(QUESTION), headers=create_headers)
        self.assertEqual(status, 201)
        self.assertTrue(replay["data"]["replayed"])
        self.assertEqual(replay["data"]["question"]["id"], question["id"])
        self.assertEqual(self.workbench.list_questions()["total"], 1)

        update = {"stem": "更新后的题干", "expected_version": 1}
        update_headers = {"Idempotency-Key": "cli-update-1"}
        status, _, updated = self.request("PUT", f"/api/questions/{question['id']}",
                                          body=update, headers=update_headers)
        self.assertEqual(status, 200)
        self.assertEqual(updated["data"]["question"]["version"], 2)
        status, _, replay_update = self.request("PUT", f"/api/questions/{question['id']}",
                                                body=update, headers=update_headers)
        self.assertEqual(status, 200)
        self.assertTrue(replay_update["data"]["replayed"])
        self.assertEqual(replay_update["data"]["question"]["version"], 2)

        # DELETE 没有请求体，不要求 Content-Type。
        delete_headers = {"Idempotency-Key": "cli-delete-1"}
        status, _, deleted = self.request(
            "DELETE", f"/api/questions/{question['id']}?expected_version=2",
            headers=delete_headers, content_type=None,
        )
        self.assertEqual(status, 200)
        self.assertEqual(deleted["data"]["deleted"]["id"], question["id"])
        status, _, replay_delete = self.request(
            "DELETE", f"/api/questions/{question['id']}?expected_version=2",
            headers=delete_headers, content_type=None,
        )
        self.assertEqual(status, 200)
        self.assertTrue(replay_delete["data"]["replayed"])


class BrowserPageWriteTest(PreviewWebRequestTestCase):
    """预览页面和本机页面的正常写入必须通过。"""

    def test_preview_page_write_and_retry_reuse(self):
        # 预览页面的 Origin 是网关改写后的上游入口；本进程收到的 Host 可能是上游
        # 主机，也可能是预览主机，写入判定不依赖它。
        page_headers = {
            "Host": UPSTREAM_HOST,
            "Origin": INGRESS_ORIGIN,
            "Idempotency-Key": "page-create-1",
        }
        status, _, created = self.request("POST", "/api/questions",
                                          body=dict(QUESTION), headers=page_headers)
        self.assertEqual(status, 201)
        question = created["data"]["question"]

        # 响应丢失后前端复用同一个 Idempotency-Key 重试，不会重复创建。
        status, _, replay = self.request("POST", "/api/questions",
                                         body=dict(QUESTION), headers=page_headers)
        self.assertEqual(status, 201)
        self.assertTrue(replay["data"]["replayed"])
        self.assertEqual(replay["data"]["question"]["id"], question["id"])
        self.assertEqual(self.workbench.list_questions()["total"], 1)

        # 本机同源页面（http://127.0.0.1:<port>）也可以写入。
        local_origin_headers = {
            "Origin": f"http://127.0.0.1:{self.port}",
            "Idempotency-Key": "page-update-2",
        }
        status, _, updated = self.request(
            "PUT", f"/api/questions/{question['id']}",
            body={"stem": "本机页面更新", "expected_version": 1},
            headers=local_origin_headers,
        )
        self.assertEqual(status, 200)
        self.assertEqual(updated["data"]["question"]["version"], 2)

        status, _, _ = self.request("POST", "/api/questions",
                                    body={"stem": "本机页面新建"},
                                    headers={"Origin": f"http://127.0.0.1:{self.port}",
                                             "Idempotency-Key": "local-create-1"})
        self.assertEqual(status, 201)
        self.assertEqual(self.workbench.list_questions()["total"], 2)

        # 同源但非本机形态的主机名（DNS 重绑定页面的典型形态）必须拒绝：
        # 它可以把 <32 位十六进制>.evil.example 解析到本机，Origin 与 Host 天然相同。
        rebind_host = f"{PREVIEW_ID}.evil.example.test"
        for host in (rebind_host, "rebind.evil.example"):
            status, _, payload = self.request(
                "POST", "/api/questions",
                body={"stem": "重绑定注入"},
                headers={"Host": host, "Origin": f"https://{host}",
                         "Idempotency-Key": "rebind-same-origin"},
            )
            self.assertEqual(status, 403, host)
            self.assertEqual(payload["error"]["code"], "cross_site_request")
        self.assertEqual(self.workbench.list_questions()["total"], 2)

    def test_form_encoded_write_body_rejected(self):
        attempts = [
            ("text/plain; charset=utf-8", b'{"stem":"form"}'),
            ("application/x-www-form-urlencoded", b"stem=form"),
            ("multipart/form-data; boundary=x", b"--x--"),
        ]
        for content_type, raw in attempts:
            status, _, payload = self.request(
                "POST", "/api/questions", raw_body=raw, content_type=content_type,
                headers={"Idempotency-Key": "form-create"},
            )
            self.assertEqual(status, 415, content_type)
            self.assertEqual(payload["error"]["code"], "unsupported_media_type")
        self.assertEqual(self.workbench.list_questions()["total"], 0)

        # 缺少 Content-Type 的 JSON 请求体同样拒绝。
        status, _, payload = self.request("POST", "/api/questions",
                                          body=dict(QUESTION), content_type=None)
        self.assertEqual(status, 415)
        self.assertEqual(payload["error"]["code"], "unsupported_media_type")

        # 带 charset 的 application/json 正常通过。
        status, _, ok = self.request(
            "POST", "/api/questions", body=dict(QUESTION),
            headers={"Idempotency-Key": "json-charset-1"},
            content_type="application/json; charset=utf-8",
        )
        self.assertEqual(status, 201)
        self.assertTrue(ok["ok"])


class LocalPageWriteTest(WebRequestTestCase):
    """本地部署形态下，同源页面的写入流程必须完整可用。"""

    def test_other_local_port_origin_rejected(self):
        # 同一主机上另一个端口属于不同源：本机其他服务或被注入的本地页面
        # 不能借「主机名相同」写入题库。
        for origin in (f"http://127.0.0.1:{self.port + 1}",
                       "http://127.0.0.1:9",
                       "http://localhost:1"):
            status, _, payload = self.request(
                "POST", "/api/questions", body=dict(QUESTION),
                headers={"Origin": origin, "Idempotency-Key": "other-port"},
            )
            self.assertEqual(status, 403, origin)
            self.assertEqual(payload["error"]["code"], "cross_site_request", origin)
        self.assertEqual(self.workbench.list_questions()["total"], 0)

    def test_local_same_origin_write_flow(self):
        origin = f"http://127.0.0.1:{self.port}"
        status, _, created = self.request(
            "POST", "/api/questions", body=dict(QUESTION),
            headers={"Origin": origin, "Idempotency-Key": "local-page-create"},
        )
        self.assertEqual(status, 201)
        question = created["data"]["question"]

        status, _, updated = self.request(
            "PUT", f"/api/questions/{question['id']}",
            body={"stem": "本地页面编辑", "expected_version": 1},
            headers={"Origin": origin, "Referer": f"{origin}/",
                     "Idempotency-Key": "local-page-update"},
        )
        self.assertEqual(status, 200)
        self.assertEqual(updated["data"]["question"]["version"], 2)

        # DELETE 没有请求体，同源页面照常可用。
        status, _, deleted = self.request(
            "DELETE", f"/api/questions/{question['id']}?expected_version=2",
            headers={"Origin": origin, "Idempotency-Key": "local-page-delete"},
            content_type=None,
        )
        self.assertEqual(status, 200)
        self.assertEqual(deleted["data"]["deleted"]["id"], question["id"])
        self.assertEqual(self.workbench.list_questions()["total"], 0)


class HostAllowlistTest(WebRequestTestCase):
    """本地运行时只有本机形态的 Host 可用，预览域名形态不可用。"""

    def test_local_mode_rejects_preview_and_public_hosts(self):
        # 本机形态：IP 字面量与 localhost 正常。
        for host in (f"127.0.0.1:{self.port}", f"localhost:{self.port}", "localhost"):
            status, _, payload = self.request("GET", "/api/health", headers={"Host": host})
            self.assertEqual(status, 200, host)
            self.assertTrue(payload["ok"], host)

        # 公网域名与 DNS 重绑定形态一律拒绝，读取路径也不能绕过。
        blocked = [
            "rebind.evil.example",
            f"{PREVIEW_ID}.evil.example.test",
            PREVIEW_HOST,
            UPSTREAM_HOST,
            "evil.example.test:8765",
        ]
        for host in blocked:
            status, _, payload = self.request("GET", "/api/health", headers={"Host": host})
            self.assertEqual(status, 403, host)
            self.assertEqual(payload["error"]["code"], "cross_site_request", host)

        # 题目读取属于最敏感的数据面，重绑定形态必须完全拿不到。
        self.create_question()
        status, _, payload = self.request(
            "GET", "/api/questions", headers={"Host": f"{PREVIEW_ID}.evil.example.test"},
        )
        self.assertEqual(status, 403)
        self.assertNotIn("data", payload)

        status, _, payload = self.request(
            "HEAD", "/", headers={"Host": "rebind.evil.example"})
        self.assertEqual(status, 403)

    def test_missing_host_stays_available_for_probes(self):
        # 非浏览器客户端可能省略 Host（HTTP/1.0 或自建探测），不能因此打断健康检查。
        status, _, payload = self.request("GET", "/api/health", headers={"Host": ""})
        self.assertEqual(status, 200)
        self.assertTrue(payload["ok"])


class PreviewHostAllowlistTest(PreviewWebRequestTestCase):
    """预览形态下平台入口的两种 Host 都放行，公网域名仍然拒绝。"""

    def test_preview_mode_accepts_platform_hosts(self):
        # 预览页面经网关转发：Host 是 <32 位预览 ID>.<预览域名>。
        status, _, payload = self.request("GET", "/api/health", headers={"Host": PREVIEW_HOST})
        self.assertEqual(status, 200)
        self.assertTrue(payload["ok"])
        status, headers, _ = self.request("GET", "/", headers={"Host": PREVIEW_HOST})
        self.assertEqual(status, 200)
        self.assertIn("text/html", headers["content-type"])

        # 平台就绪探测走供应商 HTTPS 入口，Host 属于 *.sandbox.aliyuncs.com。
        status, _, payload = self.request("GET", "/api/health", headers={"Host": UPSTREAM_HOST})
        self.assertEqual(status, 200)
        self.assertTrue(payload["ok"])

        # 预览形态同样不能放宽到普通公网域名；`.sandbox.aliyuncs.com` 之外
        # 的地址必须拒绝。
        for host in ("rebind.evil.example", "evil.example.test:8765"):
            status, _, payload = self.request("GET", "/api/health", headers={"Host": host})
            self.assertEqual(status, 403, host)
            self.assertEqual(payload["error"]["code"], "cross_site_request", host)

        # 预览域名不是插件可配置项（由平台 settings 决定，且 ALB 传给进程的 Host
        # 未经证实），因此预览形态只能按 `<32 位预览 ID>.<域名>` 的形状判断，
        # 无法校验域名本身。这是只在本机运行时收紧到严格白名单的原因：
        # 本机形态下该形状同样被拒绝，见 HostAllowlistTest。
        status, _, payload = self.request(
            "GET", "/api/health", headers={"Host": f"{PREVIEW_ID}.evil.example.test"})
        self.assertEqual(status, 200)


if __name__ == "__main__":
    unittest.main(verbosity=2)
