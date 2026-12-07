"""资源目录 OSS 直列与按路径操作的本地回归测试。

覆盖 ``GET /resources/browse?view=oss`` 在真实 FastAPI 路由下的行为：单层
列出、HMAC 游标分页、空目录与不存在目录的区分、零字节文件、账号隔离、
不读写文件/目录台账且不对条目逐个 HEAD，以及 ``/resources/by-path/file``
的预览、下载和显式登记。存储使用内存伪对象存储，不连接线上服务。
"""

import hashlib
import io
import json
from datetime import datetime, timezone
from secrets import token_hex
from uuid import UUID

import pytest
from pydantic import SecretStr
from sqlalchemy import event, func, select

from app.files import direct_browse, shared
from app.infra.config import get_settings
from app.models import WorkspaceDirectory, WorkspaceFile
from test_auth import register
from test_cloud_computer_mount import MemoryMount
from test_resources import access_for

SIGNING_KEY = token_hex(32)


class PagedMemoryMount(MemoryMount):
    """在 MemoryMount 上补齐真实的 prefix + delimiter 单层列出语义。

    只实现单次 ListObjectsV2 的行为：返回当前层对象与折叠后的子目录前缀，
    按对象键排序，用 ``max_keys`` 截断并给出偏移式续传标记。它不模拟 OSS
    的错误形态，也不在列出时访问对象元数据。

    Attributes:
        heads: 每次 ``head`` 调用的对象键，用于确认直列不逐项 HEAD。
        list_calls: 每次 ``list_page`` 的参数，用于确认只列当前层。
    """

    def __init__(self):
        super().__init__()
        self.heads = []
        self.list_calls = []

    def head(self, key):
        self.heads.append(key)
        return super().head(key)

    def read_url(self, key, seconds=3600, inline=False):
        """返回固定的伪签名地址；真实签名属于存储适配器的职责。"""
        return "https://signed.invalid/" + hashlib.sha256(key.encode()).hexdigest()

    def list_page(self, prefix, *, delimiter="/", token=None, max_keys=1000):
        """按前缀和分隔符返回一页当前层对象与子目录前缀。

        Args:
            prefix: 目录前缀，以斜杠结尾（根目录为账号前缀）。
            delimiter: 折叠子目录的分隔符，缺省 ``/``。
            token: 上一页返回的偏移式续传标记，为空表示第一页。
            max_keys: 本次最多返回的条目数（对象与子目录合计）。

        Returns:
            含 ``objects``、``directories``、``truncated`` 与 ``next_token``
            的字典，形态与 ``OssStorage.list_page`` 一致。
        """
        self.list_calls.append((prefix, delimiter, token, max_keys))
        entries, directories = [], {}
        for key in sorted(self.objects):
            if not key.startswith(prefix):
                continue
            rest = key[len(prefix):]
            if delimiter and delimiter in rest:
                child = prefix + rest.split(delimiter, 1)[0] + delimiter
                directories.setdefault(child, {"sort": child, "directory": child})
                continue
            if rest:
                entries.append({"sort": key, "object": key})
        entries.extend(directories.values())
        entries.sort(key=lambda item: item["sort"])
        start = int(token or 0)
        window = entries[start:start + max_keys]
        truncated = len(entries) > start + max_keys
        objects = []
        for item in window:
            if "object" not in item:
                continue
            body = self.objects[item["object"]]
            objects.append({"Key": item["object"], "Size": len(body), "Type": "",
                "ETag": hashlib.md5(body).hexdigest(),
                "LastModified": datetime(2026, 1, 1, tzinfo=timezone.utc).isoformat()})
        return {"objects": objects,
            "directories": [item["directory"] for item in window if "directory" in item],
            "truncated": truncated,
            "next_token": str(start + max_keys) if truncated else None}


@pytest.fixture
def direct_store(monkeypatch):
    """启用 OSS 直列所需的最小环境：假存储、签名密钥与下载读取。"""
    storage = PagedMemoryMount()
    monkeypatch.setattr("app.files.shared.backend", lambda _db: storage)
    monkeypatch.setattr("app.files.downloads.download_range_fileobj",
        lambda key, start, end: io.BytesIO(storage.objects[key][start:end + 1]))
    settings = get_settings().model_copy(update={"auth_secret_key": SecretStr(SIGNING_KEY)})
    monkeypatch.setattr(direct_browse, "get_settings", lambda: settings)
    return storage


