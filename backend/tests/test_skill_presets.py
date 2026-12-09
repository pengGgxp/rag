"""新账号一次性预置 Skill 的回归测试。

覆盖：两条纯文本模板、统一建号路径的持久 pending、登录后 best-effort 初始化、
既有账号不补发、重复调用稳定回执、文件存在时不覆盖、失败保持 pending 可重试、
用户删除后不复活，以及业务权限错误不被 best-effort 包装吞掉。
"""
from uuid import UUID, uuid4

import pytest
from fastapi import HTTPException
from sqlalchemy import select

from app.files import shared
from app.files import mutations
from app.identity import auth
from app.models import SkillPresetInitialization, WorkspaceFile
from app.skills import files as skill_files
from app.skills import presets
from app.skills.discovery import parse
from test_auth import PASSWORD, register
from test_cloud_computer_mount import MemoryMount


@pytest.fixture
def legacy_skill_accounts():
    """本文件显式 opt-in 真实新账号状态，不抑制 pending 初始化记录。"""
    yield


@pytest.fixture
def preset_store(monkeypatch):
    """挂载一个内存对象存储，预置初始化只写它，不访问外部服务。"""
    store = MemoryMount()
    monkeypatch.setattr(shared, "backend", lambda _db: store)
    return store


class BrokenStore:
    """模拟对象存储不可用。"""

    def __init__(self):
        self.calls = 0

    def iter_objects(self, prefix=None):
        self.calls += 1
        raise RuntimeError("storage unavailable")


def access_of(client, db):
    from app.models import LoginSession
    session = db.get(LoginSession, auth.digest(client.cookies.get(auth.COOKIE)), populate_existing=True)
    return auth.Access(session.user_id, session.token_hash)


def pending_account(db):
    """模拟统一建号路径刚创建、尚未进入首次使用的账号。"""
    user = auth.create_user(db, f"pending-{uuid4().hex}@example.com", "预置测试")
    db.commit()
    return auth.Access(user.id, "test-session-hash"), user


def test_presets_are_two_small_pure_text_manifests():
    assert [preset.name for preset in presets.PRESETS] == ["资料归纳", "行动项整理"]
    for preset in presets.PRESETS:
        files = {"SKILL.md": preset.markdown.encode("utf-8")}
        skill_files.validate_files(files)  # 只接受 UTF-8 纯文本清单，不附脚本
        loaded = parse(preset.markdown, "SKILL.md")
        assert loaded["name"] == preset.name
        assert loaded["description"] == preset.description
        assert loaded["manifest_error"] is None
        assert len(files["SKILL.md"]) < 4096
        assert preset.manifest_path == f".skills/{preset.name}/SKILL.md"
        assert preset.directory.startswith(".skills/")


def test_create_user_records_pending_inside_registration_transaction(accounts):
    (_, _, _), db = accounts
    user = auth.create_user(db, f"tx-{uuid4().hex}@example.com", "事务内账号", PASSWORD)
    state = db.get(SkillPresetInitialization, user.id)
    assert state is not None and state.status == presets.PENDING
    db.rollback()
    assert db.get(SkillPresetInitialization, user.id) is None


def test_first_workspace_read_seeds_two_presets_once(accounts, preset_store):
    (owner, _, _), db = accounts
    signed = register(owner)
    identity = UUID(signed["user"]["id"])
    state = db.get(SkillPresetInitialization, identity, populate_existing=True)
    # 注册只落持久 pending，不接触对象存储；初始化发生在认证后的首次工作区读取。
    assert state.status == presets.PENDING and state.attempts == 0
    assert preset_store.objects == {}
    created = presets.ensure_presets(db, access_of(owner, db))
    assert created["status"] == "created"
    state = db.get(SkillPresetInitialization, identity, populate_existing=True)
    assert state.status == presets.COMPLETED
    assert state.attempts == 1
    rows = db.scalars(select(WorkspaceFile).where(WorkspaceFile.owner_user_id == identity,
        WorkspaceFile.deleted_at.is_(None))).all()
    assert {row.path for row in rows} == {preset.manifest_path for preset in presets.PRESETS}
    prefix = shared.prefix(identity)
    for preset in presets.PRESETS:
        assert preset_store.objects[prefix + preset.manifest_path] == preset.markdown.encode("utf-8")
    receipt = dict(state.receipt)
    # 已完成账号不再访问对象存储：故障存储下仍返回同一份稳定回执。
    access = access_of(owner, db)
    original = shared.backend
    shared.backend = lambda _db: BrokenStore()
    try:
        again = presets.ensure_presets(db, access)
    finally:
        shared.backend = original
    assert again["status"] == "noop" and again["reason"] == "already_initialized"
    assert again["receipt"] == receipt
    assert len(preset_store.objects) == 2


