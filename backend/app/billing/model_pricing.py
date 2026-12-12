"""维护共享模型基准价、供应商倍率及其生效价。"""
from decimal import Decimal
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, BeforeValidator, ConfigDict, Field
from sqlalchemy import select

from app.billing.amounts import decimal_string, effective_multiplier, effective_rate, parse_decimal
from app.billing.pricing import ModelPrice, complete, settings_locked
from app.identity.site_auth import site_admin
from app.infra.db import get_db
from app.models import CatalogModel, ModelConnection, SiteModelProvider
from app.operations.site_audit import record

router = APIRouter(prefix="/site/admin/model-pricing", tags=["site-admin"])
ModelMultiplier = Annotated[Decimal, BeforeValidator(parse_decimal),
                           Field(ge=0, le=1000, decimal_places=4, allow_inf_nan=False)]


def quote(prices: dict, default: Decimal, override: Decimal | None):
    multiplier = effective_multiplier(default, override)
    return {"effective_multiplier": decimal_string(multiplier), "effective_prices": [
        {**price, "credits_per_unit": decimal_string(effective_rate(price["credits_per_unit"], multiplier))
         if price.get("credits_per_unit") is not None else None}
        for price in prices.values()
    ]}


def complete_prices(policies: list[ModelPrice]):
    prices = {p.capability: p.model_dump() for p in policies}
    if len(prices) != len(policies) or not complete(prices):
        raise HTTPException(422, "请完整填写三项模型价格，免费请明确填写 0")
    return prices


class VersionedInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    version: int = Field(ge=1, strict=True)


class BasePriceInput(VersionedInput):
    policies: list[ModelPrice] = Field(max_length=3)


class DefaultMultiplierInput(VersionedInput):
    default_multiplier: ModelMultiplier


class OverrideInput(VersionedInput):
    multiplier_override: ModelMultiplier | None


class PreviewInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    model_id: UUID
    connection_id: UUID
    mapping_id: UUID | None = None
    policies: list[ModelPrice] | None = Field(default=None, max_length=3)
    default_multiplier: ModelMultiplier | None = None
    multiplier_override: ModelMultiplier | None = None


def read_model(row):
    return {"id": str(row.id), "name": row.name, "version": row.version,
            "configured": complete(row.prices), "prices": list(row.prices.values())}


def read_connection(row):
    return {"id": str(row.id), "name": row.name, "version": row.version,
            "default_multiplier": decimal_string(row.default_multiplier)}


def read_mapping(row, model, connection):
    return {"id": str(row.id), "name": row.name, "model": row.model, "model_id": str(model.id),
            "connection_id": str(connection.id), "version": row.version,
            "multiplier_override": None if row.multiplier_override is None else decimal_string(row.multiplier_override),
            **quote(model.prices, connection.default_multiplier, row.multiplier_override)}


def get_model(db, identifier, *, version=None):
    row = db.get(CatalogModel, identifier, with_for_update=version is not None, populate_existing=True)
    if row is None:
        raise HTTPException(404, "共享模型不存在")
    if version is not None and row.version != version:
        raise HTTPException(409, "模型定价已更新，请重新加载后保存")
    return row


@router.get("")
def list_prices(db=Depends(get_db), actor=Depends(site_admin)):
    models = db.scalars(select(CatalogModel).order_by(CatalogModel.name, CatalogModel.id)).all()
    connections = db.scalars(select(ModelConnection).order_by(ModelConnection.name, ModelConnection.id)).all()
    mappings = db.execute(select(SiteModelProvider, CatalogModel, ModelConnection)
        .join(CatalogModel).join(ModelConnection).order_by(SiteModelProvider.created_at, SiteModelProvider.id))
    return {"models": [read_model(row) for row in models],
            "connections": [read_connection(row) for row in connections],
            "mappings": [read_mapping(*rows) for rows in mappings]}


@router.put("/models/{identifier}")
def update_base(identifier: UUID, payload: BasePriceInput, db=Depends(get_db), actor=Depends(site_admin)):
    settings_locked(db)
    row = get_model(db, identifier, version=payload.version)
    row.prices, row.version = complete_prices(payload.policies), row.version + 1
    record(db, actor, "models.base_prices_updated", "catalog_model", row.id, details={"fields": list(row.prices)})
    db.commit()
    return read_model(row)


@router.put("/connections/{identifier}")
def update_default(identifier: UUID, payload: DefaultMultiplierInput, db=Depends(get_db), actor=Depends(site_admin)):
    from app.model_catalog.connections import lock_connection

    settings_locked(db)
    row = lock_connection(db, identifier, payload.version)
    previous = decimal_string(row.default_multiplier)
    row.default_multiplier, row.version = payload.default_multiplier, row.version + 1
    record(db, actor, "models.default_multiplier_updated", "model_connection", row.id,
           details={"previous_model_multiplier": previous, "model_multiplier": decimal_string(row.default_multiplier)})
    db.commit()
    return read_connection(row)


@router.put("/mappings/{identifier}")
def update_override(identifier: UUID, payload: OverrideInput, db=Depends(get_db), actor=Depends(site_admin)):
    from app.model_catalog.shared_providers import lock_provider

    settings_locked(db)
    row = lock_provider(db, identifier, payload.version)
    previous = row.multiplier_override
    row.multiplier_override, row.version = payload.multiplier_override, row.version + 1
    record(db, actor, "models.multiplier_override_updated", "model_provider", row.id,
           details={"previous_model_multiplier": None if previous is None else decimal_string(previous),
                    "model_multiplier": None if row.multiplier_override is None else decimal_string(row.multiplier_override)})
    db.commit()
    return read_mapping(row, row.catalog_model, db.get(ModelConnection, row.connection_id))


@router.post("/preview")
def preview(payload: PreviewInput, db=Depends(get_db), actor=Depends(site_admin)):
    model = get_model(db, payload.model_id)
    connection = db.get(ModelConnection, payload.connection_id)
    if connection is None:
        raise HTTPException(404, "供应商连接不存在")
    mapping = db.get(SiteModelProvider, payload.mapping_id) if payload.mapping_id is not None else None
    if payload.mapping_id is not None and mapping is None:
        raise HTTPException(404, "模型映射不存在")
    override = payload.multiplier_override if "multiplier_override" in payload.model_fields_set else (
        mapping.multiplier_override if mapping is not None else None)
    return quote(complete_prices(payload.policies) if payload.policies is not None else model.prices,
                 payload.default_multiplier if payload.default_multiplier is not None else connection.default_multiplier,
                 override)
