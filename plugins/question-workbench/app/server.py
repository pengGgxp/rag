"""题库工作台的 HTTP 服务与 JSON API。

只使用标准库 ``http.server``。本地缺省监听 ``127.0.0.1``；云电脑预览由
``start_preview`` 显式传 ``--host 0.0.0.0``。浏览器访问根路径得到单页工作台；
Agent 或脚本调用 ``/api/*`` 得到 JSON。

接口一览：
    GET    /api/health
    GET    /api/questions?q=&tag=&difficulty=&limit=&offset=
    POST   /api/questions
    GET    /api/questions/{id}
    PUT    /api/questions/{id}          请求体需含 expected_version
    DELETE /api/questions/{id}?expected_version=N
    GET    /api/papers
    POST   /api/papers
    GET    /api/papers/{id}
    GET    /api/papers/{id}/docx?answers=1|0

并发模型为多线程 + 核心层文件锁；适合单教师使用，不承诺多用户高并发。

写入校验按知库 ``start_preview`` 预览代理的实际转发约定设计：
* 浏览器入口是 ``https://<32 位预览 ID>.<预览域名>``；网关把请求转发到
  ``https://<沙箱入口主机>`` 并剥离了浏览器的 ``Host``，``httpx`` 会按上游 URL
  重建 ``Host``，因此本进程实际收到的是 ``*.sandbox.aliyuncs.com``，而不是预览
  域名。两者都在预览形态下放行，不能要求固定 ``Host``；
* 网关会剥离浏览器的 ``Origin``/``Referer``，并在同源写请求上把 ``Origin``
  改写为供应商入口域名（``*.sandbox.aliyuncs.com``），因此也不能要求
  ``Origin`` 与 ``Host`` 相同；
* 没有 ``Origin``/``Referer`` 的调用来自 CLI、Agent 或受控代理，必须放行；
* ``POST``/``PUT``/``PATCH`` 必须是 ``application/json``（即使没有请求体），
  HTML 表单无法伪造成该类型；
* ``Host`` 对所有请求（含读取）按形态收口：本机形态始终可用，预览形态与
  ``*.sandbox.aliyuncs.com`` 只在非回环监听（预览形态）下可用，其余公网域名
  返回 403，从而挡住指向本机的 DNS 重绑定页面；
* 本机同源判定比较完整的 ``主机:端口``，同一主机上其他端口的页面不算同源。

浏览器页面为每次写操作生成稳定的 ``Idempotency-Key``，失败重试复用同一个键，
避免响应丢失或重复点击造成重复题目/试卷。
"""

from __future__ import annotations

import argparse
import ipaddress
import json
import re
import sys
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, List, NoReturn, Optional, Tuple
from urllib.parse import parse_qs, quote, unquote, urlsplit

if __package__ in (None, ""):  # 允许 python3 app/server.py 直接运行
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.core import PLUGIN_VERSION, QWError, QuestionWorkbench  # noqa: E402

MAX_BODY_BYTES = 2 * 1024 * 1024
_TRUE_VALUES = {"1", "true", "yes", "on"}
_FALSE_VALUES = {"0", "false", "no", "off"}
RESTRICTED_PREVIEW_PORTS = {2049, 2375, 2376, 3306, 5432, 5900, 6379, 8001, 8082, 11211}
JSON_MEDIA_TYPE = "application/json"
# 预览入口 URL 由平台按 ``<row.id.hex>.<PREVIEW_DOMAIN>`` 生成，沙箱入口再用它
# 覆盖 Host；模式来自 backend/app/preview_gateway.py 与 backend/app/cloud_computer/preview.py。
_PREVIEW_HOST_PATTERN = re.compile(r"^[0-9a-f]{32}\.[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$")
# 预览页面的 Origin 会被网关改写为上游入口地址；上游入口必须是阿里云沙箱域名，
# 见 backend/app/preview_gateway.py 第 61-63 行的 expected_suffix 校验。
_UPSTREAM_ORIGIN_SUFFIX = ".sandbox.aliyuncs.com"
# 进程可能被直接以供应商入口地址访问（如适配器的 preview_target 就绪探测），
# 见 backend/app/cloud_computer/adapter.py 的 preview_target。
_UPSTREAM_HOST_SUFFIX = ".sandbox.aliyuncs.com"
_PAGE_CSP = (
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; "
    "connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"
)

