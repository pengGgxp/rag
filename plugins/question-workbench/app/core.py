"""题库工作台核心领域逻辑。

本模块只使用 Python 标准库，向 CLI 与 HTTP 服务提供同一套能力：

* 题目创建、读取、更新（带预期版本）、删除；
* 中文/英文关键词检索与标签、难度过滤；
* 基于选题生成不可变试卷快照；
* 幂等请求（相同幂等键 + 相同请求返回第一次结果）；
* 目录内 JSON 持久化（``data/commits/*.json``）。

设计取舍：
* 轻量题库每次追加完整状态，试卷快照、索引和幂等收据同一提交；
* 只校验并读取唯一完整父链，不替换或删除已有提交；
* CLI 与 Web 在同一沙箱内共享本机文件锁，不依赖挂载卷锁，也不提供跨机互斥。
"""

from __future__ import annotations

import copy
import errno
import hashlib
import json
import os
import re
import stat
import threading
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Tuple

try:  # 包内导入（``python -m app`` / ``from app.core import ...``）
    from . import journal
except ImportError:  # 直接以脚本方式运行同目录文件时的回退
    import journal  # type: ignore[no-redef]

PLUGIN_VERSION = "0.1.0"
STATE_SCHEMA_VERSION = 1

# 字段长度上限：既约束接口输入，也避免一次误粘贴把状态文件撑爆。
MAX_TITLE_LENGTH = 200
MAX_STEM_LENGTH = 20000
MAX_ANSWER_LENGTH = 20000
MAX_ANALYSIS_LENGTH = 40000
MAX_SOURCE_LENGTH = 1000
MAX_TAG_LENGTH = 40
MAX_TAGS = 20
MAX_INSTRUCTIONS_LENGTH = 20000
MAX_PAPER_TITLE_LENGTH = 200
MAX_PAPER_QUESTIONS = 200
MAX_IDEMPOTENCY_KEYS = 500
MAX_SEARCH_TOKENS = 20

QUESTION_FIELDS = ("title", "stem", "answer", "analysis", "tags", "difficulty", "source")
# 更新接口允许客户端回传的只读字段；服务端会忽略它们，只校验是否与路径/版本一致。
READONLY_FIELDS = ("id", "version", "created_at", "updated_at")
META_FIELDS = ("idempotency_key",)
PAPER_FIELDS = ("title", "instructions", "question_ids")

QUESTION_ID_PATTERN = re.compile(r"^q_[0-9a-f]{16}$")
PAPER_ID_PATTERN = re.compile(r"^p_[0-9a-f]{16}$")
IDEMPOTENCY_KEY_PATTERN = re.compile(r"^[A-Za-z0-9._:-]{1,200}$")

# 每次保存都会刷新的字段：比较“内容是否已落地”时应当忽略。
VOLATILE_STATE_FIELDS = ("updated_at", "plugin_version")

FIELD_LABELS = {
    "title": "标题",
    "stem": "题干",
    "answer": "答案",
    "analysis": "解析",
    "tags": "标签",
    "difficulty": "难度",
    "source": "来源",
    "instructions": "试卷说明",
    "question_ids": "选题",
}

# 这些 errno 表示底层文件系统不支持文件锁（常见于对象存储挂载盘）；
# 此时拒绝写入并在 health 中如实报告 storage_lock=unsupported。
_LOCK_UNSUPPORTED_ERRNOS = {
    getattr(errno, name)
    for name in ("ENOLCK", "EOPNOTSUPP", "ENOTSUP", "EINVAL", "ENOSYS")
    if hasattr(errno, name)
}

# XML 1.0 不接受 U+FFFE/U+FFFF，孤立代理项也无法编码成 UTF-8；
# 这类字符一旦进入状态文件，后续写盘、JSON 输出或 DOCX 导出会在更深层失败，
# 因此必须在入口处直接拒绝，并返回结构化错误。
_NONCHARACTER_CODEPOINTS = (0xFFFE, 0xFFFF)


def _unsafe_char_reason(char: str) -> Optional[str]:
    """返回字符无法安全存储/导出的原因；安全字符返回 ``None``。"""
    codepoint = ord(char)
    if 0xD800 <= codepoint <= 0xDFFF:
        return "孤立代理项字符"
    if codepoint in _NONCHARACTER_CODEPOINTS:
        return "非字符"
    return None


def _display(value: Any) -> str:
    """把用户提供的标识符转成可安全写入 JSON 与终端的文本。

    Args:
        value: 任意值，通常是路径参数、ID 或字段名。

    Returns:
        字符串；孤立代理项与非字符会被替换为 ``�``（U+FFFD），
        避免错误信息本身再次触发 JSON/UTF-8 编码异常。
    """
    return "".join(
        "\ufffd" if _unsafe_char_reason(char) is not None else char
        for char in str(value)
    )


def _check_text_safety(text: str, label: str, *, field: Optional[str] = None,
                       allow_newlines: bool = True) -> None:
    """拒绝 JSON/XML/UTF-8 无法安全承载的字符。

    Args:
        text: 待检查文本。
        label: 面向用户的字段名称。
        field: 稳定字段名，写入错误详情，便于调用方定位。
        allow_newlines: 是否允许换行与制表符。

    Raises:
        QWError: 文本包含孤立代理项、U+FFFE/U+FFFF 或不可用控制字符。
    """
    for char in text:
        codepoint = ord(char)
        reason = _unsafe_char_reason(char)
        if reason is not None:
            details: Dict[str, Any] = {"codepoint": f"U+{codepoint:04X}"}
            if field:
                details["field"] = field
            raise _invalid(
                f"{label}包含不可用的{reason}（U+{codepoint:04X}）",
                details,
            )
        if codepoint < 32 and (not allow_newlines or char not in "\n\t"):
            details = {"codepoint": f"U+{codepoint:04X}"}
            if field:
                details["field"] = field
            raise _invalid(f"{label}包含不可用的控制字符", details)


def _validate_state_characters(state: Dict[str, Any]) -> None:
    """校验状态文件中的所有文本不含无法安全输出的字符。

    新输入已在入口拒绝这些字符；这里兜底检查手工修改或历史版本遗留的
    ``state.json``，避免读取接口、JSON 输出或 DOCX 导出在更深层失败。

    Args:
        state: 已通过结构校验的状态对象。

    Raises:
        QWError: 状态中包含孤立代理项、U+FFFE/U+FFFF 等不可用字符。
    """
    pending: List[Any] = [state]
    while pending:
        value = pending.pop()
        if isinstance(value, str):
            for char in value:
                reason = _unsafe_char_reason(char)
                if reason is not None:
                    raise _storage_error(
                        f"数据文件包含不可用的{reason}（U+{ord(char):04X}）；"
                        "请先备份并修复 state.json，服务不会自动覆盖",
                        None,
                    )
        elif isinstance(value, dict):
            pending.extend(value.keys())
            pending.extend(value.values())
        elif isinstance(value, list):
            pending.extend(value)


class QWError(Exception):
    """题库工作台的业务错误。

    Attributes:
        code: 稳定的机器可读错误码，例如 ``version_conflict``。
        message: 面向用户的中文说明。
        status: 建议的 HTTP 状态码。
        details: 可选的结构化补充信息（例如当前版本号）。
    """

    def __init__(self, code: str, message: str, status: int = 400,
                 details: Optional[Dict[str, Any]] = None) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status
        self.details = details or {}

    def as_error(self) -> Dict[str, Any]:
        """返回可直接写入 JSON 响应的错误对象。"""
        error: Dict[str, Any] = {"code": self.code, "message": self.message}
        if self.details:
            error["details"] = self.details
        return error


