"""记录新账号的 Skill 一次性预置状态。"""
from alembic import op
import sqlalchemy as sa

revision = "0083_skill_presets"
down_revision = "0082_knowledge_originals"
branch_labels = depends_on = None


def upgrade():
    op.create_table(
        "skill_preset_initializations",
        sa.Column("user_id", sa.Uuid(), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
        sa.Column("status", sa.String(16), nullable=False, server_default="pending"),
        sa.Column("attempts", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("receipt", sa.JSON(), nullable=False, server_default=sa.text("'{}'")),
        sa.Column("last_error", sa.String(300), nullable=True),
        sa.Column("completed_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.PrimaryKeyConstraint("user_id"),
    )
    op.create_index("ix_skill_preset_initializations_status",
                    "skill_preset_initializations", ["status"])


def downgrade():
    op.drop_table("skill_preset_initializations")