def test_existing_account_is_never_seeded(accounts, preset_store, monkeypatch):
    (owner, _, _), db = accounts
    monkeypatch.setattr(presets, "note_new_account", lambda *_args: None)
    signed = register(owner)
    identity = UUID(signed["user"]["id"])
    assert db.get(SkillPresetInitialization, identity) is None
    assert preset_store.objects == {}
    result = presets.ensure_presets(db, access_of(owner, db))
    assert result["status"] == "noop" and result["reason"] == "existing_account"
    assert preset_store.objects == {}


def test_market_snapshot_uses_current_published_bytes_and_skips_unpublished(accounts, preset_store):
    from app.models import SiteSkill, SiteSkillFile

    (owner, _, _), db = accounts
    current = SiteSkill(name="Current", description="", markdown="---\nname: Current\n---\n旧正文",
                        market_name_key="current", auto_install_on_signup=True,
                        files=[SiteSkillFile(path="asset.bin", content=b"\x00\xff")])
    skipped = SiteSkill(name="Skipped", description="", markdown="---\nname: Skipped\n---\n",
                        market_name_key="skipped", auto_install_on_signup=True)
    db.add_all([current, skipped])
    db.commit()
    signed = register(owner)
    identity = UUID(signed["user"]["id"])
    state = db.get(SkillPresetInitialization, identity)
    assert state.receipt["market_skill_ids"] == [str(current.id), str(skipped.id)]
    assert preset_store.objects == {}
    assert owner.get("/agent/skills/market").status_code == 200
    assert preset_store.objects == {}
    current.auto_install_on_signup = False
    current.markdown = "\ufeff---\r\nname: Current\r\n---\r\n新正文\r\n\r\n"
    current.version += 1
    skipped.market_name_key = None
    db.commit()
    listed = owner.get("/agent/skills")
    assert listed.status_code == 200
    assert {item["name"] for item in listed.json()} == {"Current", "资料归纳", "行动项整理"}
    assert preset_store.objects[shared.object_key(identity, ".skills/Current/SKILL.md")] == current.markdown.encode()
    assert preset_store.objects[shared.object_key(identity, ".skills/Current/asset.bin")] == b"\x00\xff"
    db.refresh(state)
    assert state.status == presets.COMPLETED
    assert state.receipt["market_skipped"] == [{"id": str(skipped.id), "reason": "unavailable"}]


def test_initialization_skips_existing_directory_without_overwrite(accounts, preset_store):
    (_, _, _), db = accounts
    access, user = pending_account(db)
    custom = "---\nname: 资料归纳\ndescription: 用户自己的定义\n---\nmy own notes".encode("utf-8")
    path = presets.PRESETS[0].manifest_path
    mutations.save_files(db, access, {path: (custom, "text/markdown")})
    result = presets.ensure_presets(db, access)
    assert result["status"] == "created"
    assert result["receipt"]["skipped"] == ["material-summary"]
    assert result["receipt"]["created"] == ["action-items"]
    assert preset_store.objects[shared.object_key(user.id, path)] == custom
    assert {row.path for row in db.scalars(select(WorkspaceFile).where(
        WorkspaceFile.owner_user_id == user.id, WorkspaceFile.deleted_at.is_(None)))} == {
            path, presets.PRESETS[1].manifest_path}
    assert db.get(SkillPresetInitialization, user.id).status == presets.COMPLETED


def test_initialization_with_all_directories_present_completes_without_write(accounts, preset_store):
    (_, _, _), db = accounts
    access, user = pending_account(db)
    custom = {}
    for preset in presets.PRESETS:
        custom[preset.manifest_path] = f"---\nname: {preset.name}\ndescription: 用户定义\n---\nkeep".encode("utf-8")
    mutations.save_files(db, access, {path: (data, "text/markdown") for path, data in custom.items()})
    result = presets.ensure_presets(db, access)
    assert result["status"] == "noop" and result["reason"] == "already_present"
    assert result["receipt"]["created"] == []
    assert result["receipt"]["skipped"] == [preset.key for preset in presets.PRESETS]
    for path, data in custom.items():
        assert preset_store.objects[shared.object_key(user.id, path)] == data
    state = db.get(SkillPresetInitialization, user.id, populate_existing=True)
    assert state.status == presets.COMPLETED and state.attempts == 1


