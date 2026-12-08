"""在隔离 PostgreSQL 数据库验收并发初始化与已删除预置不重建。"""
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from uuid import uuid4

from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.orm import Session

from app import main
from app.files import shared
from app.identity import auth
from app.models import WorkspaceFile
from test_auth_postgres import auth_postgres
from test_cloud_computer_mount import MemoryMount


def test_concurrent_first_skill_reads_seed_once(auth_postgres, monkeypatch):
    store, ready = MemoryMount(), False
    monkeypatch.setattr(shared, "backend", lambda _db: store if ready else None)
    with TestClient(main.app, headers={"X-RAG-Request": "1"}) as client:
        signed = client.post("/auth/register", json={"email": f"preset-{uuid4().hex}@example.com",
            "name": "并发初始化验收", "password": "test-password-for-skills"})
        assert signed.status_code == 201, signed.text
        cookie = client.cookies.get(auth.COOKIE)
        csrf = signed.json()["csrf_token"]
    # 注册成功后存储恢复，四个首读竞争同一份未完成的初始化。
    ready = True
    barrier = Barrier(4)

    def listing(_index):
        with TestClient(main.app, headers={"X-RAG-Request": "1"}) as client:
            client.cookies.set(auth.COOKIE, cookie)
            barrier.wait(timeout=10)
            result = client.get("/agent/skills")
            assert result.status_code == 200, result.text
            return {item["manifest_path"] for item in result.json()}

    with ThreadPoolExecutor(4) as pool:
        copies = list(pool.map(listing, range(4)))
    assert len(copies[0]) == 2 and all(result == copies[0] for result in copies)

    with Session(auth_postgres) as db:
        identity = db.get(auth.LoginSession, auth.digest(cookie)).user_id
        paths = set(db.scalars(select(WorkspaceFile.path).where(WorkspaceFile.owner_user_id == identity,
            WorkspaceFile.deleted_at.is_(None))))
        assert paths == copies[0]

    selected = min(paths)
    directory = selected.rsplit("/", 1)[0]
    with TestClient(main.app, headers={"X-RAG-Request": "1", "X-CSRF-Token": csrf}) as client:
        client.cookies.set(auth.COOKIE, cookie)
        preview = client.post("/resources/operations/delete-preview", json={"paths": [directory]})
        assert preview.status_code == 200
        deleted = client.post("/resources/operations/delete", json={"paths": [directory],
            "confirmation": preview.json()["confirmation"], "request_id": str(uuid4())})
        assert deleted.status_code == 200, deleted.text
        assert {item["manifest_path"] for item in client.get("/agent/skills").json()} == paths - {selected}
