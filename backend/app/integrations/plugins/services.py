"""安装记录与工作区事务共同提交；安装预览从不注册或启用插件。"""
import mimetypes
from datetime import timedelta, timezone
from uuid import UUID, uuid4

from fastapi import HTTPException
from sqlalchemy import delete, select

from app.files import mutations, operations as ops, shared
from app.files.links import workspace_path
from app.files.workspace import _current_file_version
from app.identity.auth import now
from app.models import MCPServer, WorkspaceFile, WorkspacePlugin, WorkspacePluginPreview
from app.skills.discovery import parse
from app.skills.files import text_content

from . import packages


def directory(row):
    return f".plugins/{row.package_id}"


def _entries(db, access, path):
    shared.refresh_index(db, access, path_prefix=path + "/")
    files, _, _ = mutations.snapshot(db, access, refresh=False)
    return {name[len(path) + 1:]: row for name, row in files.items() if name.startswith(path + "/")}


def _read_object(store, key, maximum):
    try:
        meta = store.head(key)
        if meta is None:
            raise HTTPException(409, "文件已变化或删除，请重新检查")
        if str(meta.get("Type") or meta.get("x-cos-object-type") or "").lower() == "symlink":
            raise HTTPException(422, "插件文件不能是符号链接")
        size = int(meta.get("Content-Length", meta.get("Size")))
        if not 0 <= size <= maximum:
            raise HTTPException(413, "插件文件超出大小限制")
        with store.download(key) as stream:
            raw = stream.read(size + 1)
        if len(raw) != size or ops.revision(store.head(key)) != ops.revision(meta):
            raise HTTPException(409, "文件读取期间有改动，请重新检查")
        return raw
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(503, "暂时无法读取插件文件，请稍后重试") from None


def workspace_package(db, access, path):
    path = packages.path_check(workspace_path(path))
    store = ops.storage(db)
    entries = _entries(db, access, path)
    # 直接列举路径，避免资源库过滤的链接或保留目录被误当成可完整导出的包。
    prefix = shared.object_key(access.user_id, path + "/")
    try:
        for item in store.iter_objects(prefix):
            if str(item.get("Type") or "").lower() == "symlink":
                raise HTTPException(422, "插件目录不能包含符号链接")
            relative = item["Key"][len(prefix):]
            if relative and not relative.endswith("/") and relative.split("/")[-1] != shared.DIRECTORY_MARKER:
                if relative not in entries:
                    raise HTTPException(422, "插件目录包含不可导入的文件，请先移除后重试")
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(503, "暂时无法列出插件目录，请稍后重试") from None
    if len(entries) > packages.MAX_FILES or sum(item.size_bytes for item in entries.values()) > packages.MAX_BYTES:
        raise HTTPException(413, "插件最多包含 200 个文件，总大小不能超过 16 MiB")
    raw, left = {}, packages.MAX_BYTES
    for name, item in entries.items():
        raw[name] = _read_object(store, _current_file_version(db, item).storage_key, left)
        left -= len(raw[name])
    return packages.validate(raw)


def _preview_row(db, access, identifier):
    return db.scalar(select(WorkspacePluginPreview).where(
        WorkspacePluginPreview.id == UUID(str(identifier)), WorkspacePluginPreview.owner_id == access.user_id))


def _preview_value(db, access, row):
    plugin_id = row.plugin_id
    expires = row.expires_at
    if expires.tzinfo is None:
        expires = expires.replace(tzinfo=timezone.utc)
    if plugin_id is not None:
        plugin = db.get(WorkspacePlugin, plugin_id)
        status = "installed" if plugin is not None and plugin.owner_id == access.user_id else "removed"
    else:
        status = "pending" if expires > now() else "expired"
    return {"preview_id": str(row.id), "manifest": row.manifest, "files": row.paths, "status": status,
            "plugin_id": str(plugin_id) if status == "installed" else None}


def get_preview(db, access, preview_id):
    row = _preview_row(db, access, preview_id)
    if row is None:
        raise HTTPException(404, "插件预览不存在，请重新预览")
    value = _preview_value(db, access, row)
    if value["status"] == "expired":
        raise HTTPException(404, "插件预览已过期，请重新预览")
    return value


def _save_preview(db, access, manifest, files, *, path=None, identifier=None):
    row = WorkspacePluginPreview(id=identifier or uuid4(), owner_id=access.user_id,
        manifest=manifest, digest=packages.digest(files), paths=sorted(files), source_path=path,
        archive=packages.pack(files) if path is None else None, expires_at=now() + timedelta(hours=2))
    if path is None:
        # 每个账号只保留少量未确认上传，旧上传可从原 ZIP 或目录重建预览。
        upload_ids = list(db.scalars(select(WorkspacePluginPreview.id).where(
            WorkspacePluginPreview.owner_id == access.user_id, WorkspacePluginPreview.archive.is_not(None),
        ).order_by(WorkspacePluginPreview.expires_at.desc()).offset(3)))
        if upload_ids:
            db.execute(delete(WorkspacePluginPreview).where(WorkspacePluginPreview.id.in_(upload_ids)))
    db.add(row)
    db.commit()
    return _preview_value(db, access, row)


