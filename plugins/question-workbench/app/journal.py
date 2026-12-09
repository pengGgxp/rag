"""题库不可变提交。只依赖目录枚举和新文件写入，不在持久卷上加锁。"""

from __future__ import annotations

import hashlib
import json
import os
import re
import uuid
from pathlib import Path


class JournalError(Exception):
    """无法确认一条完整、唯一的提交链。"""


_ID = re.compile(r"[0-9a-f]{32}")
_BODY_KEYS = {"version", "id", "parent", "state"}


def _encode(value: dict) -> bytes:
    return json.dumps(value, ensure_ascii=False, allow_nan=False, sort_keys=True,
                      separators=(",", ":")).encode("utf-8")


def _decode(path: Path, identifier: str) -> dict:
    try:
        raw = path.read_bytes()
        value = json.loads(raw)
        if not isinstance(value, dict) or set(value) != _BODY_KEYS | {"sha256"}:
            raise ValueError
        if _encode(value) != raw:
            raise ValueError
        digest = value.pop("sha256")
        parent = value["parent"]
        if (type(value["version"]) is not int or value["version"] != 1
                or value["id"] != identifier or not isinstance(value["state"], dict)
                or (parent is not None and (not isinstance(parent, str) or not _ID.fullmatch(parent)))
                or digest != hashlib.sha256(_encode(value)).hexdigest()):
            raise ValueError
        return value
    except (OSError, ValueError, TypeError, RecursionError) as exc:
        raise JournalError(f"提交 {identifier} 不完整、损坏或暂不可读；未选择任何旧版本。") from exc


def read(directory: Path) -> tuple[str | None, dict | None]:
    """校验所有提交，返回唯一链头及其状态；无提交时返回两个 None。"""
    head, state, _ = _read_chain(directory)
    return head, state


def _read_chain(directory: Path) -> tuple[str | None, dict | None, set[str]]:
    try:
        entries = list(directory.iterdir())
    except FileNotFoundError:
        return None, None, set()
    except OSError as exc:
        raise JournalError("无法列出题库提交。") from exc
    if not entries:
        return None, None, set()
    identifiers: set[str] = set()
    children: dict[str | None, str] = {}
    for path in entries:
        identifier = path.stem
        if path.suffix != ".json" or not _ID.fullmatch(identifier) or path.is_symlink() or not path.is_file():
            raise JournalError("提交目录含无法识别的条目；未选择任何旧版本。")
        parent = _decode(path, identifier)["parent"]
        if parent in children:
            raise JournalError("检测到题库提交分叉；请保留数据并停止写入。")
        identifiers.add(identifier)
        children[parent] = identifier
    head = None
    seen = 0
    while head in children and seen < len(identifiers):
        head = children[head]
        seen += 1
    if head is None or seen != len(identifiers):
        raise JournalError("题库提交父链缺失或断开；未选择任何旧版本。")
    record = _decode(directory / f"{head}.json", head)
    if children.get(record["parent"]) != head:
        raise JournalError("题库链头在校验期间发生变化。")
    return head, record["state"], identifiers


def append(directory: Path, parent: str | None, state: dict) -> str:
    """写入新提交并回读整条链。调用方须在同一沙箱内串行化写入。"""
    if read(directory)[0] != parent:
        raise JournalError("题库已更新，未提交此操作；请重新读取后重试。")
    identifier = uuid.uuid4().hex
    body = {"version": 1, "id": identifier, "parent": parent, "state": state}
    try:
        raw = _encode({**body, "sha256": hashlib.sha256(_encode(body)).hexdigest()})
        directory.mkdir(parents=True, exist_ok=True)
        # 文件名全局随机且禁止覆盖。失败时保留可诊断条目，绝不回退到旧链头。
        path = directory / f"{identifier}.json"
        with path.open("xb") as handle:
            if handle.write(raw) != len(raw):
                raise OSError("short write")
            handle.flush()
            os.fsync(handle.fileno())
        if path.read_bytes() != raw or identifier not in _read_chain(directory)[2]:
            raise JournalError("无法回读确认题库提交。")
    except (OSError, ValueError, TypeError, RecursionError, JournalError) as exc:
        raise JournalError(f"题库提交 {identifier} 未能确认；请保留数据，以原操作标识核对结果。") from exc
    return identifier
