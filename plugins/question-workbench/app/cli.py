"""题库工作台的命令行 JSON 接口。

所有命令都把结构化结果写到标准输出，便于 Agent、脚本或 ``jq`` 直接消费；
诊断信息写到标准错误。数据目录默认是插件目录下的 ``data/``，可用
``--data-dir`` 或环境变量 ``QW_DATA_DIR`` 覆盖。

退出码：
    0 成功；2 参数/输入错误；3 资源不存在；4 版本或幂等冲突；5 存储/导出失败。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional

if __package__ in (None, ""):  # 允许 python3 app/cli.py 直接运行
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.core import PLUGIN_VERSION, QWError, QuestionWorkbench  # noqa: E402

EXIT_BY_CODE = {
    "invalid_request": 2,
    "payload_too_large": 2,
    "not_found": 3,
    "version_conflict": 4,
    "idempotency_conflict": 4,
    "export_error": 5,
    "storage_error": 5,
}

RESTRICTED_PREVIEW_PORTS = {2049, 2375, 2376, 3306, 5432, 5900, 6379, 8001, 8082, 11211}


def _common_parser() -> argparse.ArgumentParser:
    """可同时出现在子命令前后的公共参数（子命令中缺省时不覆盖全局值）。"""
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--data-dir", default=argparse.SUPPRESS,
                        help="数据目录；缺省为插件目录下的 data/")
    parser.add_argument("--pretty", action="store_true", default=argparse.SUPPRESS,
                        help="以缩进格式输出 JSON")
    parser.add_argument("--json", action="store_true", default=argparse.SUPPRESS,
                        help="兼容参数；输出始终为 JSON")
    return parser


def build_parser() -> argparse.ArgumentParser:
    """构造完整的命令行解析器。"""
    common = _common_parser()
    parser = argparse.ArgumentParser(
        prog="question-workbench",
        description="题库工作台：题目增删改查、关键词检索、不可变试卷快照与 DOCX 导出。",
        epilog=(
            "示例：\n"
            "  python3 app/cli.py question create --stem '勾股定理的适用条件？' --tags 数学,几何\n"
            "  python3 app/cli.py question list --query 勾股\n"
            "  python3 app/cli.py paper create --title 期中测试 --questions q_xxx,q_yyy\n"
            "  python3 app/cli.py paper export p_xxx --out 期中测试.docx"
        ),
        formatter_class=argparse.RawDescriptionHelpFormatter,
        parents=[common],
    )
    parser.add_argument("--version", action="version",
                        version=f"question-workbench {PLUGIN_VERSION}")
    subparsers = parser.add_subparsers(dest="command", required=True, metavar="命令")

    subparsers.add_parser("health", parents=[common], help="查看服务与数据状态")

    serve = subparsers.add_parser("serve", parents=[common],
                                  help="启动 HTTP 页面与 JSON API（前台运行）")
    serve.add_argument("--host", default="127.0.0.1",
                       help="监听地址，默认 127.0.0.1（仅本机）；云电脑预览必须显式传 0.0.0.0")
    serve.add_argument("--port", type=int, default=8765, help="监听端口，默认 8765")

    question = subparsers.add_parser("question", help="题目管理")
    question_sub = question.add_subparsers(dest="question_command", required=True,
                                           metavar="操作")

    create = question_sub.add_parser("create", parents=[common], help="新建题目")
    _add_question_fields(create)
    create.add_argument("--payload", help="JSON 对象或 @文件路径；与字段参数合并")
    create.add_argument("--idempotency-key", help="幂等键；相同键与请求只创建一次")

    listing = question_sub.add_parser("list", parents=[common], help="检索/列出题目")
    listing.add_argument("-q", "--query", default="", help="关键词（字面匹配，空格分词）")
    listing.add_argument("--tag", action="append", default=None,
                         help="标签过滤，可重复；也可用逗号分隔")
    listing.add_argument("--difficulty", type=int, default=None, help="难度 1-5")
    listing.add_argument("--limit", type=int, default=20, help="每页条数，默认 20")
    listing.add_argument("--offset", type=int, default=0, help="偏移量，默认 0")

    get = question_sub.add_parser("get", parents=[common], help="查看完整题目")
    get.add_argument("question_id", help="题目 ID，例如 q_0123456789abcdef")

    update = question_sub.add_parser("update", parents=[common],
                                     help="更新题目（必须带预期版本）")
    update.add_argument("question_id")
    update.add_argument("--expected-version", type=int, required=True,
                        help="读取时拿到的版本号；不匹配会返回 409")
    _add_question_fields(update, required_stem=False)
    update.add_argument("--payload", help="JSON 对象或 @文件路径；与字段参数合并")
    update.add_argument("--idempotency-key")

    delete = question_sub.add_parser("delete", parents=[common], help="删除题目")
    delete.add_argument("question_id")
    delete.add_argument("--expected-version", type=int, required=True)
    delete.add_argument("--idempotency-key")

    paper = subparsers.add_parser("paper", help="试卷快照")
    paper_sub = paper.add_subparsers(dest="paper_command", required=True, metavar="操作")

    paper_create = paper_sub.add_parser("create", parents=[common],
                                        help="按选题生成不可变快照")
    paper_create.add_argument("--title", help="试卷标题")
    paper_create.add_argument("--questions", help="题目 ID，逗号或空白分隔")
    paper_create.add_argument("--instructions", help="试卷说明")
    paper_create.add_argument("--payload", help="JSON 对象或 @文件路径；与字段参数合并")
    paper_create.add_argument("--idempotency-key")

    paper_list = paper_sub.add_parser("list", parents=[common], help="列出试卷")
    paper_list.add_argument("--limit", type=int, default=50)
    paper_list.add_argument("--offset", type=int, default=0)

    paper_get = paper_sub.add_parser("get", parents=[common], help="查看试卷快照")
    paper_get.add_argument("paper_id")

    paper_export = paper_sub.add_parser("export", parents=[common],
                                        help="导出 DOCX（标准库生成，无需 python-docx）")
    paper_export.add_argument("paper_id")
    paper_export.add_argument("--out", help="输出文件路径；缺省写入 data/exports/")
    paper_export.add_argument("--no-answers", action="store_true",
                              help="不包含答案与解析")
    return parser


def _add_question_fields(parser: argparse.ArgumentParser,
                         *, required_stem: bool = False) -> None:
    """给 create/update 子命令追加题目字段参数。"""
    parser.add_argument("--title", help="标题；缺省从题干首行推导")
    parser.add_argument("--stem", help="题干" + ("（新建时必填）" if required_stem else ""))
    parser.add_argument("--answer", help="答案")
    parser.add_argument("--analysis", help="解析")
    parser.add_argument("--tags", help="标签，逗号/顿号/空格分隔")
    parser.add_argument("--difficulty", type=int, help="难度 1-5")
    parser.add_argument("--source", help="来源（保存时的知识库出处）")


def _parse_payload(value: Optional[str]) -> Dict[str, Any]:
    """解析 ``--payload``：支持内联 JSON 与 ``@文件``。"""
    if not value:
        return {}
    text = value
    if value.startswith("@"):
        path = Path(value[1:]).expanduser()
        try:
            text = path.read_text(encoding="utf-8")
        except UnicodeError as exc:
            raise QWError("invalid_request", f"payload 文件不是有效 UTF-8：{path}",
                          400, {"reason": str(exc)}) from exc
        except OSError as exc:
            raise QWError("invalid_request", f"无法读取 payload 文件：{path}", 400) from exc
    try:
        payload = json.loads(text)
    except ValueError as exc:
        raise QWError("invalid_request", f"payload 不是有效 JSON：{exc}", 400) from exc
    if not isinstance(payload, dict):
        raise QWError("invalid_request", "payload 必须是 JSON 对象", 400)
    return payload


def _split_tags(value: Optional[str]) -> List[str]:
    """把逗号/顿号/分号/空白分隔的标签字符串拆成列表。"""
    if value is None:
        return []
    import re

    return [part for part in re.split(r"[,，、;；\s]+", value.strip()) if part]


def _split_ids(value: Optional[str]) -> Optional[List[str]]:
    """拆分选题 ID 列表。"""
    if value is None:
        return None
    import re

    return [part for part in re.split(r"[,，\s]+", value.strip()) if part]


def _merge_question_payload(args: argparse.Namespace) -> Dict[str, Any]:
    """合并 ``--payload`` 与字段参数（显式字段优先）。"""
    payload = _parse_payload(getattr(args, "payload", None))
    for name in ("title", "stem", "answer", "analysis", "source"):
        value = getattr(args, name, None)
        if value is not None:
            payload[name] = value
    tags = getattr(args, "tags", None)
    if tags is not None:
        payload["tags"] = _split_tags(tags)
    difficulty = getattr(args, "difficulty", None)
    if difficulty is not None:
        payload["difficulty"] = difficulty
    return payload


def _emit(payload: Dict[str, Any], pretty: bool) -> None:
    """把结果写入标准输出。

    终端或管道编码无法表示某些字符时退化为 ASCII 转义，保证输出仍然是
    合法 JSON，调用方不会因为编码异常丢失结构化错误。
    """
    try:
        text = json.dumps(payload, ensure_ascii=False, indent=2 if pretty else None)
        sys.stdout.write(text + "\n")
        sys.stdout.flush()
    except UnicodeEncodeError:
        text = json.dumps(payload, ensure_ascii=True, indent=2 if pretty else None)
        sys.stdout.write(text + "\n")
        sys.stdout.flush()


def main(argv: Optional[List[str]] = None) -> int:
    """命令行入口。

    Args:
        argv: 参数列表；缺省读取 ``sys.argv[1:]``。

    Returns:
        进程退出码。
    """
    parser = build_parser()
    args = parser.parse_args(argv)
    pretty = bool(getattr(args, "pretty", False))
    data_dir = getattr(args, "data_dir", None) or os.environ.get("QW_DATA_DIR") or None

    try:
        if args.command == "serve":
            return _serve(args, data_dir, pretty)
        workbench = QuestionWorkbench(data_dir)
        data = _dispatch(args, workbench)
        _emit({"ok": True, "data": data}, pretty)
        return 0
    except QWError as exc:
        _emit({"ok": False, "error": exc.as_error()}, pretty)
        return EXIT_BY_CODE.get(exc.code, 1)
    except KeyboardInterrupt:
        return 0
    except OSError as exc:
        error = QWError("storage_error", f"文件操作失败：{exc}", 500, {"reason": str(exc)})
        _emit({"ok": False, "error": error.as_error()}, pretty)
        return 5
    except UnicodeError as exc:
        error = QWError("invalid_request", "输入包含无法处理的字符编码，请检查文本后重试",
                        400, {"type": type(exc).__name__})
        _emit({"ok": False, "error": error.as_error()}, pretty)
        return 2


def _dispatch(args: argparse.Namespace, workbench: QuestionWorkbench) -> Any:
    """按子命令调用核心逻辑。"""
    if args.command == "health":
        return workbench.health()
    if args.command == "question":
        return _question_command(args, workbench)
    if args.command == "paper":
        return _paper_command(args, workbench)
    raise QWError("invalid_request", f"未知命令：{args.command}", 400)


def _question_command(args: argparse.Namespace, workbench: QuestionWorkbench) -> Any:
    """分发 question 子命令。"""
    command = args.question_command
    if command == "create":
        payload = _merge_question_payload(args)
        return workbench.create_question(payload, idempotency_key=args.idempotency_key)
    if command == "list":
        return workbench.list_questions(
            query=args.query,
            tags=args.tag,
            difficulty=args.difficulty,
            limit=args.limit,
            offset=args.offset,
        )
    if command == "get":
        return workbench.get_question(args.question_id)
    if command == "update":
        payload = _merge_question_payload(args)
        return workbench.update_question(
            args.question_id, payload, args.expected_version,
            idempotency_key=args.idempotency_key,
        )
    if command == "delete":
        return workbench.delete_question(
            args.question_id, args.expected_version,
            idempotency_key=args.idempotency_key,
        )
    raise QWError("invalid_request", f"未知题目操作：{command}", 400)


def _paper_command(args: argparse.Namespace, workbench: QuestionWorkbench) -> Any:
    """分发 paper 子命令。"""
    command = args.paper_command
    if command == "create":
        payload = _parse_payload(args.payload)
        if args.title is not None:
            payload["title"] = args.title
        question_ids = _split_ids(args.questions)
        if question_ids is not None:
            payload["question_ids"] = question_ids
        if args.instructions is not None:
            payload["instructions"] = args.instructions
        return workbench.create_paper(payload, idempotency_key=args.idempotency_key)
    if command == "list":
        return workbench.list_papers(limit=args.limit, offset=args.offset)
    if command == "get":
        return workbench.get_paper(args.paper_id)
    if command == "export":
        filename, content = workbench.export_paper_docx(
            args.paper_id, include_answers=not args.no_answers,
        )
        output = _resolve_output_path(args.out, workbench, filename)
        try:
            output.parent.mkdir(parents=True, exist_ok=True)
            output.write_bytes(content)
        except OSError as exc:
            raise QWError("export_error", f"无法写入导出文件：{output}", 500,
                          {"reason": str(exc)}) from exc
        return {
            "paper_id": args.paper_id,
            "path": str(output.resolve()),
            "filename": filename,
            "size_bytes": len(content),
            "sha256": hashlib.sha256(content).hexdigest(),
            "include_answers": not args.no_answers,
        }
    raise QWError("invalid_request", f"未知试卷操作：{command}", 400)


def _resolve_output_path(out: Optional[str], workbench: QuestionWorkbench,
                         filename: str) -> Path:
    """解析导出路径；未指定时写入数据目录的 exports/。"""
    if not out:
        return workbench.root / "exports" / filename
    path = Path(out).expanduser()
    if not path.is_absolute():
        path = Path.cwd() / path
    if path.exists() and path.is_dir():
        return path / filename
    if str(out).endswith(("/", "\\")):
        return path / filename
    return path


def _serve(args: argparse.Namespace, data_dir: Optional[str], pretty: bool) -> int:
    """启动 HTTP 服务；绑定完成后先输出一条监听事件再阻塞。"""
    # 缺省只监听回环地址：本机运行时预览域名形态一律拒绝，DNS 重绑定页面
    # 拿不到任何 API；云电脑预览必须显式传 --host 0.0.0.0。
    host = str(args.host or "127.0.0.1")
    port = int(args.port)
    if port < 1024 or port > 49151:
        raise QWError("invalid_request",
                      "预览端口需在 1024-49151 之间，避免使用系统保留端口", 400,
                      {"port": port})
    if port in RESTRICTED_PREVIEW_PORTS:
        raise QWError("invalid_request", f"端口 {port} 属于平台保留端口，请换一个端口", 400,
                      {"port": port})
    from app.server import create_server

    workbench = QuestionWorkbench(data_dir)
    try:
        server = create_server(host, port, workbench)
    except OSError as exc:
        raise QWError("storage_error",
                      f"无法监听 {host}:{port}；端口可能已被占用，请换一个端口", 500,
                      {"reason": str(exc), "port": port}) from exc
    _emit({
        "ok": True,
        "data": {
            "event": "listening",
            "host": host,
            "port": server.server_address[1],
            "data_dir": str(workbench.root),
            "url": f"http://{host}:{server.server_address[1]}/",
        },
    }, pretty)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