def preview_upload(db, access, manifest, files):
    with ops.workspace_lock(db, access.user_id):
        return _save_preview(db, access.revalidate(db), manifest, files)


def preview_workspace(db, access, path, *, execution_id=None):
    path = packages.path_check(workspace_path(path))
    if path.split("/", 1)[0].casefold() in (".skills", ".plugins"):
        raise HTTPException(422, "请选择独立的插件草稿目录，不要使用 Skill 或已安装插件目录")
    with ops.workspace_lock(db, access.user_id):
        access = access.revalidate(db)
        if execution_id and _preview_row(db, access, execution_id):
            return get_preview(db, access, execution_id)
        manifest, files = workspace_package(db, access, path)
        return _save_preview(db, access, manifest, files, path=path, identifier=execution_id)


def owned_plugin(db, access, plugin_id, *, lock=False):
    query = select(WorkspacePlugin).where(WorkspacePlugin.owner_id == access.user_id,
        WorkspacePlugin.id == plugin_id).execution_options(populate_existing=True)
    row = db.scalar(query.with_for_update() if lock else query)
    if row is None:
        raise HTTPException(404, "插件不存在或无权访问")
    return row


def _snapshot(db, access, row):
    entries = _entries(db, access, directory(row))
    return entries, {name: {"id": str(file.id), "revision": ops.file_revision(file)}
                     for name, file in entries.items()}


def _server(db, access, identifier):
    if identifier is None:
        return None
    return db.scalar(select(MCPServer).where(MCPServer.id == UUID(str(identifier)),
        MCPServer.owner_id == access.user_id, MCPServer.account_id == access.user_id))


def template(row, key):
    for item in row.manifest["mcp"]:
        if item["id"] == key:
            return item
    raise HTTPException(404, "插件中没有此 MCP 模板")


def plugin_value(db, access, row, *, entries=None):
    entries, current = _snapshot(db, access, row) if entries is None else entries
    bindings = {}
    for item in row.manifest["mcp"]:
        key = item["id"]
        identifier = row.bindings.get(key)
        server = _server(db, access, identifier)
        status = ("ready" if server.enabled and server.last_checked_at and server.allowed_tools else "pending"
                  ) if server else "missing" if identifier else "pending"
        bindings[key] = {"connection_id": str(server.id) if server else None, "status": status}
    status = "missing" if packages.MANIFEST not in entries else "installed" if current == row.files else "modified"
    return {"id": str(row.id), "manifest": row.manifest, "directory": directory(row),
            "status": status, "bindings": bindings}


def listing(db, access):
    with ops.workspace_lock(db, access.user_id):
        rows = list(db.scalars(select(WorkspacePlugin).where(WorkspacePlugin.owner_id == access.user_id)
            .order_by(WorkspacePlugin.package_id)))
        return [plugin_value(db, access, row) for row in rows]


def preview_package(db, access, row):
    if row.source_path:
        try:
            manifest, files = workspace_package(db, access, row.source_path)
        except HTTPException as exc:
            if exc.status_code in (404, 409, 413, 422):
                raise HTTPException(409, "插件草稿已变化，请重新预览") from None
            raise
    else:
        manifest, files = packages.unpack(row.archive)
    if packages.digest(files) != row.digest:
        raise HTTPException(409, "插件草稿已变化，请重新预览")
    return manifest, files


def export_preview(db, access, preview_id):
    with ops.workspace_lock(db, access.user_id):
        if get_preview(db, access, preview_id)["status"] != "pending":
            raise HTTPException(409, "此插件预览已处理，请从插件详情导出")
        return preview_package(db, access, _preview_row(db, access, preview_id))


