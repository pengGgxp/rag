"""旧题库桥接删除迁移：revision 契约与一次性 PostgreSQL 升级/回滚验证。"""
import importlib.util
import os
from pathlib import Path
import subprocess
import sys
from datetime import datetime, timezone
from uuid import uuid4

import pytest
from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy import MetaData, Table, create_engine, inspect, text
from sqlalchemy.engine import make_url

ROOT = Path(__file__).resolve().parents[1]
MIGRATION = ROOT / "alembic" / "versions" / "0084_remove_question_workbench.py"


def migration_module():
    """加载删除迁移模块，不依赖数据库。"""
    spec = importlib.util.spec_from_file_location("remove_question_workbench", MIGRATION)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_migration_is_reachable_from_head_and_requires_backup_restore():
    """新迁移存在于当前 head 的祖先链，且明确不可用应用层降级恢复。"""
    module = migration_module()
    assert module.revision == "0084_remove_question_workbench"
    assert module.down_revision == "0083_skill_presets"
    assert module.RESTORE_BACKUP_REQUIRED is True
    config = Config(str(ROOT / "alembic.ini"))
    config.set_main_option("script_location", str(ROOT / "alembic"))
    scripts = ScriptDirectory.from_config(config)
    assert scripts.get_revision(module.revision) is not None
    # 后续迁移可以在 head 之后继续叠加，本迁移只要求仍在 head 的祖先链上。
    assert module.revision in {revision.revision for revision in scripts.iterate_revisions("heads", "base")}
    with pytest.raises(RuntimeError, match="backup"):
        module.downgrade()


