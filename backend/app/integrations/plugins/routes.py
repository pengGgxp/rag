"""插件预览、确认和管理接口。"""
import io
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import UploadFile
from starlette.formparsers import MultiPartException, MultiPartParser

from app.files import downloads, operations as ops
from app.identity.auth import Access, get_access
from app.infra.db import get_db

from . import packages, services

router = APIRouter(prefix="/agent/plugins", tags=["workspace-plugins"])


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")


class WorkspaceInput(Input):
    path: str = Field(min_length=1, max_length=512)


class InstallInput(Input):
    preview_id: UUID


class RemoveInput(Input):
    confirmation: str = Field(pattern=r"^[0-9a-f]{64}$")


class BindingInput(Input):
    connection_id: UUID | None


@router.get("")
def listing(db=Depends(get_db), access: Access = Depends(get_access)):
    return {"items": services.listing(db, access.revalidate(db))}


@router.post("/preview")
async def preview_upload(request: Request, db=Depends(get_db), access: Access = Depends(get_access)):
    max_upload = packages.MAX_BYTES + 1024 * 1024
    oversized = False

    async def bounded_stream():
        nonlocal oversized
        remaining = max_upload
        async for chunk in request.stream():
            remaining -= len(chunk)
            if remaining < 0:
                oversized = True
                # 解析器会关闭已经创建的临时文件。
                raise MultiPartException("upload too large")
            yield chunk

    if not request.headers.get("content-type", "").lower().startswith("multipart/form-data;"):
        raise HTTPException(422, "请选择插件 ZIP 或目录")
    try:
        parser = MultiPartParser(request.headers, bounded_stream(), max_files=packages.MAX_FILES,
            max_fields=packages.MAX_FILES)
        parser.max_part_size = 4096
        form = await parser.parse()
    except (MultiPartException, ValueError):
        raise HTTPException(413 if oversized else 422, "插件上传超出限制或格式无效，请重新选择文件") from None
    try:
        if set(form) == {"file"}:
            uploads = form.getlist("file")
            if len(uploads) != 1 or not isinstance(uploads[0], UploadFile):
                raise HTTPException(422, "请选择一个插件 ZIP")
            raw = await uploads[0].read(max_upload + 1)
            manifest, files = await run_in_threadpool(packages.unpack, raw)
        else:
            uploads, paths = form.getlist("files"), form.getlist("paths")
            if (set(form) != {"files", "paths"} or not uploads or len(uploads) != len(paths)
                    or any(not isinstance(part, UploadFile) for part in uploads)
                    or any(not isinstance(path, str) for path in paths)
                    or len(paths) != len(set(paths))):
                raise HTTPException(422, "插件目录的文件路径缺失或重复，请重新选择目录")
            files, remaining = {}, packages.MAX_BYTES
            for path, upload in zip(paths, uploads):
                files[path] = await upload.read(remaining + 1)
                remaining -= len(files[path])
                if remaining < 0:
                    raise HTTPException(413, "插件总大小不能超过 16 MiB")
            manifest, files = await run_in_threadpool(packages.validate, files)
        return await run_in_threadpool(services.preview_upload, db, access, manifest, files)
    finally:
        await form.close()


@router.post("/preview-workspace")
def preview_workspace(payload: WorkspaceInput, db=Depends(get_db), access: Access = Depends(get_access)):
    return services.preview_workspace(db, access, payload.path)


@router.get("/previews/{preview_id}")
def get_preview(preview_id: UUID, db=Depends(get_db), access: Access = Depends(get_access)):
    return JSONResponse(services.get_preview(db, access.revalidate(db), preview_id),
                        headers={"Cache-Control": "private, no-store"})


def _download(db, access, request, manifest, files, resource):
    data = packages.pack(files)
    return downloads.download_response(db, access, request, object_key="plugin-archive", size=len(data),
        filename=f"{manifest['id']}.zip", content_type="application/zip", resource=resource,
        source_factory=lambda _key: io.BytesIO(data))


@router.get("/previews/{preview_id}/export")
def export_preview(preview_id: UUID, request: Request, db=Depends(get_db), access: Access = Depends(get_access)):
    access = access.revalidate(db)
    manifest, files = services.export_preview(db, access, preview_id)
    return _download(db, access, request, manifest, files, f"user_download:plugin-preview:{preview_id}")


@router.post("/install")
def install(payload: InstallInput, db=Depends(get_db), access: Access = Depends(get_access)):
    return services.install(db, access, payload.preview_id)


@router.get("/{plugin_id}")
def detail(plugin_id: UUID, db=Depends(get_db), access: Access = Depends(get_access)):
    access = access.revalidate(db)
    with ops.workspace_lock(db, access.user_id):
        return services.plugin_value(db, access, services.owned_plugin(db, access, plugin_id))


@router.get("/{plugin_id}/uninstall-preview")
def uninstall_preview(plugin_id: UUID, db=Depends(get_db), access: Access = Depends(get_access)):
    return services.uninstall_preview(db, access.revalidate(db), plugin_id)


@router.delete("/{plugin_id}")
def uninstall(plugin_id: UUID, payload: RemoveInput, db=Depends(get_db), access: Access = Depends(get_access)):
    return services.uninstall(db, access, plugin_id, payload.confirmation)


@router.put("/{plugin_id}/mcp/{key}")
def bind(plugin_id: UUID, key: str, payload: BindingInput, db=Depends(get_db), access: Access = Depends(get_access)):
    return services.bind(db, access, plugin_id, key, payload.connection_id)


@router.get("/{plugin_id}/export")
def export(plugin_id: UUID, request: Request, db=Depends(get_db), access: Access = Depends(get_access)):
    access = access.revalidate(db)
    with ops.workspace_lock(db, access.user_id):
        row = services.owned_plugin(db, access, plugin_id)
        manifest, files = services.workspace_package(db, access, services.directory(row))
        if manifest["id"] != row.package_id:
            raise HTTPException(409, "插件 ID 已被修改，请还原原安装 ID 后导出")
    return _download(db, access, request, manifest, files, f"user_download:plugin:{plugin_id}")
