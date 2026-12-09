"""增加 Skill 市场发布状态，历史包仍为未上架。"""
from alembic import op
import sqlalchemy as sa


revision = "0085_skill_market"
down_revision = "0084_remove_question_workbench"
branch_labels = depends_on = None


def upgrade():
    """新增市场状态与自动安装选项，不回填历史启用项。"""
    op.add_column("site_skills", sa.Column("market_name_key", sa.String(64), nullable=True))
    op.add_column("site_skills", sa.Column("auto_install_on_signup", sa.Boolean(),
                                          nullable=False, server_default=sa.false()))
    op.create_unique_constraint("uq_site_skills_market_name_key", "site_skills", ["market_name_key"])


def downgrade():
    """删除市场设置，不修改包或工作区副本。"""
    op.drop_constraint("uq_site_skills_market_name_key", "site_skills", type_="unique")
    op.drop_column("site_skills", "auto_install_on_signup")
    op.drop_column("site_skills", "market_name_key")