def watch_ledger_statements(db):
    """监听引擎上的语句，返回 ``(命中列表, 停止监听函数)``。

    Args:
        db: 测试使用的 SQLAlchemy 会话。

    Returns:
        二元组：命中 ``workspace_files``/``workspace_directories`` 的语句列表，
        以及用于移除监听的函数。
    """
    statements = []
    engine = db.get_bind()

    def record(conn, cursor, statement, parameters, context, executemany):
        lowered = statement.lower()
        if "workspace_files" in lowered or "workspace_directories" in lowered:
            statements.append(statement)

    event.listen(engine, "before_cursor_execute", record)
    return statements, lambda: event.remove(engine, "before_cursor_execute", record)


def ledger_counts(db):
    """返回文件与目录台账的行数，用于确认直列浏览没有写入。"""
    return (db.scalar(select(func.count()).select_from(WorkspaceFile)),
            db.scalar(select(func.count()).select_from(WorkspaceDirectory)))


def test_browse_oss_lists_only_current_layer_without_ledger_or_head(accounts, direct_store):
    """默认浏览只列当前层，不返回嵌套对象，也不读写台账或逐项 HEAD。

    根目录同时放置普通文件、子目录、嵌套对象与目录标记；响应只应包含当前层
    的文件与子目录，文件没有台账 ID，且整个请求不查询/写入文件与目录表，
    也不对任何对象发起 HEAD。
    """
    (client, _, _), db = accounts
    register(client)
    actor = access_for(client, db)
    root = shared.prefix(actor.user_id)
    direct_store.objects.update({
        root + "readme.txt": b"hello",
        root + "docs/guide.md": b"# guide",
        root + "docs/deep/draft.md": b"draft",
        root + "docs/.rag-directory": b"",
        root + ".rag-directory": b"",
        root + ".git/config": b"ignored",
    })
    before = ledger_counts(db)

    statements, stop = watch_ledger_statements(db)
    try:
        response = client.get("/resources/browse", params={"view": "oss"})
    finally:
        stop()

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["mode"] == "oss" and body["path"] == ""
    assert [(item["kind"], item["path"]) for item in body["items"]] == [
        ("directory", "docs"), ("file", "readme.txt")]
    file_item = next(item for item in body["items"] if item["kind"] == "file")
    assert "id" not in file_item
    assert file_item["size_bytes"] == len(b"hello")
    assert file_item["revision"] and file_item["content_type"] == "text/plain"
    assert statements == []
    assert direct_store.heads == []
    assert ledger_counts(db) == before
    # 只列出根目录一层：前缀是账号前缀，没有下发嵌套目录前缀。
    assert direct_store.list_calls == [(root, "/", None, 100)]


def test_browse_oss_pages_through_signed_opaque_cursor(accounts, direct_store):
    """分页只返回签名游标，游标可续读下一页且不泄露目录路径。"""
    (client, _, _), db = accounts
    register(client)
    actor = access_for(client, db)
    root = shared.prefix(actor.user_id)
    direct_store.objects.update({
        root + "a.txt": b"a", root + "b.txt": b"b", root + "c.txt": b"c"})

    first = client.get("/resources/browse", params={"view": "oss", "limit": 2})
    assert first.status_code == 200, first.text
    page = first.json()
    assert [item["path"] for item in page["items"]] == ["a.txt", "b.txt"]
    assert page["has_more"] is True and page["next_cursor"]
    # 游标是不透明 base64，不把目录路径或对象键原文带回客户端。
    assert "a.txt" not in page["next_cursor"] and "/" not in page["next_cursor"]

    second = client.get("/resources/browse",
        params={"view": "oss", "limit": 2, "cursor": page["next_cursor"]})
    assert second.status_code == 200, second.text
    rest = second.json()
    assert [item["path"] for item in rest["items"]] == ["c.txt"]
    assert rest["has_more"] is False and rest["next_cursor"] is None
    # 续页请求仍只列当前层，并把续传标记原样交给存储适配器。
    assert direct_store.list_calls[-1][:3] == (root, "/", "2")
    assert direct_store.heads == []


