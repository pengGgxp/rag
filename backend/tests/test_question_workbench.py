"""旧独立题目工作台桥接移除后的后端契约，以及历史题目工具失败关闭回归。"""
import json
from uuid import UUID, uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.orm import sessionmaker

from app import main
from app.agent.context_windows import decrypt_items, groups
from app.agent.loop import AgentCancelled
from app.agent.retired_tools import HISTORY_TOOL_NAMES
from app.identity import auth, schemas
from app.infra.config import Settings
from app.infra.db import Base
from app.integrations.runtime import ExtensionRuntime
from app.model_runtime.client import ToolCall
from app.models import (
    AgentToolExecution, Conversation, LoginSession, User,
)
from test_agent_continuation import assistant, fresh_manager, restart, tool_message
from test_auth import accounts, register as register_account
from test_conversations import client, turn
from test_tool_result_reads import saved

# 已移除的题库业务工具名，用于确认运行时和桥接模块都不再暴露它们。
RETIRED_TOOLS = {
    "save_questions", "search_questions", "read_question", "update_question", "create_paper",
    "read_paper", "update_paper", "export_paper", "get_export",
}


def test_question_workbench_routes_and_schemas_are_gone(client):
    """桥接路由、OpenAPI 路径、请求模型和配置项都已移除。"""
    http, db, _ = client
    routes = {(route.path, tuple(sorted(route.methods or ()))) for route in main.app.routes}
    assert not {path for path, _ in routes if path.startswith("/question-workbench")}
    assert all(path != "/site/admin/users/{user_id}/question-workbench" for path, _ in routes)
    openapi_paths = main.app.openapi()["paths"]
    assert not [path for path in openapi_paths if path.startswith("/question-workbench")]
    assert "/site/admin/users/{user_id}/question-workbench" not in openapi_paths
    # 旧模块、请求模型和 ORM 类型都不能再被导入。
    with pytest.raises(ModuleNotFoundError):
        __import__("app.integrations.question_workbench")
    for name in ("WorkbenchAccess", "WorkbenchAuthorize", "WorkbenchExchange", "WorkbenchIntrospect"):
        assert not hasattr(schemas, name), name
    for field in ("question_workbench_url", "question_workbench_api_url", "question_workbench_secret"):
        assert field not in Settings.model_fields, field
    from app import models
    assert not hasattr(models, "QuestionWorkbenchGrant")
    assert "question_workbench_grants" not in Base.metadata.tables
    assert "question_workbench" not in models.Conversation.__table__.columns
    for column in ("question_workbench_enabled", "question_workbench_version", "legacy_resource_prefix"):
        assert column not in models.User.__table__.columns, column
    # 通用历史对象前缀表与登录会话等正常结构保留。
    assert "legacy_account_object_prefixes" in Base.metadata.tables
    assert "login_sessions" in Base.metadata.tables


def test_removed_endpoints_are_real_404_with_normal_browser_headers(client):
    """正常请求头下四个旧端点是真实 404，不再有 guard 豁免或兼容路由。"""
    http, db, _ = client
    normal = {"X-RAG-Request": "1", "X-CSRF-Token": http.headers["X-CSRF-Token"]}
    requests = (
        ("POST", "/question-workbench/authorize", {"state": "s" * 40}),
        ("POST", "/question-workbench/exchange", {"code": "a" * 50}),
        ("POST", "/question-workbench/introspect", {"identity": {}}),
        ("GET", f"/question-workbench/source?document_id={uuid4()}&version_id={uuid4()}", None),
    )
    for method, path, body in requests:
        response = http.request(method, path, json=body, headers=normal)
        assert response.status_code == 404, (method, path, response.text)
        assert response.json() == {"detail": "Not Found"}
    # 未带浏览器请求头时不再享受服务端豁免，按普通浏览器 POST 拒绝来源。
    anonymous = TestClient(main.app)
    try:
        guarded = anonymous.post("/question-workbench/exchange", json={"code": "a" * 50})
        assert guarded.status_code == 403
        assert guarded.json()["detail"] == "请求来源校验失败"
    finally:
        anonymous.close()
    # 历史会话接口本身仍返回 404，不因移除桥接新增兼容层。
    assert http.get("/question-workbench").status_code == 404