def install(db, access, preview_id):
    with ops.workspace_lock(db, access.user_id):
        access = access.revalidate(db)
        row = _preview_row(db, access, preview_id)
        value = get_preview(db, access, preview_id)
        if value["status"] == "removed":
            raise HTTPException(409, "插件已卸载，请重新预览后再安装")
        if row.plugin_id is not None:
            return plugin_value(db, access, owned_plugin(db, access, row.plugin_id))
        manifest, files = preview_package(db, access, row)
        digest = row.digest
        existing = db.scalar(select(WorkspacePlugin).where(WorkspacePlugin.owner_id == access.user_id,
            WorkspacePlugin.package_id == manifest["id"]))
        if existing:
            if existing.digest != digest:
                raise HTTPException(409, "已有不同内容的同名 ID 插件，请修改 ID 或先卸载旧插件")
            row.plugin_id, row.archive = existing.id, None
            db.commit()
            return plugin_value(db, access, existing)
        plugin = WorkspacePlugin(id=uuid4(), owner_id=access.user_id, package_id=manifest["id"],
            digest=digest, manifest=manifest, bindings={})
        target = directory(plugin)
        # 先恢复同一次中断写入，再检查目录占用，避免把残留文件误认成冲突。
        request_id = f"plugin-install:{row.id}"
        signature = ops.fingerprint(["plugin-install", str(row.id), digest])
        ops.replay(db, access, request_id, signature)
        current, directories, explicit = mutations.snapshot(db, access)
        if (any(path.casefold() == ".plugins" for path in current)
                or any(mutations.beneath(path.casefold(), target) for path in set(current) | directories)):
            raise HTTPException(409, "安装位置已有文件，请移走原目录后重试")
        store = ops.storage(db)
        target_key = shared.object_key(access.user_id, target)
        if (store.head(shared.object_key(access.user_id, ".plugins")) or store.head(target_key)
                or next(iter(store.iter_objects(target_key + "/")), None)):
            raise HTTPException(409, "安装位置已有文件，请移走原目录后重试")
        plan = {f"{target}/{path}": (data, mimetypes.guess_type(path)[0] or "application/octet-stream")
                for path, data in files.items()}

        def finalize(result):
            plugin.files = {item["path"][len(target) + 1:]: {"id": item["id"], "revision": item["revision"]}
                            for item in result["items"]}
            db.add(plugin)
            row.plugin_id, row.archive = plugin.id, None

        mutations.save_files(db, access, plan, request_id=request_id, source="plugin_install",
            preflight_snapshot=(current, directories, explicit), signature=signature, finalize=finalize)
        return plugin_value(db, access, plugin)


def _removal(db, access, row):
    entries, snapshot = _snapshot(db, access, row)
    # 只删除仍位于原路径且保留安装时身份与修订的文件。
    owned = {path: file for path, file in entries.items()
             if row.files.get(path, {}).get("id") == str(file.id)
             and row.files.get(path, {}).get("revision") == ops.file_revision(file)}
    value = {"confirmation": ops.fingerprint([str(row.id), snapshot]), "files": sorted(owned),
             "modified": snapshot != row.files}
    return value, owned


def uninstall_preview(db, access, plugin_id):
    with ops.workspace_lock(db, access.user_id):
        return _removal(db, access, owned_plugin(db, access, plugin_id))[0]


def uninstall(db, access, plugin_id, confirmation):
    with ops.workspace_lock(db, access.user_id):
        access = access.revalidate(db)
        row = owned_plugin(db, access, plugin_id)
        value, owned = _removal(db, access, row)
        if value["confirmation"] != confirmation:
            raise HTTPException(409, "卸载范围已变化，请重新确认")
        changes = [{"key": _current_file_version(db, file).storage_key, "delete": True,
                    "expected": ops.file_revision(file)} for file in owned.values()]

        def finalize():
            for file in owned.values():
                mutations._mark_deleted(db, access, file)
            db.delete(row)
            return {"removed": True}

        if changes:
            return ops.execute(db, access, changes, finalize)
        result = finalize()
        db.commit()
        return result


def bind(db, access, plugin_id, key, connection_id):
    with ops.workspace_lock(db, access.user_id):
        access = access.revalidate(db)
        row = owned_plugin(db, access, plugin_id, lock=True)
        template(row, key)
        if connection_id and _server(db, access, connection_id) is None:
            raise HTTPException(404, "个人 MCP 连接不存在或无权访问")
        bindings = {k: v for k, v in row.bindings.items() if k != key}
        if connection_id:
            bindings[key] = str(connection_id)
        row.bindings = bindings
        db.commit()
        return plugin_value(db, access, row)


def discovered_skills(db, access):
    rows = list(db.scalars(select(WorkspacePlugin).where(WorkspacePlugin.owner_id == access.user_id)))
    if not rows:
        return []
    store = ops.storage(db)
    result = []
    for row in rows:
        root = directory(row)
        try:
            manifest_key = shared.object_key(access.user_id, f"{root}/{packages.MANIFEST}")
            metadata = store.head(manifest_key)
            # 使用已确认的声明；修改安装目录中的清单不会偷偷启用新文件或模板。
            if (not metadata or str(metadata.get("Type") or "").lower() == "symlink"
                    or ops.revision(metadata) != row.files.get(packages.MANIFEST, {}).get("revision")):
                continue
        except HTTPException:
            continue
        for entry in row.manifest["skills"]:
            relative = f"{entry['path']}/SKILL.md"
            path = f"{root}/{relative}"
            identity = row.files.get(relative, {}).get("id")
            if identity is None:
                continue
            file = db.get(WorkspaceFile, UUID(identity))
            if not file or file.deleted_at or file.owner_user_id != access.user_id or file.path != path:
                continue
            try:
                data = _read_object(store, _current_file_version(db, file).storage_key, 128 * 1024)
                parsed = parse(text_content(data) or "", path)
            except HTTPException:
                continue
            if parsed.get("name") and not parsed.get("manifest_error"):
                result.append({**parsed, "path": path, "source": "plugin", "plugin_id": str(row.id)})
    return result


def cleanup_expired(db):
    expired = WorkspacePluginPreview.expires_at < now()
    db.execute(delete(WorkspacePluginPreview).where(expired, WorkspacePluginPreview.plugin_id.is_(None)))
    db.commit()
