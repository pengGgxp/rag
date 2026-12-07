"""OSS 目录单层直列：按前缀和分隔符读一页对象，不读写文件与目录台账。

普通目录浏览只关心当前层有哪些文件与子目录，因此这里直接使用
ListObjectsV2 的 prefix + delimiter="/" 语义：一次请求返回当前层对象与
折叠后的子目录前缀，不递归、不逐个 HEAD，也不依赖数据库中的文件行。
"""
import base64
import hashlib
import hmac
import json
import mimetypes

from fastapi import HTTPException

from app.files import shared
from app.files.browse_timing import timing_count, timing_stage
from app.infra.config import get_settings

_CURSOR_VERSION = 1


def requested(*, view, q, source, sort, direction, db):
    """判断本次请求能否走 OSS 单层直列。

    Args:
        view: 客户端显式选择的数据来源；只有 ``oss`` 才启用直列。
        q: 搜索关键词；非空时保留原有台账搜索语义。
        source: 文件来源过滤；非空时保留原有语义。
        sort: 排序字段；``type`` 允许客户端收齐直列页后排序，直列本身仍按键序翻页。
        direction: 排序方向。
        db: 请求内数据库会话，仅用于读取站点存储配置。

    Returns:
        可用时返回 OSS 存储适配器，否则返回 ``None`` 表示回退到原有接口。
        未配置签名密钥时同样回退，绝不签发无法校验的游标。
    """
    if view != "oss" or q.strip() or source or sort not in ("name", "type") or direction != "asc":
        return None
    if _secret() is None:
        return None
    store = shared.backend(db)
    # shared.backend 只在启用 OSS 时返回适配器；list_page 再确认单层列能力。
    if store is None or not callable(getattr(store, "list_page", None)):
        return None
    return store


def _secret():
    """取站点已有的签名密钥；未配置时返回 ``None`` 让直列整体不可用。"""
    settings = get_settings()
    key = settings.auth_secret_key or settings.site_config_encryption_key
    return key.get_secret_value().encode() if key else None


def _signature(secret, prefix, path, token):
    """对账号前缀、目录和续传标记整体签名，防止客户端改写分页位置。"""
    message = json.dumps([_CURSOR_VERSION, prefix, path, token], ensure_ascii=True).encode()
    return hmac.new(secret, message, hashlib.sha256).hexdigest()


def encode_cursor(prefix, path, token):
    """把账号前缀、目录和存储续传标记编码成带签名的游标。

    Args:
        prefix: 当前账号可信资源前缀，由登录身份推导。
        path: 当前目录路径。
        token: 存储返回的续传标记。

    Returns:
        urlsafe base64 的不透明游标；游标内容本身不可作为授权凭据使用，
        因为读取时会用同一密钥重新签名比对。

    Raises:
        HTTPException: 未配置签名密钥时返回 503。
    """
    secret = _secret()
    if secret is None:
        raise HTTPException(503, "资源目录暂不可用，请稍后重试")
    payload = [_CURSOR_VERSION, prefix, path, token,
               _signature(secret, prefix, path, token)]
    return base64.urlsafe_b64encode(json.dumps(payload, ensure_ascii=True).encode()).decode()


def decode_cursor(prefix, path, value):
    """校验游标归属并取出续传标记。

    Args:
        prefix: 当前账号可信资源前缀，由登录身份推导。
        path: 当前目录路径，必须与游标签发时一致。
        value: 客户端回传的游标字符串。

    Returns:
        上一页的存储续传标记；``value`` 为空时返回 ``None``。

    Raises:
        HTTPException: 签名不匹配、游标不属于当前账号或目录、或内容损坏时
            返回 422，让客户端重新加载第一页，而不是继续错误的偏移。
    """
    if not value:
        return None
    secret = _secret()
    if secret is None:
        raise HTTPException(503, "资源目录暂不可用，请稍后重试")
    try:
        if len(value) > 2000:
            raise ValueError()
        payload = json.loads(base64.urlsafe_b64decode(value))
        if not isinstance(payload, list) or len(payload) != 5:
            raise ValueError()
        version, saved_prefix, saved_path, token, signature = payload
        if version != _CURSOR_VERSION or saved_prefix != prefix or saved_path != path:
            raise ValueError()
        if not isinstance(token, str) or not token:
            raise ValueError()
        # compare_digest 保持常量时间比较，避免通过响应耗时区分签名差异。
        if not hmac.compare_digest(_signature(secret, saved_prefix, saved_path, token), signature):
            raise ValueError()
        return token
    except (ValueError, TypeError, UnicodeError):
        raise HTTPException(422, "分页位置无效，请重新加载") from None