_ENDPOINTS = [
    {"method": "GET", "path": "/", "description": "单页工作台"},
    {"method": "GET", "path": "/api/health", "description": "运行状态"},
    {"method": "GET", "path": "/api/questions", "description": "检索题目"},
    {"method": "POST", "path": "/api/questions", "description": "新建题目"},
    {"method": "GET", "path": "/api/questions/{id}", "description": "查看题目"},
    {"method": "PUT", "path": "/api/questions/{id}", "description": "更新题目（带预期版本）"},
    {"method": "DELETE", "path": "/api/questions/{id}", "description": "删除题目（带预期版本）"},
    {"method": "GET", "path": "/api/papers", "description": "列出试卷"},
    {"method": "POST", "path": "/api/papers", "description": "生成不可变试卷快照"},
    {"method": "GET", "path": "/api/papers/{id}", "description": "查看试卷快照"},
    {"method": "GET", "path": "/api/papers/{id}/docx", "description": "下载 DOCX"},
]


def _request_hostname(value: Optional[str]) -> Optional[str]:
    """从 ``Host`` 请求头解析小写主机名，兼容端口和 IPv6 字面量。"""
    if not value:
        return None
    try:
        hostname = urlsplit("//" + value.strip()).hostname
    except ValueError:
        return None
    return hostname.lower() if hostname else None


def _origin_hostname(value: str) -> Optional[str]:
    """解析 ``Origin``/``Referer`` 的主机名；``null`` 或非 HTTP(S) 视为无效。"""
    candidate = value.strip()
    if not candidate or candidate.lower() == "null":
        return None
    try:
        parts = urlsplit(candidate)
    except ValueError:
        return None
    if parts.scheme.lower() not in ("http", "https") or not parts.hostname:
        return None
    return parts.hostname.lower()


def _authority(value: str, default_port: Optional[int] = None,
               scheme: str = "http") -> Optional[str]:
    """把 ``Host`` 或来源地址归一化成 ``主机:端口``。

    只比较主机名会把同一主机上**其他端口**的本地页面当成同源，因此同源判定
    必须连端口一起比较。

    Args:
        value: 原始 ``Host`` 值，或完整的来源 URL。
        default_port: 缺省端口；``None`` 时按 ``scheme`` 取 80/443。
        scheme: 仅在未显式给出 ``default_port`` 时使用。

    Returns:
        归一化的 ``主机:端口``，无法解析时返回 ``None``。
    """
    candidate = value.strip()
    if not candidate:
        return None
    if "://" not in candidate:
        candidate = "//" + candidate
    try:
        parts = urlsplit(candidate)
        host = parts.hostname
        port = parts.port
    except ValueError:
        return None
    if not host:
        return None
    if port is None:
        if default_port is not None:
            port = default_port
        else:
            port = 443 if parts.scheme.lower() == "https" else 80
    return f"{host.lower()}:{port}"


def _is_ip_literal(hostname: str) -> bool:
    """判断主机名是否为 IPv4/IPv6 字面量（浏览器不会对字面量做 DNS 重绑定）。"""
    try:
        ipaddress.ip_address(hostname)
    except ValueError:
        return False
    return True


def _is_loopback_bind(host: str) -> bool:
    """判断监听地址是否只对本机回环开放。

    Args:
        host: ``--host`` 传入的监听地址。

    Returns:
        只监听回环地址时返回 ``True``；``0.0.0.0``、``::`` 与普通主机名返回
        ``False``。
    """
    value = (host or "").strip()
    if not value:
        return False
    if value in ("0.0.0.0", "::", "[::]", "*"):
        return False
    if value == "localhost":
        return True
    try:
        return ipaddress.ip_address(value).is_loopback
    except ValueError:
        return False


def _is_preview_host(hostname: str) -> bool:
    """判断主机名是否符合预览入口 ``<32 位预览 ID>.<域名>`` 的约定。"""
    return bool(_PREVIEW_HOST_PATTERN.match(hostname))


class WorkbenchHTTPServer(ThreadingHTTPServer):
    """携带题库服务与静态资源目录的 HTTP 服务器。"""

    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, address: Tuple[str, int], workbench: QuestionWorkbench,
                 web_dir: Optional[Path] = None,
                 preview_mode: Optional[bool] = None) -> None:
        self.workbench = workbench
        self.web_dir = Path(web_dir) if web_dir else Path(__file__).resolve().parent / "web"
        # 预览形态只由「是否对回环之外开放」决定：本地默认监听 127.0.0.1，
        # 平台 start_preview 必须显式 --host 0.0.0.0。这样本机运行时就不会把
        # 预览域名形态当作可信来源，DNS 重绑定页面拿不到任何 API。
        self.preview_mode = (not _is_loopback_bind(address[0])
                             if preview_mode is None else bool(preview_mode))
        super().__init__(address, WorkbenchRequestHandler)


