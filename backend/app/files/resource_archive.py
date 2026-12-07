"""按路径打包资源库文件与目录，下载前完整生成 ZIP 并按实际字节计量。

资源目录直列和按路径操作都不依赖文件台账，因此多选下载同样按账号前缀下
的对象键定位。本模块的边界：

- 只允许当前账号前缀内的相对路径，路径统一经 ``links.workspace_path``
  校验，拒绝上跳、绝对路径、控制字符和保留名称；
- 文件按 HEAD 元数据核验，目录按前缀递归列出；符号链接一律拒绝，
  隐藏标记与约定排除的目录不进入压缩包；
- 重叠选择按归档内路径去重，目录层级与空目录（``.rag-directory`` 标记）
  保留；
- 全部条目写入临时文件后才开始响应；条目数量、总字节数和单次请求路径数
  都有上限，构建失败直接报错，不返回半成品 ZIP；
- 临时文件优先留在内存，超过阈值自动落到磁盘并在响应结束或失败时关闭；
- 出口计量复用 ``downloads.download_response``：按响应 ZIP 的实际压缩字节
  预留额度，再由 ``MeteredResponse`` 核销实际发送字节。

路由前缀为 ``/resources/by-path/archive``，挂载点在 ``app.main``。
"""
import hashlib
import os
import zipfile
from dataclasses import dataclass
from pathlib import PurePosixPath
from tempfile import SpooledTemporaryFile

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field

from app.files import downloads, links, shared
from app.identity.auth import Access, get_access
from app.infra.db import get_db
from app.infra.storage_backend import current_storage

router = APIRouter(prefix="/resources/by-path/archive", tags=["resource-path-archive"])

MAX_ARCHIVE_PATHS = 500
MAX_ARCHIVE_ENTRIES = 2000
MAX_ARCHIVE_BYTES = 1024**3
# 目录递归列出的对象总数（含被排除项）也有上限，避免一次请求扫描整个大前缀。
MAX_ARCHIVE_SCAN = 10000
# 超过 8 MiB 的 ZIP 落到磁盘临时文件，避免并发打包占用过多内存。
_SPOOL_BYTES = 8 * 1024**2
_ZIP_TIME = (1980, 1, 1, 0, 0, 0)


class ArchivePayload(BaseModel):
    """按路径打包请求；只接受相对路径列表，拒绝额外字段。"""

    model_config = ConfigDict(extra="forbid")
    paths: list[str] = Field(min_length=1, max_length=MAX_ARCHIVE_PATHS)


@dataclass(frozen=True)
class _Entry:
    """归档内的一个条目。

    Attributes:
        name: 相对资源库根目录的归档路径，不含尾部斜杠。
        directory: 是否为目录条目。
        key: 文件在当前账号前缀下的对象键；目录条目为空字符串。
        size: 文件声明字节数；目录条目为 0。
    """

    name: str
    directory: bool
    key: str = ""
    size: int = 0


class _Collector:
    """收集并限制归档条目，重叠选择按归档路径去重。"""

    def __init__(self):
        self.entries: dict[str, _Entry] = {}
        self.total_bytes = 0
        self.scanned = 0

    def count_scanned(self):
        """累计一个被列出但未必进入归档的对象，并执行全请求扫描上限。"""
        self.scanned += 1
        if self.scanned > MAX_ARCHIVE_SCAN:
            raise HTTPException(413, "所选内容项目过多，请分批下载")

    def _check_limits(self):
        if len(self.entries) > MAX_ARCHIVE_ENTRIES:
            raise HTTPException(413, "所选内容项目过多，请分批下载")

    def add_directory(self, path):
        """加入目录及其所有上级目录，重复选择不产生重复条目。

        Args:
            path: 相对资源库根目录的目录路径。
        """
        if not path:
            return
        parent = str(PurePosixPath(path).parent)
        if parent != ".":
            self.add_directory(parent)
        if path in self.entries:
            return
        self.entries[path] = _Entry(path, True)
        self._check_limits()

    def add_file(self, path, key, size):
        """加入文件条目并累计未压缩字节数。

        Args:
            path: 相对资源库根目录的文件路径。
            key: 文件对象键。
            size: 对象声明的字节数。

        Raises:
            HTTPException: 文件大小异常返回 503；超过总大小限制返回 413。
        """
        if path in self.entries:
            return
        if size < 0:
            raise HTTPException(503, "文件暂时无法核验，请稍后重试")
        parent = str(PurePosixPath(path).parent)
        if parent != ".":
            self.add_directory(parent)
        if self.total_bytes + size > MAX_ARCHIVE_BYTES:
            raise HTTPException(413, "所选文件总大小超出打包上限，请分批下载")
        self.entries[path] = _Entry(path, False, key, size)
        self.total_bytes += size
        self._check_limits()