def _visible(name):
    """目录项是否可以在资源目录中显示；排除隐藏标记与约定忽略的目录。"""
    return bool(name) and name != shared.DIRECTORY_MARKER and name not in shared.EXCLUDED


def _join(current, name):
    return f"{current}/{name}" if current else name


def _items(prefix, current, page):
    """把一页原始列出结果整理成当前层条目，不读取对象正文。"""
    from app.files.operations import revision

    directories, files = {}, {}
    for value in page.get("directories") or []:
        relative = value[len(prefix):] if value.startswith(prefix) else ""
        name = relative.rstrip("/")
        # delimiter="/" 保证当前层名称不含斜杠；异常返回不当目录展示。
        if not name or "/" in name or not _visible(name):
            continue
        directories[name] = {"kind": "directory", "name": name, "path": _join(current, name)}
    for value in page.get("objects") or []:
        key = value.get("Key") or ""
        relative = key[len(prefix):] if key.startswith(prefix) else ""
        if not relative or "/" in relative or not _visible(relative):
            continue
        if str(value.get("Type", "")).lower() == "symlink":
            continue
        etag, raw_size = value.get("ETag"), value.get("Size")
        # 缺可靠 ETag 或大小时不伪造修订号，交给后续按路径的操作重新读取元数据。
        reliable = bool(etag) and raw_size is not None
        size = int(raw_size or 0)
        files[relative] = {
            "kind": "file",
            "name": relative,
            "path": _join(current, relative),
            "content_type": mimetypes.guess_type(relative)[0] or "application/octet-stream",
            # 零字节普通文件同样是可见条目，这里不做大小过滤。
            "size_bytes": size,
            "updated_at": value.get("LastModified") or "",
            "source": "",
            # 目录直列的文件没有台账行，修订号只能由对象元数据推导。
            "revision": revision({"ETag": etag, "Content-Length": size}) if reliable else None,
        }
    return [*directories.values(), *files.values()]


def listing(store, access, path, *, limit=100, cursor="", breadcrumbs=None):
    """列出一个目录的一页条目。

    Args:
        store: 已确认支持 ``list_page`` 的 OSS 存储适配器。
        access: 当前访问上下文，用于账号前缀与游标归属。
        path: 已规范化的目录路径，根目录为空字符串。
        limit: 单页最多请求的对象数，最终由存储端上限约束。
        cursor: 上一页返回的 ``next_cursor``。
        breadcrumbs: 面包屑构造函数，避免与路由模块循环导入。

    Returns:
        含 ``mode``、``items``、``has_more``、``next_cursor``、``breadcrumbs``、
        ``path`` 与 ``parent_path`` 的响应体；文件条目没有台账 ID。

    Raises:
        HTTPException: 游标无效或对象存储请求失败。
    """
    prefix = shared.prefix(access.user_id)
    token = decode_cursor(prefix, path, cursor)
    scan_prefix = prefix + (f"{path}/" if path else "")
    with timing_stage("oss_list"):
        page = store.list_page(scan_prefix, delimiter="/", token=token,
            max_keys=max(1, min(int(limit), 1000)))
    objects = page.get("objects") or []
    directories = page.get("directories") or []
    # 通过应用创建的目录一定有自身标记对象，因此首页完全为空即表示目录不存在：
    # 这样既保留原接口的 404 语义，又不需要递归扫描或逐个 HEAD。
    if path and not cursor and not objects and not directories:
        raise HTTPException(404, "文件夹不存在或已移动，请返回上级后重新选择")
    items = _items(scan_prefix, path, page)
    timing_count("oss_page_files", sum(1 for item in items if item["kind"] == "file"))
    timing_count("oss_page_directories", sum(1 for item in items if item["kind"] == "directory"))
    # OSS 按对象键字节序返回并折叠子目录；当前页再按界面约定的名称升序排列。
    items.sort(key=lambda item: (item["name"].casefold(), item["path"]))
    next_token = page.get("next_token")
    has_more = bool(page.get("truncated"))
    return {
        "mode": "oss",
        "path": path,
        "parent_path": path.rsplit("/", 1)[0] if "/" in path else None,
        "breadcrumbs": breadcrumbs(path) if breadcrumbs else [],
        "items": items,
        "has_more": has_more,
        "next_cursor": encode_cursor(prefix, path, next_token) if has_more and next_token else None,
    }
