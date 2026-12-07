"""Skill 即工作区普通文件：导入、列表、按路径/ID 读取与编辑共用一条资源链路。"""
from uuid import UUID

from fastapi import APIRouter, Depends, File, HTTPException, Query, Request, UploadFile
from starlette.concurrency import run_in_threadpool
from pydantic import BaseModel, Field
from sqlalchemy import select

from app.skills import files as skill_files
from app.identity.auth import get_access
from app.operations.audit_log import record_audit
from app.infra.db import get_db
from app.models import WorkspaceFile
from app.files.workspace import owned as resource_owned, read_file

router = APIRouter(prefix="/agent/skills", tags=["workspace-skills"])

SKILLS_ROOT = ".skills"
MANIFEST = "skill.md"


class SkillContentUpdate(BaseModel):
    content: str
    version: int = Field(default=1, ge=1, strict=True)
    revision: str | None = None
    request_id: str | None = Field(default=None, min_length=1, max_length=100)


def _seed_presets(db, access):
    """首次访问列表时补齐预置 Skill，初始化状态由预置模块自己维护。

    Args:
        db: 请求内数据库会话。
        access: 当前登录身份。
    """
    from app.skills.presets import try_ensure_presets
    try_ensure_presets(db, access)


def workspace_catalog(db, access):
    """列出工作区真实存在的 Skill 清单，不在列表路径做文件台账对账。

    Args:
        db: 请求内数据库会话。
        access: 当前登录身份。

    Returns:
        以 ``path/manifest_path/directory/name/description/manifest_error`` 为
        核心字段的清单对象数组。
    """
    from app.skills.discovery import list_workspace_skills
    return list_workspace_skills(db, access)


def skill_manifest_path(value):
    """校验客户端提交的 Skill 清单路径。

    Args:
        value: 工作区相对路径，或 ``/home/user/workspace/`` 下的绝对路径。

    Returns:
        归一化后的 ``.skills/.../SKILL.md`` 相对路径。

    Raises:
        HTTPException: 路径畸形返回 422；不在 ``.skills/`` 或结尾不是
            ``SKILL.md`` 时返回 404。
    """
    from app.files.links import workspace_path
    path = workspace_path(value)
    parts = path.split("/")
    if parts[0] != SKILLS_ROOT or parts[-1].casefold() != MANIFEST:
        raise HTTPException(404, "Skill 不存在或路径不是 SKILL.md")
    return path


def _storage(db):
    from app.files.operations import storage
    return storage(db)


def _manifest_bytes(store, key):
    """读取清单正文，读取量按 Skill 文件上限截断。"""
    try:
        with store.download(key) as handle:
            raw = handle.read(skill_files.MAX_FILE_BYTES + 1)
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(503, "Skill 文件暂时无法读取，请稍后重试") from None
    if len(raw) > skill_files.MAX_FILE_BYTES:
        raise HTTPException(413, f"Skill 文件不能超过 {skill_files.MAX_SIZE_MIB} MiB")
    return raw


def _head_metadata(store, key):
    """HEAD 清单对象；对象缺失返回 None，其它存储故障统一 503。"""
    try:
        return store.head(key)
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(503, "Skill 文件暂时无法核验，请稍后重试") from None


def _manifest_metadata(store, key, *, metadata=None):
    """核验清单对象存在、不是符号链接且不超过 Skill 文件上限。

    Args:
        store: 存储适配器。
        key: 当前版本对象键。
        metadata: 可复用的 HEAD 结果；省略时现取一次。

    Returns:
        ``(metadata, size)``：HEAD 元数据与可靠字节数。
    """
    metadata = _head_metadata(store, key) if metadata is None else metadata
    if metadata is None:
        raise HTTPException(404, "Skill 文件已删除")
    kind = str(metadata.get("Type") or metadata.get("x-cos-object-type") or "").lower()
    if kind == "symlink":
        raise HTTPException(422, "Skill 路径不能是符号链接")
    try:
        size = int(metadata.get("Content-Length", metadata.get("ContentLength", metadata.get("Size"))))
    except (TypeError, ValueError, OverflowError):
        raise HTTPException(503, "Skill 文件暂时无法核验，请稍后重试") from None
    if size < 0:
        raise HTTPException(503, "Skill 文件暂时无法核验，请稍后重试")
    if size > skill_files.MAX_FILE_BYTES:
        raise HTTPException(413, f"Skill 文件不能超过 {skill_files.MAX_SIZE_MIB} MiB")
    return metadata, size


