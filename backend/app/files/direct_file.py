"""按路径访问资源库文件：预览授权、下载与显式登记。

OSS 目录直列返回的条目没有文件台账 ID，所以预览、下载和需要 ID 的显式操作
必须能直接按路径定位同一个对象。本模块的边界：

- 预览与下载只读当前账号前缀下的对象键，不创建、更新文件或目录台账；
- 只有显式登记（编辑、改名、选择器需要 ID）才写入 ``WorkspaceFile`` 身份；
- 路径一律经过 ``workspace.valid_path``，不能借路径越出账号前缀；
- 预览复用 ``preview_access.grant`` 的 ETag 与条件修订，下载复用
  ``downloads.download_response``，仍按实际发送字节计量；
- 符号链接一律拒绝，错误信息不包含对象键、签名或存储凭据。

路由前缀为 ``/resources/by-path/file``，挂载点在 ``app.main``。
"""
import hashlib
import mimetypes
from pathlib import PurePosixPath

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field

from app.files import downloads, links, preview_access, shared
from app.identity.auth import Access, get_access
from app.infra.db import get_db
from app.infra.storage_backend import current_storage

router = APIRouter(prefix="/resources/by-path/file", tags=["resource-path-files"])


class PathPayload(BaseModel):
    """按路径操作的最小请求体；拒绝对象键、存储地址等额外字段。"""

    model_config = ConfigDict(extra="forbid")
    path: str = Field(min_length=1, max_length=512)


class PreviewPayload(BaseModel):
    """按路径预览授权请求；``revision`` 只在续签时回传服务端签发的值。"""

    model_config = ConfigDict(extra="forbid")
    path: str = Field(min_length=1, max_length=512)
    revision: str | None = Field(default=None, max_length=64)


class _KnownMetadata:
    """让 ``preview_access.grant`` 复用已取回的元数据。

    预览授权需要先确认对象存在且不是符号链接，``grant`` 内部还要再取一次
    元数据来算 ETag 与修订号。缩略图会为每个可见条目请求一次授权，重复
    HEAD 会把对象存储的请求量翻倍，因此这里把同一对象的元数据透传给
    ``grant``，其余属性仍原样转发给真实适配器。

    Args:
        storage: 真实的存储适配器。
        key: 已取回元数据的对象键。
        metadata: 该对象键的 HEAD 结果。

    Examples:
        >>> store = _KnownMetadata(adapter, "accounts/u/x.png", {"ETag": "e"})
        >>> store.head("accounts/u/x.png")["ETag"]
        'e'
    """

    def __init__(self, storage, key, metadata):
        self._storage, self._key, self._metadata = storage, key, metadata

    def head(self, key):
        return self._metadata if key == self._key else self._storage.head(key)

    def __getattr__(self, name):
        # 私有属性缺失时按正常属性错误处理，避免初始化前的访问无限递归。
        if name.startswith("_"):
            raise AttributeError(name)
        return getattr(self._storage, name)


def _relative_path(value):
    """校验并规范化客户端提交的路径。

    Args:
        value: 资源库相对路径，或 ``/home/user/workspace/`` 下的绝对路径。

    Returns:
        可直接拼到账号前缀后的相对路径。

    Raises:
        HTTPException: 路径为空、含上跳或非法字符时返回 422。
    """
    return links.workspace_path(value)


def _storage(db):
    """取当前存储适配器；OSS 之外的既有存储保持原有能力。"""
    storage = shared.backend(db)
    return storage if storage is not None else current_storage(db)


def _object_key(access, path):
    """当前账号前缀下的对象键；路径无法落到别人的前缀里。"""
    return shared.object_key(access.user_id, path)


def _metadata(storage, key):
    """取对象元数据并拒绝符号链接。

    Args:
        storage: 存储适配器。
        key: 当前账号前缀下的对象键。

    Returns:
        对象的 HEAD 元数据字典。

    Raises:
        HTTPException: 对象不存在返回 404；是符号链接返回 422；存储请求失败
            返回 503。错误信息只说明用户可执行的动作，不含对象键或凭据。
    """
    try:
        metadata = storage.head(key)
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(503, "文件暂时无法核验，请稍后重试") from None
    if metadata is None:
        raise HTTPException(404, "文件不存在或已删除")
    # OSS 用 Type，COS 用 x-cos-object-type，两个键都可能是 Symlink。
    kind = str(metadata.get("Type") or metadata.get("x-cos-object-type") or "").lower()
    if kind == "symlink":
        raise HTTPException(422, "文件路径不能为符号链接")
    return metadata


