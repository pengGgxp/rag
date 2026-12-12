"""按知库 Skill 导入规则校验插件 ZIP，并检查包内结构与源码语法。

平台后端 ``app/skills/files.py`` 的核心约束（本脚本在本地复刻，避免依赖后端）：

* ZIP 内路径必须是相对路径、正斜杠、UTF-8、无 ``..`` / 空段 / 反斜杠 / 冒号；
* 大小写冲突、文件与目录同名都不允许；
* ``SKILL.md`` 必须位于技能根目录且为 UTF-8 文本；
* 单文件与整包均不超过 200 MiB；不支持符号链接与加密条目；
* 不接受数据目录、缓存、凭据类文件，避免把运行时数据带进包。

用法（在插件目录内执行，ZIP 路径按实际传入）::

    python scripts/verify_package.py --zip ../../output/question-workbench-plugin.zip

脚本只读 ZIP，不修改任何文件；发现问题时以非 0 退出码返回，并把 ``issues``
写进标准输出的 JSON。
"""

from __future__ import annotations

import argparse
import json
import stat
import unicodedata
import zipfile
from pathlib import Path
from typing import Any, Dict, List, Tuple

MAX_SIZE_MIB = 200
MAX_BYTES = MAX_SIZE_MIB * 1024 * 1024
REQUIRED_FILES = {
    "SKILL.md",
    "README.md",
    "app/core.py",
    "app/server.py",
    "app/cli.py",
    "app/docx_export.py",
    "app/web/index.html",
    "app/web/app.js",
    "app/web/styles.css",
    "tests/test_plugin.py",
    "scripts/package.ps1",
    "scripts/verify_package.py",
}
FORBIDDEN_PARTS = {
    "__pycache__", ".pytest_cache", ".git", ".idea", "node_modules",
    ".venv", "venv", "venv-linux", "data",
}
FORBIDDEN_SUFFIXES = {".pyc", ".pyo", ".zip", ".tar", ".gz", ".tmp", ".log"}
FORBIDDEN_NAMES = {".env", ".env.local", "credentials.json", "passwd", "id_rsa"}


def fail(issues: List[str], message: str) -> None:
    issues.append(message)


def validate_names(archive: zipfile.ZipFile, root: str, issues: List[str]) -> List[str]:
    """校验条目路径并返回文件条目列表。"""
    files: List[str] = []
    seen = set()
    root_prefix = root + "/"
    for info in archive.infolist():
        name = info.filename
        if info.is_dir():
            continue
        fail_prefix = False
        if not name or len(name) > 512:
            fail(issues, f"路径为空或过长：{name!r}")
            continue
        if name != unicodedata.normalize("NFC", name):
            fail(issues, f"路径不是 NFC 规范形式：{name}")
            fail_prefix = True
        if any(ord(char) < 32 or ord(char) == 127 for char in name):
            fail(issues, f"路径包含控制字符：{name!r}")
            fail_prefix = True
        if "\\" in name or ":" in name:
            fail(issues, f"路径包含反斜杠或冒号：{name}")
            fail_prefix = True
        if name.startswith("/") or ".." in name.split("/") or any(
            part in ("", ".") for part in name.split("/")
        ):
            fail(issues, f"路径不是安全的相对路径：{name}")
            fail_prefix = True
        if not name.startswith(root_prefix):
            fail(issues, f"条目不在统一根目录 {root}/ 下：{name}")
            continue
        relative = name[len(root_prefix):]
        if relative.casefold() in seen:
            fail(issues, f"大小写冲突的重复路径：{relative}")
        seen.add(relative.casefold())
        parts = relative.split("/")
        if any(part in FORBIDDEN_PARTS for part in parts):
            fail(issues, f"包含不应打包的目录：{relative}")
        if parts[-1].casefold() in FORBIDDEN_NAMES:
            fail(issues, f"包含疑似凭据文件：{relative}")
        suffix = Path(parts[-1]).suffix.lower()
        if suffix in FORBIDDEN_SUFFIXES:
            fail(issues, f"包含不应打包的文件类型：{relative}")
        if info.flag_bits & 0x1:
            fail(issues, f"不支持加密条目：{relative}")
        mode = info.external_attr >> 16
        if stat.S_ISLNK(mode):
            fail(issues, f"不支持符号链接：{relative}")
        if info.file_size > MAX_BYTES:
            fail(issues, f"单文件超过 {MAX_SIZE_MIB} MiB：{relative}")
        files.append(relative)
    return files


def check_tree(files: List[str], issues: List[str]) -> None:
    """检查文件与目录同名冲突以及根目录 SKILL.md。"""
    file_set = {path.casefold() for path in files}
    for path in files:
        parts = path.casefold().split("/")
        for index in range(1, len(parts)):
            if "/".join(parts[:index]) in file_set:
                fail(issues, f"路径同时作为文件与目录：{'/'.join(parts[:index])}")
    if "skill.md" not in file_set:
        fail(issues, "技能根目录缺少 SKILL.md")


