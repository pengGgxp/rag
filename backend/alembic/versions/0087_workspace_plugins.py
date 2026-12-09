"""记录工作区插件安装与待确认预览。"""
import sqlalchemy as sa
from alembic import op

revision = "0087_workspace_plugins"
down_revision = "0086_mcp_connection_proposals"
branch_labels = depends_on = None


def upgrade():
    op.create_table(
        "workspace_plugins",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("owner_id", sa.Uuid(), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
        sa.Column("package_id", sa.String(64), nullable=False),
        sa.Column("manifest", sa.JSON(), nullable=False),
        sa.Column("digest", sa.String(64), nullable=False),
        sa.Column("files", sa.JSON(), nullable=False),
        sa.Column("bindings", sa.JSON(), nullable=False),
        sa.UniqueConstraint("owner_id", "package_id", name="uq_workspace_plugin_package"),
    )
    op.create_table(
        "workspace_plugin_previews",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("owner_id", sa.Uuid(), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
        sa.Column("manifest", sa.JSON(), nullable=False),
        sa.Column("digest", sa.String(64), nullable=False),
        sa.Column("paths", sa.JSON(), nullable=False),
        sa.Column("source_path", sa.Text()),
        sa.Column("archive", sa.LargeBinary()),
        sa.Column("plugin_id", sa.Uuid()),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_workspace_plugin_previews_owner_id", "workspace_plugin_previews", ["owner_id"])


def downgrade():
    op.drop_table("workspace_plugin_previews")
    op.drop_table("workspace_plugins")
