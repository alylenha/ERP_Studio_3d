"""Testes das ações de orçamento: cancelar, duplicar e entrar em produção."""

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
def company(client):
    response = client.post(
        "/api/companies",
        json={"name": "ACME", "description": "Cliente de prototipagem"},
    )
    assert response.status_code == 201
    return response.json()["company"]


def create_quote(client, company, quantity=2, unit_price=50):
    response = client.post(
        "/api/quotes",
        json={
            "partner_id": company["id"],
            "items": [{"description": "Chaveiro", "quantity": quantity, "unit_price": unit_price}],
        },
    )
    assert response.status_code == 201
    return response.json()["quote"]


def test_cancel_quote_moves_card_to_lost(client, company):
    quote = create_quote(client, company)
    assert quote["crmStage"] == "contact"
    assert quote["companyId"] == company["id"]

    response = client.patch(f"/api/quotes/{quote['id']}", json={"status": "cancelled"})
    assert response.status_code == 200
    cancelled = response.json()["quote"]
    assert cancelled["status"] == "cancelled"
    assert cancelled["crmStage"] == "lost"


def test_quote_note_is_free_text_and_does_not_move_the_card(client, company):
    quote = create_quote(client, company)
    response = client.post(
        "/api/quote-notes",
        json={"quote_id": quote["id"], "content": "Enviada por e-mail"},
    )
    assert response.status_code == 201
    assert response.json()["quote_note"]["kind"] == "note"
    assert "moved_to" not in response.json()

    notes = client.get("/api/quote-notes").json()["quote_notes"]
    assert [note["content"] for note in notes] == ["Enviada por e-mail"]
    updated = client.get("/api/quotes").json()["quotes"][0]
    assert updated["crmStage"] == "contact"
    assert updated["status"] == "draft"


def test_quote_note_requires_content(client, company):
    quote = create_quote(client, company)
    response = client.post("/api/quote-notes", json={"quote_id": quote["id"], "content": "  "})
    assert response.status_code == 400


def test_manual_stage_change_is_free(client, company):
    quote = create_quote(client, company)

    moved = client.patch(f"/api/quotes/{quote['id']}", json={"crm_stage": "closed"})
    assert moved.status_code == 200
    assert moved.json()["quote"]["crmStage"] == "closed"

    # Nenhuma coluna bloqueia a movimentação, inclusive "Finalizado" e "Perdido".
    billed = client.patch(f"/api/quotes/{quote['id']}", json={"crm_stage": "billed"})
    assert billed.status_code == 200
    assert billed.json()["quote"]["crmStage"] == "billed"

    lost = client.patch(f"/api/quotes/{quote['id']}", json={"crm_stage": "lost"})
    assert lost.status_code == 200
    assert lost.json()["quote"]["crmStage"] == "lost"


def test_entering_production_opens_a_pending_card(client, company):
    quote = create_quote(client, company, quantity=2, unit_price=50)

    response = client.patch(f"/api/quotes/{quote['id']}", json={"crm_stage": "producing"})
    assert response.status_code == 200

    jobs = client.get("/api/print-jobs").json()["print_jobs"]
    assert len(jobs) == 1
    card = jobs[0]
    assert card["stage"] == "pending"
    assert card["status"] == "pending"
    assert card["name"].startswith(quote["number"])
    assert card["customerName"] == "ACME"
    assert card["companyId"] == company["id"]
    assert card["sellPrice"] == 100.0
    assert card["description"] == "Chaveiro ×2"
    events = client.get("/api/job-stage-events").json()["job_stage_events"]
    assert [(event["fromStage"], event["toStage"]) for event in events] == [(None, "pending")]

    # Sair de produção e voltar não duplica o card do orçamento.
    assert client.patch(f"/api/quotes/{quote['id']}", json={"crm_stage": "closed"}).status_code == 200
    assert client.patch(f"/api/quotes/{quote['id']}", json={"crm_stage": "producing"}).status_code == 200
    assert len(client.get("/api/print-jobs").json()["print_jobs"]) == 1


def test_quote_can_be_converted_without_approval_tag(client, company):
    quote = create_quote(client, company)
    assert quote["status"] == "draft"

    response = client.post(f"/api/quotes/{quote['id']}/convert")
    assert response.status_code == 201
    assert client.get("/api/quotes").json()["quotes"][0]["crmStage"] == "billed"


def test_duplicate_creates_a_draft_with_the_same_items(client, company):
    quote = create_quote(client, company)
    items = client.get("/api/quote-items").json()["quote_items"]

    payload = {
        "partner_id": quote["companyId"],
        "contact_id": quote["contactId"] or "",
        "valid_until": quote["validUntil"],
        "notes": quote["notes"] or "",
        "items": [
            {
                "product_id": item["productId"] or "",
                "description": item["description"],
                "quantity": item["quantity"],
                "unit_price": item["unitPrice"],
            }
            for item in items
            if item["quoteId"] == quote["id"]
        ],
    }
    response = client.post("/api/quotes", json=payload)
    assert response.status_code == 201
    duplicate = response.json()["quote"]
    assert duplicate["id"] != quote["id"]
    assert duplicate["number"] != quote["number"]
    assert duplicate["status"] == "draft"
    assert duplicate["total"] == quote["total"]
    assert duplicate["companyId"] == company["id"]
