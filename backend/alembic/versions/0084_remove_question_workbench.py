"""移除旧独立题目工作台的专用结构与一次性登录码。"""
from alembic import op
import sqlalchemy as sa


revision = "0084_remove_question_workbench"
down_revision = "0083_skill_presets"
branch_labels = depends_on = None

# 部署保护标记：该迁移删除旧题库专用表和字段，不能靠应用降级恢复；回滚必须还原迁移前备份。
# 发布流程按此模块级常量识别需要 restore-backup-required 的迁移。
RESTORE_BACKUP_REQUIRED = True


def upgrade():
    """删除旧站桥接的专用表、字段和待交换登录码，保留通用历史记录。"""
    connection = op.get_bind()
    # 一次性登录码只服务旧站回跳交换；其他 purpose 的认证流程原样保留。
    connection.execute(sa.text("DELETE FROM authentication_flows WHERE purpose = 'question_workbench'"))
    op.drop_table("question_workbench_grants")
    op.drop_column("conversations", "question_workbench")
    op.drop_column("users", "question_workbench_version")
    op.drop_column("users", "question_workbench_enabled")
    # 该前缀只服务旧站账号命名空间映射；通用 legacy_account_object_prefixes 保留。
    op.drop_column("users", "legacy_resource_prefix")


def downgrade():
    """旧站专用数据已删除，必须还原迁移前的数据库备份。"""
    raise RuntimeError("Restore a pre-migration database backup to reverse the question workbench removal.")