def now_utc_iso() -> str:
    """返回当前 UTC 时间的 ISO 8601 字符串（秒级精度，以 Z 结尾）。"""
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _canonical_json(value: Any) -> str:
    """生成稳定排序、紧凑格式的 JSON，用于哈希与幂等指纹。"""
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def _sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _state_content_equal(left: Any, right: Any) -> bool:
    """比较两份状态在“业务内容”上是否等价。

    每次保存都会刷新 ``updated_at`` 与 ``plugin_version``，如果直接比较整个
    对象，一次“内容其实已经落盘”的写入会被误判成内容不同，进而重复提交或
    误报冲突。这里先剔除这两个易变字段，其余字段按值比较。

    Args:
        left: 状态对象，通常是链尾状态。
        right: 状态对象，通常是本次要写入的状态。

    Returns:
        两者业务内容相同返回 ``True``；任一不是对象时返回 ``False``。
    """
    if not isinstance(left, dict) or not isinstance(right, dict):
        return False
    return (
        {key: value for key, value in left.items()
         if key not in VOLATILE_STATE_FIELDS}
        ==
        {key: value for key, value in right.items()
         if key not in VOLATILE_STATE_FIELDS}
    )


def _invalid(message: str, details: Optional[Dict[str, Any]] = None) -> QWError:
    return QWError("invalid_request", message, 400, details)


def _not_found(resource: str, identifier: str) -> QWError:
    safe_identifier = _display(identifier)
    return QWError("not_found", f"{resource}不存在：{safe_identifier}", 404,
                   {"resource": resource, "id": safe_identifier})


def _storage_error(message: str, exc: Optional[BaseException] = None) -> QWError:
    # 异常文本可能包含用户路径等任意字符，先做安全化，避免错误响应自身编码失败。
    details = {"reason": _display(exc)} if exc else None
    return QWError("storage_error", message, 500, details)


def _text(value: Any, field: str, *, required: bool = False,
          max_length: int = 1000) -> str:
    """校验并规范化文本字段。

    Args:
        value: 原始输入；``None`` 视为空字符串。
        field: 字段名，用于生成中文错误信息。
        required: 是否禁止空内容。
        max_length: 允许的最大字符数。

    Returns:
        去除首尾空白、换行统一为 ``\\n`` 的文本。

    Raises:
        QWError: 类型错误、超长或包含控制字符/孤立代理项/非字符。
    """
    if value is None:
        value = ""
    if not isinstance(value, str):
        raise _invalid(f"{FIELD_LABELS.get(field, field)}必须是文本")
    normalized = value.replace("\r\n", "\n").replace("\r", "\n").strip()
    label = FIELD_LABELS.get(field, field)
    if required and not normalized:
        raise _invalid(f"{label}不能为空")
    if len(normalized) > max_length:
        raise _invalid(f"{label}不能超过 {max_length} 个字符",
                       {"field": field, "max_length": max_length})
    _check_text_safety(normalized, label, field=field)
    return normalized


def _tags(value: Any) -> List[str]:
    """校验标签输入，兼容列表与逗号/顿号/空白分隔的字符串。"""
    if value is None:
        return []
    if isinstance(value, str):
        items: Iterable[Any] = [value]
    elif isinstance(value, (list, tuple)):
        items = value
    else:
        raise _invalid("标签必须是字符串列表")
    result: List[str] = []
    seen = set()
    for item in items:
        if not isinstance(item, str):
            raise _invalid("标签必须是字符串列表")
        for part in re.split(r"[,，、;；\s]+", item.strip()):
            if not part:
                continue
            _check_text_safety(part, "标签", field="tags", allow_newlines=False)
            if len(part) > MAX_TAG_LENGTH:
                raise _invalid(f"单个标签不能超过 {MAX_TAG_LENGTH} 个字符")
            key = part.casefold()
            if key in seen:
                continue
            seen.add(key)
            result.append(part)
    if len(result) > MAX_TAGS:
        raise _invalid(f"标签不能超过 {MAX_TAGS} 个")
    return result


def _difficulty(value: Any) -> Optional[int]:
    """校验难度为 1-5 的整数或空值。"""
    if value is None or value == "":
        return None
    if isinstance(value, bool):
        raise _invalid("难度必须是 1-5 的整数")
    if isinstance(value, str) and value.strip().isdigit():
        value = int(value.strip())
    if not isinstance(value, int) or not 1 <= value <= 5:
        raise _invalid("难度必须是 1-5 的整数")
    return value


def _expected_version(value: Any) -> int:
    """校验预期版本号为正整数。"""
    if isinstance(value, bool):
        raise _invalid("预期版本号必须是正整数")
    if isinstance(value, str) and value.strip().isdigit():
        value = int(value.strip())
    if not isinstance(value, int) or value < 1:
        raise _invalid("预期版本号必须是正整数")
    return value


def _derive_title(stem: str) -> str:
    """从题干第一行推导默认标题。"""
    for line in str(stem or "").split("\n"):
        line = line.strip()
        if line:
            return line[:80] + ("…" if len(line) > 80 else "")
    return "未命名题目"


def _excerpt(text: str, length: int = 160) -> str:
    """压缩换行并截取摘要。"""
    flattened = re.sub(r"\s+", " ", str(text or "")).strip()
    return flattened[:length] + ("…" if len(flattened) > length else "")


def _validate_idempotency_key(value: Optional[str]) -> Optional[str]:
    """校验幂等键格式；空值表示不使用幂等。"""
    if value is None or value == "":
        return None
    if not isinstance(value, str):
        raise _invalid("幂等键必须是字符串")
    key = value.strip()
    if not IDEMPOTENCY_KEY_PATTERN.match(key):
        raise _invalid("幂等键只能包含字母、数字、点、下划线、冒号或连字符，长度 1-200")
    return key


def _resolve_key(explicit: Optional[str], embedded: Any) -> Optional[str]:
    """合并显式参数与请求体中的幂等键，冲突时报错。"""
    first = _validate_idempotency_key(explicit)
    second = _validate_idempotency_key(embedded)
    if first and second and first != second:
        raise _invalid("请求头与请求体中的幂等键不一致")
    return first or second


def _normalize_question(payload: Any, *, partial: bool) -> Dict[str, Any]:
    """校验题目输入并返回规范化字段。

    Args:
        payload: 客户端提交的字典。
        partial: 为 ``True`` 时只校验出现的字段（更新场景）。

    Returns:
        仅包含合法字段的字典；创建时补齐默认值。

    Raises:
        QWError: 输入不是对象、包含未知字段或字段值非法。
    """
    if not isinstance(payload, dict):
        raise _invalid("请求体必须是 JSON 对象")
    allowed = set(QUESTION_FIELDS) | set(META_FIELDS)
    if partial:
        allowed |= set(READONLY_FIELDS)
    unknown = sorted(set(payload) - allowed)
    if unknown:
        safe_unknown = [_display(name) for name in unknown]
        raise _invalid("存在未知字段：" + "、".join(safe_unknown),
                       {"fields": safe_unknown})

    result: Dict[str, Any] = {}
    if not partial or "title" in payload:
        result["title"] = _text(payload.get("title"), "title", max_length=MAX_TITLE_LENGTH)
    if not partial or "stem" in payload:
        result["stem"] = _text(payload.get("stem"), "stem", required=True,
                               max_length=MAX_STEM_LENGTH)
    if not partial or "answer" in payload:
        result["answer"] = _text(payload.get("answer"), "answer", max_length=MAX_ANSWER_LENGTH)
    if not partial or "analysis" in payload:
        result["analysis"] = _text(payload.get("analysis"), "analysis",
                                   max_length=MAX_ANALYSIS_LENGTH)
    if not partial or "tags" in payload:
        result["tags"] = _tags(payload.get("tags"))
    if not partial or "difficulty" in payload:
        result["difficulty"] = _difficulty(payload.get("difficulty"))
    if not partial or "source" in payload:
        result["source"] = _text(payload.get("source"), "source", max_length=MAX_SOURCE_LENGTH)
    if not partial and not result.get("title"):
        result["title"] = _derive_title(result.get("stem", ""))
    return result