def test_failed_initialization_stays_pending_and_retries(accounts, preset_store, monkeypatch):
    (_, _, _), db = accounts
    access, user = pending_account(db)
    with monkeypatch.context() as patch:
        patch.setattr(mutations, "check_capacity",
                      lambda *_args, **_kwargs: (_ for _ in ()).throw(
                          HTTPException(413, "存储空间不足，请清理文件或购买额外空间")))
        with pytest.raises(HTTPException) as failure:
            presets.ensure_presets(db, access)
    assert failure.value.status_code == 413
    state = db.get(SkillPresetInitialization, user.id, populate_existing=True)
    assert state.status == presets.PENDING
    assert state.attempts == 1
    assert state.last_error == "存储空间不足，预置 Skill 暂未创建"
    assert preset_store.objects == {}
    result = presets.ensure_presets(db, access)
    assert result["status"] == "created"
    state = db.get(SkillPresetInitialization, user.id, populate_existing=True)
    assert state.status == presets.COMPLETED and state.attempts == 2
    assert len(preset_store.objects) == 2


def test_completed_presets_are_not_recreated_after_user_deletion(accounts, preset_store, monkeypatch):
    (owner, _, _), db = accounts
    register(owner)
    access = access_of(owner, db)
    assert presets.ensure_presets(db, access)["status"] == "created"  # 首次工作区读取初始化
    target = presets.PRESETS[0]
    deleted_key = shared.object_key(access.user_id, target.manifest_path)
    preview = mutations.delete_preview(db, access, [target.directory])
    mutations.delete(db, access, [target.directory], confirmation=preview["confirmation"])
    assert deleted_key not in preset_store.objects
    remaining = {row.path for row in db.scalars(select(WorkspaceFile).where(
        WorkspaceFile.owner_user_id == access.user_id, WorkspaceFile.deleted_at.is_(None)))}
    assert remaining == {presets.PRESETS[1].manifest_path}
    # 已完成状态决定不再重建：即使存储故障也不会重新写入被删除的一份。
    monkeypatch.setattr(shared, "backend", lambda _db: BrokenStore())
    result = presets.ensure_presets(db, access)
    assert result["status"] == "noop" and result["reason"] == "already_initialized"
    assert deleted_key not in preset_store.objects
    assert {row.path for row in db.scalars(select(WorkspaceFile).where(
        WorkspaceFile.owner_user_id == access.user_id, WorkspaceFile.deleted_at.is_(None)))} == remaining


def test_registration_never_contacts_storage_and_retries_on_first_read(accounts, monkeypatch):
    (owner, _, _), db = accounts
    broken = BrokenStore()
    monkeypatch.setattr(shared, "backend", lambda _db: broken)
    signed = register(owner)  # 存储故障不影响注册与登录，且注册路径不访问存储
    identity = UUID(signed["user"]["id"])
    assert broken.calls == 0
    state = db.get(SkillPresetInitialization, identity, populate_existing=True)
    assert state.status == presets.PENDING and state.attempts == 0
    store = MemoryMount()
    monkeypatch.setattr(shared, "backend", lambda _db: store)
    result = presets.ensure_presets(db, access_of(owner, db))
    assert result["status"] == "created"
    assert len(store.objects) == 2
    assert db.get(SkillPresetInitialization, identity, populate_existing=True).status == presets.COMPLETED


def test_try_ensure_presets_swallows_operational_failure_but_not_permission(accounts, monkeypatch):
    (_, _, _), db = accounts
    access, user = pending_account(db)
    monkeypatch.setattr(shared, "backend", lambda _db: None)
    assert presets.try_ensure_presets(db, access) is None
    state = db.get(SkillPresetInitialization, user.id, populate_existing=True)
    assert state.status == presets.PENDING and state.attempts == 1
    monkeypatch.setattr(presets, "ensure_presets",
                        lambda *_args, **_kwargs: (_ for _ in ()).throw(HTTPException(403, "无权访问")))
    with pytest.raises(HTTPException) as failure:
        presets.try_ensure_presets(db, access)
    assert failure.value.status_code == 403
