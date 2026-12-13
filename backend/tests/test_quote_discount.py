"""Desconto por item no orçamento: total, subtotal, fatura e migração."""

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
def company(client):
    response = client.post("/api/companies", json={"name": "ACME"})
    assert response.status_code == 201
    return response.json()["company"]


def make_quote(client, company, items):
    response = client.post("/api/quotes", json={"partner_id": company["id"], "items": items})
    assert response.status_code == 201
    return response.json()["quote"]


def test_discount_reduces_item_and_quote_total(client, company):
    # 2 × 50 com 10% = 90 · 1 × 30 sem desconto = 30 → bruto 130, total 120
    quote = make_quote(
        client,
        company,
        [
            {"description": "Chaveiro", "quantity": 2, "unit_price": 50, "discount_pct": 10},
            {"description": "Caixa", "quantity": 1, "unit_price": 30},
        ],
    )
    assert quote["subtotal"] == pytest.approx(130)
    assert quote["total"] == pytest.approx(120)
    items = {i["description"]: i for i in client.get("/api/quote-items").json()["quote_items"]}
    assert items["Chaveiro"]["discountPct"] == 10
    assert items["Chaveiro"]["total"] == pytest.approx(90)
    assert items["Caixa"]["discountPct"] == 0


def test_discount_is_clamped_and_kept_on_update(client, company):
    quote = make_quote(client, company, [{"description": "A", "quantity": 1, "unit_price": 10}])
    response = client.patch(
        f"/api/quotes/{quote['id']}",
        json={"items": [{"description": "A", "quantity": 1, "unit_price": 10, "discount_pct": 150}]},
    )
    assert response.status_code == 200
    item = client.get("/api/quote-items").json()["quote_items"][0]
    assert item["discountPct"] == 100
    assert item["total"] == 0
    stored = [q for q in client.get("/api/quotes").json()["quotes"] if q["id"] == quote["id"]][0]
    assert stored["subtotal"] == pytest.approx(10)
    assert stored["total"] == 0


def test_invoice_uses_discounted_values(client, company):
    quote = make_quote(
        client,
        company,
        [{"description": "Chaveiro", "quantity": 4, "unit_price": 25, "discount_pct": 20}],
    )
    response = client.post(f"/api/quotes/{quote['id']}/convert")
    assert response.status_code == 201
    invoice = client.get("/api/invoices").json()["invoices"][0]
    assert invoice["total"] == pytest.approx(80)
    line = client.get("/api/invoice-items").json()["invoice_items"][0]
    assert line["total"] == pytest.approx(80)
    assert line["unitPrice"] == pytest.approx(20)
    assert line["quantity"] * line["unitPrice"] == pytest.approx(line["total"])
    assert "desc. 20%" in line["description"]


def test_migration_adds_discount_column_to_old_database(tmp_path, monkeypatch):
    path = tmp_path / "old.db"
    conn = sqlite3.connect(path)
    conn.execute(
        "CREATE TABLE quote_items (id TEXT PRIMARY KEY, owner_sub TEXT NOT NULL, quote_id TEXT NOT NULL, "
        "product_id TEXT, description TEXT NOT NULL, quantity REAL NOT NULL DEFAULT 1, "
        "unit_price REAL NOT NULL DEFAULT 0, total REAL NOT NULL DEFAULT 0, "
        "created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)"
    )
    conn.execute(
        "INSERT INTO quote_items VALUES ('i1', 'o', 'q', NULL, 'Antigo', 2, 5, 10, 1, 1)"
    )
    conn.commit()
    conn.close()
    monkeypatch.setenv("APP_DB", str(path))
    db_module._initialized.clear()
    from app.main import app

    with TestClient(app):
        pass
    db_module._initialized.clear()
    conn = sqlite3.connect(path)
    row = conn.execute("SELECT discount_pct, total FROM quote_items WHERE id = 'i1'").fetchone()
    conn.close()
    assert row == (0, 10)
