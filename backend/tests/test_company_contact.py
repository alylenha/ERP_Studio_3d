"""Cliente do CRM com telefone, e-mail e endereço (atalho do WhatsApp no orçamento)."""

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


def test_create_and_list_company_with_contact(client):
    created = client.post(
        "/api/companies",
        json={
            "name": "  Oficina Teste ",
            "phone": " (11) 90000-0000 ",
            "email": "teste@example.com",
            "address": "Rua Exemplo, 1",
        },
    )
    assert created.status_code == 201
    company = created.json()["company"]
    assert company["name"] == "Oficina Teste"
    assert company["phone"] == "(11) 90000-0000"
    listed = client.get("/api/companies").json()["companies"]
    row = next(c for c in listed if c["id"] == company["id"])
    assert row["email"] == "teste@example.com"
    assert row["address"] == "Rua Exemplo, 1"


def test_contact_fields_are_optional_and_editable(client):
    company = client.post("/api/companies", json={"name": "Sem contato"}).json()["company"]
    assert company["phone"] is None and company["email"] is None and company["address"] is None

    patched = client.patch(
        f"/api/companies/{company['id']}",
        json={"name": "Sem contato", "phone": "11 90000-0000", "email": "", "address": None},
    )
    assert patched.status_code == 200
    row = next(c for c in client.get("/api/companies").json()["companies"] if c["id"] == company["id"])
    assert row["phone"] == "11 90000-0000"
    assert row["email"] is None


def test_old_database_gets_contact_columns(tmp_path, monkeypatch):
    path = tmp_path / "old.db"
    conn = sqlite3.connect(path)
    conn.execute(
        "CREATE TABLE companies (id TEXT PRIMARY KEY, owner_sub TEXT NOT NULL, name TEXT NOT NULL, "
        "description TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)"
    )
    conn.execute("INSERT INTO companies VALUES ('c1', 'local', 'Antigo', NULL, 1, 1)")
    conn.commit()
    conn.close()
    monkeypatch.setenv("APP_DB", str(path))
    db_module._initialized.clear()
    from app.main import app

    with TestClient(app) as client:
        rows = client.get("/api/companies").json()["companies"]
    db_module._initialized.clear()
    assert any(r["name"] == "Antigo" and r["phone"] is None for r in rows)
