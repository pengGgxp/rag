"""工作区 Skill 列表与按路径详情的接口回归。

覆盖三件事：``GET /agent/skills`` 先补齐预置 Skill 再返回发现结果（不再做
文件台账全量对账）；``GET /agent/skills/by-path`` 只接受 ``.skills/...`` 下的
真实 ``SKILL.md``，可用历史当前键解析并返回可编辑的真实 UUID 与修订；
符号链接、越权、删除与外部重建都保持既有资源语义。
"""
import sys
import types
from uuid import UUID

import pytest
from sqlalchemy import func, select

from app.files import shared as shared_resources
from app.models import WorkspaceFile, WorkspaceFileVersion
from test_auth import accounts, register
from test_resources import access_for, resource_store
from test_shared_providers import setup_site


def manifest(name="sample", description="整理资料", body="正文"):
    return f"---\nname: {name}\ndescription: {description}\n---\n{body}\n"


def write(client, path, content):
    response = client.put("/files", json={"path": path, "content": content,
        "content_type": "text/markdown"})
    assert response.status_code == 200, response.text
    return response.json()


def by_path(client, path):
    return client.get("/agent/skills/by-path", params={"path": path})


class CountingStore:
    """记录详情链路对单个对象的 HEAD 与条件读取次数。"""

    def __init__(self, base, *, error=None):
        self.base, self.error = base, error
        self.heads, self.ranges = [], []

    def __getattr__(self, name):
        return getattr(self.base, name)

    def head(self, key):
        self.heads.append(key)
        return self.base.head(key)

    def get_range(self, key, start, end, *, etag=None):
        self.ranges.append((key, start, end, etag))
        if self.error is not None:
            raise self.error
        return self.base.objects[key][start:end + 1]


def real_new_account(monkeypatch):
    """让统一的 accounts 夹具在本测试里按真实新账号写入待初始化状态。"""
    from app.models import SkillPresetInitialization
    from app.skills import presets
    def note_new_account(db, user_id):
        db.add(SkillPresetInitialization(user_id=user_id, status="pending", receipt={}))
    monkeypatch.setattr(presets, "note_new_account", note_new_account)


def rows(db, user_id, path=None):
    query = select(WorkspaceFile).where(WorkspaceFile.owner_user_id == user_id)
    if path is not None:
        query = query.where(WorkspaceFile.path == path)
    return db.scalars(query).all()


def test_listing_initializes_presets_then_returns_discovery_contract(accounts, monkeypatch):
    client, db, _ = setup_site(accounts, monkeypatch)
    events = []
    catalog = [{"path": ".skills/demo/SKILL.md", "manifest_path": ".skills/demo/SKILL.md",
        "directory": ".skills/demo", "name": "demo", "description": "", "manifest_error": None,
        "size_bytes": 24, "etag": "etag-demo"}]
    import app.skills as skills_package
    from app.skills import discovery

    fake = types.ModuleType("app.skills.presets")
    def remember(step):
        def call(db_arg, access_arg):
            events.append((step, id(db_arg), str(access_arg.user_id)))
            return {"status": "noop"}
        return call
    fake.ensure_presets = remember("ensure")
    fake.try_ensure_presets = remember("try")
    monkeypatch.setitem(sys.modules, "app.skills.presets", fake)
    monkeypatch.setattr(skills_package, "presets", fake, raising=False)
    monkeypatch.setattr(discovery, "list_workspace_skills",
        lambda db_arg, access_arg: events.append(
            ("list", id(db_arg), str(access_arg.user_id))) or catalog, raising=False)
    monkeypatch.setattr(shared_resources, "refresh_index",
        lambda *args, **kwargs: pytest.fail("列表不应触发文件台账全量对账"))

    response = client.get("/agent/skills")

    assert response.status_code == 200, response.text
    assert response.json() == catalog
    order = [step for step, _, _ in events]
    assert order in (["ensure", "list"], ["try", "list"]), order
    assert events[0][1:] == events[1][1:]


