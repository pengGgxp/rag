'''资源目录对账（refresh_index）的批量查询与语义回归测试。

使用真实 SQLAlchemy 会话（SQLite）和内存版假对象存储，覆盖热目录对账的
SELECT 数随对象量增长的情况，以及外部新建、同尺寸 ETag 覆盖、外部删除、
迁移对象、同名冲突和账号隔离等语义。
'''

import hashlib
from uuid import UUID

from sqlalchemy import event, select

from app.files import shared
from app.models import ChatAttachment, WorkspaceFile, WorkspaceFileVersion
from test_auth import register
from test_resources import access_for, resource_store, upload

# 两个账号的目录规模固定，用于比较稳定状态下的 SELECT 数。
SMALL_DIRECTORY = 8
LARGE_DIRECTORY = 32
# 每次对账只返回固定条数，使 SELECT 数反映对象扫描与对账本身的开销。
PAGE = 5


def _count_selects(db, action):
    '''统计执行动作期间发出的 SELECT 语句数量。

    Args:
        db: 测试使用的 SQLAlchemy 会话，绑定到 SQLite 引擎。
        action: 无参可调用对象，内部执行需要统计的对账调用。

    Returns:
        动作执行期间发出的 SELECT 语句条数。
    '''
    statements = []

    def record(conn, cursor, statement, parameters, context, executemany):
        if statement.lstrip().upper().startswith('SELECT'):
            statements.append(statement)

    engine = db.get_bind()
    event.listen(engine, 'before_cursor_execute', record)
    try:
        action()
    finally:
        event.remove(engine, 'before_cursor_execute', record)
    return len(statements)


def test_steady_refresh_select_count_does_not_scale_with_directory_size(accounts, resource_store):
    '''稳定状态下，对账的 SELECT 数不应随热目录对象数线性增长。

    两个账号分别持有 8 个与 32 个对象；首次对账建立索引后，统计第二次
    （无变化）对账的 SELECT 数。对象数相差 24 个，SELECT 差值应远小于
    按线性估算的增量。
    '''
    (small_owner, large_owner, _), db = accounts
    register(small_owner)
    register(large_owner, 'large@example.com', 'Large')
    small, large = access_for(small_owner, db), access_for(large_owner, db)
    objects, _ = resource_store
    for index in range(SMALL_DIRECTORY):
        objects[shared.object_key(small.user_id, f'hot/{index:03d}.txt')] = b'small'
    for index in range(LARGE_DIRECTORY):
        objects[shared.object_key(large.user_id, f'hot/{index:03d}.txt')] = b'large'
    shared.refresh_index(db, small, limit=PAGE)
    shared.refresh_index(db, large, limit=PAGE)

    small_selects = _count_selects(db, lambda: shared.refresh_index(db, small, limit=PAGE))
    large_selects = _count_selects(db, lambda: shared.refresh_index(db, large, limit=PAGE))

    growth = large_selects - small_selects
    assert growth <= (LARGE_DIRECTORY - SMALL_DIRECTORY) // 2, (
        f'稳定对账的 SELECT 数随对象量增长：{SMALL_DIRECTORY} 个对象 {small_selects} 条，'
        f'{LARGE_DIRECTORY} 个对象 {large_selects} 条，差值 {growth}')


def test_external_object_is_indexed_once_and_stays_downloadable(accounts, resource_store):
    '''外部新建的对象只生成一行与一个版本，可以下载，重复对账不产生重复记录。'''
    (owner, _, _), db = accounts
    register(owner)
    actor = access_for(owner, db)
    objects, _ = resource_store
    body = b'created outside the app'
    key = shared.object_key(actor.user_id, 'outside/new.txt')
    objects[key] = body

    items, has_more = shared.refresh_index(db, actor, limit=None)
    assert has_more is False
    assert [item['path'] for item in items] == ['outside/new.txt']
    assert items[0]['size_bytes'] == len(body)
    file_id = items[0]['id']
    assert owner.get(f'/resources/{file_id}/download').content == body

    again, _ = shared.refresh_index(db, actor, limit=None)
    assert [item['id'] for item in again] == [file_id]
    rows = db.scalars(select(WorkspaceFile).where(WorkspaceFile.owner_user_id == actor.user_id)).all()
    assert len(rows) == 1
    versions = db.scalars(select(WorkspaceFileVersion).where(WorkspaceFileVersion.file_id == UUID(file_id))).all()
    assert len(versions) == 1 and versions[0].storage_key == key


def test_same_size_external_overwrite_after_warm_read_serves_new_bytes(accounts, resource_store):
    '''同尺寸外部覆盖后，对账应更新 ETag，并让已预热的读取缓存失效。'''
    (owner, _, _), db = accounts
    register(owner)
    actor = access_for(owner, db)
    objects, _ = resource_store
    key = shared.object_key(actor.user_id, 'warm.txt')
    objects[key] = b'old'
    items, _ = shared.refresh_index(db, actor, limit=None)
    file_id = items[0]['id']
    assert owner.get(f'/resources/{file_id}/download').content == b'old'

    objects[key] = b'new'
    refreshed, _ = shared.refresh_index(db, actor, limit=None)
    assert [item['id'] for item in refreshed] == [file_id]
    row = db.get(WorkspaceFile, UUID(file_id))
    assert row.size_bytes == len(b'new')
    assert row.live_etag == hashlib.md5(b'new').hexdigest()
    assert row.content_hash == ''
    assert owner.get(f'/resources/{file_id}/download').content == b'new'


