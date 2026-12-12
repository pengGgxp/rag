"""保存会话发起的 MCP 连接确认和防重回执。"""
import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql


revision = "0086_mcp_connection_proposals"
down_revision = "0085_skill_market"
branch_labels = depends_on = None


def upgrade():
    op.create_table(
        "mcp_connection_proposals",
        sa.Column("execution_id", postgresql.UUID(as_uuid=True),
                  sa.ForeignKey("agent_tool_executions.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("config", sa.JSON(), nullable=False),
        sa.Column("status", sa.String(24), nullable=False),
        sa.Column("connection_id", postgresql.UUID(as_uuid=True), nullable=True),
    )


def downgrade():
    op.drop_table("mcp_connection_proposals")
