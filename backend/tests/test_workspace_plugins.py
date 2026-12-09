"""从 HTTP 入口验证插件与现有资源、会话和个人连接的边界。"""
import io
import json
import zipfile
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from uuid import UUID, uuid4

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from sqlalchemy import select

from app.conversations import execution as conversations
from app import main
from app.files import shared
from app.integrations import mcp_client
from app.integrations.plugins import packages, services
from app.model_runtime.client import ToolCall, ToolResponse
from app.models import MCPServer, WorkspacePlugin
from auth_helpers import StreamingTestProvider
from test_auth import register
from test_auth_postgres import auth_postgres  # noqa: F401
from test_cloud_computer_mount import MemoryMount
from test_extensions import access_for
from test_request_models import send
from test_shared_providers import provider, setup_site

BASE = "/agent/plugins"
SKILL = "skills/notes/SKILL.md"


def bundle(*, mcp=False):
    manifest = {"schema_version": 1, "id": "meeting-notes", "name": "会议待办", "skills": [{"path": "skills/notes"}]}
    if mcp:
        manifest["mcp"] = [{"id": "tasks", "name": "任务服务", "url": "https://example.com/mcp",
                            "header_names": ["Authorization"]}]
    return {"plugins.json": json.dumps(manifest).encode(),
            SKILL: b"---\nname: Meeting output\ndescription: List decisions\n---\nCheck the notes.\n",
            "skills/notes/references/example.txt": b"example"}


@pytest.fixture
def mounted_plugins(accounts, monkeypatch):
    owner, db, _ = setup_site(accounts, monkeypatch)
    store = MemoryMount()
    monkeypatch.setattr(shared, "backend", lambda _: store)
    return owner, db, access_for(owner, db), store


def preview(owner, files):
    response = owner.post(f"{BASE}/preview", files={"file": ("plugin.zip", packages.pack(files), "application/zip")})
    assert response.status_code == 200, response.text
    return response.json()


def install(owner, review):
    return owner.post(f"{BASE}/install", json={"preview_id": review["preview_id"]})


def test_upload_export_install_and_uninstall(mounted_plugins, accounts):
    owner, db, access, store = mounted_plugins
    files = bundle()
    review = preview(owner, {f"wrapper/{name}": data for name, data in files.items()})
    assert review["files"] == sorted(files) and review["status"] == "pending"
    assert owner.get(BASE).json() == {"items": []}
    assert not services.discovered_skills(db, access)
    export = owner.get(f"{BASE}/previews/{review['preview_id']}/export")
    assert export.status_code == 200, export.text
    assert packages.unpack(export.content)[1] == files
    other = accounts[0][1]
    register(other, "other-plugin@example.com")
    assert install(other, review).status_code == 404
    response = install(owner, review)
    assert response.status_code == 200, response.text
    saved = response.json()
    assert saved["status"] == "installed"
    path, root = f"{BASE}/{saved['id']}", saved["directory"]
    assert other.get(path).status_code == 404
    assert install(owner, review).json() == saved
    assert install(owner, preview(owner, files)).json() == saved
    assert install(owner, preview(owner, {**files, SKILL: files[SKILL] + b"Update"})).status_code == 409
    assert owner.get(f"{BASE}/previews/{review['preview_id']}").json()["status"] == "installed"
    assert [item["path"] for item in services.discovered_skills(db, access)] == [f"{root}/{SKILL}"]
    assert packages.unpack(owner.get(f"{path}/export").content)[1] == files
    removal = owner.get(f"{path}/uninstall-preview").json()
    key = shared.object_key(access.user_id, root + "/extra.md")
    store.objects[key] = b"new file not installed by plugin"
    assert owner.request("DELETE", path, json={"confirmation": removal["confirmation"]}).status_code == 409
    removal = owner.get(f"{path}/uninstall-preview").json()
    assert removal["modified"] and "extra.md" not in removal["files"]
    assert owner.request("DELETE", path, json={"confirmation": removal["confirmation"]}).status_code == 200
    assert key in store.objects and not services.discovered_skills(db, access)
    assert owner.get(f"{BASE}/previews/{review['preview_id']}").json()["status"] == "removed"