def _manifest_content(store, key, size, etag):
    """读取与 HEAD 版本一致的清单正文。

    存储适配器支持条件 Range 时携带 ``If-Match``，对象在 HEAD 与读取之间被
    覆盖会返回 409 而不是拼出跨版本内容；不支持条件读取的适配器退回普通
    读取，并用字节数核对 HEAD 结果。

    Args:
        store: 存储适配器。
        key: 当前版本对象键（可能是历史键）。
        size: HEAD 得到的字节数。
        etag: HEAD 得到的 ETag；为空时不发条件。

    Returns:
        清单正文原始字节。

    Raises:
        HTTPException: 对象已删除 404、版本已变化 409、读取失败 503。
    """
    if size == 0:
        return b""
    reader = getattr(store, "get_range", None)
    if reader is not None and etag:
        try:
            raw = reader(key, 0, size - 1, etag=etag)
        except HTTPException:
            raise
        except Exception as error:
            from app.infra import oss_storage
            if isinstance(error, oss_storage.RangeMissing):
                raise HTTPException(404, "Skill 文件已删除") from None
            if isinstance(error, oss_storage.RangeChanged):
                raise HTTPException(409, "Skill 文件已变化，请刷新后重试") from None
            raise HTTPException(503, "Skill 文件暂时无法读取，请稍后重试") from None
    else:
        raw = _manifest_bytes(store, key)
    if len(raw) != size:
        raise HTTPException(409, "Skill 文件已变化，请刷新后重试")
    return raw


def manifest_value(db, value, *, resolved=None):
    """把工作区文件描述与 SKILL.md 正文合并为 Skill 详情。

    Args:
        db: 请求内数据库会话。
        value: 含 ``id`` 的文件描述（``read_file``/``get_file_link`` 的结果）。
        resolved: 可选的 ``resolve_manifest`` 结果，避免重复 HEAD 当前对象。

    Returns:
        含文件元数据、清单字段与 ``markdown`` 正文的详情对象；非 UTF-8
        正文返回 ``manifest_error`` 而不是失败。

    Raises:
        HTTPException: 文件已删除 404、正文超限 413、存储不可用 503。
    """
    from app.files.workspace import _current_file_version
    from app.models import WorkspaceFile
    from app.skills.discovery import parse
    row = db.get(WorkspaceFile, UUID(value["id"]))
    if row is None or row.deleted_at:
        raise HTTPException(404, "Skill 文件已删除")
    store = _storage(db)
    if store is None:
        raise HTTPException(503, "工作区存储暂不可用，请稍后重试")
    if resolved is None:
        key = _current_file_version(db, row).storage_key
        metadata = _head_metadata(store, key)
        if metadata is None:
            # 纯读路径不因对象消失写台账；删除可见性由文件层对账维护。
            raise HTTPException(404, "Skill 文件已删除")
        metadata, size = _manifest_metadata(store, key, metadata=metadata)
    else:
        key, metadata, size = resolved
    raw = _manifest_content(store, key, size, metadata.get("ETag"))
    try:
        content = raw.decode("utf-8")
    except UnicodeDecodeError:
        value.update(name=None, description="", manifest_path=row.path,
            directory=row.path.rsplit("/", 1)[0] if "/" in row.path else "",
            manifest_error="清单需要 UTF-8 文本，请在工作区替换文件后重试")
        return value
    value.update(**parse(content, row.path), markdown=content)
    return value


def resolve_manifest(db, access, path):
    """按工作区清单路径定向核验当前对象，必要时登记外部新增文件。

    只在详情需要时处理单个路径：持账号工作区锁，以对象存储真实对象为准
    （canonical 键优先，不存在时才回退当前版本的历史键），只做一次 HEAD；
    符号链接与大小边界统一拒绝。外部新建对象在此登记稳定 ID，并发首开会在
    同一把工作区锁上串行到同一行，不做全量对账。

    Args:
        db: 请求内数据库会话。
        access: 当前登录身份。
        path: 已校验的 ``.skills/.../SKILL.md`` 相对路径。

    Returns:
        ``(value, key, metadata, size)``：文件描述、对象键、HEAD 元数据和
        可靠字节数，供后续条件读取正文。

    Raises:
        HTTPException: 文件不存在 404、符号链接 422、超过 Skill 文件上限
            413、存储不可用 503。
    """
    from app.files import shared as shared_resources
    from app.files.operations import storage, workspace_lock
    from app.files.workspace import _current_file_version, read_file
    access = access.revalidate(db)
    with workspace_lock(db, access.user_id):
        row = db.scalar(select(WorkspaceFile).where(
            WorkspaceFile.owner_user_id == access.user_id, WorkspaceFile.path == path))
        store = storage(db)
        if store is None:
            raise HTTPException(503, "工作区存储暂不可用，请稍后重试")
        canonical = shared_resources.object_key(access.user_id, path)
        key = canonical
        metadata = _head_metadata(store, canonical)
        if metadata is None and row is not None and not row.deleted_at:
            historical = _current_file_version(db, row).storage_key
            if historical != canonical:
                metadata = _head_metadata(store, historical)
                if metadata is not None:
                    key = historical
        if metadata is None:
            if row is not None and not row.deleted_at:
                # 对象已消失：沿用既有语义标记删除，而不是静默返回旧详情。
                shared_resources.refresh_current_metadata(db, access, row)
            raise HTTPException(404, "Skill 文件已删除")
        metadata, size = _manifest_metadata(store, key, metadata=metadata)
        if row is None or row.deleted_at:
            shared_resources.index_file(db, access, path, size=size)
            row = db.scalar(select(WorkspaceFile).where(
                WorkspaceFile.owner_user_id == access.user_id, WorkspaceFile.path == path,
                WorkspaceFile.deleted_at.is_(None)))
            row.live_etag = metadata.get("ETag")
        else:
            version = _current_file_version(db, row)
            if version.storage_key != key:
                # canonical 对象是当前真实对象：把当前版本指回挂载键，保证详情
                # 返回的 UUID 在编辑、附件和下载链路读到同一份内容；保留旧物理
                # 键（object_key）作为迁移元数据，不被 setter 覆盖。
                version.mounted_object_key = key
            row = shared_resources.refresh_current_metadata(db, access, row,
                metadata={**metadata, "Content-Length": size})
        db.commit()
        return read_file(row), key, metadata, size


