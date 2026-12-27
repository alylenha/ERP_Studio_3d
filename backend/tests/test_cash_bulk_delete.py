"""Exclusão de vários lançamentos do caixa de uma vez (Ctrl/Shift no Fluxo)."""

from __future__ import annotations

import sqlite3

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
def movements(client, tmp_path):
    """Lançamentos antigos, sem fatura: os únicos que ainda se excluem direto."""
    company = client.post("/api/companies", json={"name": "Cliente"}).json()["company"]
    account = client.post("/api/cash-accounts", json={"name": "Caixa"}).json()["cash_account"]
    conn = sqlite3.connect(tmp_path / "test.db")
    owner = conn.execute("SELECT owner_sub FROM cash_accounts LIMIT 1").fetchone()[0]
    ids = [f"m{amount}" for amount in (10, 20, 30)]
    for movement_id in ids:
        conn.execute(
            "INSERT INTO cash_movements (id, owner_sub, cash_account_id, type, amount, description,"
            " party_type, party_id, date, created_at, updated_at)"
            " VALUES (?, ?, ?, 'in', ?, 'Antigo', 'customer', ?, 0, 0, 0)",
            (movement_id, owner, account["id"], int(movement_id[1:]), company["id"]),
        )
    conn.commit()
    conn.close()
    return ids


def bulk(client, ids, confirmation="apagar"):
    return client.post(
        "/api/cash-movements/bulk-delete", json={"ids": ids, "confirmation": confirmation}
    )


def test_bulk_delete_removes_selected(client, movements):
    response = bulk(client, movements[:2])
    assert response.status_code == 200
    assert response.json()["removed"] == 2
    left = client.get("/api/cash-movements").json()["cash_movements"]
    assert [m["id"] for m in left] == [movements[2]]


def test_bulk_delete_requires_confirmation(client, movements):
    assert bulk(client, movements, confirmation="sim").status_code == 400
    assert len(client.get("/api/cash-movements").json()["cash_movements"]) == 3


def test_bulk_delete_refuses_payable_payment(client, movements, tmp_path):
    conn = sqlite3.connect(tmp_path / "test.db")
    owner = conn.execute("SELECT owner_sub FROM cash_movements LIMIT 1").fetchone()[0]
    conn.execute(
        "INSERT INTO payables (id, owner_sub, description, amount, status, cash_movement_id,"
        " created_at, updated_at) VALUES ('p1', ?, 'Conta', 20, 'paid', ?, 0, 0)",
        (owner, movements[1]),
    )
    conn.commit()
    conn.close()
    response = bulk(client, movements)
    assert response.status_code == 409
    assert "A pagar" in response.json()["error"]
    assert len(client.get("/api/cash-movements").json()["cash_movements"]) == 3


def test_bulk_delete_refuses_invoice_settlement(client, movements, tmp_path):
    conn = sqlite3.connect(tmp_path / "test.db")
    owner = conn.execute("SELECT owner_sub FROM cash_movements LIMIT 1").fetchone()[0]
    conn.execute(
        "INSERT INTO invoice_settlements (id, owner_sub, invoice_id, cash_movement_id, amount,"
        " created_at) VALUES ('s1', ?, 'inv', ?, 10, 0)",
        (owner, movements[0]),
    )
    conn.commit()
    conn.close()
    assert bulk(client, movements).status_code == 409
    assert len(client.get("/api/cash-movements").json()["cash_movements"]) == 3


def test_bulk_delete_unknown_id_deletes_nothing(client, movements):
    assert bulk(client, [movements[0], "nao-existe"]).status_code == 404
    assert len(client.get("/api/cash-movements").json()["cash_movements"]) == 3