def test_workspace_preview_rejects_changes_and_preserves_draft(mounted_plugins):
    owner, _, access, store = mounted_plugins
    files = bundle()
    prefix = shared.object_key(access.user_id, "plugin-drafts/meeting/")
    store.objects.update({prefix + key: data for key, data in files.items()})
    def draft():
        response = owner.post(f"{BASE}/preview-workspace", json={"path": "plugin-drafts/meeting"})
        assert response.status_code == 200, response.text
        return response.json()
    review = draft()
    store.objects[prefix + SKILL] += b"User edit"
    assert install(owner, review).status_code == 409
    assert owner.get(f"{BASE}/previews/{review['preview_id']}/export").status_code == 409
    key = shared.object_key(access.user_id, ".plugins/meeting-notes/independent.txt")
    store.objects[key] = b"keep me"
    review = draft()
    assert install(owner, review).status_code == 409
    assert store.objects.pop(key) == b"keep me"
    parent = shared.object_key(access.user_id, ".Plugins")
    store.objects[parent] = b"keep parent file"
    assert install(owner, review).status_code == 409
    assert store.objects.pop(parent) == b"keep parent file"
    saved = install(owner, review).json()
    path = f"{BASE}/{saved['id']}"
    value = owner.get(f"{path}/uninstall-preview").json()
    assert owner.request("DELETE", path, json={"confirmation": value["confirmation"]}).status_code == 200
    assert store.objects[prefix + SKILL].endswith(b"User edit")


def test_partial_install_rolls_back_and_retries_same_preview(mounted_plugins, monkeypatch):
    owner, db, access, store = mounted_plugins
    review = preview(owner, bundle())
    root = shared.object_key(access.user_id, ".plugins/meeting-notes/")
    original = store.copy
    writes = []

    def fail_once(source, target, **kwargs):
        if target.startswith(root):
            writes.append(target)
            if len(writes) == 2:
                raise HTTPException(503, "测试写入中断")
        return original(source, target, **kwargs)

    monkeypatch.setattr(store, "copy", fail_once)
    assert install(owner, review).status_code == 503
    assert len(writes) == 2 and not any(key.startswith(root) for key in store.objects)
    assert not list(db.scalars(select(WorkspacePlugin)))
    assert owner.get(f"{BASE}/previews/{review['preview_id']}").json()["status"] == "pending"
    assert install(owner, review).json()["status"] == "installed"


def test_uninstall_preserves_same_file_after_user_edit(mounted_plugins):
    owner, db, access, store = mounted_plugins
    files = bundle()
    review = preview(owner, files)
    saved = install(owner, review).json()
    root = shared.object_key(access.user_id, ".plugins/meeting-notes/")
    changed = b"---\nname: User edited\ndescription: keep this\n---\nDo not delete.\n"
    store.objects[root + SKILL] = changed
    value = owner.get(f"{BASE}/{saved['id']}/uninstall-preview").json()
    assert SKILL not in value["files"] and value["modified"]
    assert owner.request("DELETE", f"{BASE}/{saved['id']}", json={"confirmation": value["confirmation"]}).status_code == 200
    assert store.objects[root + SKILL] == changed


def test_postgres_concurrent_confirm_installs_one_package(auth_postgres, monkeypatch):
    store = MemoryMount()
    monkeypatch.setattr(shared, "backend", lambda _: store)
    with TestClient(main.app, headers={"X-RAG-Request": "1"}) as owner:
        register(owner, f"plugins-{uuid4().hex}@example.com")
        # 两个预览指向完全相同的包，分别同时确认。
        reviews = [preview(owner, bundle()), preview(owner, bundle())]
        cookies, gate = dict(owner.cookies), Barrier(4)
        headers = dict(owner.headers)

        def confirm(index):
            with TestClient(main.app, headers=headers, cookies=cookies) as client:
                gate.wait(timeout=10)
                response = install(client, reviews[index % 2])
                assert response.status_code == 200, response.text
                return response.json()["id"]

        with ThreadPoolExecutor(max_workers=4) as pool:
            result = list(pool.map(confirm, range(4)))
        assert len(set(result)) == 1
        assert [item["id"] for item in owner.get(BASE).json()["items"]] == result[:1]