# These helpers also serve personal MCP connections; their ownership is unchanged.
def owned(db, model, identifier, access, lock=False):
    query = select(model).where(model.id == identifier, model.owner_id == access.user_id,
        model.account_id == access.user_id).execution_options(populate_existing=True)
    row = db.scalar(query.with_for_update() if lock else query)
    if row is None:
        raise HTTPException(404, "扩展不存在或无权访问")
    return row


def audit(db, access, request, action, row):
    record_audit(db, owner_user_id=access.user_id, actor_user_id=access.user_id,
        action=action, resource_type="mcp_server", resource_id=row.id,
        metadata={"version": row.version}, request=request)


def save_package(files, db, access):
    from app.skills.discovery import parse, directory_name
    from app.files.mutations import save_files, snapshot, unique_name
    from app.files.operations import workspace_lock
    import mimetypes
    skill_files.validate_files(files)
    metadata = parse(files["SKILL.md"].decode("utf-8"), "SKILL.md")
    directory = ".skills/" + directory_name(metadata.get("name") or "skill")
    with workspace_lock(db, access.user_id):
        current, dirs, _ = snapshot(db, access)
        if directory in current or directory in dirs:
            directory = unique_name(directory, set(current) | dirs)
        result = save_files(db, access, {f"{directory}/{path}": (content,
            mimetypes.guess_type(path)[0] or "application/octet-stream") for path, content in files.items()})
        return {"directory": directory, **result}


def save_packages(packages, db, access):
    """Import selected packages in one workspace preflight and one journaled write."""
    from app.skills.discovery import parse, directory_name
    from app.files.mutations import save_files, snapshot, unique_name
    from app.files.operations import workspace_lock
    import mimetypes

    with workspace_lock(db, access.user_id):
        state = snapshot(db, access)
        current, directories, _ = state
        occupied = set(current) | directories
        files_to_save, targets = {}, []
        for folder, files in packages:
            skill_files.validate_files(files)
            metadata = parse(files["SKILL.md"].decode("utf-8"), "SKILL.md")
            directory = ".skills/" + directory_name(metadata.get("name") or folder or "skill")
            if directory in occupied:
                directory = unique_name(directory, occupied)
            occupied.add(directory)
            paths = []
            for path, content in files.items():
                target = f"{directory}/{path}"
                paths.append(target)
                files_to_save[target] = (
                    content, mimetypes.guess_type(path)[0] or "application/octet-stream")
            targets.append((directory, paths))

        result = save_files(db, access, files_to_save, preflight_snapshot=state)
        saved = {item["path"]: item for item in result["items"]}
        return [{"directory": directory, "items": [saved[path] for path in paths]}
                for directory, paths in targets]


@router.get("")
def listing(db=Depends(get_db), access=Depends(get_access)):
    _seed_presets(db, access)
    return workspace_catalog(db, access)


@router.post("/import", status_code=201)
def importing(file: UploadFile = File(...), db=Depends(get_db), access=Depends(get_access)):
    name = (file.filename or "").lower()
    if not name.endswith((".md", ".zip")):
        raise HTTPException(422, "请选择 SKILL.md 或 ZIP 格式的 Skill 包")
    data = file.file.read(skill_files.MAX_UPLOAD_BYTES + 1)
    if len(data) > skill_files.MAX_UPLOAD_BYTES:
        raise HTTPException(413, f"Skill 包不能超过 {skill_files.MAX_SIZE_MIB} MiB")
    files = {"SKILL.md": data} if name.endswith(".md") else skill_files.unzip(data)[0]
    return save_package(files, db, access)