def _normalize_paper(payload: Any) -> Dict[str, Any]:
    """校验生成试卷快照的输入。"""
    if not isinstance(payload, dict):
        raise _invalid("请求体必须是 JSON 对象")
    allowed = set(PAPER_FIELDS) | set(META_FIELDS)
    unknown = sorted(set(payload) - allowed)
    if unknown:
        safe_unknown = [_display(name) for name in unknown]
        raise _invalid("存在未知字段：" + "、".join(safe_unknown),
                       {"fields": safe_unknown})
    title = _text(payload.get("title"), "title", required=True,
                  max_length=MAX_PAPER_TITLE_LENGTH)
    instructions = _text(payload.get("instructions"), "instructions",
                         max_length=MAX_INSTRUCTIONS_LENGTH)
    raw_ids = payload.get("question_ids")
    if isinstance(raw_ids, str):
        raw_ids = [part for part in re.split(r"[,，\s]+", raw_ids) if part]
    if not isinstance(raw_ids, list) or not raw_ids:
        raise _invalid("请至少选择一道题目")
    question_ids: List[str] = []
    seen = set()
    for item in raw_ids:
        if not isinstance(item, str):
            raise _invalid("选题 ID 必须是字符串")
        identifier = item.strip()
        if not QUESTION_ID_PATTERN.match(identifier):
            raise _invalid(f"选题 ID 格式无效：{_display(identifier)}")
        if identifier in seen:
            continue
        seen.add(identifier)
        question_ids.append(identifier)
    if len(question_ids) > MAX_PAPER_QUESTIONS:
        raise _invalid(f"一份试卷最多包含 {MAX_PAPER_QUESTIONS} 道题")
    return {"title": title, "instructions": instructions, "question_ids": question_ids}


class _FileLock:
    """基于标准库的跨进程文件锁（Windows 用 msvcrt，POSIX 用 fcntl）。"""

    def __init__(self, path: Path) -> None:
        self.path = path
        self.handle = None  # type: Optional[Any]
        self.supported = True
        # 不支持文件锁时保留底层异常，供 storage_error 与 health 说明原因。
        self.reason: Optional[BaseException] = None

    def _acquire(self) -> None:
        """申请排他锁；由 ``__enter__`` 统一识别“文件系统不支持锁”。"""
        if self.handle is None:
            raise OSError(errno.EBADF, "锁文件句柄不可用")
        if os.name == "nt":
            import msvcrt

            msvcrt.locking(self.handle.fileno(), msvcrt.LK_LOCK, 1)
        else:
            import fcntl

            fcntl.flock(self.handle.fileno(), fcntl.LOCK_EX)

    def __enter__(self) -> "_FileLock":
        try:
            self.handle = open(self.path, "a+b")
            if os.fstat(self.handle.fileno()).st_size == 0:
                self.handle.write(b"\0")
                self.handle.flush()
            self.handle.seek(0)
            try:
                self._acquire()
            except OSError as exc:
                if exc.errno in _LOCK_UNSUPPORTED_ERRNOS:
                    # 挂载盘可能不支持文件锁：记录原因并关闭句柄，
                    # 由调用方决定“只读降级”还是“拒绝写入”，绝不静默写入。
                    self.supported = False
                    self.reason = exc
                    self.close()
                else:
                    self.close()
                    raise _storage_error("数据目录正被其他进程占用，请稍后重试", exc) from exc
            return self
        except OSError as exc:
            self.close()
            raise _storage_error("无法创建数据目录锁文件，请检查目录权限", exc) from exc

    def close(self) -> None:
        if self.handle is None:
            return
        try:
            if self.supported:
                try:
                    if os.name == "nt":
                        import msvcrt

                        self.handle.seek(0)
                        msvcrt.locking(self.handle.fileno(), msvcrt.LK_UNLCK, 1)
                    else:
                        import fcntl

                        fcntl.flock(self.handle.fileno(), fcntl.LOCK_UN)
                except OSError:
                    pass
        finally:
            try:
                self.handle.close()
            finally:
                self.handle = None

    def __exit__(self, exc_type, exc, traceback) -> None:
        self.close()


def _local_lock_path(data_dir: Path) -> Path:
    """返回本机临时目录中的账号隔离锁路径。

    题库正文可以位于 OSS/网络挂载目录，但互斥锁必须落在本机文件系统；
    同一账号下的 CLI 与 Web 进程按规范化数据目录共享同一把锁。
    """
    if os.name == "nt":
        base = Path.home() / "AppData" / "Local" / "Temp" / "question-workbench-locks"
    else:
        base = Path("/tmp") / f"question-workbench-locks-{os.getuid()}"
    try:
        base.mkdir(mode=0o700, exist_ok=True)
        info = base.lstat()
        if not stat.S_ISDIR(info.st_mode) or (os.name != "nt" and (
                info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) & 0o077)):
            raise OSError("本机锁目录的权限不安全")
    except OSError as exc:
        raise _storage_error("无法准备本机互斥锁，已拒绝启动以保护题库", exc) from exc
    return base / (_sha256_text(os.path.normcase(str(data_dir))) + ".lock")


