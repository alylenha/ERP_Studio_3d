"""Pedido de compra (aguardando chegada) integrado ao financeiro (contas a pagar)."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from app import db as db_module


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("APP_DB", str(tmp_path / "test.db"))
    db_module._initialized.clear()
    from app.main import app

    with TestClient(app) as test_client:
        yield test_client
    db_module._initialized.clear()


@pytest.fixture()
def setup(client):
    material = client.post(
        "/api/materials",
        json={"name": "PLA Preto", "unit": "g", "category": "filament", "spool_weight_g": 1000},
    ).json()["material"]
    aggregate = client.post(
        "/api/materials", json={"name": "Ímã 10mm", "unit": "un", "category": "aggregate"}
    ).json()["material"]
    supplier = client.post("/api/suppliers", json={"name": "Loja 3D"}).json()["supplier"]
    account = client.post(
        "/api/cash-accounts", json={"name": "Banco", "opening_balance": 1000}
    ).json()["cash_account"]
    return {"material": material, "aggregate": aggregate, "supplier": supplier, "account": account}


def stock(client, material_id):
    rows = client.get("/api/materials").json()["materials"]
    return next(m for m in rows if m["id"] == material_id)["currentStock"]


def balance(client, account_id):
    rows = client.get("/api/cash-accounts").json()["cash_accounts"]
    return next(a for a in rows if a["id"] == account_id)["balance"]


def order(client, setup, **overrides):
    payload = {
        "material_id": setup["material"]["id"],
        "supplier_id": setup["supplier"]["id"],
        "quantity": 1000,
        "total_cost": 120,
        "status": "ordered",
        "expected_at": 1765000000000,
        "payment": {"mode": "paid", "cash_account_id": setup["account"]["id"]},
    }
    payload.update(overrides)
    return client.post("/api/material-lots", json=payload)


def test_order_paid_now_hits_cash_but_not_stock(client, setup):
    response = order(client, setup)
    assert response.status_code == 201, response.text
    lot = response.json()["material_lot"]
    assert lot["status"] == "ordered"
    assert lot["remainingQuantity"] == 0
    assert lot["payableStatus"] == "paid"
    assert stock(client, setup["material"]["id"]) == 0
    assert balance(client, setup["account"]["id"]) == 880
    movements = client.get("/api/cash-movements").json()["cash_movements"]
    assert movements[0]["type"] == "out" and movements[0]["amount"] == 120
    assert "PLA Preto" in movements[0]["description"]


def test_receive_adds_stock_and_adjusts_value(client, setup):
    lot = order(client, setup).json()["material_lot"]
    response = client.post(
        f"/api/material-lots/{lot['id']}/receive", json={"quantity": 1000, "total_cost": 110}
    )
    assert response.status_code == 200, response.text
    received = response.json()["material_lot"]
    assert received["status"] == "received"
    assert received["remainingQuantity"] == 1000
    assert received["receivedAt"]
    assert stock(client, setup["material"]["id"]) == 1000
    # A saída já paga acompanha o valor real da compra.
    assert balance(client, setup["account"]["id"]) == 890
    again = client.post(f"/api/material-lots/{lot['id']}/receive", json={})
    assert again.status_code == 409


def test_pending_payment_does_not_touch_balance_until_paid(client, setup):
    lot = order(
        client, setup, payment={"mode": "pending", "due_date": 1765500000000}
    ).json()["material_lot"]
    assert lot["payableStatus"] == "open"
    assert lot["payableDueDate"] == 1765500000000
    assert balance(client, setup["account"]["id"]) == 1000
    payables = client.get("/api/payables").json()["payables"]
    assert len(payables) == 1 and payables[0]["status"] == "open"
    pay = client.post(
        f"/api/payables/{lot['payableId']}/pay",
        json={"cash_account_id": setup["account"]["id"]},
    )
    assert pay.status_code == 200, pay.text
    assert pay.json()["payable"]["status"] == "paid"
    assert balance(client, setup["account"]["id"]) == 880
    # O pagamento não pode ser apagado direto no caixa: usa o estorno.
    movement_id = pay.json()["payable"]["cashMovementId"]
    blocked = client.request(
        "DELETE", f"/api/cash-movements/{movement_id}", json={"confirmation": "apagar"}
    )
    assert blocked.status_code == 409
    reverse = client.post(f"/api/payables/{lot['payableId']}/reverse")
    assert reverse.json()["payable"]["status"] == "open"
    assert balance(client, setup["account"]["id"]) == 1000


def test_cancel_paid_order_refunds(client, setup):
    lot = order(client, setup).json()["material_lot"]
    response = client.post(f"/api/material-lots/{lot['id']}/cancel")
    assert response.status_code == 200, response.text
    assert response.json()["material_lot"]["status"] == "cancelled"
    assert response.json()["payable"]["status"] == "cancelled"
    assert balance(client, setup["account"]["id"]) == 1000
    assert stock(client, setup["material"]["id"]) == 0
    assert client.post(f"/api/material-lots/{lot['id']}/receive", json={}).status_code == 409


def test_cancel_pending_order_cancels_payable(client, setup):
    lot = order(
        client, setup, payment={"mode": "pending", "due_date": 1765500000000}
    ).json()["material_lot"]
    client.post(f"/api/material-lots/{lot['id']}/cancel")
    payable = client.get("/api/payables").json()["payables"][0]
    assert payable["status"] == "cancelled"
    assert payable["refundMovementId"] is None
    assert balance(client, setup["account"]["id"]) == 1000


def test_ordered_lot_cannot_be_consumed(client, setup):
    lot = order(client, setup).json()["material_lot"]
    production = client.post(
        "/api/production-lots", json={"code": "P1", "name": "Teste", "quantity_pieces": 1}
    ).json()["production_lot"]
    response = client.post(
        f"/api/production-lots/{production['id']}/materials",
        json={"material_lot_id": lot["id"], "quantity": 10},
    )
    assert response.status_code == 409


def test_received_purchase_keeps_old_behaviour(client, setup):
    response = client.post(
        "/api/material-lots",
        json={"material_id": setup["material"]["id"], "quantity": 500, "total_cost": 60},
    )
    lot = response.json()["material_lot"]
    assert lot["status"] == "received"
    assert lot["payableId"] is None
    assert stock(client, setup["material"]["id"]) == 500
    assert balance(client, setup["account"]["id"]) == 1000


def test_aggregate_order_uses_same_flow(client, setup):
    lot = order(
        client,
        setup,
        material_id=setup["aggregate"]["id"],
        quantity=50,
        total_cost=25,
    ).json()["material_lot"]
    assert lot["status"] == "ordered"
    assert stock(client, setup["aggregate"]["id"]) == 0
    movement = client.get("/api/cash-movements").json()["cash_movements"][0]
    assert movement["category"] == "Materiais"
    assert movement["description"].startswith("Compra de material")
    client.post(f"/api/material-lots/{lot['id']}/receive", json={})
    assert stock(client, setup["aggregate"]["id"]) == 50


def test_payment_requires_supplier_and_account(client, setup):
    no_supplier = order(client, setup, supplier_id=None)
    assert no_supplier.status_code == 400
    no_account = order(client, setup, payment={"mode": "paid"})
    assert no_account.status_code == 400
    no_due = order(client, setup, payment={"mode": "pending"})
    assert no_due.status_code == 400
    assert client.get("/api/material-lots").json()["material_lots"] == []


def test_delete_lot_rules(client, setup):
    paid = order(client, setup).json()["material_lot"]
    blocked = client.request(
        "DELETE", f"/api/material-lots/{paid['id']}", json={"confirmation": "apagar"}
    )
    assert blocked.status_code == 409
    pending = order(
        client, setup, payment={"mode": "pending", "due_date": 1765500000000}
    ).json()["material_lot"]
    deleted = client.request(
        "DELETE", f"/api/material-lots/{pending['id']}", json={"confirmation": "apagar"}
    )
    assert deleted.status_code == 200
    ids = [p["id"] for p in client.get("/api/payables").json()["payables"]]
    assert pending["payableId"] not in ids


def test_existing_database_gets_new_columns(tmp_path, monkeypatch):
    import sqlite3

    path = tmp_path / "old.db"
    conn = sqlite3.connect(path)
    conn.execute(
        "CREATE TABLE material_lots (id TEXT PRIMARY KEY, owner_sub TEXT NOT NULL, "
        "material_id TEXT, supplier_id TEXT, code TEXT NOT NULL, quantity REAL NOT NULL DEFAULT 0, "
        "remaining_quantity REAL NOT NULL DEFAULT 0, unit TEXT NOT NULL DEFAULT 'kg', "
        "total_cost REAL NOT NULL DEFAULT 0, purchased_at INTEGER NOT NULL, notes TEXT, "
        "created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)"
    )
    conn.execute(
        "INSERT INTO material_lots VALUES ('l1', 'u', 'm', NULL, 'L', 1000, 800, 'g', 100, 1, NULL, 1, 1)"
    )
    conn.commit()
    conn.close()
    monkeypatch.setenv("APP_DB", str(path))
    db_module._initialized.clear()
    migrated = db_module.connect()
    row = migrated.execute("SELECT status, remaining_quantity FROM material_lots").fetchone()
    assert row["status"] == "received" and row["remaining_quantity"] == 800
    migrated.close()
    db_module._initialized.clear()
