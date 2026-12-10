"""保存用户明确确认的个人 MCP 配置，不测试或授权远程工具。"""
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool

from app.files.operations import workspace_lock
from app.identity.auth import Access, get_access
from app.infra.db import get_db
from app.integrations.mcp_connection_tool import ProposalDecision
from app.integrations.personal_mcp import ConnectionWrite, stage_connection

from . import services

router = APIRouter(prefix="/agent/plugins", tags=["workspace-plugins"])


def save(db, access, plugin_id, key, payload, request):
    with workspace_lock(db, access.user_id):
        access = access.revalidate(db)
        row = services.owned_plugin(db, access, plugin_id, lock=True)
        config = services.template(row, key)
        if services._server(db, access, row.bindings.get(key)) is not None:
            return services.plugin_value(db, access, row)
        headers = payload.headers or {}
        if headers and (set(headers) != set(config["header_names"])
                        or any(not value.get_secret_value().strip() for value in headers.values())):
            raise HTTPException(422, "请填写全部认证请求头，或全部留空后保存")
        params = {field: config[field] for field in ("name", "url", "transport")}
        connection = stage_connection(db, access, request, ConnectionWrite(**params, headers=headers or None))
        row.bindings = {**row.bindings, key: str(connection.id)}
        db.commit()
        return services.plugin_value(db, access, row)


@router.post("/{plugin_id}/mcp/{key}/confirm-connection")
async def confirm(plugin_id: UUID, key: str, request: Request, db=Depends(get_db), access: Access = Depends(get_access)):
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > 160_000:
            raise HTTPException(413, "认证信息过长，请检查后重试")
        body.extend(chunk)
    try:
        payload = ProposalDecision.model_validate_json(body)
        if payload.decision != "confirm":
            raise ValueError("confirmation required")
    except ValueError:
        raise HTTPException(422, "请检查确认操作和认证请求头") from None
    return JSONResponse(await run_in_threadpool(save, db, access, plugin_id, key, payload, request),
                        headers={"Cache-Control": "private, no-store"})
