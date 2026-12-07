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