def test_browse_oss_rejects_tampered_cross_path_and_cross_account_cursor(accounts, direct_store):
    """篡改、跨目录、跨账号的游标一律 422，不静默回落到第一页。"""
    (owner, outsider, _), db = accounts
    register(owner)
    register(outsider, "outsider@example.com")
    owner_access = access_for(owner, db)
    root = shared.prefix(owner_access.user_id)
    direct_store.objects.update({
        root + "one.txt": b"1", root + "two.txt": b"2", root + "docs/x.txt": b"x"})
    issued = owner.get("/resources/browse",
        params={"view": "oss", "limit": 1}).json()["next_cursor"]

    tampered = issued[:-2] + ("AA" if not issued.endswith("AA") else "BB")
    for params in (
        {"view": "oss", "limit": 1, "cursor": tampered},
        {"view": "oss", "limit": 1, "cursor": issued, "path": "docs"},
        {"view": "oss", "limit": 1, "cursor": "not-a-cursor"},
    ):
        response = owner.get("/resources/browse", params=params)
        assert response.status_code == 422, response.text
    # 另一个账号复用同一游标：签名里的账号前缀不同，同样拒绝。
    assert outsider.get("/resources/browse",
        params={"view": "oss", "limit": 1, "cursor": issued}).status_code == 422


def test_browse_oss_empty_marked_directory_differs_from_missing_directory(accounts, direct_store):
    """只有目录标记的空目录返回空列表，完全没有对象的前缀返回 404。"""
    (client, _, _), db = accounts
    register(client)
    actor = access_for(client, db)
    root = shared.prefix(actor.user_id)
    direct_store.objects[root + "empty/.rag-directory"] = b""

    marked = client.get("/resources/browse", params={"view": "oss", "path": "empty"})
    assert marked.status_code == 200, marked.text
    assert marked.json()["items"] == [] and marked.json()["path"] == "empty"
    assert marked.json()["parent_path"] is None
    assert direct_store.list_calls[-1][0] == root + "empty/"

    missing = client.get("/resources/browse", params={"view": "oss", "path": "absent"})
    assert missing.status_code == 404


def test_browse_oss_lists_zero_byte_file_with_revision(accounts, direct_store):
    """零字节普通文件是可见条目，大小与修订号来自对象元数据而非台账。"""
    (client, _, _), db = accounts
    register(client)
    actor = access_for(client, db)
    direct_store.objects[shared.prefix(actor.user_id) + "empty.bin"] = b""
    before = ledger_counts(db)
    response = client.get("/resources/browse", params={"view": "oss"})
    assert response.status_code == 200, response.text
    item = response.json()["items"][0]
    assert (item["kind"], item["name"], item["size_bytes"]) == ("file", "empty.bin", 0)
    assert item["revision"] == hashlib.sha256(
        json.dumps([hashlib.md5(b"").hexdigest(), 0]).encode()).hexdigest()
    assert ledger_counts(db) == before
    assert direct_store.heads == []


def test_browse_oss_is_isolated_per_account(accounts, direct_store):
    """每个账号只看到自己前缀下的条目，同名文件不会互相串台。"""
    (owner, outsider, _), db = accounts
    register(owner)
    register(outsider, "outsider@example.com")
    owner_access, outsider_access = access_for(owner, db), access_for(outsider, db)
    direct_store.objects[shared.prefix(owner_access.user_id) + "same.txt"] = b"owner"
    direct_store.objects[shared.prefix(outsider_access.user_id) + "same.txt"] = b"other"
    direct_store.objects[shared.prefix(outsider_access.user_id) + "private.txt"] = b"secret"

    mine = owner.get("/resources/browse", params={"view": "oss"}).json()
    theirs = outsider.get("/resources/browse", params={"view": "oss"}).json()
    assert [(item["path"], item["size_bytes"]) for item in mine["items"]] == [("same.txt", 5)]
    assert sorted(item["path"] for item in theirs["items"]) == ["private.txt", "same.txt"]
    # 别人前缀下的目录路径在本人视角下不存在。
    assert owner.get("/resources/browse",
        params={"view": "oss", "path": "private.txt"}).status_code == 404


