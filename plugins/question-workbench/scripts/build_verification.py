"""生成题库工作台插件的本地验证报告（仅本地证据）。

执行内容：
1. 运行 ``tests/`` 下的 unittest；
2. 用 CLI 走一遍创建/幂等/版本冲突/组卷/DOCX 导出；
3. 启动 HTTP 服务，测量根页可达时间（要求 < 25 秒）并调用 JSON API；
4. 校验 DOCX 结构；可选地用 python-docx 与 Microsoft Word COM 打开；
5. 用 ``scripts/verify_package.py`` 校验待交付 ZIP，解压后再跑一遍 CLI 与测试；
6. 可选地调用知库后端的 Skill ZIP 解析函数验证导入兼容性；
7. 可选地用无头 Chromium 打开页面，确认前端脚本能把数据渲染出来。

输出 JSON 的 ``scope`` 固定为 ``local-test-evidence-only``，**不包含**线上知库、
云电脑预览链路或对象存储挂载盘的任何实测证据。可选项缺省时对应检查记为
``skipped``（缺省不伪造通过结果），并在 ``unverified_items`` 中如实列出。

在插件目录内执行，所有路径都相对当前工作目录传入，不写死本机绝对路径::

    python scripts/build_verification.py \\
        --zip ../../output/question-workbench-plugin.zip \\
        --out ../../output/question-workbench-plugin-verification.json

    # 可选：额外交叉校验（缺省跳过，不影响其他检查）
    --docx-python <装有 python-docx 的解释器>
    --backend-python <能 import 知库 backend.app 的解释器>
    --backend-root <知库 backend 目录>
    --chrome <无头 Chromium/Chrome 可执行文件>
    --no-word   # 跳过 Word COM
"""

from __future__ import annotations

import argparse
import hashlib
import http.client
import json
import os
import platform
import re
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from xml.etree import ElementTree

PLUGIN_ROOT = Path(__file__).resolve().parent.parent
WORD_NS = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"


def utc_now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def tail(text: str, lines: int = 8) -> str:
    """截取输出末尾若干行，避免报告过大。"""
    if not text:
        return ""
    return "\n".join(str(text).strip().splitlines()[-lines:])


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def run_command(command: List[str], *, cwd: Optional[Path] = None,
                env: Optional[Dict[str, str]] = None, timeout: int = 180) -> Dict[str, Any]:
    """运行子进程并返回结构化结果。"""
    merged_env = os.environ.copy()
    merged_env.setdefault("PYTHONIOENCODING", "utf-8")
    merged_env.setdefault("PYTHONUTF8", "1")
    if env:
        merged_env.update(env)
    started = time.monotonic()
    try:
        process = subprocess.run(
            command, cwd=str(cwd) if cwd else None, env=merged_env,
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            timeout=timeout,
        )
        return {
            "exit_code": process.returncode,
            "stdout": process.stdout or "",
            "stderr": process.stderr or "",
            "duration_seconds": round(time.monotonic() - started, 3),
        }
    except subprocess.TimeoutExpired as exc:
        return {
            "exit_code": None,
            "stdout": (exc.stdout or "") if isinstance(exc.stdout, str) else "",
            "stderr": f"命令超时（{timeout}s）",
            "duration_seconds": round(time.monotonic() - started, 3),
        }


def record(checks: List[Dict[str, Any]], check_id: str, status: str,
           *, command: str = "", details: Optional[Dict[str, Any]] = None,
           evidence: Optional[Dict[str, Any]] = None) -> None:
    """追加一条检查记录。status: passed / failed / skipped。"""
    checks.append({
        "id": check_id,
        "status": status,
        "command": command,
        "details": details or {},
        "evidence": evidence or {},
    })


def check_unit_tests(checks: List[Dict[str, Any]]) -> None:
    """运行 unittest 并解析测试数量。"""
    command = [sys.executable, "-m", "unittest", "discover", "-s", "tests", "-v"]
    result = run_command(command, cwd=PLUGIN_ROOT, timeout=300)
    output = (result["stdout"] + "\n" + result["stderr"]).strip()
    match = re.search(r"Ran (\d+) tests? in ([\d.]+)s", output)
    skipped_match = re.search(r"skipped=(\d+)", output)
    tests = int(match.group(1)) if match else 0
    duration = float(match.group(2)) if match else result["duration_seconds"]
    passed = result["exit_code"] == 0 and tests > 0
    record(
        checks, "unit-tests", "passed" if passed else "failed",
        command=" ".join(command),
        details={
            "exit_code": result["exit_code"],
            "tests": tests,
            "skipped": int(skipped_match.group(1)) if skipped_match else 0,
            "duration_seconds": duration,
            "summary_tail": tail(output, 6),
        },
    )


