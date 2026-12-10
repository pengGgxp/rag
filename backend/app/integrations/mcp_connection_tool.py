"""允许模型提出 MCP 连接，实际写入由会话所有者确认。"""
from dataclasses import replace
from typing import Annotated, Literal

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, SecretStr, ValidationError, field_validator
from sqlalchemy import select

from app.integrations import mcp_client
from app.integrations.mcp_tool_catalog import definition
from app.integrations.personal_mcp import ConnectionWrite, stage_connection
from app.models import AgentToolExecution, ChatMessage, Conversation, MCPConnectionProposal, MCPServer


NAME = "propose_mcp_connection"
LABEL = "准备 MCP 连接"
ARGUMENT_ERROR = "请提供连接名称、合法 HTTP(S) 地址及认证请求头名称，不要传入凭据值。"
Transport = Literal["streamable_http", "sse"]
HeaderName = Annotated[str, Field(min_length=1, max_length=120)]


class ProposalInput(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True, strict=True)
    name: str = Field(min_length=1, max_length=200, pattern=r"^[^\x00-\x1f\x7f]+$")
    url: str = Field(min_length=1, max_length=2048)
    transport: Transport = "streamable_http"
    header_names: list[HeaderName] = Field(default_factory=list, max_length=16)

    @field_validator("url")
    @classmethod
    def validate_address(cls, value):
        if any(ord(char) < 32 or ord(char) == 127 for char in value):
            raise ValueError("MCP 地址格式不正确")
        try:
            return mcp_client.validate_url(value)
        except mcp_client.MCPError as exc:
            raise ValueError(str(exc)) from None

    @field_validator("header_names")
    @classmethod
    def validate_names(cls, values):
        if (len({name.lower() for name in values}) != len(values)
                or any(not mcp_client.valid_header_name(name) for name in values)):
            raise ValueError("认证请求头名称无效或重复")
        return values


TOOL = definition(NAME, (
    "仅在用户明确要求添加个人 MCP 连接时调用。提出待确认的本地连接配置，不会保存、连接、发现工具、授权或启用。"
    "只传名称、地址、协议、可选认证请求头名称（如 Authorization）；绝不传入真实凭据、带密钥的地址或占位值。"
    "用户可在对话确认界面填写凭据或留空稍后配置。返回待确认后请引导用户使用确认按钮，不重复调用，勿声称已创建。"
), ProposalInput.model_json_schema()["properties"], ("name", "url"))


class ProposalDecision(BaseModel):
    model_config = ConfigDict(extra="forbid")
    decision: Literal["confirm", "cancel"]
    headers: Annotated[dict[str, Annotated[SecretStr, Field(min_length=1, max_length=8192)]],
                       Field(max_length=16)] | None = None


def clean_model_call(call):
    """参数写入上下文前拒绝含未知字段的调用，不保留原始参数。"""
    if call.name != NAME:
        return call
    if not call.argument_error:
        try:
            args = ProposalInput.model_validate(call.arguments).model_dump(mode="json")
            return replace(call, arguments=args, raw_arguments=None)
        except ValidationError:
            pass
    return replace(call, arguments={}, raw_arguments=None, argument_error=ARGUMENT_ERROR)


def clean_protocol_fields(fields, calls):
    """原生协议的重放副本也使用相同的已校验参数，保留签名和调用标识。"""
    if not any(call.name == NAME for call in calls):
        return fields
    from app.model_runtime.responses import OUTPUT_FIELD

    safe = {call.id: call for call in calls if call.name == NAME}
    result = dict(fields)
    if OUTPUT_FIELD in fields:
        result[OUTPUT_FIELD] = [
            {**item, "arguments": safe[item["call_id"]].serialized_arguments()}
            if item.get("type") == "function_call" and item.get("call_id") in safe else item
            for item in fields[OUTPUT_FIELD]
        ]
    if "_native_content" in fields:
        parts, ordered = [], iter(calls)
        for part in fields["_native_content"]:
            if part.get("type") == "tool_use":
                call = next(ordered)
                part = {**part, "input": call.arguments} if call.name == NAME else part
            elif "functionCall" in part:
                call = next(ordered)
                if call.name == NAME:
                    part = {**part, "functionCall": {**part["functionCall"], "args": call.arguments}}
            parts.append(part)
        result["_native_content"] = parts
    return result