class WorkbenchRequestHandler(BaseHTTPRequestHandler):
    """处理页面静态资源与 JSON API。"""

    server_version = "QuestionWorkbench/" + PLUGIN_VERSION
    protocol_version = "HTTP/1.1"

    # ------------------------------------------------------------------
    # 通用响应
    # ------------------------------------------------------------------
    @property
    def workbench(self) -> QuestionWorkbench:
        return self.server.workbench  # type: ignore[attr-defined]

    @property
    def web_dir(self) -> Path:
        return self.server.web_dir  # type: ignore[attr-defined]

    def log_message(self, format: str, *args: Any) -> None:
        sys.stderr.write("[question-workbench] %s - %s\n" % (
            self.address_string(), format % args,
        ))
        sys.stderr.flush()

    def _send_json(self, status: int, payload: Dict[str, Any]) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self._send_security_headers("application/json")
        self.end_headers()
        # HEAD 只返回与 GET 相同的头，正文按 HTTP 约定丢弃。
        if self.command != "HEAD":
            self.wfile.write(body)

    def _send_bytes(self, status: int, body: bytes, content_type: str,
                    extra_headers: Optional[Dict[str, str]] = None) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self._send_security_headers(content_type, extra_headers)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    @staticmethod
    def _security_headers(content_type: str) -> Dict[str, str]:
        """返回通用安全响应头；HTML 页面额外限制脚本、表单与嵌入来源。"""
        headers = {
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
        }
        if content_type.startswith("text/html"):
            headers["Content-Security-Policy"] = _PAGE_CSP
        return headers

    def _send_security_headers(self, content_type: str,
                               extra_headers: Optional[Dict[str, str]] = None) -> None:
        """发送安全响应头；请求体未读完时声明关闭连接，避免连接复用错位。"""
        headers = dict(self._security_headers(content_type))
        headers.update(extra_headers or {})
        for name, value in headers.items():
            self.send_header(name, value)
        if self.close_connection:
            self.send_header("Connection", "close")

    def _send_error(self, error: QWError) -> None:
        self._send_json(error.status, {"ok": False, "error": error.as_error()})

    def _guard(self, handler) -> None:
        """统一捕获业务错误与未预期异常。"""
        try:
            handler()
        except QWError as exc:
            self._send_error(exc)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as exc:  # pragma: no cover - 兜底路径由集成测试覆盖
            traceback.print_exc()
            sys.stderr.flush()
            self._send_json(500, {
                "ok": False,
                "error": {"code": "internal_error",
                          "message": "服务内部错误，请查看服务端 stderr 日志",
                          "details": {"type": type(exc).__name__}},
            })

    # ------------------------------------------------------------------
    # 请求解析
    # ------------------------------------------------------------------
    def _path(self) -> str:
        path = urlsplit(self.path).path
        path = unquote(path)
        return path.rstrip("/") or "/"

    def _query(self) -> Dict[str, List[str]]:
        return parse_qs(urlsplit(self.path).query, keep_blank_values=True)

    @staticmethod
    def _first(query: Dict[str, List[str]], name: str,
               default: Optional[str] = None) -> Optional[str]:
        values = query.get(name)
        return values[0] if values else default

    def _read_json(self) -> Dict[str, Any]:
        """读取并解析 JSON 请求体，限制大小与类型。"""
        raw_length = self.headers.get("Content-Length")
        if not raw_length:
            raise QWError("invalid_request", "请求缺少 Content-Length", 400)
        try:
            length = int(raw_length)
        except ValueError as exc:
            # 无法确定请求体边界，关闭连接避免把正文当成下一个请求。
            self.close_connection = True
            raise QWError("invalid_request", "Content-Length 无效", 400) from exc
        if length <= 0:
            raise QWError("invalid_request", "请求体不能为空", 400)
        if length > MAX_BODY_BYTES:
            self.close_connection = True
            raise QWError("payload_too_large",
                          f"请求体不能超过 {MAX_BODY_BYTES // (1024 * 1024)} MiB", 413)
        raw = self.rfile.read(length)
        try:
            text = raw.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise QWError("invalid_request", "请求体必须是 UTF-8 文本", 400) from exc
        try:
            payload = json.loads(text)
        except ValueError as exc:
            raise QWError("invalid_request", f"请求体不是有效 JSON：{exc}", 400) from exc
        if not isinstance(payload, dict):
            raise QWError("invalid_request", "请求体必须是 JSON 对象", 400)
        return payload

    def _check_write_request(self) -> None:
        """校验非安全写请求的主机、来源与请求体类型。

        知库 ``start_preview`` 预览代理的实际约定（见 ``docs/cloud-http-preview.md``、
        ``backend/app/preview_gateway.py`` 与 ``backend/app/cloud_computer/adapter.py``）：

        * 网关在转发前剥离浏览器的 ``Origin``/``Referer``/``Sec-*``/``X-Forwarded-*``，
          只有当 ``Origin`` 恰等于预览入口时，才把它改写为上游入口
          ``https://<上游主机>``，且该上游主机必须通过 ``.sandbox.aliyuncs.com``
          后缀校验；
        * 项目进程收到的 ``Host`` 由平台入口/负载均衡决定，其真实值未在本机验证，
          因此**不能**把 ``Host`` 或任何转发头当作认证依据；
        * 浏览器禁止脚本伪造 ``Origin``，凡是来自浏览器页面的非 GET/HEAD 请求必带
          ``Origin``；没有 ``Origin`` 的调用来自 CLI、Agent 或受控代理；
        * HTML 表单只能发送 text/plain、urlencoded 或 multipart，不能伪造成
          ``application/json``，因此 JSON 类型校验可以挡住表单 CSRF。

        据此的判定顺序（只作用于写请求，健康检查/页面/读取保持原行为）：

        1. 有 ``Origin``/``Referer`` 时逐个校验：要么是网关改写后的上游入口
           （预览页面），要么与本机直连页面的 ``Host`` 同名；
        2. 其余浏览器来源（含 DNS 重绑定页面）一律 403；
        3. 没有来源头的调用放行，交给下游幂等与类型校验；
        4. ``POST``/``PUT``/``PATCH`` 必须声明 ``application/json``，**即使没有
           请求体**；``DELETE`` 只在带请求体时才要求。HTML 表单只能发送
           ``text/plain``、``urlencoded`` 或 ``multipart``，也无法发出
           ``DELETE``，因此这条挡住整类表单 CSRF，同时不改变现有调用约定。

        Raises:
            QWError: 主机、来源或请求体类型不符合写入约定。
        """
        # ``Host`` 由所有请求统一校验（含本机/预览形态与 DNS 重绑定拦截）。
        host = self._check_request_host()
        origins: List[Tuple[str, str]] = []
        for name in ("Origin", "Referer"):
            raw = self.headers.get(name)
            if not raw:
                continue
            for token in raw.split():
                origin_host = _origin_hostname(token)
                if origin_host is None:
                    self._reject_write("cross_site_request", "请求来源校验失败，请从题库工作台页面重新操作")
                origins.append((token, origin_host))
        # 浏览器对非 GET/HEAD 请求必带 Origin；缺来源头的调用来自 CLI/Agent/
        # 受控代理，放行并由 JSON 类型校验兜底，避免挡掉正常自动化写入。
        if origins:
            # Host 不参与预览判定的认证决策；仅在尝试「本机同源」时需要它可用。
            kind = self._write_host_kind(host) if host else None
            authority = _authority(self.headers.get("Host") or "") if host else None
            for token, origin_host in origins:
                if not self._is_trusted_origin(token, origin_host, authority, kind):
                    self._reject_write("cross_site_request", "请求来源校验失败，请从题库工作台页面重新操作")
        # HTML 表单只能提交 POST，且只能使用 text/plain、urlencoded 或
        # multipart；因此对 POST/PUT/PATCH 一律要求 JSON，即使没有请求体，
        # 跨站页面也无法伪造。DELETE 只在带请求体时要求。
        needs_json = self.command in ("POST", "PUT", "PATCH") or self._request_body_length() > 0
        if needs_json and not self._is_json_content_type():
            self._reject_write("unsupported_media_type",
                               "写请求必须使用 Content-Type: application/json", 415)

    @staticmethod
    def _write_host_kind(hostname: str) -> Optional[str]:
        """返回写请求主机名的信任类别。

        Args:
            hostname: 已解析小写的 ``Host`` 主机名。

        Returns:
            * ``"local"``：IP 字面量、``localhost`` 或单标签主机名，即本机直连；
            * ``"preview"``：``<32 位预览 ID>.<预览域名>``，即平台预览入口；
            * ``None``：普通公网域名，可能来自 DNS 重绑定页面，不可信。
        """
        if _is_ip_literal(hostname) or hostname == "localhost":
            return "local"
        if _is_preview_host(hostname):
            return "preview"
        if "." not in hostname:
            return "local"
        return None

    @staticmethod
    def _is_trusted_origin(origin_value: str, origin_host: str,
                           request_authority: Optional[str],
                           kind: Optional[str]) -> bool:
        """判断 ``Origin``/``Referer`` 主机是否可信。

        可信来源只有两种：

         * 预览页面：``Origin`` 是网关改写后的上游入口地址。网关的改写规则是
           ``headers["origin"] = "https://" + target["host"]``，而 ``target["host"]``
          必须通过 ``expected_suffix`` 校验（``.sandbox.aliyuncs.com``），因此预览
          页面的 ``Origin`` 必然是该域名下的 https 地址。这条**不依赖** ``Host``，
          因为 ALB 实际传给进程的 ``Host`` 值未经验证，不能作为认证依据。
        * 本机直连页面：``Host`` 是本机形态，且来源与 ``Host`` 的
          ``主机:端口`` 完全一致（只比主机名会把同一主机上其他端口的页面
          当成同源）。

        跨站页面不会走到这里：网关在转发前就剥离了 ``Origin``/``Referer``
        （``STRIP_REQUEST``），只在 ``Origin`` 恰等于预览入口时重新写上改写后的值。
        浏览器不允许脚本伪造 ``Origin``，所以「Origin 是阿里云沙箱域名」可以作为
        预览链路的证据；而 DNS 重绑定页面只能发出自身域名的 ``Origin``。

        Args:
            origin_value: 原始 ``Origin``/``Referer`` 值。
            origin_host: 已解析的来源主机名。
            request_authority: 当前请求 ``Host`` 归一化成 ``主机:端口``；可能为空。
            kind: ``Host`` 的信任类别，见 :meth:`_write_host_kind`。

        Returns:
            本机同源页面或预览链路来源返回 ``True``。
        """
        if kind == "local":
            return (request_authority is not None
                    and _authority(origin_value) == request_authority)
        # 预览链路：网关改写后的上游入口地址，与 Host 形态无关。
        if (urlsplit(origin_value).scheme.lower() == "https"
                and origin_host.endswith(_UPSTREAM_ORIGIN_SUFFIX)):
            return True
        return False

    def _request_body_length(self) -> int:
        """返回可解析的请求体长度；无效长度交给 ``_read_json`` 报错。"""
        raw = self.headers.get("Content-Length")
        if not raw:
            return 0
        try:
            return int(raw)
        except ValueError:
            return 0

    def _is_json_content_type(self) -> bool:
        """判断写请求体是否为 JSON，允许携带 charset 等参数。"""
        value = self.headers.get("Content-Type") or ""
        return value.split(";", 1)[0].strip().lower() == JSON_MEDIA_TYPE

    def _discard_request_body(self, limit: int = 1 << 20) -> None:
        """丢弃可预期长度的请求体，避免关闭连接时发出 RST 冲掉错误响应。

        请求在读取正文之前就被拒绝时，套接字里还有未消费的字节；直接关闭会让
        Windows 发送 RST，客户端可能读不到已经写出的 403 响应。这里先按
        ``Content-Length`` 读掉正文（上限 1 MiB，超大请求体仍走关闭路径）。
        """
        raw = self.headers.get("Content-Length")
        if not raw:
            return
        try:
            length = int(raw)
        except ValueError:
            return
        if length <= 0 or length > limit:
            return
        try:
            self.rfile.read(length)
        except OSError:
            pass

    def _reject_write(self, code: str, message: str, status: int = 403) -> NoReturn:
        """拒绝写请求；先丢弃未读正文，再关闭连接以免污染后续请求。"""
        self._discard_request_body()
        self.close_connection = True
        raise QWError(code, message, status)

    def _reject_request(self, code: str, message: str, status: int = 403) -> NoReturn:
        """拒绝请求；读取路径没有未消费的请求体，不需要关闭连接。"""
        raise QWError(code, message, status)

    def _check_request_host(self) -> Optional[str]:
        """校验 ``Host`` 是否属于本服务允许的访问形态。

        浏览器发出的每个请求都带 ``Host``，而 DNS 重绑定页面只能把
        ``<32 位十六进制>.evil.example`` 这类域名解析到本机。因此这里对所有请求
        统一收口，而不只是写请求：

        * 本机形态（IP 字面量、``localhost``、单标签主机名）始终放行；
        * 预览形态（``<32 位预览 ID>.<预览域名>``）与供应商入口
          （``*.sandbox.aliyuncs.com``）只在 ``preview_mode`` 下放行，因为只有
          平台 ``start_preview`` 会以非回环地址监听；
        * 其他公网域名一律 403。

        平台就绪探测走供应商 HTTPS 入口（见 ``adapter.py`` 的
        ``preview_target``，``GET https://{host}/``），其 ``Host`` 属于
        ``*.sandbox.aliyuncs.com``；预览页面经网关转发后 ``Host`` 是
        ``<32 位预览 ID>.<预览域名>``。两种形态都在 ``preview_mode`` 下放行，
        因此本机加固不影响真实预览与健康检查。

        省略 ``Host`` 的请求只能来自非浏览器客户端（HTTP/1.0 或自建探测），
        不属于重绑定场景，放行以保证探测可用。

        Returns:
            已解析的 ``Host`` 主机名；未带 ``Host`` 时返回 ``None``。

        Raises:
            QWError: ``Host`` 无法解析或不在允许范围内。
        """
        raw_host = self.headers.get("Host")
        if not raw_host:
            return None
        host = _request_hostname(raw_host)
        if not host:
            self._reject_request("cross_site_request",
                                 "请求地址无法识别，请使用服务启动时输出的地址打开页面")
        kind = self._write_host_kind(host)
        if kind == "local":
            return host
        if self.server.preview_mode and (kind == "preview"
                                         or host.endswith(_UPSTREAM_HOST_SUFFIX)):
            return host
        self._reject_request("cross_site_request",
                             "请求地址不受支持，请使用服务启动时输出的地址打开页面")

    def _idempotency_header(self) -> Optional[str]:
        value = self.headers.get("Idempotency-Key")
        return value.strip() if value and value.strip() else None

    def _if_match_version(self) -> Optional[int]:
        """解析 ``If-Match`` 头中的版本号。"""
        value = self.headers.get("If-Match")
        if not value:
            return None
        cleaned = value.strip()
        if cleaned.startswith("W/"):
            cleaned = cleaned[2:].strip()
        cleaned = cleaned.strip('"').strip()
        if not cleaned.isdigit() or int(cleaned) < 1:
            raise QWError("invalid_request", "If-Match 必须是正整数版本号", 400)
        return int(cleaned)

    def _expected_version(self, payload: Optional[Dict[str, Any]] = None,
                          query: Optional[Dict[str, List[str]]] = None) -> int:
        """从请求体、查询串或 ``If-Match`` 中取得一致的预期版本号。"""
        values: List[int] = []
        if payload is not None and payload.get("expected_version") is not None:
            raw = payload.pop("expected_version")
            if isinstance(raw, bool):
                raise QWError("invalid_request", "expected_version 必须是正整数", 400)
            if isinstance(raw, str) and raw.strip().isdigit():
                raw = int(raw.strip())
            if not isinstance(raw, int) or raw < 1:
                raise QWError("invalid_request", "expected_version 必须是正整数", 400)
            values.append(raw)
        if query is not None:
            raw_query = self._first(query, "expected_version")
            if raw_query is not None:
                if not raw_query.strip().isdigit() or int(raw_query.strip()) < 1:
                    raise QWError("invalid_request", "expected_version 必须是正整数", 400)
                values.append(int(raw_query.strip()))
        header_value = self._if_match_version()
        if header_value is not None:
            values.append(header_value)
        if not values:
            raise QWError("invalid_request",
                          "缺少 expected_version；请先读取题目再带版本更新", 400)
        if len(set(values)) != 1:
            raise QWError("invalid_request", "多处提供的 expected_version 不一致", 400)
        return values[0]

    # ------------------------------------------------------------------
    # 路由
    # ------------------------------------------------------------------
    def do_GET(self) -> None:  # noqa: N802 - BaseHTTPRequestHandler 约定
        self._guard(self._get)

    def do_POST(self) -> None:  # noqa: N802
        self._guard(self._post)

    def do_PUT(self) -> None:  # noqa: N802
        self._guard(self._put)

    def do_DELETE(self) -> None:  # noqa: N802
        self._guard(self._delete)

    def do_HEAD(self) -> None:  # noqa: N802
        # 预览健康检查可能使用 HEAD；只返回与 GET 相同的头。
        self._guard(self._head)

    def _head(self) -> None:
        self._check_request_host()
        path = self._path()
        if path in ("/", "/app.js", "/styles.css"):
            body = self._static_body(path)
            self.send_response(200)
            self.send_header("Content-Type", self._static_type(path))
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self._send_security_headers(self._static_type(path))
            self.end_headers()
            return
        raise QWError("not_found", f"路径不存在：{path}", 404)

    def _static_body(self, path: str) -> bytes:
        mapping = {
            "/": "index.html",
            "/app.js": "app.js",
            "/styles.css": "styles.css",
        }
        filename = mapping[path]
        target = self.web_dir / filename
        try:
            return target.read_bytes()
        except OSError as exc:
            raise QWError("storage_error", f"缺少前端资源文件：{filename}", 500,
                          {"reason": str(exc)}) from exc

    @staticmethod
    def _static_type(path: str) -> str:
        if path == "/":
            return "text/html; charset=utf-8"
        if path == "/app.js":
            return "text/javascript; charset=utf-8"
        return "text/css; charset=utf-8"

    def _get(self) -> None:
        self._check_request_host()
        path = self._path()
        if path in ("/", "/app.js", "/styles.css"):
            body = self._static_body(path)
            self._send_bytes(200, body, self._static_type(path))
            return
        if path == "/favicon.ico":
            self._send_bytes(204, b"", "image/x-icon")
            return
        if path == "/api":
            self._send_json(200, {
                "ok": True,
                "data": {"name": "question-workbench", "version": PLUGIN_VERSION,
                         "endpoints": _ENDPOINTS},
            })
            return
        if path == "/api/health":
            self._send_json(200, {"ok": True, "data": self.workbench.health()})
            return
        if path == "/api/questions":
            query = self._query()
            data = self.workbench.list_questions(
                query=self._first(query, "q", self._first(query, "query", "")) or "",
                tags=query.get("tag"),
                difficulty=self._first(query, "difficulty"),
                limit=self._first(query, "limit", "20"),
                offset=self._first(query, "offset", "0"),
            )
            self._send_json(200, {"ok": True, "data": data})
            return
        match = re.fullmatch(r"/api/questions/([^/]+)", path)
        if match:
            question = self.workbench.get_question(match.group(1))
            self._send_json(200, {"ok": True, "data": question})
            return
        if path == "/api/papers":
            query = self._query()
            data = self.workbench.list_papers(
                limit=self._first(query, "limit", "50"),
                offset=self._first(query, "offset", "0"),
            )
            self._send_json(200, {"ok": True, "data": data})
            return
        match = re.fullmatch(r"/api/papers/([^/]+)/docx", path)
        if match:
            query = self._query()
            include_answers = self._answers_flag(self._first(query, "answers", "1"))
            filename, content = self.workbench.export_paper_docx(
                match.group(1), include_answers=include_answers,
            )
            self._send_bytes(
                200, content,
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                {
                    "Content-Disposition": _content_disposition(filename),
                },
            )
            return
        match = re.fullmatch(r"/api/papers/([^/]+)", path)
        if match:
            paper = self.workbench.get_paper(match.group(1))
            self._send_json(200, {"ok": True, "data": paper})
            return
        raise QWError("not_found", f"路径不存在：{path}", 404)

    @staticmethod
    def _answers_flag(value: Optional[str]) -> bool:
        if value is None or value == "":
            return True
        lowered = str(value).strip().lower()
        if lowered in _TRUE_VALUES:
            return True
        if lowered in _FALSE_VALUES:
            return False
        raise QWError("invalid_request", "answers 参数只能是 1/0 或 true/false", 400)

    def _post(self) -> None:
        self._check_write_request()
        path = self._path()
        if path == "/api/questions":
            payload = self._read_json()
            key = self._idempotency_header()
            data = self.workbench.create_question(payload, idempotency_key=key)
            self._send_json(201, {"ok": True, "data": data})
            return
        if path == "/api/papers":
            payload = self._read_json()
            key = self._idempotency_header()
            data = self.workbench.create_paper(payload, idempotency_key=key)
            self._send_json(201, {"ok": True, "data": data})
            return
        raise QWError("not_found", f"路径不存在：{path}", 404)

    def _put(self) -> None:
        self._check_write_request()
        path = self._path()
        match = re.fullmatch(r"/api/questions/([^/]+)", path)
        if not match:
            raise QWError("not_found", f"路径不存在：{path}", 404)
        payload = self._read_json()
        expected = self._expected_version(payload=payload)
        key = self._idempotency_header()
        data = self.workbench.update_question(
            match.group(1), payload, expected, idempotency_key=key,
        )
        self._send_json(200, {"ok": True, "data": data})

    def _delete(self) -> None:
        self._check_write_request()
        path = self._path()
        match = re.fullmatch(r"/api/questions/([^/]+)", path)
        if not match:
            raise QWError("not_found", f"路径不存在：{path}", 404)
        expected = self._expected_version(query=self._query())
        key = self._idempotency_header()
        data = self.workbench.delete_question(match.group(1), expected,
                                              idempotency_key=key)
        self._send_json(200, {"ok": True, "data": data})