def _cli(data_dir: Path, *arguments: str, timeout: int = 90) -> Dict[str, Any]:
    """运行插件 CLI 并解析 JSON 输出。"""
    command = [sys.executable, str(PLUGIN_ROOT / "app" / "cli.py"),
               "--data-dir", str(data_dir), *arguments]
    result = run_command(command, cwd=PLUGIN_ROOT, timeout=timeout)
    payload = None
    if result["stdout"].strip():
        try:
            payload = json.loads(result["stdout"])
        except ValueError:
            payload = None
    result["payload"] = payload
    result["command_line"] = " ".join(command[1:])
    return result


def check_cli_flow(checks: List[Dict[str, Any]], temp_root: Path) -> Tuple[Optional[Path], Optional[Path]]:
    """用 CLI 走完创建、幂等、版本冲突、组卷与导出。返回带答案/不带答案 DOCX 路径。"""
    data_dir = temp_root / "cli-data"
    steps: List[Dict[str, Any]] = []
    errors: List[str] = []
    docx_path: Optional[Path] = None
    docx_no_answers: Optional[Path] = None

    def step(name: str, arguments: List[str], expect_exit: int = 0) -> Dict[str, Any]:
        result = _cli(data_dir, *arguments)
        ok = result["exit_code"] == expect_exit and result["payload"] is not None
        steps.append({
            "name": name,
            "command": "app/cli.py " + " ".join(arguments),
            "exit_code": result["exit_code"],
            "expected_exit_code": expect_exit,
            "ok": ok,
            "error": None if ok else (tail(result["stderr"], 5) or tail(result["stdout"], 5)),
        })
        if not ok:
            errors.append(f"{name} 退出码 {result['exit_code']}，期望 {expect_exit}")
        return result

    create_args = [
        "question", "create",
        "--stem", "本地验证题目：勾股定理适用于哪类三角形？",
        "--answer", "直角三角形",
        "--analysis", "a²+b²=c²。",
        "--tags", "验证,数学",
        "--difficulty", "2",
        "--idempotency-key", "verify-create-1",
    ]
    first = step("创建题目", create_args)
    replay = step("幂等重放创建", create_args)
    question_id = None
    if first["payload"] and first["payload"].get("ok"):
        question_id = first["payload"]["data"]["question"]["id"]
        replay_id = (
            replay["payload"]["data"]["question"]["id"]
            if replay["payload"] and replay["payload"].get("ok") else None
        )
        if replay_id != question_id:
            errors.append("幂等重放返回了不同的题目 ID")
        elif not replay["payload"]["data"].get("replayed"):
            errors.append("幂等重放未标记 replayed=true")
    else:
        errors.append("创建题目未返回 JSON 成功结果")

    if question_id:
        copied = step("更新题目", [
            "question", "update", question_id, "--expected-version", "1",
            "--answer", "直角三角形（斜边为最长边）",
        ])
        if copied["payload"] and copied["payload"].get("ok"):
            if copied["payload"]["data"]["question"]["version"] != 2:
                errors.append("更新后版本号不是 2")
        stale = step("过期版本写入", [
            "question", "update", question_id, "--expected-version", "1",
            "--answer", "不应写入的旧版本",
        ], expect_exit=4)
        if stale["payload"] and stale["payload"].get("ok"):
            errors.append("过期版本写入意外成功")
        elif stale["payload"] and stale["payload"]["error"]["code"] != "version_conflict":
            errors.append("过期版本写入未返回 version_conflict")

        paper = step("生成试卷", [
            "paper", "create", "--title", "本地验证试卷",
            "--questions", question_id, "--instructions", "闭卷 30 分钟。",
            "--idempotency-key", "verify-paper-1",
        ])
        paper_id = None
        if paper["payload"] and paper["payload"].get("ok"):
            paper_id = paper["payload"]["data"]["paper"]["id"]
            if paper["payload"]["data"]["paper"]["question_count"] != 1:
                errors.append("试卷题目数量不正确")
        else:
            errors.append("生成试卷失败")

        if paper_id:
            docx_path = temp_root / "verify-paper.docx"
            step("导出含答案 DOCX", [
                "paper", "export", paper_id, "--out", str(docx_path),
            ])
            docx_no_answers = temp_root / "verify-paper-no-answers.docx"
            step("导出不含答案 DOCX", [
                "paper", "export", paper_id, "--no-answers",
                "--out", str(docx_no_answers),
            ])
            listing = step("检索题目", ["question", "list", "--query", "勾股"])
            if listing["payload"] and listing["payload"].get("ok"):
                if listing["payload"]["data"]["total"] != 1:
                    errors.append("检索结果数量不是 1")

    files = [path for path in (docx_path, docx_no_answers) if path and path.exists()]
    record(
        checks, "cli-json-flow", "passed" if not errors else "failed",
        command="python app/cli.py ...（见 evidence.steps）",
        details={"data_dir": str(data_dir), "errors": errors},
        evidence={
            "steps": steps,
            "question_id": question_id,
            "docx_files": [
                {"path": str(path), "size_bytes": path.stat().st_size,
                 "sha256": sha256_file(path)} for path in files
            ],
        },
    )
    return docx_path, docx_no_answers