def test_admin_user_read_and_admission_route_drop_workbench_fields(accounts):
    """站点管理员用户响应不再含旧站准入字段，准入接口按未知路由处理。"""
    (admin, member, anonymous), db = accounts
    actor = register_account(admin)
    target = register_account(member, "teacher@example.com", "Teacher")
    db.get(User, UUID(actor["user"]["id"])).is_site_admin = True
    db.commit()
    read = admin.get(f"/site/admin/users/{target['user']['id']}")
    assert read.status_code == 200, read.text
    detail = read.json()
    assert "question_workbench_enabled" not in detail
    assert "question_workbench_version" not in detail
    assert admin.put(f"/site/admin/users/{target['user']['id']}/question-workbench",
        json={"enabled": True, "version": 0}).status_code == 404
    assert member.put(f"/site/admin/users/{target['user']['id']}/question-workbench",
        json={"enabled": True, "version": 0}).status_code == 404
    assert anonymous.put(f"/site/admin/users/{target['user']['id']}/question-workbench",
        json={"enabled": True, "version": 0}).status_code == 404


def test_runtime_no_longer_exposes_retired_tools(client):
    """对话运行时不再注入或执行题库工具，历史工具名只留在失败关闭清单。"""
    http, db, _ = client
    user = db.scalars(select(User)).first()
    session = db.scalars(select(LoginSession).where(LoginSession.user_id == user.id)).first()
    access = auth.Access(user.id, session.token_hash)
    factory = sessionmaker(bind=db.get_bind(), expire_on_commit=False)
    runtime = ExtensionRuntime(factory, access)
    assert not {tool["function"]["name"] for tool in runtime.tools} & RETIRED_TOOLS
    assert runtime.execute("save_questions", {"questions": []}) == {"error": "该能力不可用"}
    assert HISTORY_TOOL_NAMES == RETIRED_TOOLS


def test_historical_question_workbench_results_and_details_fail_closed(client):
    """题库工具从运行时移除后，历史结果与详情的读取必须保持 fail-closed。"""
    http, db, _ = client
    db, manager = fresh_manager(client)
    identifier, _ = saved(manager, "save_questions", {
        "items": [{"id": str(uuid4()), "url": "http://localhost:3200/questions/legacy"}],
        "_extension": {"tool": "save_questions", "version": 7}}, "workbench")
    denied = manager.read_result({"result_id": str(identifier)})
    assert denied["error_code"] == "result_access" and denied["status_code"] == 403
    path = f"/conversations/{manager.conversation_id}/requests/{manager.request_id}/tools/{identifier}"
    assert http.get(path).status_code == 403
    # 由历史结果派生的分页结果继承同一拒绝。
    page, _ = saved(manager, "read_tool_result", {
        "result_id": str(identifier), "_origin_result_id": str(identifier),
        "text": "历史题目正文", "offset": 0, "end_offset": 6, "next_offset": None}, "workbench-page")
    assert manager.read_result({"result_id": str(page)})["error_code"] == "result_access"
    page_path = f"/conversations/{manager.conversation_id}/requests/{manager.request_id}/tools/{page}"
    assert http.get(page_path).status_code == 403
    # 普通工具回执仍可读取，文件与 MCP 类结果不因题库读取收口而回归。
    ordinary, _ = saved(manager, "read_file", {"text": "普通文件内容"}, "ordinary")
    assert manager.read_result({"result_id": str(ordinary), "field": "text"})["text"] == "普通文件内容"
    ordinary_path = f"/conversations/{manager.conversation_id}/requests/{manager.request_id}/tools/{ordinary}"
    assert http.get(ordinary_path).status_code == 200