def test_folder_and_mcp_confirm_keep_credentials_separate(mounted_plugins, monkeypatch, accounts):
    owner, db, _, _ = mounted_plugins
    files = bundle(mcp=True)
    form = [("files", (name.split("/")[-1], data)) for name, data in files.items()]
    form += [("paths", (None, name)) for name in files]
    response = owner.post(f"{BASE}/preview", files=form)
    assert response.status_code == 200, response.text
    saved = install(owner, response.json()).json()
    path = f"{BASE}/{saved['id']}"
    binding = f"{path}/mcp/tasks"
    assert saved["bindings"]["tasks"] == {"status": "pending", "connection_id": None}
    def unexpected(*args, **kwargs):
        pytest.fail("配置阶段不得调用远端 MCP")
    for name in ("discover", "call", "resolve_host"):
        monkeypatch.setattr(mcp_client, name, unexpected)
    other = accounts[0][1]
    register(other, "other-connection@example.com")
    private = other.post("/agent/mcp", json={"name": "private", "url": "https://example.com/mcp"}).json()
    assert owner.put(binding, json={"connection_id": private["id"]}).status_code == 404
    assert other.post(binding + "/confirm-connection", json={"decision": "confirm"}).status_code == 404
    secret = "Bearer test-private-token"
    response = owner.post(binding + "/confirm-connection", json={"decision": "confirm", "headers": {"Unexpected": secret}})
    assert response.status_code == 422 and secret not in response.text
    response = owner.post(binding + "/confirm-connection", json={"decision": "confirm", "headers": {"Authorization": secret}})
    assert response.status_code == 200 and secret not in response.text
    bound = response.json()["bindings"]["tasks"]
    assert owner.post(binding + "/confirm-connection", json={"decision": "confirm"}).json()["bindings"]["tasks"] == bound
    record = db.get(MCPServer, UUID(bound["connection_id"]))
    assert not record.enabled and not record.tools and not record.allowed_tools
    assert mcp_client.decrypt_headers(record.encrypted_headers) == {"Authorization": secret}
    assert packages.unpack(owner.get(f"{path}/export").content)[1] == files
    value = owner.get(f"{path}/uninstall-preview").json()
    assert owner.request("DELETE", path, json={"confirmation": value["confirmation"]}).status_code == 200
    assert owner.get(f"/agent/mcp/{record.id}").status_code == 200


@pytest.mark.parametrize("kind", ["path", "cross-case", "symlink", "extra-skill", "credentials", "duplicate"])
def test_invalid_packages(kind):
    files = bundle(mcp=True)
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w") as archive:
        for key, data in files.items():
            if kind == "credentials" and key == "plugins.json":
                item = json.loads(data)
                item["mcp"][0]["headers"] = {"Authorization": "test token"}
                data = json.dumps(item).encode()
            archive.writestr(key, data)
        if kind == "path":
            archive.writestr("../hidden", b"bad")
        elif kind == "cross-case":
            archive.writestr("Skills/notes/another.txt", b"bad")
        elif kind == "symlink":
            info = zipfile.ZipInfo("symlink")
            info.create_system, info.external_attr = 3, 0o120777 << 16
            archive.writestr(info, "outside")
        elif kind == "extra-skill":
            archive.writestr("extra/SKILL.md", files[SKILL])
        elif kind == "duplicate":
            archive.writestr("PLUGINS.JSON", b"{}")
    with pytest.raises(HTTPException) as raised:
        packages.unpack(output.getvalue())
    assert raised.value.status_code == 422


def test_model_loads_two_guides_and_persists_preview_marker(mounted_plugins, monkeypatch):
    owner, db, access, store = mounted_plugins
    model = provider(owner)
    conversation = owner.post("/conversations", json={}).json()["id"]
    prefix = shared.object_key(access.user_id, "plugin-drafts/meeting/")
    store.objects.update({prefix + key: value for key, value in bundle().items()})
    work = [ToolCall("plugin-guide", "load_skill", {"skill_id": "builtin:plugin-authoring"}),
            ToolCall("skill-guide", "load_skill", {"skill_id": "builtin:skill-authoring"}),
            ToolCall("review-draft", "prepare_plugin_install", {"path": "plugin-drafts/meeting"})]

    class Model(StreamingTestProvider):
        def complete_with_tools(self, messages, tools, tool_choice):
            names = {item["function"]["name"] for item in tools}
            assert {"load_skill", "prepare_plugin_install"} <= names
            seen = [json.loads(item["content"]) for item in messages if item["role"] == "tool"]
            if not seen:
                assert "builtin:plugin-authoring" in messages[0]["content"]
                assert "第一层文件名必须是" not in messages[0]["content"]
            if len(seen) == 1:
                assert "第一层文件名必须是" in seen[0]["instructions"]
            if len(seen) == 2:
                assert seen[1]["id"] == "builtin:skill-authoring" and "YAML" in seen[1]["instructions"]
            if work:
                return ToolResponse(None, [work.pop(0)])
            assert seen[-1]["status"] == "pending_confirmation"
            return ToolResponse("草稿已就绪，请确认。", [])

    monkeypatch.setattr(conversations, "OpenAICompatibleChatProvider", Model)
    events, _ = send(owner, conversation, model["id"], query="帮我制作会议待办插件")
    assert events[-1].json()["status"] == "completed", events[-1].json()
    markers = [event.json()["plugin_install_preview_id"] for event in events if event.event == "tool_result"
               and "plugin_install_preview_id" in event.json()]
    assert len(markers) == 1
    history = owner.get(f"/conversations/{conversation}").json()["messages"][-1]["tool_events"]
    assert history[-1]["plugin_install_preview_id"] == markers[0]
    assert not list(db.scalars(select(WorkspacePlugin)))
    review = owner.get(f"{BASE}/previews/{markers[0]}").json()
    assert review["status"] == "pending"
    assert install(owner, review).status_code == 200