def _http_json(port: int, method: str, path: str, body: Any = None,
               headers: Optional[Dict[str, str]] = None,
               timeout: float = 10.0) -> Tuple[int, Dict[str, Any], bytes]:
    """调用 HTTP JSON API，返回状态码、JSON 与原始字节。"""
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    request_headers = dict(headers or {})
    payload = None
    if body is not None:
        payload = json.dumps(body, ensure_ascii=False).encode("utf-8")
        request_headers.setdefault("Content-Type", "application/json; charset=utf-8")
    connection.request(method, path, body=payload, headers=request_headers)
    response = connection.getresponse()
    raw = response.read()
    content_type = dict(response.getheaders()).get("Content-Type", "")
    connection.close()
    parsed = json.loads(raw.decode("utf-8")) if "application/json" in content_type and raw else {}
    return response.status, parsed, raw


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _browser_dom(chrome: str, url: str) -> Dict[str, Any]:
    """用无头 Chromium 打开页面并返回 DOM，用于确认前端脚本能渲染数据。"""
    command = [
        chrome, "--headless=new", "--disable-gpu", "--no-sandbox",
        "--no-first-run", "--no-default-browser-check",
        "--virtual-time-budget=5000", "--dump-dom", url,
    ]
    return run_command(command, timeout=90)


