"""资源库多选与整目录 ZIP 下载的定向回归测试。

覆盖 ``POST /resources/by-path/archive`` 在真实 FastAPI 路由下的行为：目录
层级与空目录保留、重叠选择去重、账号隔离、异常路径与符号链接拒绝、条目数
与总大小上限、构建失败不返回半成品，以及按实际 ZIP 压缩字节计量的下载额度。

资源目录使用内存伪对象存储，不连接线上服务；测试文件在 ``app.main`` 尚未
挂载该路由时临时补挂，主控完成挂载后同一份测试仍然成立。
"""
import hashlib
import io
import re
import zipfile
from tempfile import SpooledTemporaryFile
from urllib.parse import unquote

import pytest
from sqlalchemy import select

from app import main
from app.files import resource_archive, shared
from app.storage_models import StorageQuotaSettings, StorageTransfer
from test_auth import register
from test_cloud_computer_mount import MemoryMount
from test_resources import access_for

ENDPOINT = "/resources/by-path/archive"

# 主控负责在 app.main 中挂载路由；测试先自给自足，挂载后自动跳过补挂。
if not any(getattr(route, "path", None) == ENDPOINT for route in main.app.routes):
    main.app.include_router(resource_archive.router)


class ArchiveStore(MemoryMount):
    """在 MemoryMount 上补齐类型标记、读取记录与故障注入。"""

    def __init__(self):
        super().__init__()
        self.types = {}
        self.downloads = []
        self.lists = []
        self.fail_downloads = set()

    def head(self, key):
        metadata = super().head(key)
        if metadata is not None and self.types.get(key):
            return {**metadata, "Type": self.types[key]}
        return metadata

    def download(self, key):
        self.downloads.append(key)
        if key in self.fail_downloads:
            raise RuntimeError("storage read failure")
        return super().download(key)

    def iter_objects(self, prefix=None):
        self.lists.append(prefix)
        for key in sorted(self.objects):
            if prefix and not key.startswith(prefix):
                continue
            yield {"Key": key, "Size": len(self.objects[key]),
                   "ETag": hashlib.md5(self.objects[key]).hexdigest(),
                   "Type": self.types.get(key, "")}


@pytest.fixture
def archive_store(monkeypatch):
    store = ArchiveStore()
    monkeypatch.setattr("app.files.shared.backend", lambda _db: store)
    return store


def seed(store, account_id, mapping):
    """把相对路径内容写入当前账号前缀。"""
    for path, body in mapping.items():
        store.objects[shared.prefix(account_id) + path] = body


def marker(store, account_id, path):
    """为目录写入空目录标记，等价于资源库中显式创建的空文件夹。"""
    store.objects[shared.directory_marker_key(account_id, path)] = b""


def object_key(account_id, path):
    return shared.prefix(account_id) + path


def archive_names(response):
    assert response.status_code == 200, response.text
    with zipfile.ZipFile(io.BytesIO(response.content)) as archive:
        return archive.namelist()


def archive_bytes(response, name):
    with zipfile.ZipFile(io.BytesIO(response.content)) as archive:
        return archive.read(name)


def disposition_name(response):
    header = response.headers["content-disposition"]
    assert header.startswith("attachment;")
    match = re.search(r"filename\*=UTF-8''([^;]+)", header)
    assert match, header
    return unquote(match.group(1))


def spent_transfers(db):
    db.expire_all()
    return list(db.scalars(select(StorageTransfer).order_by(StorageTransfer.created_at)))