def _size(metadata):
    """从不同存储适配器的元数据里取可靠字节数，取不到时不猜。"""
    try:
        size = int(metadata.get("Content-Length", metadata.get("ContentLength", metadata.get("Size"))))
    except (TypeError, ValueError, OverflowError):
        raise HTTPException(503, "文件暂时无法核验，请稍后重试") from None
    if size < 0:
        raise HTTPException(503, "文件暂时无法核验，请稍后重试")
    return size


def _content_type(path, metadata):
    """对象元数据优先，缺失时按扩展名推断，避免把文件当二进制下发。"""
    value = metadata.get("Content-Type") or metadata.get("ContentType")
    if value and value != "application/octet-stream":
        return value
    return mimetypes.guess_type(path)[0] or "application/octet-stream"


def _identity(access, path):
    """按路径的稳定修订标识，不暴露账号前缀或对象键。"""
    return hashlib.sha256(f"{access.user_id}\0{path}".encode()).hexdigest()


def _transfer_label(path):
    """下载计量标签只带路径摘要，不把用户路径写进计费记录。"""
    return "user_download:path:" + hashlib.sha256(path.encode()).hexdigest()[:32]


@router.post("/preview-access")
def preview_path(payload: PreviewPayload, response: Response,
                 db=Depends(get_db), access: Access = Depends(get_access)):
    """为当前账号前缀下的对象签发短期预览授权。

    响应结构与 ``POST /resources/{id}/preview-access`` 一致：渲染类型、大小、
    修订号、ETag、条件读取头和五分钟有效的短期链接。同一对象在对象存储里
    变化时修订号随之变化，回传旧 ``revision`` 会得到 409 而不是旧内容。

    Args:
        payload: 资源库相对路径与可选的上一份修订号。
        response: 用于附加 ``Cache-Control: private, no-store``。
        db: 请求内数据库会话，只用来读取站点存储配置。
        access: 当前登录身份。

    Returns:
        预览授权字典，含 ``url``、``headers``、``etag``、``revision`` 等字段。
    """
    path = _relative_path(payload.path)
    storage = _storage(db)
    key = _object_key(access, path)
    metadata = _metadata(storage, key)
    return preview_access.grant(_KnownMetadata(storage, key, metadata), key,
        identifier=_identity(access, path), filename=path,
        content_type=_content_type(path, metadata), expected=payload.revision,
        response=response)


@router.api_route("/download", methods=["GET", "HEAD"])
def download_path(request: Request, path: str = Query(min_length=1, max_length=512),
                  db=Depends(get_db), access: Access = Depends(get_access)):
    """按路径下载当前账号前缀下的对象，沿用真实发送字节计量。

    下载不签发签名 URL，正文由应用 API 转发，因此无法绕过计量；``HEAD``
    只返回大小与范围能力，不预留额度。

    Args:
        request: 原始请求，用于读取 ``Range`` 与区分 ``HEAD``。
        path: 资源库相对路径。
        db: 请求内数据库会话。
        access: 当前登录身份。

    Returns:
        ``downloads.download_response`` 生成的计量响应。

    Raises:
        HTTPException: 路径非法、对象不存在、是符号链接或元数据不可用时抛出。
    """
    relative = _relative_path(path)
    storage = _storage(db)
    key = _object_key(access, relative)
    metadata = _metadata(storage, key)
    return downloads.download_response(db, access, request, object_key=key,
        size=_size(metadata), filename=PurePosixPath(relative).name,
        content_type=_content_type(relative, metadata), resource=_transfer_label(relative))


@router.post("/link")
def link_path(payload: PathPayload, db=Depends(get_db), access: Access = Depends(get_access)):
    """按路径显式登记文件身份，返回完整 ``ResourceFile``。

    这是唯一会写文件台账的按路径场景：直列条目本身没有 ID，编辑、改名和
    选择器需要稳定 ID 时才登记。登记只创建或刷新当前文件元数据，不复制
    正文，也不创建目录台账。

    Args:
        payload: 资源库相对路径。
        db: 请求内数据库会话。
        access: 当前登录身份。

    Returns:
        含 ``id``、``path``、``content_type``、``size_bytes``、``source``、
        ``updated_at``、``revision``、``availability`` 等字段的文件描述。
    """
    return links.get_file_link(db, access, {"path": payload.path})