def test_external_delete_makes_resource_and_chat_attachment_unavailable(accounts, resource_store):
    '''外部删除对象后，对账应软删除资源行，并使引用它的聊天附件不可用。'''
    (owner, _, _), db = accounts
    register(owner)
    item = upload(owner, 'gone.txt', b'gone soon')
    file_id = item['id']
    attached = owner.post(f'/resources/{file_id}/attachment').json()
    attachment_id = attached['id']
    actor = access_for(owner, db)
    objects, _ = resource_store
    objects.pop(shared.object_key(actor.user_id, 'gone.txt'))

    items, _ = shared.refresh_index(db, actor, limit=None)
    assert items == []
    assert db.get(WorkspaceFile, UUID(file_id)).deleted_at is not None
    attachment = db.get(ChatAttachment, UUID(attachment_id))
    assert attachment.deleted_at is not None and attachment.object_deleted_at is not None
    assert owner.get(f'/resources/{file_id}').status_code == 404
    assert owner.get(f'/resources/{file_id}/download').status_code == 404
    assert owner.get(f'/chat/attachments/{attachment_id}/content').status_code == 404


def test_migrated_mounted_object_keeps_one_row_across_refresh(accounts, resource_store):
    '''迁移后的版本同时保留旧键与挂载键时，对账应沿用同一行，不新增重复行。'''
    (owner, _, _), db = accounts
    register(owner)
    item = upload(owner, 'legacy.txt', b'migrated body')
    file_id = item['id']
    actor = access_for(owner, db)
    objects, _ = resource_store
    mounted = shared.object_key(actor.user_id, 'legacy.txt')
    legacy = f'legacy/{file_id}.txt'
    objects[legacy] = objects[mounted]
    version = db.scalar(select(WorkspaceFileVersion).where(WorkspaceFileVersion.file_id == UUID(file_id)))
    version.object_key, version.mounted_object_key = legacy, mounted
    db.commit()

    items, _ = shared.refresh_index(db, actor, limit=None)
    assert [entry['id'] for entry in items] == [file_id]
    rows = db.scalars(select(WorkspaceFile).where(
        WorkspaceFile.owner_user_id == actor.user_id, WorkspaceFile.path == 'legacy.txt')).all()
    assert len(rows) == 1 and rows[0].deleted_at is None
    assert version.storage_key == mounted
    assert owner.get(f'/resources/{file_id}/download').content == b'migrated body'


def test_same_name_object_cannot_replace_unmigrated_row_during_refresh(accounts, resource_store):
    '''旧键行的挂载路径被同名新对象占用时，对账不得替换该行，旧内容仍可读取。'''
    (owner, _, _), db = accounts
    register(owner)
    item = upload(owner, 'report.txt', b'legacy body')
    file_id = item['id']
    actor = access_for(owner, db)
    objects, _ = resource_store
    mounted = shared.object_key(actor.user_id, 'report.txt')
    legacy = f'legacy/{file_id}.txt'
    objects[legacy] = objects.pop(mounted)
    version = db.scalar(select(WorkspaceFileVersion).where(WorkspaceFileVersion.file_id == UUID(file_id)))
    version.object_key, version.mounted_object_key = legacy, None
    objects[mounted] = b'same name, another file'
    db.commit()

    items, _ = shared.refresh_index(db, actor, limit=None)
    assert [entry['id'] for entry in items] == [file_id]
    rows = db.scalars(select(WorkspaceFile).where(
        WorkspaceFile.owner_user_id == actor.user_id, WorkspaceFile.path == 'report.txt')).all()
    assert len(rows) == 1 and rows[0].deleted_at is None
    assert owner.get(f'/resources/{file_id}/download').content == b'legacy body'


def test_refresh_only_indexes_and_deletes_within_each_account(accounts, resource_store):
    '''对账只读取、只删除本账号目录内的对象，同名文件互不影响。'''
    (owner, outsider, _), db = accounts
    register(owner)
    register(outsider, 'other@example.com', 'Other')
    mine = upload(owner, 'same.txt', b'owner body')
    theirs = upload(outsider, 'same.txt', b'outsider body')
    mine_id, theirs_id = mine['id'], theirs['id']
    owner_access, outsider_access = access_for(owner, db), access_for(outsider, db)
    objects, _ = resource_store
    objects[shared.object_key(outsider_access.user_id, 'only-outsider.txt')] = b'outsider only'
    objects.pop(shared.object_key(owner_access.user_id, 'same.txt'))

    owner_items, _ = shared.refresh_index(db, owner_access, limit=None)
    outsider_items, _ = shared.refresh_index(db, outsider_access, limit=None)
    assert owner_items == []
    assert sorted(entry['path'] for entry in outsider_items) == ['only-outsider.txt', 'same.txt']
    assert owner.get(f'/resources/{mine_id}').status_code == 404
    assert outsider.get(f'/resources/{theirs_id}/download').content == b'outsider body'
    leaked = db.scalars(select(WorkspaceFile).where(
        WorkspaceFile.owner_user_id == owner_access.user_id, WorkspaceFile.path == 'only-outsider.txt')).all()
    assert leaked == []