def tool_result():
    return {"status": "pending_confirmation", "mcp_connection_proposal": True,
            "summary": "连接待确认，尚未创建"}


def propose(runtime, arguments, execution_id):
    if not execution_id or not runtime.request_id or not runtime.message_id:
        return {"error": "请在当前会话中发起连接配置", "error_code": "tool_unavailable"}
    try:
        config = ProposalInput.model_validate(arguments).model_dump(mode="json")
    except ValidationError:
        return {"error": ARGUMENT_ERROR, "error_code": "tool_arguments"}
    with runtime.factory() as db:
        access = runtime.access.revalidate(db)
        # 与停止和删除使用同一会话锁，且只接收本轮已登记的工具执行。
        conversation = db.scalar(select(Conversation).join(ChatMessage).where(
            ChatMessage.id == runtime.message_id, ChatMessage.request_id == runtime.request_id,
            Conversation.owner_id == access.user_id, Conversation.account_id == access.user_id,
            Conversation.active_request_id == runtime.request_id, Conversation.deleted_at.is_(None),
        ).with_for_update(of=Conversation))
        execution = db.get(AgentToolExecution, execution_id)
        if (conversation is None or execution is None or execution.name != NAME
                or execution.conversation_id != conversation.id or execution.request_id != runtime.request_id):
            raise HTTPException(404, "连接申请不存在或无权访问")
        if db.get(MCPConnectionProposal, execution_id) is None:
            db.add(MCPConnectionProposal(execution_id=execution_id, config=config, status="pending"))
        db.commit()
    return tool_result()


def get_proposal(db, access, conversation_id, request_id, execution_id, *, lock=False):
    query = select(Conversation.id).where(
        Conversation.id == conversation_id, Conversation.owner_id == access.user_id,
        Conversation.account_id == access.user_id, Conversation.deleted_at.is_(None),
    )
    if db.scalar(query.with_for_update() if lock else query) is not None:
        query = select(MCPConnectionProposal).join(AgentToolExecution).where(
            AgentToolExecution.id == execution_id, AgentToolExecution.request_id == request_id,
            AgentToolExecution.conversation_id == conversation_id, AgentToolExecution.name == NAME,
        ).execution_options(populate_existing=True)
        row = db.scalar(query.with_for_update(of=MCPConnectionProposal) if lock else query)
        if row is not None:
            return row
    raise HTTPException(404, "连接申请不存在或无权访问")


def read_proposal(db, access, row):
    status, identifier = row.status, None
    if row.status == "confirmed":
        identifier = db.scalar(select(MCPServer.id).where(
            MCPServer.id == row.connection_id, MCPServer.owner_id == access.user_id,
            MCPServer.account_id == access.user_id,
        ))
        if identifier is None:
            status = "removed"
    return {**row.config, "status": status, **({"connection_id": str(identifier)} if identifier else {})}


def decide(db, access, row, payload: ProposalDecision, request):
    if row.status != "pending":
        return read_proposal(db, access, row)
    if payload.decision == "cancel":
        row.status = "cancelled"
    else:
        headers = payload.headers or {}
        if headers and (set(headers) != set(row.config["header_names"])
                        or any(not value.get_secret_value().strip() for value in headers.values())):
            raise HTTPException(422, "请填写全部认证请求头，或全部留空后保存")
        params = {key: row.config[key] for key in ("name", "url", "transport")}
        connection = stage_connection(db, access, request, ConnectionWrite(**params, headers=headers or None))
        row.status, row.connection_id = "confirmed", connection.id
    view = read_proposal(db, access, row)
    db.commit()
    return view