def _storage(db):
    """取当前存储适配器；OSS 目录与其它既有存储都按对象键读取。"""
    storage = shared.backend(db)
    return storage if storage is not None else current_storage(db)


def _relative_paths(values):
    """校验、规范化并去重客户端提交的路径。

    Args:
        values: 请求中的路径字符串列表。

    Returns:
        按首次出现顺序排列的规范化相对路径；不允许选择根目录或排除目录。

    Raises:
        HTTPException: 路径非法返回 422；指向不可见目录返回 404。
    """
    result, seen = [], set()
    for value in values:
        relative = links.workspace_path(value)
        if any(part in shared.EXCLUDED for part in relative.split("/")):
            raise HTTPException(404, "文件不存在或已删除")
        if relative not in seen:
            seen.add(relative)
            result.append(relative)
    return result


def _symlink(metadata):
    """判断元数据是否表示符号链接，兼容 OSS 与 COS 的字段名。"""
    kind = str(metadata.get("Type") or metadata.get("x-cos-object-type") or "").lower()
    return kind == "symlink"


def _validated_relative(value):
    """校验存储返回的相对路径，拒绝任何需要规范化或非法的存储键。

    Args:
        value: 去掉目录标记或尾部斜杠后、准备写入 ZIP 的相对路径。

    Returns:
        校验通过的原始相对路径。

    Raises:
        HTTPException: 路径为空、含上跳或非法字符，或规范化后会改变时返回
            502；存储键不能直接当作安全路径使用。
    """
    try:
        normalized = links.workspace_path(value)
    except HTTPException:
        raise HTTPException(502, "资源目录返回了无效文件") from None
    if normalized != value:
        raise HTTPException(502, "资源目录返回了无效文件")
    return value


def _metadata_size(metadata):
    """从不同存储适配器的元数据里取可靠字节数，取不到时不猜。

    Raises:
        HTTPException: 大小缺失、非整数或为负数时返回 503。
    """
    try:
        size = int(metadata.get("Content-Length", metadata.get("ContentLength", metadata.get("Size"))))
    except (TypeError, ValueError, OverflowError):
        raise HTTPException(503, "文件暂时无法核验，请稍后重试") from None
    if size < 0:
        raise HTTPException(503, "文件暂时无法核验，请稍后重试")
    return size


def _head(storage, key):
    """核验当前账号前缀下的对象是否存在并返回元数据。

    Raises:
        HTTPException: 存储不可用返回 503；符号链接返回 422。
    """
    try:
        metadata = storage.head(key)
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(503, "文件暂时无法核验，请稍后重试") from None
    if metadata is not None and _symlink(metadata):
        raise HTTPException(422, "文件路径不能为符号链接")
    return metadata


def _objects(storage, prefix):
    """把存储的递归列举结果转成稳定的生成器，统一映射上游异常。

    Raises:
        HTTPException: 对象存储请求失败时返回 503。
    """
    try:
        yield from storage.iter_objects(prefix)
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(503, "资源目录暂时无法读取，请稍后重试") from None


