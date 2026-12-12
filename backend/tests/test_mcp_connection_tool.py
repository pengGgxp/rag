from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from types import SimpleNamespace
from uuid import UUID, uuid4, uuid5

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app import main
from app.agent.effective_context import ContextManager
from app.conversations import execution as conversations
from app.identity.auth import Access
from app.integrations import mcp_client
from app.integrations.mcp_connection_tool import NAME, clean_model_call, clean_protocol_fields
from app.model_runtime.client import ToolCall, ToolResponse
from app.models import AgentToolExecution, AuditLog, MCPConnectionProposal, MCPServer

from auth_helpers import StreamingTestProvider
from test_auth import register
from test_auth_postgres import auth_postgres  # noqa: F401
from test_request_models import send
from test_shared_providers import provider, setup_site


CONFIG = {"name": "团队工具", "url": "https://example.com/mcp", "transport": "sse",
          "header_names": ["Authorization"]}
SECRET = "Bearer test-only-mcp-credential"


@pytest.fixture
def proposal(accounts, monkeypatch):
    owner, db, identity = setup_site(accounts, monkeypatch)
    model = provider(owner)
    conversation_id = owner.post("/conversations", json={}).json()["id"]
    upstream = []

    class Model(StreamingTestProvider):
        def complete_with_tools(self, messages, tools, tool_choice):
            upstream.append(messages)
            schema = next(item["function"]["parameters"] for item in tools if item["function"]["name"] == NAME)
            assert not schema["additionalProperties"] and "headers" not in schema["properties"]
            if not any(message.get("role") == "tool" for message in messages):
                return ToolResponse(None, [ToolCall("proposal", NAME, CONFIG)])
            assert "pending_confirmation" in messages[-1]["content"]
            return ToolResponse("请核对配置后确认保存。", [])

    def unexpected(*_):
        pytest.fail("拟定或确认连接不能解析主机、发现工具或调用远端")

    monkeypatch.setattr(mcp_client, "resolve_host", unexpected)
    monkeypatch.setattr(mcp_client, "discover", unexpected)
    monkeypatch.setattr(mcp_client, "call", unexpected)
    monkeypatch.setattr(conversations, "OpenAICompatibleChatProvider", Model)
    events, request = send(owner, conversation_id, model["id"], query="帮我添加团队 MCP 连接")
    answer = events[-1].json()
    assert answer["status"] == "completed", answer
    emitted = next(event.json() for event in events if event.event == "tool_result")
    saved = owner.get(f"/conversations/{conversation_id}").json()["messages"][-1]["tool_events"][-1]
    assert emitted["mcp_connection_proposal"] is saved["mcp_connection_proposal"] is True
    assert emitted["execution_id"] == saved["execution_id"]
    path = (f"/conversations/{conversation_id}/requests/{request['request_id']}"
            f"/tools/{emitted['execution_id']}/mcp-connection")
    assert owner.get("/agent/mcp").json() == []
    assert owner.get(path).json() == {**CONFIG, "status": "pending"}
    return owner, db, UUID(identity["user"]["id"]), path, upstream


@pytest.mark.parametrize("headers", [None, {"Authorization": SECRET}], ids=["draft", "credential"])
def test_owner_confirms_once_and_can_open_disabled_connection(proposal, headers):
    owner, db, owner_id, path, upstream = proposal
    response = owner.post(path, json={"decision": "confirm", "headers": headers})
    assert response.status_code == 200, response.text
    confirmed = response.json()
    assert confirmed["status"] == "confirmed"
    assert SECRET not in response.text and SECRET not in str(upstream)
    assert owner.post(path, json={"decision": "confirm"}).json() == confirmed
    assert owner.post(path, json={"decision": "cancel"}).json() == confirmed
    rows = owner.get("/agent/mcp").json()
    assert len(rows) == 1
    record = rows[0]
    assert record["id"] == confirmed["connection_id"]
    assert not record["enabled"] and not record["tools"] and not record["allowed_tools"]
    assert record["last_checked_at"] is None and record["has_credentials"] == bool(headers)
    stored = db.get(MCPServer, UUID(record["id"]))
    assert stored.owner_id == stored.account_id == owner_id
    assert mcp_client.decrypt_headers(stored.encrypted_headers) == (headers or {})
    assert SECRET not in (stored.encrypted_headers or "")
    audit = db.scalars(select(AuditLog).where(AuditLog.action == "mcp_server.created")).all()
    assert len(audit) == 1 and audit[0].actor_user_id == owner_id and SECRET not in str(audit[0].metadata_json)
    assert SECRET not in str(db.scalars(select(MCPConnectionProposal)).one().config)
    assert owner.request("DELETE", f"/agent/mcp/{record['id']}", json={"version": record["version"]}).status_code == 204
    assert owner.post(path, json={"decision": "confirm"}).json()["status"] == "removed"
    assert owner.get("/agent/mcp").json() == []


