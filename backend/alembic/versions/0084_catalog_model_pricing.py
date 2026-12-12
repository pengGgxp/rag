"""将模型基准价从供应商映射独立出来。"""
from decimal import Decimal

from alembic import op
import sqlalchemy as sa

revision = "0084_catalog_model_pricing"
down_revision = "0083_skill_presets"
branch_labels = depends_on = None


def upgrade():
    op.create_table(
        "catalog_models",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("name", sa.String(120), nullable=False),
        sa.Column("prices", sa.JSON(), nullable=False),
        sa.Column("template_version", sa.Integer(), nullable=True),
        sa.Column("version", sa.Integer(), nullable=False),
    )
    op.add_column("model_connections", sa.Column(
        "default_multiplier", sa.Numeric(8, 4), nullable=False, server_default="1"))
    op.create_check_constraint("ck_model_connection_multiplier", "model_connections",
                               "default_multiplier BETWEEN 0 AND 1000")
    op.add_column("site_model_providers", sa.Column("model_id", sa.Uuid(), nullable=True))
    op.add_column("site_model_providers", sa.Column("multiplier_override", sa.Numeric(8, 4), nullable=True))
    op.create_check_constraint("ck_model_mapping_multiplier", "site_model_providers",
                               "multiplier_override BETWEEN 0 AND 1000")
    # 旧别名和同名都不能证明模型相同。逐条复制保证价格、单位和启用状态原样保留。
    op.execute("""INSERT INTO catalog_models (id, name, prices, template_version, version)
                  SELECT id, name, prices, template_version, version FROM site_model_providers""")
    op.execute("UPDATE site_model_providers SET model_id = id")
    op.alter_column("site_model_providers", "model_id", nullable=False)
    op.create_foreign_key("fk_site_model_providers_catalog_model", "site_model_providers",
                          "catalog_models", ["model_id"], ["id"])
    op.create_index("ix_site_model_providers_model_id", "site_model_providers", ["model_id"])
    op.drop_column("site_model_providers", "prices")
    op.drop_column("site_model_providers", "template_version")


def downgrade():
    db = op.get_bind()
    rows = db.execute(sa.text("""SELECT m.id, p.prices, p.template_version,
            coalesce(m.multiplier_override, c.default_multiplier) AS multiplier
        FROM site_model_providers m JOIN catalog_models p ON p.id = m.model_id
        JOIN model_connections c ON c.id = m.connection_id""")).mappings()
    restored = []
    for row in rows:
        prices = row["prices"]
        for price in prices.values():
            if row["multiplier"] == 1:
                continue
            if price.get("credits_per_unit") is not None:
                rate = Decimal(str(price["credits_per_unit"])) * row["multiplier"]
                if rate > 2_147_483_647 or rate != rate.quantize(Decimal(".0001")):
                    raise ValueError("旧版本不能精确表示当前生效价；请保留迁移或先核对可恢复的价格配置。")
                price["credits_per_unit"] = float(rate)
        restored.append({"id": row["id"], "template_version": row["template_version"], "prices": prices})
    op.add_column("site_model_providers", sa.Column("prices", sa.JSON(), nullable=True))
    op.add_column("site_model_providers", sa.Column("template_version", sa.Integer(), nullable=True))
    update = sa.text("""UPDATE site_model_providers SET prices=:prices, template_version=:template_version
                         WHERE id=:id""").bindparams(sa.bindparam("prices", type_=sa.JSON()))
    for row in restored:
        db.execute(update, row)
    op.alter_column("site_model_providers", "prices", nullable=False)
    op.drop_index("ix_site_model_providers_model_id", table_name="site_model_providers")
    op.drop_constraint("fk_site_model_providers_catalog_model", "site_model_providers", type_="foreignkey")
    op.drop_constraint("ck_model_mapping_multiplier", "site_model_providers", type_="check")
    op.drop_column("site_model_providers", "model_id")
    op.drop_column("site_model_providers", "multiplier_override")
    op.drop_constraint("ck_model_connection_multiplier", "model_connections", type_="check")
    op.drop_column("model_connections", "default_multiplier")
    op.drop_table("catalog_models")