def _listed_size(item):
    """取列目录结果中的可靠字节数，缺失或非法时不猜。

    Raises:
        HTTPException: 大小缺失、非整数或为负数时返回 503。
    """
    try:
        size = int(item.get("Size", item.get("size")))
    except (TypeError, ValueError, OverflowError):
        raise HTTPException(503, "文件暂时无法核验，请稍后重试") from None
    if size < 0:
        raise HTTPException(503, "文件暂时无法核验，请稍后重试")
    return size


def _add_listed_item(collector, root, relative, item):
    """把一个递归列举结果加入归档；排除项、目录标记与符号链接在此分流。

    Args:
        collector: 归档条目收集器。
        root: 当前账号资源前缀。
        relative: 被选中的目录相对路径。
        item: 存储列出的对象元数据。

    Raises:
        HTTPException: 返回前缀外的对象键、符号链接或元数据异常时抛出。
    """
    collector.count_scanned()
    key = item.get("Key") or ""
    if not isinstance(key, str) or not key.startswith(root):
        raise HTTPException(502, "资源目录返回了无效文件")
    child = key[len(root):]
    if not child.startswith(relative + "/"):
        # 前缀列出只会返回本目录下的对象；返回其它位置说明适配器异常。
        raise HTTPException(502, "资源目录返回了无效文件")
    parts = child.split("/")
    if any(part in shared.EXCLUDED for part in parts):
        return
    if _symlink(item):
        raise HTTPException(422, "文件路径不能为符号链接")
    name = parts[-1]
    if not name:
        # 只去掉一个目录占位斜杠；连续斜杠属于异常对象键，交给路径校验拒绝。
        collector.add_directory(_validated_relative(child[:-1]))
        return
    if name == shared.DIRECTORY_MARKER:
        collector.add_directory(_validated_relative(child[:-(len(shared.DIRECTORY_MARKER) + 1)]))
        return
    collector.add_file(_validated_relative(child), key, _listed_size(item))


def _collect(storage, account_id, paths):
    """解析选择范围，收集归档条目。

    Args:
        storage: 存储适配器。
        account_id: 当前账号 ID，决定唯一的对象前缀。
        paths: 已规范化的相对路径列表。

    Returns:
        收集器，包含归档条目与未压缩总字节数。

    Raises:
        HTTPException: 路径不存在返回 404；符号链接返回 422；超过限制返回
            413；存储不可用返回 503。
    """
    root = shared.prefix(account_id)
    collector = _Collector()
    covered = []
    # 先处理浅层选择：父目录已递归扫描后，子目录无需重复列出，但必须确认
    # 它确实出现在父目录的可见结果中，避免把不存在或被排除的路径静默当空。
    for relative in sorted(paths, key=lambda value: (value.count("/"), value)):
        key = shared.object_key(account_id, relative)
        metadata = _head(storage, key)
        if metadata is not None:
            collector.add_file(relative, key, _metadata_size(metadata))
            continue
        if any(relative == parent or relative.startswith(parent + "/") for parent in covered):
            entry = collector.entries.get(relative)
            if entry is None or not entry.directory:
                raise HTTPException(404, "文件不存在或已删除")
            continue
        found = False
        for item in _objects(storage, key + "/"):
            found = True
            _add_listed_item(collector, root, relative, item)
        if not found:
            raise HTTPException(404, "文件不存在或已删除")
        # 即使目录内只有被排除项，也保留用户选中的这一层空目录。
        collector.add_directory(relative)
        covered.append(relative)
    return collector


def _archive_name(paths, collector):
    """生成下载文件名：单个选择沿用其名称，多选使用固定名称。"""
    if len(paths) != 1:
        return "资源库.zip"
    base = PurePosixPath(paths[0]).name
    entry = collector.entries.get(paths[0])
    if entry is not None and entry.directory:
        stem = base
    else:
        stem = PurePosixPath(base).stem or base
    return f"{stem[:200]}.zip"