@router.post("/import-folder", status_code=201)
async def importing_folder(request: Request, db=Depends(get_db), access=Depends(get_access)):
    async with request.form(max_files=float("inf"), max_fields=float("inf")) as form:
        files, paths = form.getlist("files"), form.getlist("paths")
        if not files or not all(hasattr(file, "file") and hasattr(file, "filename") for file in files) or not all(isinstance(path, str) for path in paths):
            raise HTTPException(422, "请选择包含 SKILL.md 的单个文件夹")
        return await run_in_threadpool(save_folder, files, paths, db, access)


def save_folder(files, paths, db, access):
    if len(files) != len(paths):
        raise HTTPException(422, "请选择包含 SKILL.md 的单个文件夹")
    entries, total = [], 0
    for file, path in zip(files, paths):
        data = file.file.read(skill_files.MAX_FILE_BYTES + 1)
        total += len(data)
        if len(data) > skill_files.MAX_FILE_BYTES:
            raise HTTPException(413, f"单个 Skill 文件不能超过 {skill_files.MAX_SIZE_MIB} MiB")
        if total > skill_files.MAX_BUNDLE_BYTES:
            raise HTTPException(413, f"Skill 总大小不能超过 {skill_files.MAX_SIZE_MIB} MiB")
        entries.append((path, data))
    return save_package(skill_files.imported_files(entries)[0], db, access)


@router.get("/by-path")
def detail_by_path(path: str = Query(min_length=1, max_length=512),
                   db=Depends(get_db), access=Depends(get_access)):
    """按工作区清单路径打开 Skill，仅在详情需要时定向核验并登记外部对象。

    Args:
        path: ``.skills/.../SKILL.md`` 工作区相对路径，也接受云电脑绝对路径。
        db: 请求内数据库会话。
        access: 当前登录身份。

    Returns:
        与 ``GET /agent/skills/{identifier}`` 相同的详情对象，含可直接用于
        编辑、附件和下载的 ``id`` 字符串与真实 ``revision``。

    Raises:
        HTTPException: 路径畸形 422；清单不存在 404；符号链接 422；超过
            Skill 文件上限 413；存储不可用 503。
    """
    manifest = skill_manifest_path(path)
    value, key, metadata, size = resolve_manifest(db, access, manifest)
    return manifest_value(db, value, resolved=(key, metadata, size))


@router.get("/{identifier}")
def detail(identifier: UUID, db=Depends(get_db), access=Depends(get_access)):
    row = resource_owned(db, access, access.user_id, identifier)
    if not row.path.lower().endswith("/skill.md") and row.path.lower() != "skill.md":
        raise HTTPException(422, "请使用 Skill 入口打开 SKILL.md")
    value, key, metadata, size = resolve_manifest(db, access, row.path)
    return manifest_value(db, value, resolved=(key, metadata, size))


@router.put("/{identifier}")
def update(identifier: UUID, payload: SkillContentUpdate, request: Request,
           db=Depends(get_db), access=Depends(get_access)):
    row = resource_owned(db, access, access.user_id, identifier, write=True)
    if not row.path.lower().endswith("/skill.md") and row.path.lower() != "skill.md":
        raise HTTPException(422, "请使用 Skill 入口修改 SKILL.md")
    from app.files.mutations import save_files
    result = save_files(db, access, {row.path: (payload.content.encode("utf-8"), "text/markdown")},
        expected={row.path: payload.revision} if payload.revision else {}, request_id=payload.request_id)["items"][0]
    return {**result, "markdown": payload.content, "directory": row.path.rsplit("/", 1)[0] if "/" in row.path else ""}


@router.get("/{identifier}/files")
def files(identifier: UUID, db=Depends(get_db), access=Depends(get_access)):
    row = resource_owned(db, access, access.user_id, identifier)
    from app.files.mutations import snapshot
    snapshot(db, access)
    directory = row.path.rsplit("/", 1)[0] if "/" in row.path else ""
    query = select(WorkspaceFile).where(WorkspaceFile.owner_user_id == access.user_id,
        WorkspaceFile.deleted_at.is_(None), WorkspaceFile.path.startswith(directory + "/", autoescape=True))
    return [read_file(item) for item in db.scalars(query.order_by(WorkspaceFile.path))]


@router.delete("/{identifier}", status_code=204)
def remove(identifier: UUID, request: Request, confirmation: str | None = None,
           request_id: str | None = None, db=Depends(get_db), access=Depends(get_access)):
    row = resource_owned(db, access, access.user_id, identifier, write=True)
    from app.files.mutations import delete
    directory = row.path.rsplit("/", 1)[0] if "/" in row.path else ""
    delete(db, access, [directory or row.path], confirmation=confirmation, request_id=request_id)