def _check_http_flow(checks: List[Dict[str, Any]], temp_root: Path,
                     chrome: Optional[str]) -> Optional[Path]:
    """启动 HTTP 服务并测量根页就绪时间，走一遍 API。返回下载的 DOCX 路径。"""
    data_dir = temp_root / "http-data"
    port = _free_port()
    server_command = [sys.executable, str(PLUGIN_ROOT / "app" / "cli.py"),
                      "--data-dir", str(data_dir), "serve",
                      "--host", "0.0.0.0", "--port", str(port)]
    env = os.environ.copy()
    env.setdefault("PYTHONIOENCODING", "utf-8")
    process = subprocess.Popen(
        server_command, cwd=str(PLUGIN_ROOT), env=env,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        encoding="utf-8", errors="replace",
    )
    errors: List[str] = []
    readiness_seconds = None
    try:
        started = time.monotonic()
        root_body = b""
        while time.monotonic() - started < 25:
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/", timeout=1) as response:
                    if response.status == 200:
                        root_body = response.read()
                        readiness_seconds = round(time.monotonic() - started, 3)
                        break
            except (urllib.error.URLError, ConnectionError, OSError):
                time.sleep(0.1)
        if readiness_seconds is None:
            errors.append("根页在 25 秒内不可访问")

        http_evidence: Dict[str, Any] = {
            "port": port,
            "root_status": 200 if readiness_seconds is not None else None,
            "root_contains_title": "题库工作台".encode("utf-8") in root_body,
        }

        if readiness_seconds is not None:
            status, payload, _ = _http_json(port, "GET", "/api/health")
            http_evidence["health_status"] = status
            if status != 200 or not payload.get("ok"):
                errors.append("GET /api/health 未返回成功")

            create_body = {"stem": "HTTP 验证题目", "tags": ["验证"]}
            status, payload, _ = _http_json(
                port, "POST", "/api/questions", create_body,
                {"Idempotency-Key": "verify-http-create-1"},
            )
            http_evidence["create_status"] = status
            question = payload.get("data", {}).get("question", {}) if payload else {}
            if status != 201 or not question.get("id"):
                errors.append("POST /api/questions 未返回 201 与题目 ID")

            status, payload, _ = _http_json(
                port, "POST", "/api/questions", create_body,
                {"Idempotency-Key": "verify-http-create-1"},
            )
            replayed = payload.get("data", {}).get("replayed") if payload else None
            http_evidence["idempotent_replay"] = bool(replayed)
            if not replayed:
                errors.append("HTTP 幂等重放未返回 replayed=true")

            status, payload, _ = _http_json(port, "GET", "/api/questions?q=HTTP")
            http_evidence["list_status"] = status
            http_evidence["list_total"] = payload.get("data", {}).get("total") if payload else None
            if status != 200 or payload.get("data", {}).get("total") != 1:
                errors.append("GET /api/questions 检索结果不正确")

            if chrome and Path(chrome).exists():
                browser = _browser_dom(chrome, f"http://127.0.0.1:{port}/")
                dom = browser["stdout"]
                http_evidence["browser_render"] = {
                    "chrome": chrome,
                    "exit_code": browser["exit_code"],
                    "dom_length": len(dom),
                    "contains_question": "HTTP 验证题目" in dom,
                    "contains_connected": "已连接" in dom,
                    "contains_paper_section": "生成试卷快照" in dom,
                }
                if browser["exit_code"] != 0 or "HTTP 验证题目" not in dom:
                    errors.append("无头浏览器未能渲染题目列表")
            else:
                http_evidence["browser_render"] = None

            paper_body = {
                "title": "HTTP 验证试卷",
                "question_ids": [question.get("id")] if question.get("id") else [],
            }
            status, payload, _ = _http_json(port, "POST", "/api/papers", paper_body)
            http_evidence["paper_status"] = status
            paper_id = payload.get("data", {}).get("paper", {}).get("id") if payload else None
            if status != 201 or not paper_id:
                errors.append("POST /api/papers 未返回试卷快照")

            if paper_id:
                status, _payload, raw = _http_json(
                    port, "GET", f"/api/papers/{paper_id}/docx?answers=1",
                )
                http_evidence["docx_status"] = status
                http_evidence["docx_bytes"] = len(raw)
                http_evidence["docx_is_zip"] = raw.startswith(b"PK")
                if status != 200 or not raw.startswith(b"PK"):
                    errors.append("DOCX 下载未返回有效 ZIP")
                download_path = temp_root / "http-download.docx"
                download_path.write_bytes(raw)

                status, payload, _ = _http_json(port, "GET", f"/api/papers/{paper_id}")
                http_evidence["paper_get_status"] = status
                if status != 200:
                    errors.append("GET /api/papers/{id} 失败")

        record(
            checks, "http-page-and-api", "passed" if not errors else "failed",
            command=" ".join(server_command[1:]),
            details={
                "readiness_seconds": readiness_seconds,
                "readiness_limit_seconds": 25,
                "errors": errors,
            },
            evidence=http_evidence,
        )
        download = temp_root / "http-download.docx"
        return download if download.exists() else None
    finally:
        process.terminate()
        try:
            process.communicate(timeout=10)
        except subprocess.TimeoutExpired:
            process.kill()
            process.communicate()


def inspect_docx(path: Path) -> Dict[str, Any]:
    """检查 DOCX 结构并提取文本。"""
    result: Dict[str, Any] = {"path": str(path), "exists": path.exists()}
    if not path.exists():
        return result
    result["size_bytes"] = path.stat().st_size
    result["sha256"] = sha256_file(path)
    with zipfile.ZipFile(path) as archive:
        names = set(archive.namelist())
        result["parts"] = sorted(names)
        required = {"[Content_Types].xml", "_rels/.rels", "word/document.xml",
                    "word/styles.xml", "word/_rels/document.xml.rels"}
        result["missing_parts"] = sorted(required - names)
        document_xml = archive.read("word/document.xml")
    root = ElementTree.fromstring(document_xml)
    texts = [node.text or "" for node in root.iter(WORD_NS + "t")]
    result["text"] = "\n".join(texts)
    result["text_length"] = len(result["text"])
    result["paragraph_count"] = len(list(root.iter(WORD_NS + "p")))
    return result


