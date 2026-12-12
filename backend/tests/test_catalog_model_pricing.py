from decimal import Decimal
from types import SimpleNamespace
from uuid import UUID, uuid4

import pytest
from sqlalchemy import select

from app.billing import model_usage
from app.billing.credits import settle_model_usage
from app.billing.workspace import operation_snapshot
from app.models import CatalogModel, CreditLedgerEntry, ModelConnection, SiteModelProvider, UsageEvent, UserCreditAccount
from test_auth import register
from test_model_connections import connection, model as mapping_input
from test_shared_providers import choose, prices, provider, setup_site
from test_workspace_billing import set_user_multiplier

PRICING = "/site/admin/model-pricing"
MAPPING = "/site/admin/llm-providers"


def amounts(body):
    return {price["capability"]: price["credits_per_unit"] for price in body["effective_prices"]}


def set_base(client, mapping, version, values):
    return client.put(f"{PRICING}/models/{mapping['model_id']}", json={"version": version,
        "policies": [{**price, "credits_per_unit": rate} for price, rate in zip(prices(), values)]})


def test_shared_base_preview_and_scoped_multiplier_updates(accounts, monkeypatch):
    admin, db, _ = setup_site(accounts, monkeypatch)
    original = provider(admin, "A")
    supplier = connection(admin)
    first = admin.post(MAPPING, json=mapping_input(supplier, "upstream-alias-B",
        model_id=original["model_id"], enabled=True))
    assert first.status_code == 201, first.text
    draft = admin.post(MAPPING, json=mapping_input(supplier, "second-alias-B", enabled=False)).json()
    second = admin.put(f"{MAPPING}/{draft['id']}", json={**mapping_input(supplier, "second-alias-B",
        model_id=original["model_id"], enabled=True), "version": draft["version"]})
    assert second.status_code == 200, second.text
    first, second = first.json(), second.json()
    assert first["model"] != original["model"]
    assert first["model_id"] == second["model_id"] == original["model_id"]
    assert "prices" not in first and "policies" not in second
    assert set_base(admin, original, 2, (100, "0.1234", 400)).status_code == 200

    conn_path = f"{PRICING}/connections/{supplier['id']}"
    mapping_path = f"{PRICING}/mappings/{second['id']}"
    preview_body = {"model_id": original["model_id"], "connection_id": supplier["id"], "mapping_id": second["id"]}
    current = admin.get(PRICING).json()
    preview = admin.post(f"{PRICING}/preview", json={**preview_body, "default_multiplier": "0.8"})
    assert preview.status_code == 200, preview.text
    assert amounts(preview.json()) == dict(zip(model_usage.CAPABILITIES, ("80", "0.09872", "320")))
    assert admin.get(PRICING).json() == current
    changed = admin.put(conn_path, json={"version": supplier["version"], "default_multiplier": "0.8"})
    assert changed.status_code == 200, changed.text
    override = admin.put(mapping_path, json={"version": second["version"], "multiplier_override": "1.2"})
    assert override.status_code == 200, override.text
    assert override.json()["effective_multiplier"] == "1.2"
    assert amounts(override.json()) == dict(zip(model_usage.CAPABILITIES, ("120", "0.14808", "480")))
    assert admin.post(f"{PRICING}/preview", json=preview_body).json()["effective_multiplier"] == "1.2"
    assert admin.put(conn_path, json={"version": supplier["version"], "default_multiplier": "0.5"}).status_code == 409
    assert admin.put(conn_path, json={"version": changed.json()["version"], "default_multiplier": "0.5"}).status_code == 200
    rows = {row["id"]: row for row in admin.get(PRICING).json()["mappings"]}
    assert amounts(rows[original["id"]]) == dict(zip(model_usage.CAPABILITIES, ("100", "0.1234", "400")))
    assert amounts(rows[first["id"]]) == dict(zip(model_usage.CAPABILITIES, ("50", "0.0617", "200")))
    assert rows[second["id"]] == override.json()
    preview = admin.post(f"{PRICING}/preview", json={**preview_body, "multiplier_override": None}).json()
    cleared = admin.put(mapping_path, json={"version": override.json()["version"], "multiplier_override": None}).json()
    assert cleared["multiplier_override"] is None and cleared["effective_multiplier"] == "0.5"
    assert amounts(cleared) == amounts(preview) == amounts(rows[first["id"]])
    zero = admin.put(mapping_path, json={"version": cleared["version"], "multiplier_override": "0"}).json()
    assert zero["multiplier_override"] == "0" and zero["effective_multiplier"] == "0"
    assert set(amounts(zero).values()) == {"0"}
    assert all(db.get(SiteModelProvider, UUID(row["id"])).catalog_model is
               db.get(CatalogModel, UUID(original["model_id"])) for row in (original, first, second))