def _download(storage, key):
    """读取对象正文，统一映射存储异常。

    Raises:
        HTTPException: 对象存储读取失败时返回 503。
    """
    try:
        return storage.download(key)
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(503, "文件读取失败，请稍后重试") from None


def _write_archive(storage, entries):
    """把全部条目写入可回卷的临时文件，成功后返回文件与 ZIP 字节数。

    Args:
        storage: 存储适配器。
        entries: 归档条目字典，键为归档路径。

    Returns:
        二元组：已回卷到开头的 ``SpooledTemporaryFile``，以及 ZIP 实际字节数。

    Raises:
        HTTPException: 对象读取失败或字节数与元数据不一致时返回 503。
    """
    spool = SpooledTemporaryFile(max_size=_SPOOL_BYTES)
    try:
        with zipfile.ZipFile(spool, "w", compression=zipfile.ZIP_DEFLATED, allowZip64=True) as archive:
            # 按路径分段排序，父目录条目稳定排在子项之前。
            for name in sorted(entries, key=lambda value: value.split("/")):
                entry = entries[name]
                if entry.directory:
                    info = zipfile.ZipInfo(name + "/", date_time=_ZIP_TIME)
                    info.external_attr = (0o40755 << 16) | 0x10
                    archive.writestr(info, b"")
                    continue
                info = zipfile.ZipInfo(name, date_time=_ZIP_TIME)
                info.external_attr = 0o100644 << 16
                info.compress_type = zipfile.ZIP_DEFLATED
                with archive.open(info, "w") as target:
                    source = _download(storage, entry.key)
                    try:
                        remaining = entry.size
                        while remaining:
                            block = source.read(min(1024 * 1024, remaining))
                            if not block:
                                raise HTTPException(503, "文件读取失败，请稍后重试")
                            target.write(block)
                            remaining -= len(block)
                        if source.read(1):
                            raise HTTPException(503, "文件读取失败，请稍后重试")
                    finally:
                        source.close()
        spool.seek(0, os.SEEK_END)
        size = spool.tell()
        spool.seek(0)
        return spool, size
    except BaseException:
        spool.close()
        raise


def _transfer_label(paths):
    """出口计量标签只带选择摘要，不把用户路径写进计费记录。"""
    digest = hashlib.sha256("\0".join(sorted(paths)).encode()).hexdigest()[:32]
    return "user_download:archive:" + digest


@router.post("")
def download_archive(payload: ArchivePayload, request: Request,
                     db=Depends(get_db), access: Access = Depends(get_access)):
    """把多选文件与整个目录打包成 ZIP 下载。

    归档在响应开始前完整生成；条目数量、总大小与符号链接在生成前检查，
    构建失败不会返回半成品内容。出口计量沿用单文件下载的预留与核销逻辑，
    但以实际 ZIP 压缩字节数为准。

    Args:
        payload: 资源库相对路径列表，可同时包含文件和目录。
        request: 原始请求，用于读取 ``Range`` 并生成下载响应。
        db: 请求内数据库会话，仅用于读取存储配置与登记下载额度。
        access: 当前登录身份，决定账号私有的对象前缀。

    Returns:
        ``downloads.download_response`` 生成的计量响应，媒体类型为
        ``application/zip``。

    Raises:
        HTTPException: 路径非法、目标不存在、包含符号链接、超过限制、
            下载额度不足或存储不可用时抛出。
    """
    paths = _relative_paths(payload.paths)
    storage = _storage(db)
    try:
        collector = _collect(storage, access.user_id, paths)
        spool, size = _write_archive(storage, collector.entries)
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(503, "打包下载失败，请稍后重试") from None
    try:
        return downloads.download_response(db, access, request, object_key="resource-archive",
            size=size, filename=_archive_name(paths, collector), content_type="application/zip",
            resource=_transfer_label(paths), source_factory=lambda _key: spool)
    except BaseException:
        spool.close()
        raise
