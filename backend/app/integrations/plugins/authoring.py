"""把已经生成的工作区草稿交给会话所有者确认。"""
from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import select

from app.integrations.mcp_tool_catalog import definition
from app.models import AgentToolExecution, ChatMessage, Conversation

from . import services
from .routes import WorkspaceInput

NAME = "prepare_plugin_install"
LABEL = "检查插件草稿"
TOOL = definition(NAME,
    "仅在用户要求制作或准备安装插件、且工作区已有完整目录时调用。传入包含 plugins.json 的目录路径。"
    "检查包格式并生成待确认卡片，不安装、不连接 MCP。失败时修正草稿后再检查。",
    WorkspaceInput.model_json_schema()["properties"], ("path",))


def receipt(preview):
    return {"status": "pending_confirmation" if preview["status"] == "pending" else preview["status"],
            "plugin_install_preview_id": preview["preview_id"],
            "summary": "插件草稿已通过检查，请在卡片中确认安装" if preview["status"] == "pending"
            else "插件确认状态已更新"}


def prepare(runtime, arguments, execution_id):
    if not execution_id or not runtime.request_id or not runtime.message_id:
        return {"error": "请在当前会话中检查插件草稿", "error_code": "tool_unavailable"}
    try:
        payload = WorkspaceInput.model_validate(arguments)
    except ValidationError:
        return {"error": "请提供实际的插件草稿目录路径", "error_code": "tool_arguments"}
    with runtime.factory() as db:
        access = runtime.access.revalidate(db)
        allowed = db.scalar(select(Conversation.id).join(ChatMessage).join(AgentToolExecution,
            AgentToolExecution.conversation_id == Conversation.id).where(
                ChatMessage.id == runtime.message_id, ChatMessage.request_id == runtime.request_id,
                Conversation.owner_id == access.user_id, Conversation.account_id == access.user_id,
                Conversation.active_request_id == runtime.request_id, Conversation.deleted_at.is_(None),
                AgentToolExecution.id == execution_id, AgentToolExecution.name == NAME,
                AgentToolExecution.request_id == runtime.request_id))
        if allowed is None:
            raise HTTPException(404, "当前会话不能检查此草稿")
        return receipt(services.preview_workspace(db, access, payload.path, execution_id=execution_id))