def test_archive_preserves_hierarchy_empty_directories_and_file_bytes(accounts, archive_store):
    """目录与多选文件按原层级打包，空目录保留，标记文件不进入 ZIP。"""
    (owner, _, _), db = accounts
    register(owner)
    actor = access_for(owner, db)
    seed(archive_store, actor.user_id, {
        "README.md": b"root file",
        "报告/2026/结论.txt": "年度结论".encode(),
        "报告/附件/图片.png": b"\x89PNG\r\n\x1a\nimage",
        "报告/.rag-directory": b"",
    })
    marker(archive_store, actor.user_id, "报告/空目录")

    response = owner.post(ENDPOINT, json={"paths": ["报告", "README.md"]})

    names = archive_names(response)
    assert set(names) == {
        "README.md", "报告/", "报告/2026/", "报告/2026/结论.txt",
        "报告/附件/", "报告/附件/图片.png", "报告/空目录/",
    }
    assert "报告/.rag-directory" not in names and not any(name.endswith("/.rag-directory") for name in names)
    # 目录条目必须排在自己的内容之前，便于解压工具直接建目录。
    for name in names:
        parts = name.rstrip("/").split("/")
        for index in range(1, len(parts)):
            parent = "/".join(parts[:index]) + "/"
            assert parent in names, (parent, names)
    assert archive_bytes(response, "README.md") == b"root file"
    assert archive_bytes(response, "报告/2026/结论.txt") == "年度结论".encode()
    assert archive_bytes(response, "报告/附件/图片.png") == b"\x89PNG\r\n\x1a\nimage"
    assert response.headers["content-type"] == "application/zip"
    assert int(response.headers["content-length"]) == len(response.content)
    assert disposition_name(response) == "资源库.zip"

    transfers = spent_transfers(db)
    assert len(transfers) == 1
    transfer = transfers[0]
    assert transfer.status == "completed"
    assert transfer.requested_bytes == transfer.sent_bytes == len(response.content)
    assert transfer.resource.startswith("user_download:archive:")
    usage = owner.get("/storage/allowances").json()["download_usage"]
    assert usage["user_download"] == len(response.content)
    assert usage["model_read"] == 0


def test_single_directory_archive_name_and_empty_marked_directory(accounts, archive_store):
    """只选一个目录时沿用目录名；只有标记的空目录仍生成目录条目。"""
    (owner, _, _), db = accounts
    register(owner)
    actor = access_for(owner, db)
    marker(archive_store, actor.user_id, "空目录")

    response = owner.post(ENDPOINT, json={"paths": ["空目录"]})

    assert archive_names(response) == ["空目录/"]
    assert disposition_name(response) == "空目录.zip"
    assert len(response.content) > 0


def test_overlapping_selection_is_deduplicated_and_reads_each_object_once(accounts, archive_store):
    """目录、目录内文件与绝对工作区路径重叠选择时每个对象只读一次、只入包一次。"""
    (owner, _, _), db = accounts
    register(owner)
    actor = access_for(owner, db)
    seed(archive_store, actor.user_id, {
        "docs/a.txt": b"a", "docs/sub/b.txt": b"b", "docs/sub/.rag-directory": b"",
    })

    response = owner.post(ENDPOINT, json={"paths": [
        "docs", "docs/a.txt", "docs", "/home/user/workspace/docs/sub",
    ]})

    names = archive_names(response)
    assert set(names) == {"docs/", "docs/a.txt", "docs/sub/", "docs/sub/b.txt"}
    assert len(names) == len(set(names))
    assert archive_bytes(response, "docs/a.txt") == b"a"
    assert archive_bytes(response, "docs/sub/b.txt") == b"b"
    expected = {object_key(actor.user_id, "docs/a.txt"), object_key(actor.user_id, "docs/sub/b.txt")}
    assert set(archive_store.downloads) == expected
    assert len(archive_store.downloads) == 2
    assert archive_store.lists == [object_key(actor.user_id, "docs") + "/"]
    assert disposition_name(response) == "资源库.zip"


def test_covered_child_selection_is_verified_without_rescanning(accounts, archive_store):
    """父目录已扫描时子目录复用可见结果；不存在的子目录仍然 404 而不是空包。"""
    (owner, _, _), db = accounts
    register(owner)
    actor = access_for(owner, db)
    seed(archive_store, actor.user_id, {"docs/a.txt": b"a"})
    prefix = object_key(actor.user_id, "docs") + "/"

    missing = owner.post(ENDPOINT, json={"paths": ["docs", "docs/not-there"]})
    assert missing.status_code == 404
    assert archive_store.lists == [prefix]

    archive_store.lists.clear()
    archive_store.downloads.clear()
    response = owner.post(ENDPOINT, json={"paths": ["docs/a.txt", "docs"]})
    assert archive_names(response) == ["docs/", "docs/a.txt"]
    assert archive_store.lists == [prefix]
    assert archive_store.downloads == [object_key(actor.user_id, "docs/a.txt")]


