"""工作区 Skill 清单发现：OSS 直读、条件读取、缓存与降级边界。"""
from io import BytesIO
import hashlib
import logging
import threading
from uuid import uuid4

import pytest
from fastapi import HTTPException
from sqlalchemy import select

from app.files import shared
from app.infra import oss_storage
from app.models import WorkspaceFile, WorkspaceFileVersion
from app.skills import discovery, manifest_cache
from test_resources import access_for, resource_store
from test_shared_providers import setup_site


@pytest.fixture(autouse=True)
def clear_manifest_cache():
    manifest_cache.cache.reset()
    yield
    manifest_cache.cache.reset()


def setup(accounts, monkeypatch):
    client, db, _ = setup_site(accounts, monkeypatch)
    return client, db, access_for(client, db)


def put(objects, access, path, body):
    key = shared.object_key(access.user_id, path)
    objects[key] = body
    return key


def record_ranges(monkeypatch, store, reads):
    """resource_store 的 reads 只记录缓存读，发现直连 store 时单独插桩。"""
    original = store.download_range

    def download_range(key, start, end):
        reads.append((key, start, end))
        return original(key, start, end)

    monkeypatch.setattr(store, "download_range", download_range)
    return original


def test_listing_uses_workspace_paths_and_skips_nested_and_symlinked_manifests(
        accounts, monkeypatch, resource_store):
    client, db, access = setup(accounts, monkeypatch)
    objects, reads = resource_store
    monkeypatch.setattr(shared, "refresh_index",
        lambda *_args, **_kwargs: pytest.fail("列表不得执行全量对账"))
    alpha = put(objects, access, ".skills/alpha/SKILL.md",
        b"---\nname: alpha\ndescription: first\n---\nPRIVATE BODY")
    nested = put(objects, access, ".skills/alpha/child/SKILL.md", b"---\nname: child\n---\n")
    symlinked = put(objects, access, ".skills/link/SKILL.md", b"---\nname: link\n---\n")
    put(objects, access, ".skills/case/Skill.MD", b"---\nname: mixed-case\n---\n")
    put(objects, access, ".skills/broken/SKILL.md", b"no metadata")
    put(objects, access, ".skills/raw/SKILL.md", b"---\nname: \xff\n---\n")

    store = shared.backend(db)
    original = store.iter_objects
    record_ranges(monkeypatch, store, reads)

    def listing(prefix=None):
        for item in original(prefix):
            if item["Key"] == symlinked:
                item = {**item, "Type": "Symlink"}
            else:
                item = {**item, "Type": "Normal"}
            yield item

    monkeypatch.setattr(store, "iter_objects", listing)
    result = discovery.list_workspace_skills(db, access)
    assert [item["path"] for item in result] == [
        ".skills/alpha/SKILL.md", ".skills/broken/SKILL.md",
        ".skills/case/Skill.MD", ".skills/raw/SKILL.md"]
    assert [item["directory"] for item in result] == [
        ".skills/alpha", ".skills/broken", ".skills/case", ".skills/raw"]
    by_path = {item["manifest_path"]: item for item in result}
    assert by_path[".skills/alpha/SKILL.md"]["name"] == "alpha"
    assert by_path[".skills/case/Skill.MD"]["name"] == "mixed-case"
    assert by_path[".skills/broken/SKILL.md"]["manifest_error"]
    assert "UTF-8" in by_path[".skills/raw/SKILL.md"]["manifest_error"]
    assert all(item["size_bytes"] > 0 for item in result)
    read_keys = [key for key, _start, _end in reads]
    assert alpha in read_keys
    assert nested not in read_keys and symlinked not in read_keys
    assert not any("PRIVATE BODY" in str(item) for item in result)
    # 列表只读对象、不写文件台账，也不为 canonical 对象做整表查询。
    assert db.scalars(select(WorkspaceFile)).all() == []
    assert not db.new and not db.dirty


def test_hot_listing_reads_no_unchanged_header_and_one_change_reads_one(
        accounts, monkeypatch, resource_store):
    client, db, access = setup(accounts, monkeypatch)
    objects, reads = resource_store
    record_ranges(monkeypatch, shared.backend(db), reads)
    first_key = put(objects, access, ".skills/one/SKILL.md", b"---\nname: one\n---\n")
    second_path = ".skills/two/SKILL.md"
    second_key = put(objects, access, second_path, b"---\nname: two\n---\n")

    first = discovery.list_workspace_skills(db, access)
    assert [item["name"] for item in first] == ["one", "two"]
    cold_reads = len(reads)
    assert cold_reads == 2

    second = discovery.list_workspace_skills(db, access)
    assert second == first
    assert len(reads) == cold_reads

    objects[second_key] = b"---\nname: two-updated\n---\n"
    third = discovery.list_workspace_skills(db, access)
    assert [item["name"] for item in third] == ["one", "two-updated"]
    assert len(reads) == cold_reads + 1
    changed_keys = [key for key, _start, _end in reads[cold_reads:]]
    assert changed_keys == [second_key] and first_key not in changed_keys

    objects.pop(second_key)
    fourth = discovery.list_workspace_skills(db, access)
    assert [item["path"] for item in fourth] == [".skills/one/SKILL.md"]
    assert len(reads) == cold_reads + 1


