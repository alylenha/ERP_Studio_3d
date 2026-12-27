"""Testes do módulo de caixa (contas, lançamentos, CSV)."""

from __future__ import annotations

import sqlite3
from datetime import datetime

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
    response = client.post("/api/companies", json={"name": "Cliente Teste"})
    assert response.status_code == 201
    return response.json()["company"]


@pytest.fixture()
def account(client):
    response = client.post("/api/cash-accounts", json={"name": "Caixa 1", "opening_balance": 500})
    assert response.status_code == 201
    return response.json()["cash_account"]


def create_movement(client, account_id, company_id, **overrides):
    payload = {
        "cash_account_id": account_id,
        "type": "in",
        "amount": 100,
        "description": "Venda",
        "category": "vendas",
        "party_type": "customer",
        "party_id": company_id,
        "date": 1763318400000,
    }
    payload.update(overrides)
    return client.post("/api/cash-movements", json=payload)


def direct_movement(tmp_path, movement_id, account_id, company_id, amount=100):
    """Lançamento antigo, de antes de tudo nascer de fatura (sem conta vinculada)."""
    conn = sqlite3.connect(tmp_path / "test.db")
    owner = conn.execute("SELECT owner_sub FROM cash_accounts LIMIT 1").fetchone()[0]
    conn.execute(
        "INSERT INTO cash_movements (id, owner_sub, cash_account_id, type, amount, description,"
        " party_type, party_id, date, created_at, updated_at)"
        " VALUES (?, ?, ?, 'in', ?, 'Antigo', 'customer', ?, 1763318400000, 0, 0)",
        (movement_id, owner, account_id, amount, company_id),
    )
    conn.commit()
    conn.close()
    return movement_id


def test_health_and_session(client):
    assert client.get("/api/health").json() == {"ok": True}
    session = client.get("/api/session").json()
    assert session["database"] is True
    assert session["mode"] == "local"
    assert session["user"]["sub"]


def test_create_account_defaults(client):
    response = client.post("/api/cash-accounts", json={"name": "Caixa novo"})
    assert response.status_code == 201
    created = response.json()["cash_account"]
    assert created["active"] is True
    assert created["openingBalance"] == 0
    assert created["balance"] == 0
    assert created["movementCount"] == 0


def test_create_account_requires_name(client):
    assert client.post("/api/cash-accounts", json={"name": "  "}).status_code == 400
    assert client.post("/api/cash-accounts", json={"name": 12}).status_code == 400


def test_partial_patch_deactivate_keeps_name_and_balance(client, account):
    response = client.patch(f"/api/cash-accounts/{account['id']}", json={"active": False})
    assert response.status_code == 200
    listed = client.get("/api/cash-accounts").json()["cash_accounts"][0]
    assert listed["active"] is False
    assert listed["name"] == "Caixa 1"
    assert listed["openingBalance"] == 500
    assert listed["balance"] == 500

    reactivate = client.patch(f"/api/cash-accounts/{account['id']}", json={"active": True})
    assert reactivate.status_code == 200
    assert client.get("/api/cash-accounts").json()["cash_accounts"][0]["active"] is True


def test_patch_accepts_camel_case_opening_balance(client, account):
    response = client.patch(
        f"/api/cash-accounts/{account['id']}",
        json={"name": "Caixa renomeado", "openingBalance": 250, "active": True},
    )
    assert response.status_code == 200
    listed = client.get("/api/cash-accounts").json()["cash_accounts"][0]
    assert listed["name"] == "Caixa renomeado"
    assert listed["openingBalance"] == 250


def test_patch_rejections(client, account):
    url = f"/api/cash-accounts/{account['id']}"
    assert client.patch(url, json={}).status_code == 400
    assert client.patch(url, json={"opening_balance": "abc"}).status_code == 400
    assert client.patch(url, json={"name": "   "}).status_code == 400
    assert client.patch("/api/cash-accounts/nao-existe", json={"active": False}).status_code == 404


def test_list_accounts_computes_balance_and_count(client, account, company):
    create_movement(client, account["id"], company["id"], type="in", amount=100)
    create_movement(client, account["id"], company["id"], type="out", amount=30)
    listed = client.get("/api/cash-accounts").json()["cash_accounts"][0]
    assert listed["balance"] == 570
    assert listed["movementCount"] == 2


def test_delete_account_with_movements_is_refused(client, account, company):
    create_movement(client, account["id"], company["id"])
    assert client.delete(f"/api/cash-accounts/{account['id']}").status_code == 409


def test_delete_account(client, account):
    assert client.delete(f"/api/cash-accounts/{account['id']}").status_code == 200
    assert client.get("/api/cash-accounts").json()["cash_accounts"] == []
    assert client.delete("/api/cash-accounts/nao-existe").status_code == 404


# ------------------------------------------------------------ lançamentos


def test_create_movement(client, account, company):
    response = create_movement(client, account["id"], company["id"])
    assert response.status_code == 201
    movement = response.json()["cash_movement"]
    assert movement["type"] == "in"
    assert movement["amount"] == 100
    assert movement["cashAccountId"] == account["id"]
    assert movement["partyType"] == "customer"
    assert movement["date"] == 1763318400000


def test_create_movement_validations(client, account, company):
    assert create_movement(client, account["id"], company["id"], type="x").status_code == 400
    assert create_movement(client, account["id"], company["id"], amount=0).status_code == 400
    assert create_movement(client, account["id"], company["id"], amount="abc").status_code == 400
    assert create_movement(client, account["id"], company["id"], description="  ").status_code == 400
    assert create_movement(client, "", company["id"]).status_code == 400
    assert create_movement(client, "nao-existe", company["id"]).status_code == 400
    assert create_movement(client, account["id"], company["id"], party_type="x").status_code == 400
    assert create_movement(client, account["id"], "nao-existe").status_code == 400