def test_unsafe_or_non_canonical_storage_keys_are_rejected(accounts, archive_store):
    """递归列出的存储键在写入 ZIP 前按路径规则校验，不做静默规范化。"""
    (owner, _, _), db = accounts
    register(owner)
    actor = access_for(owner, db)
    root = shared.prefix(actor.user_id)
    marker(archive_store, actor.user_id, "资料")
    # 这些对象键在真实存储里可能由外部挂载或异常写入产生，不能直接进 ZIP。
    archive_store.objects[root + "资料/子/../.rag-directory"] = b""
    archive_store.objects[root + "资料/坏//文件.txt"] = b"bad"
    archive_store.objects[root + "资料/异常目录//"] = b""
    archive_store.objects[root + "资料/控制\x01.txt"] = b"bad"

    response = owner.post(ENDPOINT, json={"paths": ["资料"]})

    assert response.status_code == 502, response.text
    assert response.json()["detail"] == "资源目录返回了无效文件"
    assert archive_store.downloads == []
    assert spent_transfers(db) == []


def test_directory_placeholder_key_is_normalized_before_validation(accounts, archive_store):
    """目录占位对象的尾部斜杠先去掉再校验，归档仍生成标准目录条目。"""
    (owner, _, _), db = accounts
    register(owner)
    actor = access_for(owner, db)
    root = shared.prefix(actor.user_id)
    archive_store.objects[root + "目录/"] = b""
    archive_store.objects[root + "目录/a.txt"] = b"a"

    response = owner.post(ENDPOINT, json={"paths": ["目录"]})

    assert response.status_code == 200, response.text
    assert set(archive_names(response)) == {"目录/", "目录/a.txt"}


def test_scan_limit_counts_excluded_objects(accounts, archive_store, monkeypatch):
    """递归扫描上限包含被排除项，避免大目录绕过条目上限消耗存储请求。"""
    (owner, _, _), db = accounts
    register(owner)
    actor = access_for(owner, db)
    seed(archive_store, actor.user_id, {
        "大目录/.git/a": b"a", "大目录/.git/b": b"b", "大目录/keep.txt": b"keep",
    })
    monkeypatch.setattr(resource_archive, "MAX_ARCHIVE_SCAN", 2)

    response = owner.post(ENDPOINT, json={"paths": ["大目录"]})

    assert response.status_code == 413, response.text
    assert "项目过多" in response.json()["detail"]
    assert archive_store.downloads == []
    assert spent_transfers(db) == []


def test_directory_archive_skips_excluded_directories_and_hidden_markers(accounts, archive_store):
    """目录打包与资源浏览一致：排除版本库/依赖目录，不泄露其内部对象。"""
    (owner, _, _), db = accounts
    register(owner)
    actor = access_for(owner, db)
    seed(archive_store, actor.user_id, {
        "项目/keep.txt": b"keep",
        "项目/.git/config": b"secret",
        "项目/node_modules/pkg/index.js": b"dependency",
        "项目/.rag-directory": b"",
    })
    marker(archive_store, actor.user_id, "项目")

    response = owner.post(ENDPOINT, json={"paths": ["项目"]})

    assert set(archive_names(response)) == {"项目/", "项目/keep.txt"}
    # 直接选择被排除的目录也不允许绕过浏览可见性。
    assert owner.post(ENDPOINT, json={"paths": [".git"]}).status_code == 404