def test_by_path_route_is_declared_before_the_uuid_route():
    from app.main import app
    paths = [route.path for route in app.routes]

    assert paths.index("/agent/skills/by-path") < paths.index("/agent/skills/{identifier}")
    by_path_route = app.routes[paths.index("/agent/skills/by-path")]
    assert by_path_route.methods == {"GET"}


def test_new_account_receives_two_presets_on_first_list(
        accounts, monkeypatch, resource_store):
    real_new_account(monkeypatch)
    client, db, _ = setup_site(accounts, monkeypatch)
    access = access_for(client, db)
    from app.models import SkillPresetInitialization
    state = db.get(SkillPresetInitialization, access.user_id, populate_existing=True)
    assert state is not None and state.status == "pending"
    store = shared_resources.backend(db)
    assert not store.objects

    first = client.get("/agent/skills")

    assert first.status_code == 200, first.text
    paths = {item["manifest_path"] for item in first.json()}
    assert len(paths) == 2
    assert paths == {".skills/资料归纳/SKILL.md", ".skills/行动项整理/SKILL.md"}
    objects = set(store.objects)
    assert len(objects) == 2
    assert db.get(SkillPresetInitialization, access.user_id, populate_existing=True).status == "completed"
    assert {item["manifest_path"] for item in client.get("/agent/skills").json()} == paths
    assert set(store.objects) == objects


def test_listing_still_returns_workspace_skills_when_preset_initialization_fails(
        accounts, monkeypatch):
    client, db, _ = setup_site(accounts, monkeypatch)
    from fastapi import HTTPException
    from app.skills import discovery, presets
    catalog = [{"path": ".skills/kept/SKILL.md", "manifest_path": ".skills/kept/SKILL.md",
        "directory": ".skills/kept", "name": "kept", "description": "", "manifest_error": None,
        "size_bytes": 10, "etag": None}]
    def unavailable(db_arg, access_arg):
        raise HTTPException(503, "文件存储暂时不可用")
    monkeypatch.setattr(presets, "ensure_presets", unavailable)
    monkeypatch.setattr(discovery, "list_workspace_skills",
        lambda db_arg, access_arg: catalog, raising=False)

    response = client.get("/agent/skills")

    assert response.status_code == 200, response.text
    assert response.json() == catalog


def test_listing_reads_real_objects_without_full_reconcile(accounts, monkeypatch, resource_store):
    client, db, _ = setup_site(accounts, monkeypatch)
    write(client, ".skills/real/SKILL.md", manifest("real", "真实", "来自对象存储"))
    monkeypatch.setattr(shared_resources, "refresh_index",
        lambda *args, **kwargs: pytest.fail("列表不应触发文件台账全量对账"))

    response = client.get("/agent/skills")

    assert response.status_code == 200, response.text
    item = next(entry for entry in response.json()
        if entry["manifest_path"] == ".skills/real/SKILL.md")
    assert item["name"] == "real"
    assert item["description"] == "真实"
    assert "id" not in item


@pytest.mark.parametrize("path,status", [
    ("notes/SKILL.md", 404),
    (".skills/demo/notes.md", 404),
    (".skills", 404),
    ("SKILL.md", 404),
    (".skills/missing/SKILL.md", 404),
    ("../escape/.skills/x/SKILL.md", 422),
    (".skills/../notes/SKILL.md", 422),
    ("", 422),
])
def test_by_path_rejects_non_manifest_locations_without_ledger_writes(
        accounts, monkeypatch, resource_store, path, status):
    client, db, _ = setup_site(accounts, monkeypatch)
    access = access_for(client, db)
    write(client, ".skills/demo/notes.md", "notes")
    outside = write(client, "notes/SKILL.md", manifest("outside"))
    before = {row.id for row in rows(db, access.user_id)}

    response = by_path(client, path)

    assert response.status_code == status, response.text
    assert {row.id for row in rows(db, access.user_id)} == before
    assert str(outside["id"]) in {str(identifier) for identifier in before}