def test_postgres_upgrade_removes_only_workbench_schema_and_login_codes():
    """一次性 PostgreSQL 上从 0083 升到 0084：只删专用结构与旧登录码。"""
    configured = os.environ.get("AUTH_TEST_DATABASE_URL")
    if not configured:
        pytest.skip("requires AUTH_TEST_DATABASE_URL for disposable PostgreSQL")
    url = make_url(configured)
    if url.get_backend_name() != "postgresql" or not (url.database or "").startswith("rag_auth_test_"):
        pytest.fail("refusing non-test database")
    name = f"rag_auth_test_workbench_{uuid4().hex[:10]}"
    admin = create_engine(url.set(database="postgres"), isolation_level="AUTOCOMMIT")
    with admin.connect() as connection:
        connection.execute(text(f'CREATE DATABASE "{name}"'))
    database_url = url.set(database=name).render_as_string(hide_password=False)
    env = {**os.environ, "DATABASE_URL": database_url, "MIGRATION_DATABASE_URL": database_url}
    engine = create_engine(database_url)

    def alembic(direction, target):
        return subprocess.run([sys.executable, "-m", "alembic", direction, target], cwd=ROOT, env=env,
                              capture_output=True, timeout=180)

    try:
        previous = alembic("upgrade", "0083_skill_presets")
        assert previous.returncode == 0, previous.stderr.decode()
        metadata = MetaData()
        users = Table("users", metadata, autoload_with=engine)
        conversations = Table("conversations", metadata, autoload_with=engine)
        flows = Table("authentication_flows", metadata, autoload_with=engine)
        grants = Table("question_workbench_grants", metadata, autoload_with=engine)
        prefixes = Table("legacy_account_object_prefixes", metadata, autoload_with=engine)
        messages = Table("chat_messages", metadata, autoload_with=engine)
        audits = Table("site_audit_events", metadata, autoload_with=engine)
        receipts = Table("agent_tool_executions", metadata, autoload_with=engine)
        teacher_id, other_id, conversation_id, prefix = uuid4(), uuid4(), uuid4(), f"workspaces/{uuid4()}/"
        message_id, audit_id, receipt_id = uuid4(), uuid4(), uuid4()
        with engine.begin() as db:
            db.execute(users.insert().values(
                id=teacher_id, email=f"workbench-{teacher_id.hex}@example.com", name="教师",
                question_workbench_enabled=True, question_workbench_version=4,
                legacy_resource_prefix=prefix))
            db.execute(users.insert().values(
                id=other_id, email=f"other-{other_id.hex}@example.com", name="普通账号"))
            db.execute(conversations.insert().values(
                id=conversation_id, account_id=teacher_id, owner_id=teacher_id, title="历史出题对话",
                next_sequence=3, question_workbench=True))
            db.execute(grants.insert().values(
                user_id=teacher_id, account_id=teacher_id, enabled=True, version=6))
            expires_at = datetime.now(timezone.utc)
            db.execute(flows.insert().values(
                token_hash=f"workbench-{uuid4().hex}", purpose="question_workbench",
                user_id=teacher_id, data={"state": "legacy"}, attempts=0, expires_at=expires_at))
            db.execute(flows.insert().values(
                token_hash=f"login-{uuid4().hex}", purpose="login",
                user_id=other_id, data={"stage": "code"}, attempts=0, expires_at=expires_at))
            db.execute(prefixes.insert().values(prefix=prefix, user_id=teacher_id))
            db.execute(messages.insert().values(
                id=message_id, conversation_id=conversation_id, sequence=0, role="assistant",
                content="历史出题正文", status="completed", citations=[], traces=[], refused=False))
            db.execute(audits.insert().values(
                id=audit_id, actor_user_id=teacher_id, action="user.question_workbench_changed",
                target_type="user", target_id=str(teacher_id), details={"accepted": True}))
            db.execute(receipts.insert().values(
                id=receipt_id, conversation_id=conversation_id, request_id=uuid4(), model_item_id=uuid4(),
                call_id="call-retired", name="save_questions", status="completed",
                encrypted_result="opaque-tool-receipt"))

        result = alembic("upgrade", "0084_remove_question_workbench")
        assert result.returncode == 0, result.stderr.decode()

        schema = inspect(engine)
        assert "question_workbench_grants" not in schema.get_table_names()
        assert "legacy_account_object_prefixes" in schema.get_table_names()
        assert "question_workbench" not in {column["name"] for column in schema.get_columns("conversations")}
        user_columns = {column["name"] for column in schema.get_columns("users")}
        assert {"question_workbench_enabled", "question_workbench_version",
                "legacy_resource_prefix"}.isdisjoint(user_columns)
        with engine.connect() as db:
            assert db.scalar(text("SELECT version_num FROM alembic_version")) == "0084_remove_question_workbench"
            assert db.scalar(text("SELECT name FROM users WHERE id=:id"), {"id": teacher_id}) == "教师"
            assert db.scalar(text("SELECT title FROM conversations WHERE id=:id"), {"id": conversation_id}) == "历史出题对话"
            assert db.scalar(text("SELECT count(*) FROM users WHERE id=:id"), {"id": other_id}) == 1
            assert db.scalar(text("SELECT prefix FROM legacy_account_object_prefixes WHERE user_id=:id"),
                             {"id": teacher_id}) == prefix
            assert [row[0] for row in db.execute(text("SELECT purpose FROM authentication_flows"))] == ["login"]
            # 历史正文、站点审计和工具回执都不属于旧站专用结构，必须原样保留。
            assert db.scalar(text("SELECT content FROM chat_messages WHERE id=:id"), {"id": message_id}) == "历史出题正文"
            assert db.scalar(text("SELECT action FROM site_audit_events WHERE id=:id"), {"id": audit_id}) == (
                "user.question_workbench_changed")
            assert db.scalar(text("SELECT details FROM site_audit_events WHERE id=:id"), {"id": audit_id}) == (
                {"accepted": True})
            assert db.scalar(text("SELECT name FROM agent_tool_executions WHERE id=:id"), {"id": receipt_id}) == (
                "save_questions")
            assert db.scalar(text("SELECT encrypted_result FROM agent_tool_executions WHERE id=:id"),
                             {"id": receipt_id}) == "opaque-tool-receipt"

        # 专用数据已删除，应用层降级被明确拒绝且不改变版本或结构。
        downgrade = alembic("downgrade", "0083_skill_presets")
        assert downgrade.returncode != 0
        assert "backup" in (downgrade.stdout + downgrade.stderr).decode().lower()
        with engine.connect() as db:
            assert db.scalar(text("SELECT version_num FROM alembic_version")) == "0084_remove_question_workbench"
        assert "question_workbench_grants" not in inspect(engine).get_table_names()
    finally:
        engine.dispose()
        with admin.connect() as connection:
            connection.execute(text(f'DROP DATABASE IF EXISTS "{name}"'))
        admin.dispose()