def check_docx(checks: List[Dict[str, Any]], docx_path: Optional[Path],
               no_answers_path: Optional[Path]) -> None:
    """校验 DOCX 结构与内容。"""
    errors: List[str] = []
    if not docx_path or not docx_path.exists():
        record(checks, "docx-structure", "failed",
               details={"errors": ["未生成含答案 DOCX"]})
        return
    info = inspect_docx(docx_path)
    if info.get("missing_parts"):
        errors.append(f"缺少必需部件：{info['missing_parts']}")
    text = info.get("text", "")
    for expected in ("本地验证试卷", "勾股定理适用于哪类三角形？",
                     "直角三角形（斜边为最长边）", "答案：", "解析："):
        if expected not in text:
            errors.append(f"DOCX 文本缺少：{expected}")
    if no_answers_path and no_answers_path.exists():
        no_answer_info = inspect_docx(no_answers_path)
        no_answer_text = no_answer_info.get("text", "")
        if "答案：" in no_answer_text or "解析：" in no_answer_text:
            errors.append("不含答案版本仍包含答案/解析")
    else:
        errors.append("未生成不含答案 DOCX")
    record(
        checks, "docx-structure", "passed" if not errors else "failed",
        command="python scripts/build_verification.py（内部检查）",
        details={"errors": errors},
        evidence={
            "with_answers": {key: info.get(key) for key in
                             ("path", "size_bytes", "sha256", "paragraph_count",
                              "missing_parts", "text_length")},
            "text_preview": tail(text, 12),
            "without_answers": (
                {key: inspect_docx(no_answers_path).get(key) for key in
                 ("path", "size_bytes", "paragraph_count", "text_length")}
                if no_answers_path and no_answers_path.exists() else None
            ),
        },
    )


def check_python_docx(checks: List[Dict[str, Any]], docx_path: Optional[Path],
                      python_path: Optional[str]) -> None:
    """若提供带 python-docx 的解释器，则交叉校验 DOCX 可被打开。"""
    if not python_path:
        record(checks, "docx-python-docx", "skipped",
               details={"reason": "未提供 --docx-python（可选交叉校验）"})
        return
    if not docx_path or not docx_path.exists():
        record(checks, "docx-python-docx", "failed",
               details={"reason": "DOCX 不存在"})
        return
    script = (
        "import docx, sys\n"
        "document = docx.Document(sys.argv[1])\n"
        "text = '\\n'.join(paragraph.text for paragraph in document.paragraphs)\n"
        "print('PARAGRAPHS=' + str(len(document.paragraphs)))\n"
        "print('TEXT_LENGTH=' + str(len(text)))\n"
        "print('HAS_TITLE=' + str('本地验证试卷' in text))\n"
    )
    result = run_command([python_path, "-c", script, str(docx_path)], timeout=60)
    output = result["stdout"].strip()
    paragraphs = re.search(r"PARAGRAPHS=(\d+)", output)
    has_title = "HAS_TITLE=True" in output
    passed = result["exit_code"] == 0 and paragraphs is not None and has_title
    record(
        checks, "docx-python-docx", "passed" if passed else "failed",
        command=f"{python_path} -c <open docx>",
        details={"exit_code": result["exit_code"],
                 "paragraphs": int(paragraphs.group(1)) if paragraphs else None,
                 "error": None if passed else tail(result["stderr"], 6)},
    )