def test_by_path_returns_existing_uuid_body_and_revision_accepted_by_put(
        accounts, monkeypatch, resource_store):
    client, db, _ = setup_site(accounts, monkeypatch)
    access = access_for(client, db)
    path = ".skills/demo/SKILL.md"
    text = manifest("demo", "演示", "原始正文")
    created = write(client, path, text)

    response = by_path(client, path)

    assert response.status_code == 200, response.text
    detail = response.json()
    assert detail["id"] == created["id"]
    assert detail["path"] == path
    assert detail["manifest_path"] == path
    assert detail["directory"] == ".skills/demo"
    assert detail["name"] == "demo"
    assert detail["description"] == "演示"
    assert detail["markdown"] == text
    assert detail["version"] == 1
    assert detail["revision"] == created["revision"]
    assert detail["download_url"] == f"/resources/{created['id']}/download"
    assert detail["availability"] == "available"
    assert "manifest_error" in detail and detail["manifest_error"] is None
    assert "url" not in detail
    assert detail["size_bytes"] == len(text.encode())
    assert detail["sha256"] == created["sha256"]

    absolute = by_path(client, "/home/user/workspace/" + path).json()
    assert absolute["id"] == detail["id"] and absolute["markdown"] == text

    same = client.get(f"/agent/skills/{detail['id']}").json()
    assert (same["id"], same["markdown"], same["revision"]) == (
        detail["id"], detail["markdown"], detail["revision"])
    assert [item["path"] for item in client.get(f"/agent/skills/{detail['id']}/files").json()] == [path]
    assert client.get(detail["download_url"]).content == text.encode()

    updated_text = manifest("demo", "演示", "修改后的正文")
    updated = client.put(f"/agent/skills/{detail['id']}",
        json={"content": updated_text, "version": 1, "revision": detail["revision"]})
    assert updated.status_code == 200, updated.text
    assert updated.json()["revision"] != detail["revision"]
    assert by_path(client, path).json()["markdown"] == updated_text
    stale = client.put(f"/agent/skills/{detail['id']}",
        json={"content": text, "version": 1, "revision": detail["revision"]})
    assert stale.status_code == 409


def test_by_path_resolves_only_the_real_manifest_case(accounts, monkeypatch, resource_store):
    client, db, _ = setup_site(accounts, monkeypatch)
    text = manifest("case")
    write(client, ".skills/case/skill.md", text)

    assert by_path(client, ".skills/case/skill.md").json()["id"]
    assert by_path(client, ".skills/case/SKILL.md").status_code == 404
    listed = client.get("/agent/skills")
    assert listed.status_code == 200, listed.text
    assert [item["manifest_path"] for item in listed.json()] == [".skills/case/skill.md"]
    assert by_path(client, listed.json()[0]["manifest_path"]).status_code == 200


def test_listed_manifest_paths_open_through_by_path(accounts, monkeypatch, resource_store):
    client, db, _ = setup_site(accounts, monkeypatch)
    text = manifest("roundtrip", "往返", "列表路径可直接打开")
    created = write(client, ".skills/roundtrip/SKILL.md", text)

    listed = client.get("/agent/skills")

    assert listed.status_code == 200, listed.text
    entry = next(item for item in listed.json() if item["path"].endswith("/roundtrip/SKILL.md"))
    assert entry["manifest_path"] == ".skills/roundtrip/SKILL.md"
    assert entry["directory"] == ".skills/roundtrip"
    assert entry["name"] == "roundtrip"
    assert entry["description"] == "往返"
    assert entry["manifest_error"] is None
    assert "id" not in entry
    detail = by_path(client, entry["manifest_path"])
    assert detail.status_code == 200, detail.text
    assert detail.json()["id"] == created["id"]
    assert detail.json()["markdown"] == text