class QuestionWorkbench:
    """题库工作台领域服务。

    Args:
        data_dir: 数据目录；省略时使用插件目录下的 ``data/``。

    Raises:
        QWError: 数据目录不可创建或不可写时抛出 ``storage_error``。
    """

    def __init__(self, data_dir: Optional[Any] = None) -> None:
        if data_dir is None:
            data_dir = Path(__file__).resolve().parent.parent / "data"
        self.root = Path(data_dir).expanduser().resolve()
        # 旧版布局的状态文件：只在首次迁移时只读解析，绝不改写或删除。
        self._legacy_state_path = self.root / "state.json"
        self._commits_dir = self.root / "commits"
        self._papers_dir = self.root / "papers"
        self._lock_path = _local_lock_path(self.root)
        self._thread_lock = threading.RLock()
        self._lock_mode = "unknown"
        self._lock_reason = ""
        # 记录最近一次 _load_state 读到的提交链头；提交新记录时作为 parent，
        # 链头已变则说明其他进程先写入了，本次提交必须放弃。
        self._state_head: Optional[str] = None
        # 记录最近一次读到的状态对象，供 health 汇总时复用，避免重复读盘。
        self._state_cache: Optional[Dict[str, Any]] = None
        # 当前线程持有写事务（线程锁 + 文件锁）的嵌套深度；非 0 才允许提交。
        self._write_lock_depth = 0
        self._ensure_storage()

    # ------------------------------------------------------------------
    # 存储基础
    # ------------------------------------------------------------------
    def _ensure_storage(self) -> None:
        """创建数据目录，并在需要时写入首次提交。

        文件系统不支持文件锁时不创建初始状态，也不抛错退出：保持只读启动，
        让 ``health`` 能明确报告 ``storage_lock=unsupported``；所有写操作
        仍会由 ``_locked(write=True)`` 拒绝并返回 ``storage_error``。
        """
        try:
            self.root.mkdir(parents=True, exist_ok=True)
            self._papers_dir.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            raise _storage_error(f"无法创建数据目录：{self.root}", exc) from exc
        try:
            with self._locked(write=True):
                try:
                    head = journal.read(self._commits_dir)[0]
                except journal.JournalError:
                    # 提交链已损坏：构造阶段不抛错，留给 health 与读写接口
                    # 给出明确报告，避免连排查入口都打不开。
                    return
                if head is None:
                    # 首次启动：把默认状态写成第一条提交，作为整条链的根。
                    # 旧版 state.json 若存在则先按只读方式迁移它的内容。
                    migrated = self._migrated_state()
                    if migrated is not None:
                        self._append_commit(migrated)
        except QWError as exc:
            if exc.code == "storage_error" and exc.details.get("lock") == "unsupported":
                # 文件锁不可用：保持只读启动，让 health 能明确报告；
                # 这里不写任何提交，后续任何写操作都会被 _locked 拒绝。
                return
            raise
        self._try_reconcile_paper_index()

    def _migrated_state(self) -> Optional[Dict[str, Any]]:
        """构造链根状态，必要时从旧版 ``state.json`` 只读迁移。

        旧文件不会被修改或删除：迁移只是把它的内容抄成一条新提交，原有字节
        留在原地供人工核对。旧文件无法解析时不猜内容、也不新建空提交——
        那样会让用户以为题库被清空；改为让读写接口报 ``storage_error``，
        提示先备份并修复该文件。

        Returns:
            用作根提交的初始状态；旧文件损坏而不可迁移时返回 ``None``。
        """
        if not self._legacy_state_path.exists():
            return self._default_state()
        try:
            raw = self._legacy_state_path.read_text(encoding="utf-8")
            legacy = json.loads(raw)
        except (OSError, ValueError, UnicodeError):
            # 旧文件读不出来：不猜测内容，也不覆盖，交给读取接口明确报错。
            return None
        try:
            self._validate_state(legacy)
        except QWError:
            return None
        return legacy

    def _assert_legacy_state_usable(self) -> None:
        """旧版 ``state.json`` 存在时必须可解析，否则拒绝继续读写。

        该文件在新布局下只是迁移来源，本模块不会再写它；但用户可能把一份
        更新的数据留在里面（例如从旧版本回退），因此不能当成无关文件忽略。
        无法确认其内容时按 ``storage_error`` 中止，避免静默使用可能过期的
        提交链、让用户误以为数据已经丢失。

        Raises:
            QWError: 旧版状态文件存在但无法解析或结构不合法。
        """
        if not self._legacy_state_path.exists():
            return
        try:
            raw = self._legacy_state_path.read_text(encoding="utf-8")
            legacy = json.loads(raw)
        except OSError as exc:
            raise _storage_error("无法读取旧版数据文件 state.json，请检查目录权限", exc) from exc
        except (ValueError, UnicodeError) as exc:
            raise _storage_error(
                "旧版数据文件 state.json 无法解析；请先备份并修复或移走该文件，"
                "服务不会自动覆盖它",
                exc,
            ) from exc
        self._validate_state(legacy)

    def _try_reconcile_paper_index(self) -> None:
        """启动时把 ``papers/`` 里已完整落盘的快照补进索引；失败不阻断构造。

        快照文件以 ``O_EXCL`` 一次写全并自带校验哈希，落盘那一刻就已提交，
        ``state.json`` 里的索引只是它的目录。因此“快照在、索引不在”只需按
        快照补齐，不需要额外的意图日志；自愈失败（状态文件损坏、只读挂载）
        不在这里抛错，留给 ``health`` 的 ``index_pending_paper_count`` 如实报告。
        """
        try:
            with self._locked(write=True):
                state = self._load_state()
                if self._reconcile_paper_index(state, self._scan_paper_snapshots()):
                    self._save_state(state)
        except (QWError, OSError):
            return

    def _default_state(self) -> Dict[str, Any]:
        timestamp = now_utc_iso()
        return {
            "schema_version": STATE_SCHEMA_VERSION,
            "plugin_version": PLUGIN_VERSION,
            "created_at": timestamp,
            "updated_at": timestamp,
            "questions": [],
            "papers": [],
            "idempotency": {},
        }

    @contextmanager
    def _locked(self, *, write: bool = False):
        """进入线程锁 + 文件锁，保护一次读取-修改-写入事务。

        Args:
            write: 是否为写事务。文件系统不支持文件锁时，写事务直接返回
                ``storage_error``，避免在无跨进程互斥的情况下覆盖他人写入；
                读事务仅使用进程内线程锁并降级为只读模式。

        Raises:
            QWError: 写事务遇到不支持文件锁的文件系统或无法创建锁文件时。
        """
        with self._thread_lock:
            lock = _FileLock(self._lock_path)
            with lock:
                self._lock_mode = "file" if lock.supported else "unsupported"
                self._lock_reason = str(lock.reason) if lock.reason else ""
                if write and not lock.supported:
                    error = _storage_error(
                        "本机互斥锁不可用，已拒绝写入；请检查沙箱的临时目录后重试",
                        lock.reason,
                    )
                    error.details["lock"] = "unsupported"
                    raise error
                if write:
                    self._write_lock_depth += 1
                try:
                    yield
                finally:
                    if write:
                        self._write_lock_depth -= 1

    def _load_state(self) -> Dict[str, Any]:
        """读取提交链头中的状态；数据损坏时返回明确错误，绝不静默重置。

        状态只能由提交链推导，不存在可被就地改写的“当前状态文件”，因此历史
        提交一经落盘就不可变，读到的永远是某次完整提交。

        Raises:
            QWError: 提交链损坏、分叉或状态内容不合法时 ``storage_error``。
        """
        # 旧版 state.json 若还在，先确认它能读懂：既可能是尚未迁移的数据，
        # 也可能是用户手工回退留下的新副本，静默忽略会让数据看起来凭空消失。
        self._assert_legacy_state_usable()
        head, state = self._read_journal_head(raise_errors=True)
        if state is None:
            # 还没有任何提交：返回默认状态但不落盘，由首次写入创建根提交。
            self._state_head = None
            state = self._default_state()
        else:
            self._state_head = head
            self._validate_state(state)
        self._state_cache = state
        return state

    def _validate_state(self, state: Dict[str, Any]) -> None:
        """校验状态结构，并补上旧版遗留字段的缺省值。

        提交前的状态由本模块构造，这里主要防住手工改坏的提交内容与旧版迁移
        数据，避免读到结构不对的状态后在各业务分支里二次崩溃。

        Raises:
            QWError: 结构、版本或文本字符不合法时 ``storage_error``。
        """
        if not isinstance(state, dict):
            raise _storage_error("题库提交内容格式错误：根节点必须是对象")
        if state.get("schema_version") != STATE_SCHEMA_VERSION:
            raise _storage_error(
                f"题库数据版本不受支持：{state.get('schema_version')!r}，"
                f"当前仅支持 {STATE_SCHEMA_VERSION}"
            )
        for key, default in (("questions", []), ("papers", []), ("idempotency", {})):
            if not isinstance(state.get(key), type(default)):
                raise _storage_error(f"题库数据字段 {key} 类型错误")
        _validate_state_characters(state)

    def _read_journal_head(self, *, raise_errors: bool = False):
        """读取提交链头。

        Args:
            raise_errors: 为 ``False`` 时把 ``JournalError`` 折叠成 ``(None, None)``，
                便于启动探测“是否已有提交”这一类不受损坏影响的判断。

        Returns:
            ``(链头 ID 或 None, 状态或 None)``。

        Raises:
            QWError: ``raise_errors`` 为 ``True`` 且提交链无法确认时。
        """
        try:
            return journal.read(self._commits_dir)
        except journal.JournalError as exc:
            if not raise_errors:
                return None, None
            raise _storage_error(
                "题库提交数据无法确认完整与唯一，已停止读写；"
                "请先备份 data/ 目录再排查损坏或分叉的提交文件",
                exc,
            ) from exc
        except OSError as exc:
            if not raise_errors:
                return None, None
            raise _storage_error("无法读取题库提交目录，请检查目录权限", exc) from exc

    def _save_state(self, state: Dict[str, Any]) -> None:
        """把状态作为一条新提交追加到链尾。

        写入不做任何就地替换：每次保存都会生成一个全新的不可变提交文件，
        旧提交原样保留。必须在写事务（``_locked(write=True)``）内调用：只有
        持有文件锁时，读到的链头才是权威的，提交才不会与并发写入分叉。

        Args:
            state: 要保存的完整状态；会被补上时间戳与插件版本。

        Raises:
            QWError: 未持有写锁、状态无法编码、链条冲突或写入失败时
                ``storage_error``。
        """
        state["updated_at"] = now_utc_iso()
        state["plugin_version"] = PLUGIN_VERSION
        try:
            # 先在内存里做一次可编码性与字符校验，避免把不可写内容提交上去。
            json.dumps(state, ensure_ascii=False, allow_nan=False)
        except (TypeError, ValueError, UnicodeError) as exc:
            raise _storage_error(
                "题库数据包含无法写入的字符或类型，本次写入已放弃；"
                "请从备份恢复或联系维护者修复",
                exc,
            ) from exc
        _validate_state_characters(state)
        self._append_commit(state)

    def _append_commit(self, state: Dict[str, Any]) -> str:
        """在写锁内以权威链头为父提交追加状态，并更新进程内链头。

        提交前重新读取一次链头，并**直接以读到的链头为 parent**：调用方持有
        文件锁，因此这次读取就是权威结果，不会出现两条同父提交。这样既不需要
        依赖 ``journal`` 的“parent 必须等于链头”预检，也不会因为内存里的旧链头
        而误建分叉。

        若读到的链头与内存链头不一致，说明状态是在别的写入之后加载的：

        * 链尾状态与本状态完全相同——本次写入实际已经落地（例如上一次提交
          报错但文件已写入），按成功处理并采纳该链头；
        * 否则视为过期状态，拒绝覆盖并提示重新读取。

        Args:
            state: 要提交的完整状态。

        Returns:
            新提交的 ID。

        Raises:
            QWError: 未持有写锁、提交链已变化、分叉或写入失败时
                ``storage_error``。
        """
        self._assert_write_lock()
        stored_head, stored_state = self._read_journal_head(raise_errors=True)
        if stored_head != self._state_head:
            if _state_content_equal(stored_state, state):
                # 链尾已经是本次要写入的状态：写入已成功，不重复提交。
                self._state_head = stored_head
                self._state_cache = state
                return stored_head or ""
            raise _storage_error(
                "题库数据已被其他进程更新，本次写入已放弃；请重新读取后重试"
            )
        try:
            head = journal.append(self._commits_dir, stored_head, state)
        except journal.JournalError as exc:
            raise _storage_error(
                "无法确认题库提交已完整落盘；请先备份 data/ 目录，"
                "再以本次操作标识核对结果，不要直接重试写入",
                exc,
            ) from exc
        except OSError as exc:
            raise _storage_error("写入题库提交失败，请检查磁盘空间与目录权限", exc) from exc
        self._state_head = head
        self._state_cache = state
        return head

    def _assert_write_lock(self) -> None:
        """确认当前线程正持有写事务锁。

        提交必须发生在 ``_locked(write=True)`` 内，否则读到的链头随时可能被
        其他进程推进，两次提交会挂在同一个父节点上形成分叉。这里按编程错误
        处理：直接拒绝提交，而不是“尽力写一次”。

        Raises:
            QWError: 当前不在写事务内。
        """
        if self._write_lock_depth <= 0:
            raise _storage_error(
                "拒绝在未持有文件锁时提交题库数据；请重新读取后重试"
            )

    # ------------------------------------------------------------------
    # 幂等
    # ------------------------------------------------------------------
    def _idempotency_lookup(self, state: Dict[str, Any], key: Optional[str],
                            fingerprint: str, operation: str) -> Optional[Dict[str, Any]]:
        """查找幂等记录；相同键但不同请求时报 409。"""
        if not key:
            return None
        record = state["idempotency"].get(key)
        if record is None:
            return None
        if record.get("operation") != operation or record.get("fingerprint") != fingerprint:
            raise QWError(
                "idempotency_conflict",
                "该幂等键已用于不同的请求，请更换幂等键后重试",
                409,
                {"key": key, "operation": operation},
            )
        return copy.deepcopy(record.get("response"))

    def _idempotency_store(self, state: Dict[str, Any], key: Optional[str],
                           fingerprint: str, operation: str,
                           response: Dict[str, Any]) -> None:
        """记录幂等结果，并裁剪超出上限的旧记录。"""
        if not key:
            return
        records = state["idempotency"]
        records[key] = {
            "fingerprint": fingerprint,
            "operation": operation,
            "created_at": now_utc_iso(),
            "response": response,
        }
        if len(records) > MAX_IDEMPOTENCY_KEYS:
            ordered = sorted(records.items(), key=lambda item: item[1].get("created_at", ""))
            for stale_key, _record in ordered[: len(records) - MAX_IDEMPOTENCY_KEYS]:
                records.pop(stale_key, None)

    # ------------------------------------------------------------------
    # 题目
    # ------------------------------------------------------------------
    def _question_index(self, state: Dict[str, Any], question_id: str) -> Optional[int]:
        for index, question in enumerate(state["questions"]):
            if question.get("id") == question_id:
                return index
        return None

    @staticmethod
    def _question_summary(question: Dict[str, Any]) -> Dict[str, Any]:
        """列表场景只返回摘要，避免一次传输大量正文。"""
        return {
            "id": question["id"],
            "version": question["version"],
            "title": question.get("title", ""),
            "stem_excerpt": _excerpt(question.get("stem", "")),
            "tags": list(question.get("tags", [])),
            "difficulty": question.get("difficulty"),
            "source": question.get("source", ""),
            "created_at": question.get("created_at", ""),
            "updated_at": question.get("updated_at", ""),
        }

    def create_question(self, payload: Any,
                        idempotency_key: Optional[str] = None) -> Dict[str, Any]:
        """创建题目。

        Args:
            payload: 题目字段；可包含 ``idempotency_key``。
            idempotency_key: 显式幂等键，与请求体中的键二选一。

        Returns:
            ``{"question": 题目, "replayed": 是否幂等重放}``。

        Raises:
            QWError: 输入非法、幂等冲突或存储失败。
        """
        if not isinstance(payload, dict):
            raise _invalid("请求体必须是 JSON 对象")
        body = dict(payload)
        embedded_key = body.pop("idempotency_key", None)
        key = _resolve_key(idempotency_key, embedded_key)
        fields = _normalize_question(body, partial=False)
        fingerprint = _sha256_text(_canonical_json({"operation": "question.create",
                                                    "payload": fields}))
        with self._locked(write=True):
            state = self._load_state()
            cached = self._idempotency_lookup(state, key, fingerprint, "question.create")
            if cached is not None:
                return {"question": cached, "replayed": True}
            timestamp = now_utc_iso()
            question = {
                "id": "q_" + uuid.uuid4().hex[:16],
                "version": 1,
                "created_at": timestamp,
                "updated_at": timestamp,
                **fields,
            }
            state["questions"].append(question)
            self._idempotency_store(state, key, fingerprint, "question.create", question)
            self._save_state(state)
            return {"question": copy.deepcopy(question), "replayed": False}

    def list_questions(self, query: str = "", tags: Optional[Iterable[str]] = None,
                       tag: Optional[str] = None, difficulty: Optional[Any] = None,
                       limit: Any = 20, offset: Any = 0) -> Dict[str, Any]:
        """按关键词、标签与难度检索题目。

        检索为字面匹配：英文按空白/标点分词，中文按连续片段做子串匹配；
        多个词之间是“与”关系。不是语义检索。

        Returns:
            ``{"items": 摘要列表, "total": 命中总数, "limit": ..., "offset": ...}``。

        Raises:
            QWError: 分页或筛选参数非法。
        """
        limit_value = _page_int(limit, "limit", 1, 100)
        offset_value = _page_int(offset, "offset", 0, 1000000)
        if query is None:
            query = ""
        if not isinstance(query, str):
            raise _invalid("检索关键词必须是文本")
        keywords = query.strip()
        _check_text_safety(keywords, "检索关键词", field="query")

        requested_tags: List[str] = []

        def add_tag(value: Any) -> None:
            if value is None:
                return
            if isinstance(value, str):
                parts = re.split(r"[,，、;；]+", value)
            elif isinstance(value, (list, tuple)):
                parts = []
                for item in value:
                    if not isinstance(item, str):
                        raise _invalid("标签过滤参数必须是文本")
                    parts.extend(re.split(r"[,，、;；]+", item))
            else:
                raise _invalid("标签过滤参数必须是文本或文本列表")
            for part in parts:
                cleaned = part.strip()
                if cleaned:
                    _check_text_safety(cleaned, "标签过滤参数", field="tag",
                                       allow_newlines=False)
                if cleaned and cleaned.casefold() not in {t.casefold() for t in requested_tags}:
                    requested_tags.append(cleaned)

        add_tag(tag)
        add_tag(list(tags) if isinstance(tags, (list, tuple)) else tags)

        difficulty_value = None
        if difficulty is not None and difficulty != "":
            difficulty_value = _difficulty(difficulty)

        tokens = _search_tokens(keywords)
        full_query = re.sub(r"\s+", "", keywords.casefold())

        with self._locked():
            state = self._load_state()
            matches: List[Tuple[int, str, Dict[str, Any]]] = []
            for question in state["questions"]:
                if difficulty_value is not None and question.get("difficulty") != difficulty_value:
                    continue
                question_tags = [str(item).casefold() for item in question.get("tags", [])]
                if requested_tags and not all(
                    item.casefold() in question_tags for item in requested_tags
                ):
                    continue
                if not tokens and not full_query:
                    matches.append((0, question.get("updated_at", ""), question))
                    continue
                score = _score_question(question, tokens, full_query)
                if score is None:
                    continue
                matches.append((score, question.get("updated_at", ""), question))

            # 稳定排序两次：先按更新时间倒序，再按匹配得分倒序，避免构造复合键。
            matches.sort(key=lambda item: item[1], reverse=True)
            matches.sort(key=lambda item: -item[0])
            total = len(matches)
            page = matches[offset_value: offset_value + limit_value]
            return {
                "items": [self._question_summary(item[2]) for item in page],
                "total": total,
                "limit": limit_value,
                "offset": offset_value,
                "query": keywords,
            }

    def get_question(self, question_id: str) -> Dict[str, Any]:
        """按 ID 读取完整题目。"""
        identifier = _question_identifier(question_id)
        with self._locked():
            state = self._load_state()
            index = self._question_index(state, identifier)
            if index is None:
                raise _not_found("题目", identifier)
            return copy.deepcopy(state["questions"][index])

    def update_question(self, question_id: str, payload: Any, expected_version: Any,
                        idempotency_key: Optional[str] = None) -> Dict[str, Any]:
        """更新题目；版本不匹配时拒绝写入并返回当前版本。

        Args:
            question_id: 题目 ID。
            payload: 待更新字段；可回传只读字段用于一致性校验。
            expected_version: 客户端读取到的版本号。
            idempotency_key: 可选幂等键。

        Returns:
            ``{"question": 更新后的题目, "replayed": 是否幂等重放}``。

        Raises:
            QWError: 题目不存在、版本冲突、字段非法或存储失败。
        """
        identifier = _question_identifier(question_id)
        expected = _expected_version(expected_version)
        if not isinstance(payload, dict):
            raise _invalid("请求体必须是 JSON 对象")
        body = dict(payload)
        embedded_key = body.pop("idempotency_key", None)
        key = _resolve_key(idempotency_key, embedded_key)
        body_id = body.pop("id", None)
        body_version = body.pop("version", None)
        body.pop("created_at", None)
        body.pop("updated_at", None)
        if body_id is not None and body_id != identifier:
            raise _invalid("请求体中的题目 ID 与路径不一致")
        if body_version is not None and _expected_version(body_version) != expected:
            raise _invalid("请求体中的版本号与 expected_version 不一致")
        changes = _normalize_question(body, partial=True)
        if not changes:
            raise _invalid("没有需要更新的字段")
        fingerprint = _sha256_text(_canonical_json({
            "operation": "question.update",
            "id": identifier,
            "expected_version": expected,
            "changes": changes,
        }))
        with self._locked(write=True):
            state = self._load_state()
            cached = self._idempotency_lookup(state, key, fingerprint, "question.update")
            if cached is not None:
                return {"question": cached, "replayed": True}
            index = self._question_index(state, identifier)
            if index is None:
                raise _not_found("题目", identifier)
            current = state["questions"][index]
            current_version = current["version"]
            if current_version != expected:
                raise QWError(
                    "version_conflict",
                    "题目已被修改，请刷新后使用最新版本重试",
                    409,
                    {"expected_version": expected, "current_version": current_version,
                     "id": identifier},
                )
            merged = dict(current)
            merged.update(changes)
            if not merged.get("title"):
                merged["title"] = _derive_title(merged.get("stem", ""))
            merged["version"] = current_version + 1
            merged["updated_at"] = now_utc_iso()
            state["questions"][index] = merged
            self._idempotency_store(state, key, fingerprint, "question.update", merged)
            self._save_state(state)
            return {"question": copy.deepcopy(merged), "replayed": False}

    def delete_question(self, question_id: str, expected_version: Any,
                        idempotency_key: Optional[str] = None) -> Dict[str, Any]:
        """删除题目；已生成的试卷快照不受影响。"""
        identifier = _question_identifier(question_id)
        expected = _expected_version(expected_version)
        key = _validate_idempotency_key(idempotency_key)
        fingerprint = _sha256_text(_canonical_json({
            "operation": "question.delete",
            "id": identifier,
            "expected_version": expected,
        }))
        with self._locked(write=True):
            state = self._load_state()
            cached = self._idempotency_lookup(state, key, fingerprint, "question.delete")
            if cached is not None:
                return {"deleted": cached, "replayed": True}
            index = self._question_index(state, identifier)
            if index is None:
                raise _not_found("题目", identifier)
            current = state["questions"][index]
            if current["version"] != expected:
                raise QWError(
                    "version_conflict",
                    "题目已被修改，请刷新后使用最新版本重试",
                    409,
                    {"expected_version": expected, "current_version": current["version"],
                     "id": identifier},
                )
            state["questions"].pop(index)
            deleted = {"id": identifier, "version": current["version"],
                       "title": current.get("title", "")}
            self._idempotency_store(state, key, fingerprint, "question.delete", deleted)
            self._save_state(state)
            return {"deleted": deleted, "replayed": False}

    # ------------------------------------------------------------------
    # 试卷快照
    # ------------------------------------------------------------------
    def _paper_path(self, paper_id: str) -> Path:
        identifier = _paper_identifier(paper_id)
        return self._papers_dir / f"{identifier}.json"

    # ------------------------------------------------------------------
    # 试卷索引（由不可变快照派生）
    # ------------------------------------------------------------------
    @staticmethod
    def _paper_entry(paper: Dict[str, Any]) -> Dict[str, Any]:
        """把不可变快照压成 ``state.json`` 里的索引条目。

        索引只从快照派生，因此两者不会出现“互相矛盾且无法判定谁是对的”局面：
        快照是唯一事实来源，索引相当于它的目录，任何时候都可以重建。
        """
        return {
            "id": paper["id"],
            "title": paper.get("title", ""),
            "question_count": paper.get("question_count", 0),
            "created_at": paper.get("created_at", ""),
            "sha256": paper.get("sha256", ""),
        }

    def _scan_paper_snapshots(self) -> Dict[str, Dict[str, Any]]:
        """扫描 ``papers/`` 目录，返回可安全发布的快照索引。

        只有文件名符合试卷 ID 规范、内容可解析、且自校验哈希正确的文件才算
        已提交快照；其余文件一律不参与索引，交由 ``health`` 作为孤儿报告。
        这样即使崩溃留下半截文件，也不会被误当成一份“不可变试卷”。

        Returns:
            ``{paper_id: 索引条目}``，按文件名稳定排序后依次产出。

        Raises:
            QWError: 无法读取快照目录。
        """
        try:
            paths = sorted(self._papers_dir.glob("*.json"))
        except OSError as exc:
            raise _storage_error("无法读取试卷快照目录，请检查目录权限", exc) from exc
        entries: Dict[str, Dict[str, Any]] = {}
        for path in paths:
            if not path.is_file():
                continue
            paper_id = path.stem
            if not PAPER_ID_PATTERN.match(paper_id):
                continue
            try:
                paper = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, ValueError, UnicodeError):
                # 半截写入或人工改坏：不进入索引，作为孤儿留给 health 报告。
                continue
            if not isinstance(paper, dict) or paper.get("id") != paper_id:
                continue
            digest = self._paper_hash(paper)
            if paper.get("sha256") != digest:
                continue
            entries[paper_id] = self._paper_entry(paper)
        return entries

    def _reconcile_paper_index(self, state: Dict[str, Any],
                               entries: Dict[str, Dict[str, Any]]) -> bool:
        """把已提交快照补进内存索引，只增不删。

        崩溃恢复只需要“快照在、索引不在”这一种修补，因此这里做纯内存合并，
        由调用方决定是否写回；写回失败也不会让快照变得不可读。
        索引里有、磁盘上却没有的快照属于数据丢失，绝不在这里静默删除——
        那样会让用户以为试卷从未存在过；它由 ``health`` 如实报告。

        Args:
            state: 内存状态，会被就地修改。
            entries: :meth:`_scan_paper_snapshots` 的产物。

        Returns:
            是否有改动需要写回 ``state.json``。
        """
        current = {
            entry.get("id")
            for entry in state["papers"]
            if isinstance(entry, dict)
        }
        changed = False
        for paper_id, entry in entries.items():
            if paper_id not in current:
                state["papers"].append(entry)
                changed = True
        return changed

    @staticmethod
    def _paper_payload(paper: Dict[str, Any]) -> Dict[str, Any]:
        """参与哈希的试卷正文字段（不含 id、计数、哈希本身）。"""
        return {
            "schema_version": paper.get("schema_version", STATE_SCHEMA_VERSION),
            "title": paper.get("title", ""),
            "instructions": paper.get("instructions", ""),
            "created_at": paper.get("created_at", ""),
            "questions": paper.get("questions", []),
            "source": paper.get("source", {}),
        }

    @classmethod
    def _paper_hash(cls, paper: Dict[str, Any]) -> str:
        return _sha256_text(_canonical_json(cls._paper_payload(paper)))

    def _read_paper_file(self, entry: Dict[str, Any]) -> Dict[str, Any]:
        """读取试卷快照并校验哈希，防止文件被意外改写。"""
        if "snapshot" in entry:
            paper = entry["snapshot"]
            if (not isinstance(paper, dict) or paper.get("id") != entry["id"]
                    or paper.get("sha256") != entry["sha256"]
                    or self._paper_hash(paper) != entry["sha256"]):
                raise _storage_error("试卷快照校验失败")
            return paper
        paper_id = _paper_identifier(entry.get("id"))
        path = self._paper_path(paper_id)
        try:
            raw = path.read_text(encoding="utf-8")
            paper = json.loads(raw)
        except OSError as exc:
            raise _storage_error(f"试卷快照文件不可读：{path.name}", exc) from exc
        except (ValueError, UnicodeError) as exc:
            raise _storage_error(f"试卷快照文件损坏：{path.name}", exc) from exc
        if not isinstance(paper, dict) or paper.get("id") != paper_id:
            raise _storage_error(f"试卷快照内容与索引不一致：{path.name}")
        digest = self._paper_hash(paper)
        if digest != paper.get("sha256") or digest != entry.get("sha256"):
            raise _storage_error(
                "试卷快照校验失败：文件内容与创建时哈希不一致，可能已被改动",
                None,
            )
        return paper

    def create_paper(self, payload: Any,
                     idempotency_key: Optional[str] = None) -> Dict[str, Any]:
        """基于选题生成不可变试卷快照。

        快照会完整复制题目在生成时刻的内容与版本；之后题目被编辑或删除，
        快照保持原样。

        Args:
            payload: ``title``、``instructions``、``question_ids``。
            idempotency_key: 可选幂等键；同键同请求返回同一份试卷。

        Returns:
            ``{"paper": 试卷快照, "replayed": 是否幂等重放}``。

        Raises:
            QWError: 输入非法、选题不存在或存储失败。
        """
        if not isinstance(payload, dict):
            raise _invalid("请求体必须是 JSON 对象")
        body = dict(payload)
        embedded_key = body.pop("idempotency_key", None)
        key = _resolve_key(idempotency_key, embedded_key)
        fields = _normalize_paper(body)
        fingerprint = _sha256_text(_canonical_json({"operation": "paper.create",
                                                    "payload": fields}))
        with self._locked(write=True):
            state = self._load_state()
            cached = self._idempotency_lookup(state, key, fingerprint, "paper.create")
            if cached is not None:
                paper_id = cached.get("paper_id")
                if not paper_id:
                    raise _storage_error("幂等记录缺少试卷 ID，无法重放")
                entry = _find_paper(state, paper_id)
                if entry is None:
                    raise _storage_error("幂等记录指向的试卷索引不存在")
                return {"paper": copy.deepcopy(self._read_paper_file(entry)),
                        "replayed": True}

            index = {question["id"]: question for question in state["questions"]}
            missing = [identifier for identifier in fields["question_ids"]
                       if identifier not in index]
            if missing:
                raise QWError(
                    "not_found",
                    "以下题目不存在，无法生成试卷：" + "、".join(missing),
                    404,
                    {"resource": "题目", "missing_ids": missing},
                )

            created_at = now_utc_iso()
            snapshot_questions = [copy.deepcopy(index[identifier])
                                  for identifier in fields["question_ids"]]
            payload_body = {
                "schema_version": STATE_SCHEMA_VERSION,
                "title": fields["title"],
                "instructions": fields["instructions"],
                "created_at": created_at,
                "questions": snapshot_questions,
                "source": {
                    "plugin_version": PLUGIN_VERSION,
                    "generator": "question-workbench",
                    "question_ids": list(fields["question_ids"]),
                },
            }
            digest = _sha256_text(_canonical_json(payload_body))
            paper_id = "p_" + uuid.uuid4().hex[:16]
            paper = {
                "id": paper_id,
                **payload_body,
                "question_count": len(snapshot_questions),
                "sha256": digest,
            }
            entry = {
                "id": paper_id,
                "title": paper["title"],
                "question_count": paper["question_count"],
                "created_at": created_at,
                "sha256": digest,
                "snapshot": paper,
            }
            # 快照、索引和幂等收据同一提交；中断时不删除任何持久记录。
            state["papers"].append(entry)
            self._idempotency_store(state, key, fingerprint, "paper.create",
                                    {"paper_id": paper_id})
            self._save_state(state)
            return {"paper": copy.deepcopy(paper), "replayed": False}

    def list_papers(self, limit: Any = 50, offset: Any = 0) -> Dict[str, Any]:
        """列出试卷摘要，按创建时间倒序。"""
        limit_value = _page_int(limit, "limit", 1, 100)
        offset_value = _page_int(offset, "offset", 0, 1000000)
        with self._locked():
            state = self._load_state()
            entries = sorted(state["papers"], key=lambda item: item.get("created_at", ""),
                             reverse=True)
            total = len(entries)
            page = entries[offset_value: offset_value + limit_value]
            return {
                "items": [
                    {
                        "id": item["id"],
                        "title": item.get("title", ""),
                        "question_count": item.get("question_count", 0),
                        "created_at": item.get("created_at", ""),
                        "sha256": item.get("sha256", ""),
                    }
                    for item in page
                ],
                "total": total,
                "limit": limit_value,
                "offset": offset_value,
            }

    def get_paper(self, paper_id: str) -> Dict[str, Any]:
        """读取整份试卷快照（含生成时的题目副本）。"""
        identifier = _paper_identifier(paper_id)
        with self._locked():
            state = self._load_state()
            entry = _find_paper(state, identifier)
            if entry is None:
                raise _not_found("试卷", identifier)
            return copy.deepcopy(self._read_paper_file(entry))

    def export_paper_docx(self, paper_id: str,
                          include_answers: bool = True) -> Tuple[str, bytes]:
        """把试卷快照渲染为 DOCX 字节。

        Args:
            paper_id: 试卷 ID。
            include_answers: 是否把答案与解析写进文档。

        Returns:
            ``(建议文件名, DOCX 字节)``。

        Raises:
            QWError: 试卷不存在或生成失败。
        """
        from app.docx_export import build_paper_docx, docx_filename

        paper = self.get_paper(paper_id)
        try:
            content = build_paper_docx(paper, include_answers=bool(include_answers))
        except QWError:
            raise
        except Exception as exc:  # 生成过程不应把内部异常直接抛给调用方
            raise QWError("export_error", f"生成 DOCX 失败：{exc}", 500, None) from exc
        return docx_filename(paper), content

    # ------------------------------------------------------------------
    # 健康检查
    # ------------------------------------------------------------------
    def _paper_storage_report(self, state: Dict[str, Any]) -> Dict[str, List[str]]:
        """汇总 ``papers/`` 与 ``state.json`` 索引的不一致情况。

        正常提交流程不会出现任何不一致：快照一次写全，索引保存失败会回滚快照，
        进程崩溃则由启动时的索引重建补齐（见 :meth:`_try_reconcile_paper_index`）。
        这里把三类异常分开报告，避免把不同原因混成一个数字：

        - ``orphan``：文件存在，但既不在索引里、也无法自校验通过。常见于半截
          写入、被人工改动的快照或历史遗留文件；只报告、不自动删除。
        - ``pending``：快照完整可读，但还没写进索引。说明启动时的自愈写回失败
          （只读挂载、状态文件损坏等），数据本身没丢，修好存储后重启即可入册。
        - ``missing``：索引里有、磁盘上没有。属于快照丢失，绝不能靠删索引掩盖。

        Args:
            state: 已加载的状态。

        Returns:
            ``{"orphan": [...], "pending": [...], "missing": [...]}``，
            元素均为``papers/`` 下的文件名或试卷 ID，已排序。

        Raises:
            QWError: 无法读取快照目录。
        """
        indexed = {
            entry.get("id")
            for entry in state["papers"]
            if isinstance(entry, dict)
        }
        committed = self._scan_paper_snapshots()
        try:
            names = sorted(
                path.name
                for path in self._papers_dir.glob("*.json")
                if path.is_file()
            )
        except OSError as exc:
            raise _storage_error("无法读取试卷快照目录，请检查目录权限", exc) from exc
        present = {name[: -len(".json")] for name in names}
        embedded = {entry["id"] for entry in state["papers"] if "snapshot" in entry}
        return {
            "orphan": [
                name for name in names
                if name[: -len(".json")] not in indexed
                and name[: -len(".json")] not in committed
            ],
            "pending": sorted(
                paper_id for paper_id in committed if paper_id not in indexed
            ),
            "missing": sorted(
                paper_id for paper_id in indexed - embedded if paper_id not in present
            ),
        }

    def _count_commits(self) -> int:
        """统计已落盘的提交文件数，用于 ``health`` 直观反映链条长度。

        读取失败不影响 health 自身可用性，按 0 处理。
        """
        try:
            return sum(
                1 for path in self._commits_dir.iterdir()
                if path.suffix == ".json" and path.is_file()
            )
        except OSError:
            return 0

    def health(self) -> Dict[str, Any]:
        """返回运行状态摘要，供网页、CLI 与预览就绪检查使用。

        文件系统不支持文件锁时不会静默“带病运行”：``status`` 标记为
        ``degraded``、``storage_writable`` 为 ``False``，并说明锁不可用的原因；
        此时写操作会返回 ``storage_error``，读操作仍可用于排查数据。
        """
        with self._locked():
            state = self._load_state()
            report = self._paper_storage_report(state)
            writable = self._lock_mode == "file"
            state_present = self._state_head is not None
            status = "ok"
            if (not writable or not state_present
                    or report["orphan"] or report["pending"] or report["missing"]):
                status = "degraded"
            payload: Dict[str, Any] = {
                "status": status,
                "plugin_version": PLUGIN_VERSION,
                "schema_version": STATE_SCHEMA_VERSION,
                "data_dir": _display(self.root),
                "question_count": len(state["questions"]),
                "paper_count": len(state["papers"]),
                "state_updated_at": state.get("updated_at", ""),
                "storage_lock": self._lock_mode,
                "storage_writable": writable,
                "state_file_present": state_present,
                "commit_head": self._state_head or "",
                "commit_count": self._count_commits(),
                "orphan_paper_count": len(report["orphan"]),
                "orphan_paper_files": report["orphan"][:100],
                "index_pending_paper_count": len(report["pending"]),
                "index_pending_paper_files": [
                    f"{paper_id}.json" for paper_id in report["pending"][:100]
                ],
                "missing_paper_count": len(report["missing"]),
                "missing_paper_ids": report["missing"][:100],
                "python_version": ".".join(str(part) for part in __import__("sys").version_info[:3]),
            }
            if not writable and self._lock_reason:
                payload["storage_lock_reason"] = _display(self._lock_reason)
            return payload