def test_conditional_expansion_binds_one_version_and_distinguishes_404_412_failure(
        accounts, monkeypatch, resource_store, caplog):
    client, db, access = setup(accounts, monkeypatch)
    objects, reads = resource_store
    normal = put(objects, access, ".skills/normal/SKILL.md", b"---\nname: normal\n---\n")
    stale = put(objects, access, ".skills/stale/SKILL.md", b"---\nname: stale\n---\n")
    gone = put(objects, access, ".skills/gone/SKILL.md", b"---\nname: gone\n---\n")
    vanished = put(objects, access, ".skills/vanished/SKILL.md", b"---\nname: vanished\n---\n")
    large = put(objects, access, ".skills/large/SKILL.md",
        b"---\nname: large\ndescription: " + b"x" * 20_000 + b"\n---\nbody")
    conditional = []
    store = shared.backend(db)
    original = store.download_range

    def get_range(key, start, end, *, etag=None):
        conditional.append((key, start, end, etag))
        body = objects.get(key)
        if body is None:
            raise oss_storage.RangeMissing()
        if key == vanished:
            return None
        if key == stale:
            raise oss_storage.RangeChanged()
        if key == gone:
            raise oss_storage.RangeMissing()
        if etag and etag != hashlib.md5(body).hexdigest():
            raise oss_storage.RangeChanged()
        return body[start:end + 1]

    monkeypatch.setattr(store, "get_range", get_range, raising=False)
    caplog.set_level(logging.INFO, logger="app.skills.discovery")
    result = discovery.list_workspace_skills(db, access)
    assert [item["name"] for item in result] == ["large", "normal"]
    large_calls = [call for call in conditional if call[0] == large]
    assert len(large_calls) == 2
    assert all(call[3] == hashlib.md5(objects[large]).hexdigest() for call in large_calls)
    assert [call[1:] for call in large_calls] == [(0, 16_383, large_calls[0][3]),
                                                  (0, len(objects[large]) - 1, large_calls[0][3])]
    assert conditional and all(call[3] for call in conditional)
    message = next(record.getMessage() for record in caplog.records
                   if record.name == "app.skills.discovery")
    assert "manifests=2" in message and "conditions_failed=1" in message
    assert str(access.user_id) not in message
    assert "accounts/" not in message and normal not in message

    def explode(_key, _start, _end, *, etag=None):
        raise HTTPException(503, "对象存储请求失败，请检查连接或权限后重试")

    monkeypatch.setattr(store, "get_range", explode)
    objects["fresh"] = b"x"
    put(objects, access, ".skills/fresh/SKILL.md", b"---\nname: fresh\n---\n")
    with pytest.raises(HTTPException) as error:
        discovery.list_workspace_skills(db, access)
    assert error.value.status_code == 503


def test_header_probe_is_capped_and_reports_repairable_manifest_error(
        accounts, monkeypatch, resource_store):
    client, db, access = setup(accounts, monkeypatch)
    objects, reads = resource_store
    record_ranges(monkeypatch, shared.backend(db), reads)
    huge = put(objects, access, ".skills/huge/SKILL.md",
        b"---\nname: huge\ndescription: " + b"x" * 300_000)
    put(objects, access, ".skills/small/SKILL.md", b"---\nname: small\n---\n")
    result = discovery.list_workspace_skills(db, access)
    by_path = {item["path"]: item for item in result}
    assert by_path[".skills/huge/SKILL.md"]["name"] is None
    assert "256 KiB" in by_path[".skills/huge/SKILL.md"]["manifest_error"]
    assert by_path[".skills/small/SKILL.md"]["name"] == "small"
    probes = [(start, end) for key, start, end in reads if key == huge]
    assert [end for _start, end in probes] == [16_383, 32_767, 65_535, 131_071, 262_143]


def test_oss_conditional_read_none_is_missing_not_body_failure():
    class EmptySdk:
        def get_object(self, _request):
            return None

    adapter = oss_storage.OssStorage.__new__(oss_storage.OssStorage)
    adapter.bucket, adapter.region, adapter.sdk = "bucket", "region", EmptySdk()
    with pytest.raises(oss_storage.RangeMissing):
        adapter.get_range("key", 0, 15, etag="etag")