def parse_frontmatter(text: str) -> Tuple[Dict[str, str], str]:
    """解析 SKILL.md 的简单 YAML 前言（name/description 单行标量）。"""
    if text.startswith("\ufeff"):
        text = text[1:]
    lines = text.splitlines()
    if not lines or lines[0].strip() != "---":
        return {}, text
    end = None
    for index in range(1, len(lines)):
        if lines[index].strip() in ("---", "..."):
            end = index
            break
    if end is None:
        return {}, text
    metadata: Dict[str, str] = {}
    for line in lines[1:end]:
        if not line.strip() or line.lstrip().startswith("#") or ":" not in line:
            continue
        key, value = line.split(":", 1)
        key = key.strip()
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
            value = value[1:-1]
        metadata[key] = value
    return metadata, "\n".join(lines[end + 1:])


def validate_content(archive: zipfile.ZipFile, root: str, issues: List[str]) -> Dict[str, Any]:
    """检查必需文件、SKILL.md UTF-8 与前言、Python 源码可编译。"""
    info: Dict[str, Any] = {}
    try:
        skill_raw = archive.read(f"{root}/SKILL.md")
    except KeyError:
        fail(issues, "无法读取 SKILL.md")
        return info
    try:
        skill_text = skill_raw.decode("utf-8")
    except UnicodeDecodeError:
        fail(issues, "SKILL.md 不是 UTF-8 编码")
        return info
    metadata, body = parse_frontmatter(skill_text)
    info["name"] = metadata.get("name", "")
    info["description"] = metadata.get("description", "")
    info["body_chars"] = len(body.strip())
    if not info["name"]:
        fail(issues, "SKILL.md 前言缺少 name")
    if not info["description"]:
        fail(issues, "SKILL.md 前言缺少 description")
    if len(info["description"]) > 1024:
        fail(issues, "description 超过 1024 字符")

    names = {item.filename[len(root) + 1:] for item in archive.infolist() if not item.is_dir()}
    for required in sorted(REQUIRED_FILES):
        if required not in names:
            fail(issues, f"缺少必需文件：{required}")

    python_files = [name for name in names if name.endswith(".py")]
    for name in sorted(python_files):
        try:
            source = archive.read(f"{root}/{name}").decode("utf-8")
            compile(source, name, "exec")
        except (UnicodeDecodeError, SyntaxError) as exc:
            fail(issues, f"Python 源码无法编译：{name}（{exc}）")
    info["python_files"] = len(python_files)
    return info


def verify(zip_path: Path, root: str) -> Dict[str, Any]:
    """执行全部校验并返回结构化结果。"""
    issues: List[str] = []
    result: Dict[str, Any] = {
        "zip": str(zip_path),
        "exists": zip_path.exists(),
        "root": root,
        "size_bytes": 0,
        "file_count": 0,
        "issues": issues,
        "ok": False,
    }
    if not zip_path.exists():
        fail(issues, f"文件不存在：{zip_path}")
        return result
    result["size_bytes"] = zip_path.stat().st_size
    if result["size_bytes"] > MAX_BYTES:
        fail(issues, f"包超过 {MAX_SIZE_MIB} MiB")
    try:
        with zipfile.ZipFile(zip_path) as archive:
            bad = archive.testzip()
            if bad is not None:
                fail(issues, f"ZIP 条目损坏：{bad}")
            files = validate_names(archive, root, issues)
            result["file_count"] = len(files)
            if not files:
                fail(issues, "包内没有文件")
            total = sum(archive.getinfo(f"{root}/{name}").file_size for name in files
                        if f"{root}/{name}" in archive.namelist())
            result["uncompressed_bytes"] = total
            if total > MAX_BYTES:
                fail(issues, f"解压后总大小超过 {MAX_SIZE_MIB} MiB")
            check_tree(files, issues)
            result["manifest"] = validate_content(archive, root, issues)
            result["files"] = sorted(files)[:80]
            if len(files) > 80:
                result["files_truncated"] = True
    except zipfile.BadZipFile as exc:
        fail(issues, f"不是有效的 ZIP：{exc}")
    except (RuntimeError, OSError, NotImplementedError) as exc:
        fail(issues, f"读取 ZIP 失败：{exc}")

    result["ok"] = not issues
    return result


def main(argv: List[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="校验知库 Skill 插件 ZIP")
    parser.add_argument("--zip", required=True, help="待校验 ZIP 路径")
    parser.add_argument("--root", default="question-workbench", help="ZIP 内根目录名")
    parser.add_argument("--json-out", help="可选：同时写入 JSON 文件")
    args = parser.parse_args(argv)

    result = verify(Path(args.zip), args.root)
    text = json.dumps(result, ensure_ascii=False, indent=2)
    print(text)
    if args.json_out:
        Path(args.json_out).write_text(text + "\n", encoding="utf-8")
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
