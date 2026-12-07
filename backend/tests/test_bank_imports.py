"""Importação de extrato bancário: prévia, duplicidade e desfazer."""

from __future__ import annotations

import sqlite3

import pytest
from fastapi.testclient import TestClient

from app import db as db_module

DAY = 24 * 60 * 60 * 1000
BASE = 1_787_400_000_000  # agosto/2026


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("APP_DB", str(tmp_path / "test.db"))
    db_module._initialized.clear()
    from app.main import app

    with TestClient(app) as test_client:
        yield test_client
    db_module._initialized.clear()


@pytest.fixture()
def ids(client):
    company = client.post("/api/companies", json={"name": "Cliente Pix"}).json()["company"]
    supplier = client.post("/api/suppliers", json={"name": "Loja"}).json()["supplier"]
    account = client.post("/api/cash-accounts", json={"name": "MercadoPago"}).json()[
        "cash_account"
    ]
    return {"company": company["id"], "supplier": supplier["id"], "account": account["id"]}


def lines(ids):
    return [
        {
            "key": "mercadopago:111:2026-08-22:97151",
            "date": BASE,
            "amount": 971.51,
            "description": "Pix recebido Cliente",
            "category": "Vendas",
            "party_type": "customer",
            "party_id": ids["company"],
        },
        {
            "key": "mercadopago:222:2026-08-24:-3521",
            "date": BASE + 2 * DAY,
            "amount": -35.21,
            "description": "Pagamento Mercado Livre",
            "party_type": "supplier",
            "party_id": ids["supplier"],
        },
    ]


def commit(client, ids, payload_lines=None, **extra):
    return client.post(
        "/api/bank-imports",
        json={
            "cash_account_id": ids["account"],
            "profile": "mercadopago",
            "file_name": "extrato.xlsx",
            "file_hash": "abc",
            "lines": payload_lines if payload_lines is not None else lines(ids),
            **extra,
        },
    )


def test_import_creates_cash_movements_and_balance(client, ids):
    response = commit(client, ids)
    assert response.status_code == 201, response.text
    body = response.json()
    assert body["imported"] == 2 and body["skipped"] == 0
    assert body["bank_import"]["totalIn"] == 971.51
    assert body["bank_import"]["totalOut"] == 35.21

    movements = client.get(f"/api/cash-movements?account_id={ids['account']}").json()[
        "cash_movements"
    ]
    assert sorted((m["type"], m["amount"]) for m in movements) == [("in", 971.51), ("out", 35.21)]
    account = client.get("/api/cash-accounts").json()["cash_accounts"][0]
    assert account["balance"] == pytest.approx(936.30)


def test_same_statement_twice_is_not_duplicated(client, ids):
    assert commit(client, ids).status_code == 201
    preview = client.post(
        "/api/bank-imports/preview",
        json={"cash_account_id": ids["account"], "file_hash": "abc", "lines": lines(ids)},
    ).json()
    assert preview["previous_import"]["fileName"] == "extrato.xlsx"
    assert [line["status"] for line in preview["lines"]] == ["imported", "imported"]

    again = commit(client, ids)
    assert again.status_code == 409
    movements = client.get("/api/cash-movements").json()["cash_movements"]
    assert len(movements) == 2


def test_overlapping_statement_only_adds_new_lines(client, ids):
    commit(client, ids, lines(ids)[:1])
    response = commit(client, ids)
    assert response.status_code == 201
    assert response.json()["imported"] == 1
    assert response.json()["skipped"] == 1


def test_preview_flags_similar_manual_movement(client, ids):
    client.post(
        "/api/cash-movements",
        json={
            "cash_account_id": ids["account"],
            "type": "out",
            "amount": 35.21,
            "description": "Compra lançada à mão",
            "party_type": "supplier",
            "party_id": ids["supplier"],
            "date": BASE + 2 * DAY + 3_600_000,
        },
    )
    preview = client.post(
        "/api/bank-imports/preview",
        json={"cash_account_id": ids["account"], "lines": lines(ids)},
    ).json()
    assert preview["lines"][0]["status"] == "new"
    assert preview["lines"][1]["status"] == "similar"
    assert preview["lines"][1]["similar"]["description"] == "Compra lançada à mão"


def test_import_is_atomic_when_a_line_has_no_party(client, ids):
    bad = lines(ids)
    bad[1]["party_id"] = "nao-existe"
    response = commit(client, ids, bad)
    assert response.status_code == 400
    assert response.json()["line"] == 2
    assert client.get("/api/cash-movements").json()["cash_movements"] == []


def test_undo_removes_only_that_import(client, ids):
    client.post(
        "/api/cash-movements",
        json={
            "cash_account_id": ids["account"],
            "type": "in",
            "amount": 10,
            "description": "Manual",
            "party_type": "customer",
            "party_id": ids["company"],
        },
    )
    batch = commit(client, ids).json()["bank_import"]
    listed = client.get(f"/api/bank-imports?account_id={ids['account']}").json()["bank_imports"]
    assert [item["id"] for item in listed] == [batch["id"]]

    response = client.delete(f"/api/bank-imports/{batch['id']}")
    assert response.status_code == 200
    assert response.json()["removed"] == 2
    remaining = client.get("/api/cash-movements").json()["cash_movements"]
    assert [m["description"] for m in remaining] == ["Manual"]
    assert client.get("/api/bank-imports").json()["bank_imports"] == []
    # Desfeito, o mesmo extrato pode entrar de novo.
    assert commit(client, ids).status_code == 201


def test_undo_refuses_when_movement_settles_an_invoice(client, ids, tmp_path):
    batch = commit(client, ids).json()["bank_import"]
    movement = next(
        m for m in client.get("/api/cash-movements").json()["cash_movements"] if m["type"] == "in"
    )
    conn = sqlite3.connect(tmp_path / "test.db")
    owner = conn.execute("SELECT owner_sub FROM cash_movements LIMIT 1").fetchone()[0]
    conn.execute(
        "INSERT INTO invoice_settlements (id, owner_sub, invoice_id, cash_movement_id, amount, created_at)"
        " VALUES ('s1', ?, 'inv', ?, 1, 0)",
        (owner, movement["id"]),
    )
    conn.commit()
    conn.close()
    response = client.delete(f"/api/bank-imports/{batch['id']}")
    assert response.status_code == 409
    assert len(client.get("/api/cash-movements").json()["cash_movements"]) == 2


def test_migration_adds_columns_to_old_database(tmp_path, monkeypatch):
    path = tmp_path / "old.db"
    conn = sqlite3.connect(path)
    conn.execute(
        "CREATE TABLE cash_movements (id TEXT PRIMARY KEY, owner_sub TEXT NOT NULL,"
        " cash_account_id TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'in', amount REAL NOT NULL DEFAULT 0,"
        " description TEXT NOT NULL, category TEXT, party_type TEXT NOT NULL DEFAULT 'customer',"
        " party_id TEXT NOT NULL, date INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)"
    )
    conn.execute(
        "INSERT INTO cash_movements VALUES ('m1','u','a','in',5,'antigo',NULL,'customer','c',0,0,0)"
    )
    conn.commit()
    conn.close()
    monkeypatch.setenv("APP_DB", str(path))
    db_module._initialized.clear()
    fresh = db_module.connect()
    columns = {row["name"] for row in fresh.execute("PRAGMA table_info(cash_movements)")}
    assert {"import_key", "import_batch_id"} <= columns
    assert fresh.execute("SELECT description FROM cash_movements").fetchone()[0] == "antigo"
    fresh.close()
    db_module._initialized.clear()