def test_by_path_registers_external_manifest_once_and_tracks_external_edits(
        accounts, monkeypatch, resource_store):
    client, db, _ = setup_site(accounts, monkeypatch)
    access = access_for(client, db)
    store = shared_resources.backend(db)
    path = ".skills/external/SKILL.md"
    key = shared_resources.object_key(access.user_id, path)
    original = manifest("external", "外部", "第一版")
    store.objects[key] = original.encode()
    assert rows(db, access.user_id, path) == []

    first = by_path(client, path)
    assert first.status_code == 200, first.text
    detail = first.json()
    row = db.get(WorkspaceFile, UUID(detail["id"]))
    assert row is not None and row.path == path and row.owner_user_id == access.user_id
    assert len(rows(db, access.user_id, path)) == 1
    assert detail["markdown"] == original
    assert detail["revision"]
    assert client.get(f"/agent/skills/{detail['id']}").json()["markdown"] == original
    assert [item["path"] for item in client.get(
        f"/agent/skills/{detail['id']}/files").json()] == [path]
    assert client.get(detail["download_url"]).content == original.encode()

    assert by_path(client, path).json()["id"] == detail["id"]
    db.expire_all()
    assert len(rows(db, access.user_id, path)) == 1

    edited = manifest("external", "外部", "第二版更长")
    store.objects[key] = edited.encode()
    db.expire_all()
    changed = by_path(client, path)
    assert changed.status_code == 200, changed.text
    changed = changed.json()
    assert changed["id"] == detail["id"]
    assert changed["markdown"] == edited
    assert changed["size_bytes"] == len(edited.encode())
    assert changed["revision"] != detail["revision"]

    updated_text = manifest("external", "外部", "通过接口修改")
    updated = client.put(f"/agent/skills/{changed['id']}",
        json={"content": updated_text, "version": 1, "revision": changed["revision"]})
    assert updated.status_code == 200, updated.text
    assert store.objects[key] == updated_text.encode()


def test_by_path_reads_historical_current_key_and_keeps_it_for_edits(
        accounts, monkeypatch, resource_store):
    client, db, _ = setup_site(accounts, monkeypatch)
    access = access_for(client, db)
    store = shared_resources.backend(db)
    path = ".skills/history/SKILL.md"
    text = manifest("history", "历史", "旧键正文")
    legacy_key = f"workspaces/{access.user_id}/resource-directory/{path}"
    store.objects[legacy_key] = text.encode()
    row = WorkspaceFile(account_id=access.user_id, owner_user_id=access.user_id, path=path,
        content_type="text/markdown", size_bytes=len(text.encode()), content_hash="",
        current_version=1, created_by=access.user_id, updated_by=access.user_id)
    db.add(row)
    db.flush()
    db.add(WorkspaceFileVersion(file_id=row.id, account_id=access.user_id, version=1,
        object_key=legacy_key, content_type="text/markdown", size_bytes=len(text.encode()),
        content_hash="", created_by=access.user_id))
    db.commit()

    response = by_path(client, path)

    assert response.status_code == 200, response.text
    detail = response.json()
    assert detail["id"] == str(row.id)
    assert detail["path"] == path
    assert detail["markdown"] == text
    listed = client.get("/agent/skills")
    assert listed.status_code == 200, listed.text
    entry = next(item for item in listed.json() if item["path"] == path)
    assert entry["id"] == str(row.id)
    assert entry["manifest_path"] == path
    canonical = shared_resources.object_key(access.user_id, path)
    assert canonical not in store.objects
    updated_text = manifest("history", "历史", "旧键修改")
    updated = client.put(f"/agent/skills/{detail['id']}",
        json={"content": updated_text, "version": 1, "revision": detail["revision"]})
    assert updated.status_code == 200, updated.text
    assert store.objects[legacy_key] == updated_text.encode()
    assert canonical not in store.objects