def check_word(checks: List[Dict[str, Any]], docx_path: Optional[Path],
               enabled: bool) -> None:
    """在 Windows 上通过 Word COM 实际打开 DOCX（只读）。"""
    if os.name != "nt":
        record(checks, "docx-word-com", "skipped",
               details={"reason": "非 Windows，无法使用 Word COM"})
        return
    if not enabled:
        record(checks, "docx-word-com", "skipped",
               details={"reason": "已通过 --no-word 跳过"})
        return
    if not docx_path or not docx_path.exists():
        record(checks, "docx-word-com", "failed", details={"reason": "DOCX 不存在"})
        return
    script = r"""
$ErrorActionPreference = 'Stop'
$path = $env:QW_WORD_FILE
$word = $null
$doc = $null
try {
    $word = New-Object -ComObject Word.Application
    $word.Visible = $false
    $word.DisplayAlerts = 0
    $doc = $word.Documents.Open($path, $false, $true, $false)
    $result = [PSCustomObject]@{
        opened = $true
        paragraphs = $doc.Paragraphs.Count
        chars = $doc.Content.Text.Length
        word_version = $word.Version
    }
    $doc.Close($false)
    $doc = $null
    $result | ConvertTo-Json -Compress
} catch {
    [PSCustomObject]@{ opened = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress
    exit 1
} finally {
    if ($doc) { try { $doc.Close($false) } catch {} }
    if ($word) {
        try { $word.Quit() } catch {}
        try { [System.Runtime.InteropServices.Marshal]::ReleaseComObject($word) | Out-Null } catch {}
    }
}
"""
    with tempfile.NamedTemporaryFile("w", suffix=".ps1", delete=False, encoding="utf-8") as handle:
        handle.write(script)
        script_path = Path(handle.name)
    env = os.environ.copy()
    env["QW_WORD_FILE"] = str(docx_path)
    try:
        result = run_command(
            ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass",
             "-File", str(script_path)],
            env=env, timeout=120,
        )
    finally:
        try:
            script_path.unlink()
        except OSError:
            pass
    output = result["stdout"].strip()
    payload = None
    if output:
        try:
            payload = json.loads(output.splitlines()[-1])
        except ValueError:
            payload = None
    passed = bool(payload and payload.get("opened"))
    record(
        checks, "docx-word-com", "passed" if passed else "failed",
        command="powershell.exe -File <word-open.ps1>",
        details={
            "exit_code": result["exit_code"],
            "paragraphs": payload.get("paragraphs") if payload else None,
            "chars": payload.get("chars") if payload else None,
            "word_version": payload.get("word_version") if payload else None,
            "error": None if passed else (payload.get("error") if payload else tail(result["stderr"], 5)),
        },
    )


def check_package(checks: List[Dict[str, Any]], zip_path: Path) -> Dict[str, Any]:
    """调用 verify_package.py 校验 ZIP。"""
    if not zip_path.exists():
        record(checks, "package-validation", "failed",
               details={"reason": f"ZIP 不存在：{zip_path}"})
        return {}
    command = [sys.executable, str(PLUGIN_ROOT / "scripts" / "verify_package.py"),
               "--zip", str(zip_path)]
    result = run_command(command, cwd=PLUGIN_ROOT, timeout=120)
    payload: Dict[str, Any] = {}
    if result["stdout"].strip():
        try:
            payload = json.loads(result["stdout"])
        except ValueError:
            payload = {}
    passed = result["exit_code"] == 0 and bool(payload.get("ok"))
    record(
        checks, "package-validation", "passed" if passed else "failed",
        command=" ".join(command),
        details={
            "exit_code": result["exit_code"],
            "ok": payload.get("ok"),
            "size_bytes": payload.get("size_bytes"),
            "file_count": payload.get("file_count"),
            "issues": payload.get("issues", []),
            "manifest": payload.get("manifest"),
        },
        evidence={"root": payload.get("root"), "files": payload.get("files", [])[:30]},
    )
    return payload


def check_extracted_package(checks: List[Dict[str, Any]], zip_path: Path,
                            temp_root: Path) -> None:
    """解压交付 ZIP 后直接运行测试与 CLI，验证包内容自洽。"""
    if not zip_path.exists():
        record(checks, "extracted-package-smoke", "failed",
               details={"reason": f"ZIP 不存在：{zip_path}"})
        return
    extracted = temp_root / "extracted"
    try:
        with zipfile.ZipFile(zip_path) as archive:
            archive.extractall(extracted)
    except (zipfile.BadZipFile, OSError) as exc:
        record(checks, "extracted-package-smoke", "failed",
               details={"reason": f"解压失败：{exc}"})
        return
    plugin_dir = extracted / "question-workbench"
    errors: List[str] = []
    if not (plugin_dir / "SKILL.md").exists():
        errors.append("解压后缺少 SKILL.md")
    data_dir = temp_root / "extracted-data"
    cli_dir = plugin_dir
    cli_result = run_command(
        [sys.executable, str(plugin_dir / "app" / "cli.py"),
         "--data-dir", str(data_dir), "health"],
        cwd=cli_dir, timeout=60,
    )
    cli_payload = None
    if cli_result["stdout"].strip():
        try:
            cli_payload = json.loads(cli_result["stdout"])
        except ValueError:
            cli_payload = None
    if cli_result["exit_code"] != 0 or not (cli_payload and cli_payload.get("ok")):
        errors.append("解压后运行 CLI health 失败")

    test_result = run_command(
        [sys.executable, "-m", "unittest", "discover", "-s", "tests"],
        cwd=plugin_dir, timeout=300,
    )
    test_text = (test_result["stdout"] + "\n" + test_result["stderr"]).strip()
    match = re.search(r"Ran (\d+) tests? in ([\d.]+)s", test_text)
    if test_result["exit_code"] != 0 or not match:
        errors.append("解压后测试未通过")
    record(
        checks, "extracted-package-smoke", "passed" if not errors else "failed",
        command="解压 ZIP 后运行 app/cli.py health 与 unittest",
        details={
            "errors": errors,
            "extracted_root": str(plugin_dir),
            "cli_exit_code": cli_result["exit_code"],
            "tests": int(match.group(1)) if match else 0,
            "tests_exit_code": test_result["exit_code"],
            "summary_tail": tail(test_text, 4),
        },
    )


