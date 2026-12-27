"""Todo lançamento nasce de uma conta a pagar ou a receber e entra no caixa na baixa."""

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
def ids(client):
    return {
        "customer": client.post("/api/companies", json={"name": "Ana"}).json()["company"]["id"],
        "supplier": client.post("/api/suppliers", json={"name": "Loja"}).json()["supplier"]["id"],
        "account": client.post("/api/cash-accounts", json={"name": "Caixa"}).json()["cash_account"]["id"],
    }


def new_entry(client, ids, kind, party, **extra):
    return client.post(
        "/api/finance-entries",
        json={
            "type": kind,
            "amount": 80,
            "description": "Lançamento",
            "category": "Teste",
            "party_type": party,
            "party_id": ids[party],
            "due_date": 1_800_000_000_000,
            **extra,
        },
    )


def listed(client, path, key):
    return client.get(f"/api/{path}").json()[key]


@pytest.mark.parametrize("party", ["customer", "supplier"])
def test_entry_in_is_a_receivable_until_settled(client, ids, party):
    created = new_entry(client, ids, "in", party)
    assert created.status_code == 201
    assert created.json()["kind"] == "receivable" and created.json()["movement_id"] is None
    assert listed(client, "cash-movements", "cash_movements") == []
    invoice = listed(client, "invoices", "invoices")[0]
    assert (invoice["number"], invoice["status"], invoice["dueDate"]) == (
        "CR-0001",
        "unpaid",
        1_800_000_000_000,
    )
    settled = client.post(
        f"/api/invoices/{invoice['id']}/settle", json={"cash_account_id": ids["account"]}
    )
    assert settled.status_code == 201, settled.text
    movement = listed(client, "cash-movements", "cash_movements")[0]
    assert (movement["type"], movement["partyType"], movement["partyId"], movement["category"]) == (
        "in",
        party,
        ids[party],
        "Teste",
    )


@pytest.mark.parametrize("party", ["customer", "supplier"])
def test_entry_out_is_a_payable_until_settled(client, ids, party):
    payable_id = new_entry(client, ids, "out", party).json()["id"]
    assert listed(client, "cash-movements", "cash_movements") == []
    paid = client.post(f"/api/payables/{payable_id}/pay", json={"cash_account_id": ids["account"]})
    assert paid.status_code == 200, paid.text
    movement = listed(client, "cash-movements", "cash_movements")[0]
    assert (movement["type"], movement["partyType"], movement["partyId"]) == ("out", party, ids[party])


def test_every_cash_movement_has_an_invoice(client, ids):
    for kind, party in (("in", "customer"), ("out", "supplier")):
        body = {
            "cash_account_id": ids["account"],
            "type": kind,
            "amount": 10,
            "description": "Direto",
            "party_type": party,
            "party_id": ids[party],
        }
        assert client.post("/api/cash-movements", json=body).status_code == 201
        assert new_entry(client, ids, kind, party, cash_account_id=ids["account"]).status_code == 201
    csv = "Tipo,Valor,Descrição,Data\nEntrada,5,Csv,2026-11-10\nSaída,6,Csv,2026-11-10\n"
    url = f"/api/import/cash-movements?account_id={ids['account']}"
    assert client.post(url, content=csv.encode()).json()["imported"] == 2

    movements = {m["id"] for m in listed(client, "cash-movements", "cash_movements")}
    settled = {s["cashMovementId"] for s in listed(client, "invoice-settlements", "invoice_settlements")}
    paid = {p["cashMovementId"] for p in listed(client, "payables", "payables")}
    assert len(movements) == 6
    assert movements == settled | paid
    numbers = [i["number"] for i in listed(client, "invoices", "invoices")]
    assert len(set(numbers)) == len(numbers) == 3


def test_billed_quote_is_an_open_receivable(client, ids, tmp_path):
    quote = client.post(
        "/api/quotes",
        json={
            "company_id": ids["customer"],
            "status": "sent",
            "items": [{"description": "Peça", "quantity": 2, "unit_price": 30}],
        },
    ).json()["quote"]
    converted = client.post(f"/api/quotes/{quote['id']}/convert")
    assert converted.status_code == 201, converted.text
    assert listed(client, "invoices", "invoices")[0]["status"] == "unpaid"

    # Fatura de orçamento criada como rascunho pela versão anterior.
    conn = sqlite3.connect(tmp_path / "test.db")
    conn.execute("UPDATE invoices SET status = 'draft'")
    conn.commit()
    conn.close()
    db_module._initialized.clear()
    assert listed(client, "invoices", "invoices")[0]["status"] == "unpaid"


def test_party_in_use_cannot_be_deleted(client, ids):
    new_entry(client, ids, "in", "supplier")
    new_entry(client, ids, "out", "customer")
    for url in (f"/api/suppliers/{ids['supplier']}", f"/api/companies/{ids['customer']}"):
        assert client.request("DELETE", url, json={"confirmation": "apagar"}).status_code == 409