def test_canonical_object_wins_over_historical_current_key_and_keeps_it(
        accounts, monkeypatch, resource_store):
    client, db, _ = setup_site(accounts, monkeypatch)
    access = access_for(client, db)
    store = shared_resources.backend(db)
    path = ".skills/conflict/SKILL.md"
    canonical_key = shared_resources.object_key(access.user_id, path)
    legacy_key = f"workspaces/{access.user_id}/resource-directory/{path}"
    legacy_text = manifest("conflict", "旧键", "不应再返回")
    canonical_text = manifest("conflict", "canonical", "真实对象正文")
    store.objects[legacy_key] = legacy_text.encode()
    store.objects[canonical_key] = canonical_text.encode()
    row = WorkspaceFile(account_id=access.user_id, owner_user_id=access.user_id, path=path,
        content_type="text/markdown", size_bytes=len(legacy_text.encode()), content_hash="",
        current_version=1, created_by=access.user_id, updated_by=access.user_id)
    db.add(row)
    db.flush()
    version = WorkspaceFileVersion(file_id=row.id, account_id=access.user_id, version=1,
        object_key=legacy_key, content_type="text/markdown", size_bytes=len(legacy_text.encode()),
        content_hash="", created_by=access.user_id)
    db.add(version)
    db.commit()

    listed = client.get("/agent/skills")

    assert listed.status_code == 200, listed.text
    entry = next(item for item in listed.json() if item["path"] == path)
    assert entry["description"] == "canonical"
    assert "id" not in entry
    detail = by_path(client, path)
    assert detail.status_code == 200, detail.text
    assert detail.json()["id"] == str(row.id)
    assert detail.json()["markdown"] == canonical_text
    db.expire_all()
    version = db.get(WorkspaceFileVersion, version.id)
    assert version.mounted_object_key == canonical_key
    assert version.object_key == legacy_key
    assert client.get(f"/resources/{row.id}/download").content == canonical_text.encode()
    updated_text = manifest("conflict", "canonical", "编辑后")
    updated = client.put(f"/agent/skills/{row.id}",
        json={"content": updated_text, "version": 1, "revision": detail.json()["revision"]})
    assert updated.status_code == 200, updated.text
    assert store.objects[canonical_key] == updated_text.encode()
    assert store.objects[legacy_key] == legacy_text.encode()


def test_by_path_heads_once_and_reads_the_body_conditionally(
        accounts, monkeypatch, resource_store):
    client, db, _ = setup_site(accounts, monkeypatch)
    access = access_for(client, db)
    path = ".skills/conditional/SKILL.md"
    text = manifest("conditional", "条件", "在 HEAD 版本上读取")
    created = write(client, path, text)
    base = shared_resources.backend(db)
    counted = CountingStore(base)
    monkeypatch.setattr(shared_resources, "backend", lambda _db: counted)

    response = by_path(client, path)

    assert response.status_code == 200, response.text
    assert response.json()["id"] == created["id"]
    assert response.json()["markdown"] == text
    key = shared_resources.object_key(access.user_id, path)
    assert counted.heads == [key]
    assert counted.ranges == [(key, 0, len(text.encode()) - 1, base.head(key)["ETag"])]


@pytest.mark.parametrize("kind,status", [("missing", 404), ("changed", 409), ("unknown", 503)])
def test_by_path_maps_conditional_read_failures(accounts, monkeypatch, resource_store, kind, status):
    from app.infra.oss_storage import RangeChanged, RangeMissing
    errors = {"missing": RangeMissing(), "changed": RangeChanged(), "unknown": RuntimeError("boom")}
    client, db, _ = setup_site(accounts, monkeypatch)
    path = ".skills/race/SKILL.md"
    write(client, path, manifest("race", "竞争", "并发修改"))
    base = shared_resources.backend(db)
    counted = CountingStore(base, error=errors[kind])
    monkeypatch.setattr(shared_resources, "backend", lambda _db: counted)

    response = by_path(client, path)

    assert response.status_code == status, response.text