def check_platform_import(checks: List[Dict[str, Any]], zip_path: Path,
                          backend_python: Optional[str],
                          backend_root: Optional[str]) -> None:
    """调用知库后端的 Skill ZIP 解析逻辑，验证导入兼容性。"""
    if not backend_python or not backend_root:
        record(checks, "platform-skill-import", "skipped",
               details={"reason": "未提供 --backend-python/--backend-root"})
        return
    if not zip_path.exists():
        record(checks, "platform-skill-import", "failed",
               details={"reason": "ZIP 不存在"})
        return
    snippet = (
        "import json, os\n"
        "from app.skills.files import unzip, unzip_packages\n"
        "from app.skills.discovery import parse\n"
        "data = open(os.environ['QW_ZIP'], 'rb').read()\n"
        "files, folder = unzip(data)\n"
        "packages = unzip_packages(data)\n"
        "assert packages == [(folder, files)], 'Single and batch imports disagree'\n"
        "items = []\n"
        "for folder, files in packages:\n"
        "    metadata = parse(files['SKILL.md'].decode('utf-8'), 'SKILL.md')\n"
        "    items.append({'folder': folder, 'file_count': len(files),\n"
        "                  'name': metadata.get('name'),\n"
        "                  'description': metadata.get('description'),\n"
        "                  'manifest_error': metadata.get('manifest_error'),\n"
        "                  'has_skill_md': 'SKILL.md' in files})\n"
        "print('QW_IMPORT_RESULT=' + json.dumps(items, ensure_ascii=False))\n"
    )
    env = {"QW_ZIP": str(zip_path), "PYTHONDONTWRITEBYTECODE": "1",
           "PYTHONPATH": backend_root}
    result = run_command([backend_python, "-c", snippet],
                         cwd=Path(backend_root), env=env, timeout=120)
    marker = "QW_IMPORT_RESULT="
    payload = None
    for line in reversed(result["stdout"].strip().splitlines()):
        if line.startswith(marker):
            try:
                payload = json.loads(line[len(marker):])
            except ValueError:
                payload = None
            break
    passed = (
        result["exit_code"] == 0 and isinstance(payload, list) and len(payload) == 1
        and payload[0].get("has_skill_md") and payload[0].get("name")
        and not payload[0].get("manifest_error")
    )
    record(
        checks, "platform-skill-import", "passed" if passed else "failed",
        command=f"{backend_python} -c <app.skills.files.unzip and unzip_packages>",
        details={
            "exit_code": result["exit_code"],
            "error": None if passed else tail(result["stderr"], 8),
        },
        evidence={"packages": payload} if payload else {},
    )