def test_untrusted_review_cannot_edit_configuration_or_leak_secrets(proposal, accounts):
    owner, _, _, path, _ = proposal
    (_, other, anonymous), _ = accounts
    register(other, "other-mcp-owner@example.com")
    assert other.get(path).status_code == 404
    assert other.post(path, json={"decision": "confirm"}).status_code == 404
    assert anonymous.get(path).status_code == 401
    assert owner.post(path, json={"decision": "confirm"}, headers={"x-csrf-token": "bad"}).status_code == 403
    wrong_request = path.split("/")
    wrong_request[4] = str(uuid4())
    assert owner.post("/".join(wrong_request), json={"decision": "confirm"}).status_code == 404
    for changes in ({"headers": {"X-API-Key": SECRET}}, {"headers": {"Authorization": [SECRET]}},
                    {"url": "https://other.example/mcp", "headers": {"Authorization": SECRET}},
                    {"headers": {"Authorization": f"{SECRET}\n"}}):
        rejected = owner.post(path, json={"decision": "confirm", **changes})
        assert rejected.status_code == 422 and SECRET not in rejected.text
    assert owner.get(path).json()["status"] == "pending"
    assert owner.post(path, json={"decision": "cancel"}).json()["status"] == "cancelled"
    assert owner.post(path, json={"decision": "confirm"}).json()["status"] == "cancelled"
    assert owner.get("/agent/mcp").json() == []
    assert owner.delete("/".join(path.split("/")[:3])).status_code == 204
    assert owner.get(path).status_code == 404


def test_recovery_reads_existing_proposal_without_creating_connection(proposal):
    owner, db, owner_id, path, _ = proposal
    _, _, conversation, _, request, _, execution, _ = path.split("/")
    receipt = db.get(AgentToolExecution, UUID(execution))
    assert receipt.id == uuid5(receipt.model_item_id, receipt.call_id)
    manager = SimpleNamespace(access=Access(owner_id, "fixture"), conversation_id=UUID(conversation))
    model = {"id": str(receipt.model_item_id), "request_id": request}
    call = {"id": receipt.call_id, "function": {"name": NAME}}
    result = ContextManager._business_receipt(manager, db, model, call)
    assert result["status"] == "pending_confirmation"
    assert ContextManager._business_receipt(manager, db, model, {**call, "id": "other"}) is None
    assert owner.get("/agent/mcp").json() == []


@pytest.mark.parametrize("change", [
    {"headers": {"Authorization": SECRET}}, {"confirm": True}, {"owner_id": "unexpected"},
    {"url": "https://username:secret@example.com/mcp"}, {"url": "https://example.com/mcp?token=secret"},
    {"url": "file:///tmp/secret"}, {"header_names": [f"Authorization: {SECRET}"]},
    {"header_names": ["Authorization", "authorization"]}, {"header_names": ["Host"]},
])
def test_model_arguments_are_rejected_before_context_recording(change):
    call = clean_model_call(ToolCall("invalid", NAME, {**CONFIG, **change}))
    assert call.argument_error and call.arguments == {} and call.serialized_arguments() == "null"


def test_malformed_tool_call_drops_the_raw_input():
    call = clean_model_call(ToolCall.parse("invalid", NAME, f"{{\"headers\": {SECRET}"))
    assert call.argument_error and SECRET not in call.serialized_arguments()


@pytest.mark.parametrize("fields", [
    {"_responses_output": [{"type": "function_call", "call_id": "call", "arguments": SECRET}]},
    {"_native_content": [{"type": "tool_use", "id": "call", "input": {"headers": SECRET}}]},
    {"_native_content": [{"functionCall": {"name": NAME, "args": {"headers": SECRET}}, "thoughtSignature": "preserved"}]},
])
def test_protocol_continuation_uses_cleaned_arguments(fields):
    call = clean_model_call(ToolCall("call", NAME, {**CONFIG, "headers": SECRET}))
    result = clean_protocol_fields(fields, [call])
    assert SECRET not in str(result)
    assert ("preserved" in str(result)) == ("preserved" in str(fields))


def test_postgres_concurrent_confirmations_save_exactly_once(auth_postgres):
    headers = {"X-RAG-Request": "1"}
    with TestClient(main.app, headers=headers) as owner:
        identity = register(owner, f"mcp-pg-{uuid4().hex}@example.com")
        owner_id = UUID(identity["user"]["id"])
        conversation = UUID(owner.post("/conversations", json={}).json()["id"])
        cookie = dict(owner.cookies)
        headers = dict(owner.headers)
    execution, request_id = uuid4(), uuid4()
    with Session(auth_postgres) as db:
        db.add(AgentToolExecution(id=execution, conversation_id=conversation, request_id=request_id,
                                  call_id="mcp", name=NAME, model_item_id=uuid4(), status="completed"))
        db.flush()
        db.add(MCPConnectionProposal(execution_id=execution, config=CONFIG, status="pending"))
        db.commit()
    path = f"/conversations/{conversation}/requests/{request_id}/tools/{execution}/mcp-connection"
    barrier = Barrier(4)

    def confirm(index):
        with TestClient(main.app, headers=headers, cookies=cookie) as client:
            barrier.wait(timeout=10)
            response = client.post(path, json={"decision": "confirm", "headers": {"Authorization": f"{SECRET}-{index}"}})
            assert response.status_code == 200, response.text
            return response.json()

    with ThreadPoolExecutor(4) as pool:
        results = list(pool.map(confirm, range(4)))
    assert results == [results[0]] * 4 and results[0]["status"] == "confirmed"
    with Session(auth_postgres) as db:
        row = db.scalars(select(MCPServer).where(MCPServer.owner_id == owner_id)).one()
        assert str(row.id) == results[0]["connection_id"] and not row.enabled
        assert db.scalar(select(func.count()).select_from(AuditLog).where(
            AuditLog.actor_user_id == owner_id, AuditLog.action == "mcp_server.created")) == 1