def _content_disposition(filename: str) -> str:
    """生成兼容中文文件名的 Content-Disposition。"""
    ascii_fallback = "paper.docx"
    match = re.match(r"^(.*?)(-[0-9a-f]{8})?\.docx$", filename)
    if match and match.group(2):
        ascii_fallback = "paper" + match.group(2) + ".docx"
    return (f"attachment; filename=\"{ascii_fallback}\"; "
            f"filename*=UTF-8''{quote(filename, safe='')}")


def create_server(host: str, port: int, workbench: QuestionWorkbench,
                  web_dir: Optional[Path] = None,
                  preview_mode: Optional[bool] = None) -> WorkbenchHTTPServer:
    """创建（但不启动）HTTP 服务器。

    Args:
        host: 监听地址。本地使用缺省 ``127.0.0.1``；云电脑预览场景必须显式
            传 ``0.0.0.0``，否则平台 ingress 无法连入。
        port: 监听端口；测试可传 0 让系统分配。
        workbench: 已初始化的领域服务。
        web_dir: 静态资源目录，缺省为 ``app/web``。
        preview_mode: 是否按平台预览形态放行预览域名与 ``Host``。缺省由
            ``host`` 推导：只有非回环监听才算预览形态。

    Returns:
        可交给 ``serve_forever()`` 的服务器对象。

    Raises:
        OSError: 地址无法绑定（例如端口被占用）。
    """
    return WorkbenchHTTPServer((host, int(port)), workbench, web_dir, preview_mode)


