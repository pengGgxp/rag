"""统一工作区 Skill 后的平台源包与资源库回归。"""
pytest_plugins = ["test_resources"]

from uuid import UUID

from sqlalchemy import select

from app.files import workspace as workspace_files

from app.identity import auth
from app.models import SiteSkill, SiteSkillFile, WorkspaceSkillInstall
from test_auth import register
from test_shared_providers import setup_site
from test_resources import resource_store


def platform_skill(db, user_id):
    row = SiteSkill(name="报告助手", description="生成报告", markdown="请先读取资料。", enabled=True,
                    created_by=user_id, updated_by=user_id,
                    files=[SiteSkillFile(path="scripts/report.py", content=b"print('ok')")])
    db.add(row)
    db.commit()
    return row


def access_for(client, db):
    session = db.get(auth.LoginSession, auth.digest(client.cookies.get(auth.COOKIE)))
    return auth.get_access(session)


def test_retired_catalog_keeps_admin_package_and_existing_workspace_copy(accounts, monkeypatch, resource_store):
    owner, db, _ = setup_site(accounts, monkeypatch)
    skill = platform_skill(db, UUID(owner.get("/auth/me").json()["user"]["id"]))
    actor = access_for(owner, db)
    path = ".skills/report/SKILL.md"
    changed = "---\nname: 报告助手\n---\n用户修改过的副本".encode()
    root = workspace_files._save_bytes(actor.user_id, actor, db, path, changed, "text/markdown")
    assert owner.get("/agent/skills/platform").status_code in (404, 422)
    assert owner.get(f"/agent/skills/platform/{skill.id}/download").status_code == 404
    assert owner.post(f"/agent/skills/platform/{skill.id}/install").status_code == 404
    assert owner.get(f"/site/admin/skills/{skill.id}").status_code == 200
    assert db.scalar(select(WorkspaceSkillInstall).where(WorkspaceSkillInstall.site_skill_id == skill.id)) is None
    assert path in {item["manifest_path"] for item in owner.get("/agent/skills").json()}
    assert owner.get(f"/resources/{root['id']}/download").content == changed


def test_workspace_skills_are_independent_of_other_accounts_and_admin_packages(accounts, monkeypatch, resource_store):
    owner, db, _ = setup_site(accounts, monkeypatch)
    skill = platform_skill(db, UUID(owner.get("/auth/me").json()["user"]["id"]))
    (_, member, _), _ = accounts
    register(member, "issue100-viewer@example.com")
    assert member.get(f"/site/admin/skills/{skill.id}").status_code == 403
    path = ".skills/member-only/SKILL.md"
    actor = access_for(member, db)
    workspace_files._save_bytes(actor.user_id, actor, db, path, b"---\nname: member\n---\n", "text/markdown")
    assert path in {item["manifest_path"] for item in member.get("/agent/skills").json()}
    assert path not in {item["manifest_path"] for item in owner.get("/agent/skills").json()}


def test_market_publication_install_and_unpublish_preserve_user_bytes(accounts, monkeypatch, resource_store):
    from uuid import uuid4

    owner, db, _ = setup_site(accounts, monkeypatch)
    (_, member, _), _ = accounts
    register(member, "market-viewer@example.com")
    raw = "\ufeff---\r\nname: Manifest Identity\r\ndescription: 内部清单简介\r\n---\r\n\r\n正文\r\n\r\n"
    body = {"name": "Test Market", "description": "验收", "markdown": raw,
            "auto_install_on_signup": True}
    created = owner.post("/site/admin/skills", json=body)
    assert created.status_code == 201, created.text
    draft = created.json()
    admin = f"/site/admin/skills/{draft['id']}"
    market = f"/agent/skills/market/{draft['id']}"
    assert member.get(market).status_code == 404
    assert member.put(admin, json={**body, "published": True, "version": 1}).status_code == 403
    published = owner.put(admin, json={**body, "published": True, "version": 1})
    assert published.status_code == 200, published.text
    assert published.json()["markdown"] == raw
    catalog = member.get("/agent/skills/market").json()
    assert catalog[0]["name"] == "Test Market" and catalog[0]["version"] == 2
    assert member.get(market).json()["files"] == [{"path": "SKILL.md", "size": len(raw.encode())}]
    install = {"request_id": str(uuid4()), "version": 2}
    result = member.post(f"{market}/install", json=install)
    assert result.status_code == 200, result.text
    path, = result.json()["manifest_paths"]
    assert member.post(f"{market}/install", json=install).json() == result.json()
    rows = member.get("/agent/skills").json()
    assert sum(row["manifest_path"] == path for row in rows) == 1
    detail = member.get("/agent/skills/by-path", params={"path": path})
    assert detail.status_code == 200, detail.text
    item = detail.json()
    assert item["name"] == "Manifest Identity"
    assert item["directory"] == ".skills/Manifest Identity"
    assert member.get(f"/resources/{item['id']}/download").content == raw.encode()
    unpublished = owner.put(admin, json={**body, "published": False, "version": 2})
    assert unpublished.status_code == 200
    assert member.get(market).status_code == 404
    assert member.get(f"/resources/{item['id']}/download").content == raw.encode()
    assert db.query(WorkspaceSkillInstall).count() == 0