def test_oss_conditional_read_distinguishes_missing_object_from_bucket_failure():
    import alibabacloud_oss_v2 as oss

    def service_error(code):
        return oss.exceptions.ServiceError(status_code=404, code=code, message="denied",
            request_id="request", ec="", timestamp="now", request_target="bucket/key")

    class KeySdk:
        def get_object(self, _request):
            raise service_error("NoSuchKey")

    class BucketSdk:
        def get_object(self, _request):
            raise service_error("NoSuchBucket")

    missing = oss_storage.OssStorage.__new__(oss_storage.OssStorage)
    missing.bucket, missing.region, missing.sdk = "bucket", "region", KeySdk()
    with pytest.raises(oss_storage.RangeMissing):
        missing.get_range("key", 0, 15, etag="etag")

    failure = oss_storage.OssStorage.__new__(oss_storage.OssStorage)
    failure.bucket, failure.region, failure.sdk = "bucket", "region", BucketSdk()
    with pytest.raises(HTTPException) as error:
        failure.get_range("key", 0, 15, etag="etag")
    assert error.value.status_code == 503


def test_legacy_mounted_manifest_is_revalidated_by_head_cached_and_prefers_live_object(
        accounts, monkeypatch, resource_store):
    client, db, access = setup(accounts, monkeypatch)
    objects, reads = resource_store
    legacy_user = uuid4()
    body = b"---\nname: legacy\ndescription: old mount\n---\n"
    legacy_key = f"workspaces/{legacy_user}/.skills/old/SKILL.md"
    objects[legacy_key] = body
    row = WorkspaceFile(account_id=access.user_id, owner_user_id=access.user_id,
        path=".skills/old/SKILL.md", content_type="text/markdown", size_bytes=len(body),
        content_hash="", created_by=access.user_id, updated_by=access.user_id)
    symlink_body = b"---\nname: linked\n---\n"
    symlink_key = f"workspaces/{legacy_user}/.skills/old/link/SKILL.md"
    objects[symlink_key] = symlink_body
    linked = WorkspaceFile(account_id=access.user_id, owner_user_id=access.user_id,
        path=".skills/old/link/SKILL.md", content_type="text/markdown", size_bytes=len(symlink_body),
        content_hash="", created_by=access.user_id, updated_by=access.user_id)
    gone_body = b"---\nname: gone\n---\n"
    gone = WorkspaceFile(account_id=access.user_id, owner_user_id=access.user_id,
        path=".skills/old/gone/SKILL.md", content_type="text/markdown", size_bytes=len(gone_body),
        content_hash="", created_by=access.user_id, updated_by=access.user_id)
    db.add_all([row, linked, gone])
    db.flush()
    db.add_all([
        WorkspaceFileVersion(file_id=row.id, account_id=access.user_id, version=1,
            object_key=legacy_key, content_type="text/markdown", size_bytes=len(body),
            content_hash="", created_by=access.user_id),
        WorkspaceFileVersion(file_id=linked.id, account_id=access.user_id, version=1,
            object_key=symlink_key, content_type="text/markdown", size_bytes=len(symlink_body),
            content_hash="", created_by=access.user_id),
        WorkspaceFileVersion(file_id=gone.id, account_id=access.user_id, version=1,
            object_key=f"workspaces/{legacy_user}/.skills/old/gone/SKILL.md",
            content_type="text/markdown", size_bytes=len(gone_body),
            content_hash="", created_by=access.user_id),
    ])
    db.commit()

    store = shared.backend(db)
    original_head = store.head
    heads = []
    record_ranges(monkeypatch, store, reads)

    def head(key):
        heads.append(key)
        if key == symlink_key:
            return {"Content-Length": len(symlink_body), "ETag": hashlib.md5(symlink_body).hexdigest(),
                    "Type": "Symlink"}
        return original_head(key)

    monkeypatch.setattr(store, "head", head)
    first = discovery.list_workspace_skills(db, access)
    assert [item["path"] for item in first] == [".skills/old/SKILL.md"]
    assert first[0]["name"] == "legacy" and first[0]["id"] == str(row.id)
    assert legacy_key in heads
    legacy_reads = [key for key, _start, _end in reads]
    assert legacy_reads.count(legacy_key) == 1

    second = discovery.list_workspace_skills(db, access)
    assert second == first
    assert legacy_reads.count(legacy_key) == 1
    assert [key for key in heads if key == legacy_key].__len__() >= 2

    live_key = put(objects, access, ".skills/old/SKILL.md", b"---\nname: live-wins\n---\n")
    third = discovery.list_workspace_skills(db, access)
    assert [item["name"] for item in third] == ["live-wins"]
    assert "id" not in third[0]
    assert live_key in [key for key, _start, _end in reads]