def test_list_movements_by_account(client, account, company):
    create_movement(client, account["id"], company["id"])
    other = client.post("/api/cash-accounts", json={"name": "Caixa 2"}).json()["cash_account"]
    create_movement(client, other["id"], company["id"], description="Outro")
    only_first = client.get(f"/api/cash-movements?account_id={account['id']}").json()
    assert len(only_first["cash_movements"]) == 1
    assert len(client.get("/api/cash-movements").json()["cash_movements"]) == 2


def test_update_movement(client, account, company, tmp_path):
    movement = {"id": direct_movement(tmp_path, "m1", account["id"], company["id"])}
    response = client.patch(
        f"/api/cash-movements/{movement['id']}",
        json={
            "cash_account_id": account["id"],
            "type": "out",
            "amount": 42.5,
            "description": "Corrigido",
            "category": "ajuste",
            "party_type": "customer",
            "party_id": company["id"],
            "date": 1763318400000,
        },
    )
    assert response.status_code == 200
    listed = client.get("/api/cash-movements").json()["cash_movements"][0]
    assert listed["type"] == "out"
    assert listed["amount"] == 42.5
    assert listed["description"] == "Corrigido"
    assert client.patch("/api/cash-movements/nao-existe", json={"type": "in"}).status_code == 400


def test_delete_movement_requires_confirmation(client, account, company, tmp_path):
    movement = {"id": direct_movement(tmp_path, "m1", account["id"], company["id"])}
    assert client.request("DELETE", f"/api/cash-movements/{movement['id']}", json={}).status_code == 400
    assert (
        client.request(
            "DELETE", f"/api/cash-movements/{movement['id']}", json={"confirmation": "apagar"}
        ).status_code
        == 200
    )
    assert client.get("/api/cash-movements").json()["cash_movements"] == []


# -------------------------------------------------------------------- CSV

BANK_CSV = (
    "\ufeffTipo,Valor,Descrição,Data\r\n"
    'Entrada,"1.234,56","Venda, cliente A",16/11/2026\r\n'
    'Saída,"R$ 90,10","Taxa ""boleto""",17/11/2026\r\n'
)


def test_import_bank_csv(client, account, company):
    response = client.post(
        f"/api/import/cash-movements?account_id={account['id']}",
        content=BANK_CSV,
        headers={"Content-Type": "text/csv"},
    )
    assert response.status_code == 200
    assert response.json()["imported"] == 2

    movements = client.get(f"/api/cash-movements?account_id={account['id']}").json()["cash_movements"]
    entrada = next(item for item in movements if "cliente A" in item["description"])
    saida = next(item for item in movements if "boleto" in item["description"])
    assert entrada["amount"] == 1234.56
    assert entrada["type"] == "in"
    assert entrada["date"] == int(datetime(2026, 11, 16, 12).timestamp() * 1000)
    assert saida["amount"] == 90.1
    assert saida["type"] == "out"
    assert saida["description"] == 'Taxa "boleto"'


def test_import_is_idempotent(client, account, company):
    client.post(f"/api/import/cash-movements?account_id={account['id']}", content=BANK_CSV)
    exported = client.get(f"/api/export/cash-movements/csv?account_id={account['id']}").text
    response = client.post(
        f"/api/import/cash-movements?account_id={account['id']}", content=exported
    )
    assert response.status_code == 200
    assert response.json()["imported"] == 0
    assert response.json()["skipped"] == 2


def test_import_by_account_column(client, account, company):
    csv_data = f"Conta,Tipo,Valor,Descrição,Data\n{account['id']},in,10,Por coluna,2026-11-10\n"
    response = client.post("/api/import/cash-movements", content=csv_data)
    assert response.status_code == 200
    assert response.json()["imported"] == 1


def test_import_errors(client, account):
    unknown = client.post("/api/import/cash-movements?account_id=nao-existe", content=BANK_CSV)
    assert unknown.status_code == 404

    invalid = client.post(
        f"/api/import/cash-movements?account_id={account['id']}",
        content="Tipo,Valor,Descrição\nEntrada,,Sem valor\n",
    )
    assert invalid.status_code == 400

    empty = client.post(f"/api/import/cash-movements?account_id={account['id']}", content="")
    assert empty.status_code == 400


def test_export_csv(client, account, company):
    create_movement(client, account["id"], company["id"], description='Venda, com vírgula')
    response = client.get(f"/api/export/cash-movements/csv?account_id={account['id']}")
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/csv")
    assert response.headers["cache-control"] == "private, no-store"
    body = response.text
    assert body.splitlines()[0] == (
        "ID,Conta,Tipo,Valor,Descrição,Categoria,Tipo Parte,ID Parte,Data"
    )
    assert '"Venda, com vírgula"' in body
    assert client.get("/api/export/cash-movements/csv?account_id=nao-existe").status_code == 404


def test_settled_movement_cannot_be_deleted(client, account, company):
    invoice = client.post(
        "/api/invoices",
        json={"number": "1", "company_id": company["id"], "total": 100, "status": "unpaid"},
    ).json()["invoice"]
    settle = client.post(
        f"/api/invoices/{invoice['id']}/settle", json={"cash_account_id": account["id"]}
    )
    assert settle.status_code == 201
    movement_id = settle.json()["movement_id"]
    response = client.request(
        "DELETE", f"/api/cash-movements/{movement_id}", json={"confirmation": "apagar"}
    )
    assert response.status_code == 409