def test_archive_rejects_exact_and_nested_symlinks_without_metering(accounts, archive_store):
    """所选文件本身或目录内出现符号链接时整体拒绝，不读取正文、不登记额度。"""
    (owner, _, _), db = accounts
    register(owner)
    actor = access_for(owner, db)
    seed(archive_store, actor.user_id, {"链接文件": b"target", "目录/真实.txt": b"real",
                                        "目录/链接.txt": b"target"})
    archive_store.types[object_key(actor.user_id, "链接文件")] = "symlink"
    archive_store.types[object_key(actor.user_id, "目录/链接.txt")] = "symlink"

    exact = owner.post(ENDPOINT, json={"paths": ["链接文件"]})
    nested = owner.post(ENDPOINT, json={"paths": ["目录"]})

    for response in (exact, nested):
        assert response.status_code == 422, response.text
        assert response.json()["detail"] == "文件路径不能为符号链接"
    assert archive_store.downloads == []
    assert spent_transfers(db) == []


def test_invalid_paths_payload_and_csrf_are_rejected_before_storage_reads(accounts, archive_store):
    """异常路径、缺失目标、额外字段、超长路径、过多路径与缺失 CSRF 均被拒绝。"""
    (owner, _, _), db = accounts
    register(owner)
    actor = access_for(owner, db)
    seed(archive_store, actor.user_id, {"ok.txt": b"ok"})

    for paths in ([""], [".."], ["a/../b"], ["/etc/passwd"], ["a\\b.txt"], ["a:b"],
                  [".rag-directory"], ["目录/"]):
        response = owner.post(ENDPOINT, json={"paths": paths})
        assert response.status_code == 422, (paths, response.text)
        assert response.json()["detail"] in {
            "文件路径无效", "名称不能以空格或句点结尾，也不能使用保留名称",
        }

    assert owner.post(ENDPOINT, json={"paths": ["不存在"]}).status_code == 404
    assert owner.post(ENDPOINT, json={"paths": ["ok.txt"], "object_key": "other-user"}).status_code == 422

    too_long = "a" * 513
    assert owner.post(ENDPOINT, json={"paths": [too_long]}).status_code == 422
    too_many = [f"missing-{index}" for index in range(resource_archive.MAX_ARCHIVE_PATHS + 1)]
    assert owner.post(ENDPOINT, json={"paths": too_many}).status_code == 422

    no_csrf = owner.post(ENDPOINT, json={"paths": ["ok.txt"]}, headers={"X-CSRF-Token": ""})
    assert no_csrf.status_code == 403
    assert archive_store.downloads == []
    assert spent_transfers(db) == []


@pytest.mark.parametrize("name,value,detail", [
    ("MAX_ARCHIVE_ENTRIES", 2, "项目过多"),
    ("MAX_ARCHIVE_BYTES", 10, "打包上限"),
])
def test_archive_rejects_entry_count_and_total_size_over_limit(accounts, archive_store,
                                                              monkeypatch, name, value, detail):
    """条目数量与未压缩总大小都在生成 ZIP 前限制，失败不产生下载记录。"""
    (owner, _, _), db = accounts
    register(owner)
    actor = access_for(owner, db)
    seed(archive_store, actor.user_id, {"a.txt": b"aaaaaa", "b.txt": b"bbbbbb", "c.txt": b"cc"})
    monkeypatch.setattr(resource_archive, name, value)

    response = owner.post(ENDPOINT, json={"paths": ["a.txt", "b.txt", "c.txt"]})

    assert response.status_code == 413, response.text
    assert detail in response.json()["detail"]
    assert archive_store.downloads == []
    assert spent_transfers(db) == []