def serve(host: str = "127.0.0.1", port: int = 8765,
          data_dir: Optional[str] = None) -> None:
    """启动服务并阻塞；绑定成功后先输出一条监听事件。

    Args:
        host: 监听地址。本地缺省只监听 ``127.0.0.1``；云电脑预览由
            ``start_preview`` 显式传入 ``0.0.0.0``。
        port: 监听端口。
        data_dir: 数据目录；缺省为插件目录下的 ``data/``。

    Raises:
        QWError: 端口不在允许范围或绑定失败。
    """
    if int(port) < 1024 or int(port) > 49151:
        raise QWError("invalid_request",
                      "预览端口需在 1024-49151 之间，避免使用系统保留端口", 400,
                      {"port": int(port)})
    if int(port) in RESTRICTED_PREVIEW_PORTS:
        raise QWError("invalid_request", f"端口 {int(port)} 属于平台保留端口，请换一个端口",
                      400, {"port": int(port)})
    try:
        workbench = QuestionWorkbench(data_dir)
        server = create_server(host, int(port), workbench)
    except OSError as exc:
        raise QWError("storage_error",
                      f"无法监听 {host}:{port}；端口可能已被占用，请换一个端口", 500,
                      {"reason": str(exc), "port": int(port)}) from exc
    print(json.dumps({
        "ok": True,
        "data": {
            "event": "listening",
            "host": host,
            "port": server.server_address[1],
            "data_dir": str(workbench.root),
        },
    }, ensure_ascii=False), flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(
        prog="question-workbench-server",
        description="题库工作台 HTTP 服务（前台运行；云电脑预览由 start_preview 托管）。",
    )
    parser.add_argument("--host", default="127.0.0.1",
                        help="监听地址，默认 127.0.0.1（仅本机）；云电脑预览必须显式传 0.0.0.0")
    parser.add_argument("--port", type=int, default=8765, help="监听端口，默认 8765")
    parser.add_argument("--data-dir", default=None, help="数据目录，默认插件目录下 data/")
    options = parser.parse_args()
    try:
        serve(options.host, options.port, options.data_dir)
    except QWError as error:
        print(json.dumps({"ok": False, "error": error.as_error()},
                         ensure_ascii=False), file=sys.stderr, flush=True)
        raise SystemExit(2)