def test_preview_and_download_by_path_do_not_register_ledger(accounts, direct_store):
    """按路径预览与下载只读对象，不写文件台账；显式登记才创建 UUID。"""
    (client, _, _), db = accounts
    register(client)
    actor = access_for(client, db)
    body = b"\x89PNG\r\n\x1a\npreview"
    direct_store.objects[shared.prefix(actor.user_id) + "photo.png"] = body

    statements, stop = watch_ledger_statements(db)
    try:
        grant = client.post("/resources/by-path/file/preview-access",
            json={"path": "photo.png"})
        download = client.get("/resources/by-path/file/download",
            params={"path": "photo.png"})
    finally:
        stop()

    assert grant.status_code == 200, grant.text
    assert grant.json()["kind"] == "image" and grant.json()["size_bytes"] == len(body)
    assert grant.json()["url"].startswith("https://signed.invalid/")
    assert download.status_code == 200 and download.content == body
    # 预览与下载都不碰文件/目录台账，也不因此产生文件行。
    assert statements == []
    assert ledger_counts(db) == (0, 0)

    linked = client.post("/resources/by-path/file/link", json={"path": "photo.png"})
    assert linked.status_code == 200, linked.text
    identity = linked.json()
    assert UUID(identity["id"])
    assert identity["path"] == "photo.png" and identity["size_bytes"] == len(body)
    assert ledger_counts(db) == (1, 0)
    # 同一路径再次登记复用同一身份，不新增行。
    again = client.post("/resources/by-path/file/link", json={"path": "photo.png"})
    assert again.json()["id"] == identity["id"] and ledger_counts(db) == (1, 0)
    assert direct_store.heads  # 按路径操作必须核验元数据


def test_browse_falls_back_to_ledger_without_signature_or_with_search(accounts, direct_store, monkeypatch):
    """无签名密钥或非纯浏览条件时不走直列，保留原有台账浏览语义。"""
    (client, _, _), db = accounts
    register(client)
    actor = access_for(client, db)
    direct_store.objects[shared.prefix(actor.user_id) + "a.txt"] = b"a"

    searched = client.get("/resources/browse", params={"view": "oss", "q": "a"})
    assert searched.status_code == 200, searched.text
    assert "mode" not in searched.json() and searched.json()["offset"] == 0

    unsigned = get_settings().model_copy(
        update={"auth_secret_key": None, "site_config_encryption_key": None})
    monkeypatch.setattr(direct_browse, "get_settings", lambda: unsigned)
    fallback = client.get("/resources/browse", params={"view": "oss"})
    assert fallback.status_code == 200, fallback.text
    assert "mode" not in fallback.json()
    assert direct_store.list_calls == []


def test_type_directory_browse_keeps_oss_cursor_or_sorted_ledger_offset(accounts, direct_store, monkeypatch):
    """直列按键序供客户端收齐；台账回退时服务端先排序再截页。"""
    (client, _, _), db = accounts
    register(client)
    root = shared.prefix(access_for(client, db).user_id)
    for path in ("a10.txt", "a2.TXT", "z.pdf", "子目录/说明.txt"):
        direct_store.objects[root + path] = b"data"
    params = {"view": "oss", "sort": "type", "limit": 2}
    first = client.get("/resources/browse", params=params)
    assert first.status_code == 200
    assert first.json()["mode"] == "oss" and first.json()["has_more"]
    second = client.get("/resources/browse", params={**params, "cursor": first.json()["next_cursor"]})
    assert second.status_code == 200 and second.json()["mode"] == "oss"
    assert {item["path"] for page in (first, second) for item in page.json()["items"]} == {
        "a10.txt", "a2.TXT", "z.pdf", "子目录",
    }
    assert ledger_counts(db) == (0, 0)

    unsigned = get_settings().model_copy(
        update={"auth_secret_key": None, "site_config_encryption_key": None})
    monkeypatch.setattr(direct_browse, "get_settings", lambda: unsigned)
    for offset, expected in ((0, ["子目录", "z.pdf"]), (2, ["a2.TXT", "a10.txt"])):
        response = client.get("/resources/browse", params={**params, "offset": offset})
        assert response.status_code == 200
        assert "mode" not in response.json() and response.json()["offset"] == offset
        assert [item["path"] for item in response.json()["items"]] == expected


def test_browse_oss_surfaces_storage_failure_instead_of_empty_page(accounts, direct_store, monkeypatch):
    """对象存储列目录失败时上抛 503，不能吞掉错误伪装成空目录。"""
    (client, _, _), db = accounts
    register(client)
    from fastapi import HTTPException

    def broken(prefix, *, delimiter="/", token=None, max_keys=1000):
        raise HTTPException(503, "对象存储请求失败，请检查连接或权限后重试")

    monkeypatch.setattr(direct_store, "list_page", broken)
    response = client.get("/resources/browse", params={"view": "oss"})
    assert response.status_code == 503
    assert response.json()["detail"] == "对象存储请求失败，请检查连接或权限后重试"
    # 失败请求不写台账，也不返回空洞的成功响应体。
    assert ledger_counts(db) == (0, 0)