@pytest.mark.parametrize("value", [True, "-0.1", "1.00001", "1000.0001", "NaN", "Infinity", None])
def test_default_multiplier_validates_instead_of_rounding(accounts, monkeypatch, value):
    admin, db, _ = setup_site(accounts, monkeypatch)
    c = connection(admin)
    assert admin.put(f"{PRICING}/connections/{c['id']}",
        json={"version": c["version"], "default_multiplier": value}).status_code == 422
    assert db.get(ModelConnection, UUID(c["id"])).default_multiplier == Decimal(1)


def test_pricing_routes_are_site_admin_only(accounts, monkeypatch):
    admin, _, _ = setup_site(accounts, monkeypatch)
    _, member, anonymous = accounts[0]
    register(member, "pricing-member@example.com")
    row = provider(admin)
    for method, path, body in (
        ("GET", PRICING, None),
        ("POST", f"{PRICING}/preview", {"model_id": row["model_id"], "connection_id": row["connection_id"]}),
        ("PUT", f"{PRICING}/models/{row['model_id']}", {"version": 2, "policies": prices()}),
        ("PUT", f"{PRICING}/connections/{row['connection_id']}", {"version": 1, "default_multiplier": "1.1"}),
        ("PUT", f"{PRICING}/mappings/{row['id']}", {"version": row["version"], "multiplier_override": None}),
    ):
        assert member.request(method, path, json=body).status_code == 403
        assert anonymous.request(method, path, json=body).status_code == 401


@pytest.mark.parametrize("metered,expected", [(True, Decimal("0.6178")), (False, Decimal("0.5027"))])
def test_actual_debit_freezes_effective_multiplier_and_prices(accounts, monkeypatch, metered, expected):
    admin, db, session = setup_site(accounts, monkeypatch)
    uid = UUID(session["user"]["id"])
    p = provider(admin)
    association = choose(admin, p["id"])
    set_user_multiplier(db, uid, 125, association.id)
    db.commit()
    cpath, mpath = (f"{PRICING}/{scope}/{p[key]}" for scope, key in (("connections", "connection_id"), ("mappings", "id")))
    assert set_base(admin, p, 2, ("0.1234", "0.2001", "0.3001")).status_code == 200
    default = admin.put(cpath, json={"version": p["connection_version"], "default_multiplier": "0.8"}).json()
    override = admin.put(mpath, json={"version": p["version"], "multiplier_override": "1.2"}).json()
    assert amounts(override) == dict(zip(model_usage.CAPABILITIES, ("0.14808", "0.24012", "0.36012")))
    request = uuid4()
    if metered:
        model_usage.start_request(db, uid, uid, request, association.id, 1)
    else:
        root = operation_snapshot(db, uid, request, "model", capabilities=model_usage.CAPABILITIES,
                                  provider_id=association.id)
        root_context = root.context
        from app.billing.credits import authorization_hold
        authorization_hold(db, uid, uid, request, 1)
    db.commit()

    assert set_base(admin, p, 3, (1, 2, 3)).status_code == 200
    assert admin.put(cpath, json={"version": default["version"], "default_multiplier": "0.5"}).status_code == 200
    assert admin.put(mpath, json={"version": override["version"], "multiplier_override": None}).status_code == 200
    model = SimpleNamespace(status=SimpleNamespace(provider_id=str(association.id), provider_key=association.key, model=p["model"]))
    if metered:
        call = model_usage.begin_call(db, request, model)
        model_usage.finish_call(db, request, call,
            {"input_tokens": 500, "cached_input_tokens": 1000, "completion_tokens": 500}, "completed")
        debit = model_usage.finalize_request(db, request, "completed")
    else:
        call = operation_snapshot(db, uid, request, "model:0", capabilities=model_usage.CAPABILITIES,
                                  provider_id=association.id, context=root_context)
        debit = settle_model_usage(db, uid, uid, request, [{"billing_snapshot_id": str(call.id),
            "provider_id": str(association.id), "prompt_tokens": 1500, "completion_tokens": 500}], hold=1)
    db.commit()
    assert debit == expected
    events = db.scalars(select(UsageEvent).where(UsageEvent.request_id == request)).all()
    assert sum(evt.credits for evt in events) == expected
    assert {evt.policy_snapshot["model_multiplier"] for evt in events} == {"1.2"}
    assert db.get(UserCreditAccount, uid).balance == Decimal(1000) - expected
    debit_entries = db.scalars(select(CreditLedgerEntry).where(CreditLedgerEntry.kind == "usage_settlement")).all()
    assert len(debit_entries) == 1 and debit_entries[0].amount == -expected
    live = model_usage.price_snapshot(db, uid, association.id)
    assert live[model_usage.CAPABILITIES[0]]["credits_per_unit"] == 1
    assert live[model_usage.CAPABILITIES[0]]["model_multiplier"] == "0.5"