def test_market_name_may_differ_from_manifest_name(accounts, monkeypatch, resource_store):
    owner, _, _ = setup_site(accounts, monkeypatch)
    member = accounts[0][1]
    register(member, "market-manifest-name@example.com")
    raw = "---\nname: Actual Workspace Name\ndescription: 清单用途\n---\n\n正文\n"
    created = owner.post("/site/admin/skills", json={
        "name": "Market Display Name", "description": "目录用途", "markdown": raw,
    })
    assert created.status_code == 201, created.text
    endpoint = f"/site/admin/skills/{created.json()['id']}"
    draft = created.json()
    published = owner.put(endpoint, json={key: draft[key] for key in (
        "name", "description", "markdown", "enabled", "auto_install_on_signup", "files")}
        | {"version": draft["version"], "published": True})
    assert published.status_code == 200, published.text

    summary, = member.get("/agent/skills/market").json()
    assert summary["name"] == "Market Display Name"
    assert summary["manifest_name"] == "Actual Workspace Name"
    detail = member.get(f"/agent/skills/market/{summary['id']}").json()
    assert detail["manifest_name"] == "Actual Workspace Name"
    assert detail["manifest_description"] == "清单用途"
    result = member.post(f"/agent/skills/market/{summary['id']}/install", json={
        "version": summary["version"], "request_id": "81fe4975-3eb3-47e8-8aa7-c0731d8af313",
    })
    assert result.status_code == 200, result.text
    installed, = member.get("/agent/skills").json()
    assert installed["name"] == "Actual Workspace Name"
    assert installed["description"] == "清单用途"
    assert installed["directory"] == ".skills/Actual Workspace Name"


def test_market_quota_and_missing_storage_leave_no_install(accounts, monkeypatch, resource_store):
    from fastapi import HTTPException
    from uuid import uuid4
    from app.files import mutations, shared

    owner, db, _ = setup_site(accounts, monkeypatch)
    skill = SiteSkill(name="Capacity", description="", markdown="---\nname: Capacity\n---\n内容",
                      market_name_key="capacity")
    db.add(skill)
    db.commit()
    url = f"/agent/skills/market/{skill.id}/install"
    payload = {"version": skill.version, "request_id": str(uuid4())}
    with monkeypatch.context() as patch:
        patch.setattr(shared, "backend", lambda _db: None)
        assert owner.post(url, json=payload).status_code == 503

    def no_capacity(*_args):
        raise HTTPException(413, "存储空间不足")

    with monkeypatch.context() as patch:
        patch.setattr(mutations, "check_capacity", no_capacity)
        assert owner.post(url, json=payload).status_code == 413
        assert owner.get("/agent/skills").json() == []
    assert owner.post(url, json=payload).status_code == 200


def test_market_recovery_does_not_touch_other_workspace_operations(accounts, monkeypatch, resource_store):
    from uuid import uuid4
    from app.files import operations
    from app.models import WorkspaceFileOperation
    from app.skills import market

    owner, db, _ = setup_site(accounts, monkeypatch)
    actor = access_for(owner, db)
    tagged_id = market.INSTALL_JOURNAL_PREFIX + str(uuid4())
    generic_id = market.INSTALL_JOURNAL_PREFIX + str(uuid4())
    for request_id, signature in ((tagged_id, market.INSTALL_FINGERPRINT_PREFIX + "a" * 61),
                                  (generic_id, "b" * 64)):
        db.add(WorkspaceFileOperation(account_id=actor.user_id, user_id=actor.user_id,
            request_id=request_id, fingerprint=signature, state="pending", steps=[], result={}))
    db.commit()
    with operations.workspace_lock(db, actor.user_id):
        market._recover_market_writes(db, actor)
    assert db.scalars(select(WorkspaceFileOperation.request_id)).all() == [generic_id]


def test_workspace_browser_keeps_directories_and_file_operations_in_one_mount(accounts, monkeypatch, resource_store):
    owner, db, _ = setup_site(accounts, monkeypatch)
    created = owner.post("/resources/directories", json={"path": "docs"})
    assert created.status_code == 201
    assert owner.post("/resources/directories", json={"path": "docs/nested"}).status_code == 201
    upload = owner.post("/resources", data={"directory": "docs/nested"}, files={"file": ("guide.txt", b"guide")})
    assert upload.status_code == 201, upload.text
    item = upload.json()
    listing = owner.get("/resources/browse", params={"path": "", "q": "guide"})
    assert listing.status_code == 200
    assert listing.json()["items"][0]["path"] == "docs/nested/guide.txt"
    assert owner.put(f"/resources/files/{item['id']}", json={"path": item["path"], "new_path": "docs/nested/readme.txt"}).status_code == 200
    assert owner.post("/resources/operations/copy", json={"paths": ["docs/nested"], "destination": ""}).status_code == 200
    copied = owner.get("/resources/browse", params={"path": "docs", "q": ""}).json()["items"]
    assert {entry["path"] for entry in copied} == {"docs/nested"}
    assert owner.post("/resources/operations/move", json={"paths": ["docs/nested/readme.txt"], "destination": ""}).status_code == 200
    assert owner.request("DELETE", "/resources/directories", json={"path": "docs"}).status_code == 204
    assert owner.get("/resources/browse").json()["items"]