def test_summary_reuses_listing_and_missing_or_failing_storage_keeps_turn_resilient(
        accounts, monkeypatch, resource_store):
    client, db, access = setup(accounts, monkeypatch)
    objects, _reads = resource_store
    put(objects, access, ".skills/ok/SKILL.md", b"---\nname: ok\ndescription: useful\n---\n")
    put(objects, access, ".skills/broken/SKILL.md", b"---\nname: broken\ndescription: [bad]\n---\n")

    assert discovery.summary(db, access) == [{"name": "ok", "description": "useful",
        "manifest_path": ".skills/ok/SKILL.md", "directory": ".skills/ok"}]

    monkeypatch.setattr(shared, "backend", lambda _db: None)
    assert discovery.list_workspace_skills(db, access) == []
    assert discovery.summary(db, access) == []

    def unavailable(_db):
        raise HTTPException(503, "对象存储请求失败，请检查连接或权限后重试")

    monkeypatch.setattr(shared, "backend", unavailable)
    with pytest.raises(HTTPException) as error:
        discovery.list_workspace_skills(db, access)
    assert error.value.status_code == 503
    assert discovery.summary(db, access) == []


def test_listing_opens_one_targeted_legacy_query_and_no_worker_thread_database_use(
        accounts, monkeypatch, resource_store):
    client, db, access = setup(accounts, monkeypatch)
    objects, _reads = resource_store
    put(objects, access, ".skills/one/SKILL.md", b"---\nname: one\n---\n")
    statements = []
    original = db.execute

    def execute(statement, *args, **kwargs):
        assert threading.current_thread() is threading.main_thread(), "工作线程触碰了数据库会话"
        statements.append(str(statement))
        return original(statement, *args, **kwargs)

    monkeypatch.setattr(db, "execute", execute)
    discovery.list_workspace_skills(db, access)
    workspace_queries = [sql for sql in statements if "workspace_files" in sql]
    assert len(workspace_queries) == 1
    assert "NOT LIKE" in workspace_queries[0].upper()


class FakePipeline:
    def __init__(self):
        self.writes = []

    def setex(self, key, ttl, value):
        self.writes.append((key, ttl, value))
        return self

    def execute(self):
        self.executed = len(self.writes)


class FakeRedis:
    def __init__(self, values=None, error=None):
        self.values, self.error = values or {}, error
        self.mget_calls, self.pipeline_count = [], 0

    def mget(self, keys):
        self.mget_calls.append(list(keys))
        if self.error is not None:
            raise self.error
        return [self.values.get(key) for key in keys]

    def pipeline(self, transaction=False):
        self.pipeline_count += 1
        self.pipeline_object = FakePipeline()
        return self.pipeline_object


def test_cache_batches_redis_io_and_keeps_working_during_outage(monkeypatch):
    fake = FakeRedis()
    monkeypatch.setattr(manifest_cache, "_client", lambda _url: fake)
    cache = manifest_cache.ManifestCache()
    keys = [f"skill-manifest:1:account:oss:bucket:region:key-{index}:etag" for index in range(300)]
    assert cache.load(keys) == {}
    assert [len(call) for call in fake.mget_calls] == [256, 44]
    value = {"name": "one", "description": "", "manifest_error": None}
    cache.save({keys[0]: value, keys[1]: value})
    assert fake.pipeline_object.executed == 2
    assert cache.load([keys[0], keys[1]]) == {keys[0]: value, keys[1]: value}
    assert len(fake.mget_calls) == 2

    import redis
    offline = FakeRedis(error=redis.ConnectionError("offline"))
    monkeypatch.setattr(manifest_cache, "_client", lambda _url: offline)
    cache = manifest_cache.ManifestCache()
    assert cache.load(keys) == {}
    assert cache.load(keys) == {}
    assert len(offline.mget_calls) == 1


def test_cache_value_validation_rejects_malformed_payloads():
    assert manifest_cache._decode(None) is None
    assert manifest_cache._decode("not json") is None
    assert manifest_cache._decode('{"name": "x"}') is None
    assert manifest_cache._decode('{"name": 1, "description": "", "manifest_error": null}') is None
    assert manifest_cache._decode(
        '{"name": "x", "description": "", "manifest_error": null, "extra": 1}') is None
    assert manifest_cache._decode(
        '{"name": "x", "description": "", "manifest_error": null}') == {
            "name": "x", "description": "", "manifest_error": None}