# ----------------------------------------------------------------------
# 内部工具
# ----------------------------------------------------------------------
def _question_identifier(value: Any) -> str:
    """校验题目 ID 格式；格式错误按“不存在”处理，避免暴露内部规则。"""
    if not isinstance(value, str) or not QUESTION_ID_PATTERN.match(value):
        raise _not_found("题目", str(value))
    return value


def _paper_identifier(value: Any) -> str:
    """校验试卷 ID 格式。"""
    if not isinstance(value, str) or not PAPER_ID_PATTERN.match(value):
        raise _not_found("试卷", str(value))
    return value


def _find_paper(state: Dict[str, Any], paper_id: str) -> Optional[Dict[str, Any]]:
    for entry in state["papers"]:
        if entry.get("id") == paper_id:
            return entry
    return None


def _page_int(value: Any, field: str, minimum: int, maximum: int) -> int:
    """解析分页参数并限制范围。"""
    if isinstance(value, bool):
        raise _invalid(f"{field} 必须是整数")
    if isinstance(value, str) and value.strip().isdigit():
        value = int(value.strip())
    if not isinstance(value, int) or not minimum <= value <= maximum:
        raise _invalid(f"{field} 必须是 {minimum}-{maximum} 的整数")
    return value


def _search_tokens(query: str) -> List[str]:
    """把检索词拆成小写 token；中文连续片段整体保留。"""
    tokens = re.findall(r"[0-9a-z\u4e00-\u9fff]+", query.casefold())
    return tokens[:MAX_SEARCH_TOKENS]


def _score_question(question: Dict[str, Any], tokens: List[str],
                    full_query: str) -> Optional[int]:
    """计算题目匹配得分；任一 token 未命中时返回 ``None``。"""
    fields = {
        "title": str(question.get("title", "")).casefold(),
        "stem": str(question.get("stem", "")).casefold(),
        "answer": str(question.get("answer", "")).casefold(),
        "analysis": str(question.get("analysis", "")).casefold(),
        "tags": " ".join(str(item) for item in question.get("tags", [])).casefold(),
        "source": str(question.get("source", "")).casefold(),
    }
    weights = {"title": 6, "tags": 5, "stem": 4, "source": 3, "answer": 2, "analysis": 2}
    score = 0
    for token in tokens:
        hit = 0
        for name, weight in weights.items():
            if token in fields[name]:
                hit += weight
        if not hit:
            return None
        score += hit
    if full_query:
        if full_query in fields["title"]:
            score += 8
        elif full_query in fields["stem"]:
            score += 6
        elif full_query in fields["tags"]:
            score += 5
        else:
            score += 1
    return score


__all__ = [
    "PLUGIN_VERSION",
    "QWError",
    "QuestionWorkbench",
    "now_utc_iso",
]