def test_by_path_rejects_symlinked_manifest_and_does_not_register_it(
        accounts, monkeypatch, resource_store):
    client, db, _ = setup_site(accounts, monkeypatch)
    access = access_for(client, db)
    store = shared_resources.backend(db)
    path = ".skills/link/SKILL.md"
    key = shared_resources.object_key(access.user_id, path)
    store.objects[key] = manifest("link").encode()
    original = store.head
    def head(value):
        metadata = original(value)
        return {**metadata, "Type": "Symlink"} if value == key and metadata else metadata
    monkeypatch.setattr(store, "head", head)

    response = by_path(client, path)

    assert response.status_code == 422, response.text
    assert rows(db, access.user_id, path) == []


def test_existing_uuid_detail_also_rejects_a_symlinked_manifest(
        accounts, monkeypatch, resource_store):
    client, db, _ = setup_site(accounts, monkeypatch)
    access = access_for(client, db)
    store = shared_resources.backend(db)
    path = ".skills/relinked/SKILL.md"
    created = write(client, path, manifest("relinked"))
    key = shared_resources.object_key(access.user_id, path)
    original = store.head
    def head(value):
        metadata = original(value)
        return {**metadata, "Type": "Symlink"} if value == key and metadata else metadata
    monkeypatch.setattr(store, "head", head)

    assert by_path(client, path).status_code == 422
    assert client.get(f"/agent/skills/{created['id']}").status_code == 422
    db.expire_all()
    assert db.get(WorkspaceFile, UUID(created["id"])).deleted_at is None


def test_by_path_applies_manifest_size_bound_before_returning_body(
        accounts, monkeypatch, resource_store):
    from app.skills import files as skill_files
    client, db, _ = setup_site(accounts, monkeypatch)
    monkeypatch.setattr(skill_files, "MAX_FILE_BYTES", 32)
    path = ".skills/large/SKILL.md"
    write(client, path, manifest("large", "大", "x" * 64))

    response = by_path(client, path)

    assert response.status_code == 413, response.text
    assert db.scalar(select(func.count()).select_from(WorkspaceFile)) == 1


def test_deleted_manifest_requires_confirmation_and_external_rebuild_gets_new_identity(
        accounts, monkeypatch, resource_store):
    client, db, _ = setup_site(accounts, monkeypatch)
    access = access_for(client, db)
    store = shared_resources.backend(db)
    path = ".skills/recreate/SKILL.md"
    created = write(client, path, manifest("recreate", "重建", "旧副本"))

    assert client.delete(f"/agent/skills/{created['id']}").status_code == 204
    assert by_path(client, path).status_code == 404
    assert client.get(f"/agent/skills/{created['id']}").status_code == 404

    store.objects[shared_resources.object_key(access.user_id, path)] = manifest(
        "recreate", "重建", "外部重建").encode()
    rebuilt = by_path(client, path)
    assert rebuilt.status_code == 200, rebuilt.text
    assert rebuilt.json()["id"] != created["id"]
    assert rebuilt.json()["markdown"] == manifest("recreate", "重建", "外部重建")
    db.expire_all()
    old = db.get(WorkspaceFile, UUID(created["id"]))
    assert old is not None and old.deleted_at is not None


def test_by_path_preserves_permissions_and_uuid_links(accounts, monkeypatch, resource_store):
    client, db, _ = setup_site(accounts, monkeypatch)
    access = access_for(client, db)
    path = ".skills/private/SKILL.md"
    created = write(client, path, manifest("private", "私有", "仅所有者"))
    (_, outsider, anonymous), _ = accounts
    register(outsider, "workspace-skill-outsider@example.com")
    outsider_access = access_for(outsider, db)

    assert by_path(outsider, path).status_code == 404
    assert rows(db, outsider_access.user_id, path) == []
    assert rows(db, access.user_id, path) != []
    assert anonymous.get("/agent/skills/by-path", params={"path": path}).status_code == 401
    assert anonymous.get("/agent/skills").status_code == 401
    assert outsider.get(f"/agent/skills/{created['id']}").status_code == 404
    assert outsider.get(f"/resources/{created['id']}/download").status_code == 404
    assert client.get(f"/resources/{created['id']}/download").content == manifest(
        "private", "私有", "仅所有者").encode()