def build_not_verified(checks: List[Dict[str, Any]]) -> List[str]:
    """根据跳过的检查与固定限制列出未验证项。"""
    skipped = {check["id"] for check in checks if check["status"] == "skipped"}
    items = [
        "知库页面上的真实 Skill ZIP 上传与导入（本地只在后端解析函数层面验证兼容性）",
        "云电脑 create_cloud_computer / run_command / start_preview 的真实链路与预览域名",
        "对象存储（OSS）挂载盘上的运行时行为：本插件默认把数据写在工作区文件里，"
        "挂载盘的写入、回读与跨重启持久化没有在真实环境验证；锁只使用沙箱本机临时目录",
        "Linux 云电脑运行时（本地为 Windows + CPython）",
        "浏览器中的交互式 UI 操作（勾选、编辑、下载按钮等点击流程未自动化）",
        "WPS/LibreOffice 打开 DOCX（仅 Word COM 与 python-docx 本地验证）",
        "多人并发写入与跨机/网络文件系统上的文件锁行为",
    ]
    if "docx-python-docx" in skipped:
        items.append("python-docx 交叉校验（本机未提供带该库的解释器）")
    if "docx-word-com" in skipped:
        items.append("Microsoft Word 实际打开（本机未执行 Word COM 校验）")
    if "platform-skill-import" in skipped:
        items.append("知库后端 Skill ZIP 解析（未提供后端解释器路径）")
    return items


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="生成题库工作台插件本地验证报告")
    parser.add_argument("--plugin-root", default=str(PLUGIN_ROOT))
    parser.add_argument("--zip", required=True, help="待验证的插件 ZIP")
    parser.add_argument("--out", required=True, help="验证 JSON 输出路径")
    parser.add_argument("--docx-python", default="",
                        help="可选：带 python-docx 的 Python 解释器")
    parser.add_argument("--backend-python", default="",
                        help="可选：可导入知库 backend.app 的 Python 解释器")
    parser.add_argument("--backend-root", default="",
                        help="可选：知库 backend 目录")
    parser.add_argument("--chrome", default="",
                        help="可选：无头 Chromium/Chrome 路径，用于前端渲染检查")
    parser.add_argument("--no-word", action="store_true", help="跳过 Word COM 校验")
    args = parser.parse_args(argv)

    plugin_root = Path(args.plugin_root).resolve()
    zip_path = Path(args.zip).resolve()
    out_path = Path(args.out).resolve()
    if not (plugin_root / "SKILL.md").exists():
        print(f"插件根目录缺少 SKILL.md：{plugin_root}", file=sys.stderr)
        return 2

    checks: List[Dict[str, Any]] = []
    started = time.monotonic()
    with tempfile.TemporaryDirectory(prefix="qw-verify-") as temp_name:
        temp_root = Path(temp_name)
        check_unit_tests(checks)
        docx_path, no_answers_path = check_cli_flow(checks, temp_root)
        _check_http_flow(checks, temp_root, args.chrome or None)
        check_docx(checks, docx_path, no_answers_path)
        check_python_docx(checks, docx_path, args.docx_python or None)
        check_word(checks, docx_path, not args.no_word)
        package = check_package(checks, zip_path)
        check_extracted_package(checks, zip_path, temp_root)
        check_platform_import(checks, zip_path, args.backend_python or None,
                              args.backend_root or None)

    summary = {
        "total": len(checks),
        "passed": sum(1 for check in checks if check["status"] == "passed"),
        "failed": sum(1 for check in checks if check["status"] == "failed"),
        "skipped": sum(1 for check in checks if check["status"] == "skipped"),
    }
    result = {
        "name": "question-workbench-plugin",
        "version": "0.1.0",
        "scope": "local-test-evidence-only",
        "generated_at": utc_now(),
        "duration_seconds": round(time.monotonic() - started, 2),
        "environment": {
            "os": f"{platform.system()} {platform.release()}",
            "platform": platform.platform(),
            "python": sys.version.split()[0],
            "python_executable": sys.executable,
            "plugin_root": str(plugin_root),
            "working_directory": os.getcwd(),
        },
        "artifacts": {
            "zip": {
                "path": str(zip_path),
                "exists": zip_path.exists(),
                "size_bytes": zip_path.stat().st_size if zip_path.exists() else None,
                "sha256": sha256_file(zip_path) if zip_path.exists() else None,
                "file_count": package.get("file_count"),
            },
            "verification_json": str(out_path),
        },
        "summary": summary,
        "checks": checks,
        "unverified_items": build_not_verified(checks),
        "notes": [
            "本报告仅包含本地命令与文件证据，不代表知库线上环境或云电脑预览已验证。",
            "打包产物由 scripts/package.ps1 生成；该脚本会连续构建两次并比对 SHA256。",
            "DOCX 由标准库生成，不依赖 python-docx；python-docx 仅作交叉校验。",
        ],
    }
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n",
                        encoding="utf-8")
    print(json.dumps({"ok": summary["failed"] == 0, "summary": summary,
                      "out": str(out_path)}, ensure_ascii=False, indent=2))
    return 0 if summary["failed"] == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