@pytest.mark.parametrize("protocol", ["chat_completions", "responses", "anthropic", "gemini"])
def test_retired_tool_body_is_not_restored_from_saved_observations(client, protocol):
    """断点恢复只关闭协议配对，不得把已保存的题库正文重新投给模型。"""
    http, db, _ = client
    db, manager = fresh_manager(client)
    call = ToolCall("legacy-paper", "read_paper", {"paper_id": "p-1"})
    manager.record([assistant([call])], "model", "model:1")
    identifier = manager.begin_tool(call)
    # 模拟工具已保存完整结果、但观察尚未写入窗口时请求中断。
    db.get(Conversation, manager.conversation_id).active_request_id = None
    db.commit()
    with pytest.raises(AgentCancelled):
        manager.finish_tool(identifier, tool_message(call, {"text": "历史试卷正文"}), 2000)
    stored = db.get(AgentToolExecution, identifier, populate_existing=True)
    assert "历史试卷正文" in decrypt_items(stored.encrypted_result)[0]["message"]["content"]
    resumed = restart(db, manager, protocol)
    assert not groups(resumed.items)[1]
    text = json.dumps(resumed.messages, ensure_ascii=False)
    assert "历史试卷正文" not in text
    paired = [message for message in resumed.messages if message.get("tool_call_id") == "legacy-paper"]
    assert len(paired) == 1 and json.loads(paired[0]["content"])["error"]
    # 恢复只关闭模型上下文，数据库中的原始回执保持原样。
    untouched = db.get(AgentToolExecution, identifier, populate_existing=True)
    assert "历史试卷正文" in decrypt_items(untouched.encrypted_result)[0]["message"]["content"]


@pytest.mark.parametrize("protocol", ["chat_completions", "responses", "anthropic", "gemini"])
def test_historical_retired_tool_and_nested_read_pages_stay_out_of_model_context(client, protocol):
    """历史窗口中的题库正文与嵌套分页回执都不得重新进入模型上下文。"""
    http, db, _ = client
    db, manager = fresh_manager(client)
    retired, _ = saved(manager, "read_paper", {"text": "历史试卷正文" * 40}, "paper")
    first, _ = saved(manager, "read_tool_result", {
        "result_id": str(retired), "_origin_result_id": str(retired),
        "text": "历史试卷正文", "offset": 0, "end_offset": 6, "next_offset": 6}, "page")
    nested, _ = saved(manager, "read_tool_result", {
        "result_id": str(first), "_origin_result_id": str(first),
        "text": "历史试卷正文", "offset": 0, "end_offset": 6, "next_offset": None}, "nested")
    # 超过展示预算的分页会以截断投影写入窗口，来源链只能靠完整保存结果核对。
    wide, visible = saved(manager, "read_tool_result", {
        "result_id": str(retired), "_origin_result_id": str(retired),
        "text": "历史试卷正文" * 1000, "offset": 0, "end_offset": 6000, "next_offset": None}, "wide")
    assert visible["truncated"] is True
    resumed = restart(db, manager, protocol)
    assert "历史试卷正文" not in json.dumps(resumed.messages, ensure_ascii=False)
    assert {"paper", "page", "nested", "wide"} == {message["tool_call_id"] for message in resumed.messages
        if message.get("role") == "tool"}
    # 嵌套分页的读取与操作详情也必须继续 fail-closed。
    for blocked in (nested, first, wide):
        assert manager.read_result({"result_id": str(blocked), "field": "text"})["error_code"] == "result_access"
        path = f"/conversations/{manager.conversation_id}/requests/{manager.request_id}/tools/{blocked}"
        assert http.get(path).status_code == 403


def test_historical_conversation_continuation_does_not_inject_retired_tools(client, monkeypatch):
    """历史会话保留数据库记录，但继续对话时不再注入题库工具或应用 Skill。"""
    from app.conversations import execution as conversations
    from app.model_runtime.client import LLMUsage, ToolResponse
    http, db, _ = client
    created = http.post("/conversations", json={})
    assert created.status_code == 201
    row = db.get(Conversation, UUID(created.json()["id"]))
    row.title_source = "legacy"
    db.commit()
    seen = []

    class Provider:
        last_usage = None
        def complete_with_tools(self, messages, tools, tool_choice):
            seen.append([tool["function"]["name"] for tool in tools])
            self.last_usage = LLMUsage(prompt_tokens=10, completion_tokens=5)
            return ToolResponse("历史会话继续", [], self.last_usage)

    monkeypatch.setattr(conversations, "OpenAICompatibleChatProvider", lambda **_: Provider())
    events, _ = turn(http, created.json()["id"], "继续历史会话")
    assert events[-1][1]["status"] == "completed", events[-1][1].get("error_detail")
    assert not set(seen[-1]) & RETIRED_TOOLS
    assert "load_skill" not in seen[-1]