def test_build_failure_returns_error_without_partial_zip_and_closes_temp(accounts, archive_store, monkeypatch):
    """对象读取失败时在响应开始前报错，临时归档关闭且不计量任何字节。"""
    (owner, _, _), db = accounts
    register(owner)
    actor = access_for(owner, db)
    seed(archive_store, actor.user_id, {"a-ok.txt": b"ok", "z-bad.txt": b"bad"})
    archive_store.fail_downloads.add(object_key(actor.user_id, "z-bad.txt"))
    created = []

    def tracked_spool(*args, **kwargs):
        spool = SpooledTemporaryFile(*args, **kwargs)
        created.append(spool)
        return spool

    monkeypatch.setattr(resource_archive, "SpooledTemporaryFile", tracked_spool)

    response = owner.post(ENDPOINT, json={"paths": ["a-ok.txt", "z-bad.txt"]})

    assert response.status_code == 503, response.text
    assert response.json()["detail"] == "文件读取失败，请稍后重试"
    assert len(archive_store.downloads) == 2
    assert created and all(spool.closed for spool in created)
    assert spent_transfers(db) == []


def test_archive_meters_actual_zip_bytes_not_uncompressed_content(accounts, archive_store):
    """额度预留与核销都以实际压缩后的 ZIP 字节为准，而不是原始文件大小。"""
    (owner, _, _), db = accounts
    register(owner)
    actor = access_for(owner, db)
    body = "重复内容".encode() * 5000
    seed(archive_store, actor.user_id, {"重复.txt": body})

    response = owner.post(ENDPOINT, json={"paths": ["重复.txt"]})

    assert response.status_code == 200, response.text
    zip_size = len(response.content)
    assert int(response.headers["content-length"]) == zip_size
    # 高度可压缩的内容证明计量对象是压缩包而不是未压缩正文。
    assert zip_size < len(body)
    transfer = spent_transfers(db)[0]
    assert transfer.requested_bytes == zip_size
    assert transfer.sent_bytes == zip_size
    assert transfer.status == "completed"
    assert owner.get("/storage/allowances").json()["download_usage"]["user_download"] == zip_size


def test_insufficient_download_quota_returns_402_without_partial_zip(accounts, archive_store, monkeypatch):
    """下载额度不足时在响应前返回 402，不返回 ZIP 内容也不登记发送字节。"""
    (owner, _, _), db = accounts
    register(owner)
    actor = access_for(owner, db)
    seed(archive_store, actor.user_id, {"a.txt": b"quota"})
    db.add(StorageQuotaSettings(id=1, version=0, free_storage_bytes=512 * 1024**2,
        free_download_bytes=0, output_limit_bytes=512 * 1024**2, retention_days=3,
        packages=[], costs={}))
    db.commit()

    response = owner.post(ENDPOINT, json={"paths": ["a.txt"]})

    assert response.status_code == 402
    assert response.json()["detail"] == "下载额度不足，请增加额度后重试"
    db.rollback()
    assert spent_transfers(db) == []


def test_archive_is_private_to_each_account(accounts, archive_store):
    """相同相对路径只打包当前账号前缀下的对象，无法读取其他账号内容。"""
    (owner, outsider, _), db = accounts
    register(owner)
    register(outsider, "archive-outsider@example.com")
    owner_access = access_for(owner, db)
    outsider_access = access_for(outsider, db)
    seed(archive_store, owner_access.user_id, {"共享名称/我的.txt": b"owner-only"})
    seed(archive_store, outsider_access.user_id, {"共享名称/他们的.txt": b"outsider-only"})

    mine = owner.post(ENDPOINT, json={"paths": ["共享名称"]})
    theirs = outsider.post(ENDPOINT, json={"paths": ["共享名称"]})

    assert set(archive_names(mine)) == {"共享名称/", "共享名称/我的.txt"}
    assert archive_bytes(mine, "共享名称/我的.txt") == b"owner-only"
    assert set(archive_names(theirs)) == {"共享名称/", "共享名称/他们的.txt"}
    assert archive_bytes(theirs, "共享名称/他们的.txt") == b"outsider-only"
    # 用别人的相对路径发起请求只会得到当前账号视图下的不存在，不泄露存在性。
    missing = outsider.post(ENDPOINT, json={"paths": ["共享名称/我的.txt"]})
    assert missing.status_code == 404
    transfers = spent_transfers(db)
    assert {transfer.account_id for transfer in transfers} == {
        owner_access.user_id, outsider_access.user_id,
    }
    assert all(transfer.status == "completed" for transfer in transfers)
