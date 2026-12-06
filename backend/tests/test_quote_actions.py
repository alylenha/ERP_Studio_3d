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

    # Voltar o orçamento tira o card pendente; voltar a produzir abre um card novo.
    assert client.patch(f"/api/quotes/{quote['id']}", json={"crm_stage": "closed"}).status_code == 200
    assert client.get("/api/print-jobs").json()["print_jobs"] == []
    assert client.patch(f"/api/quotes/{quote['id']}", json={"crm_stage": "producing"}).status_code == 200
    jobs = client.get("/api/print-jobs").json()["print_jobs"]
    assert len(jobs) == 1
    assert jobs[0]["id"] != card["id"]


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


# ------------------------------------------ orçamento que volta de produção


def producing_job(client, company):
    quote = create_quote(client, company)
    assert client.patch(f"/api/quotes/{quote['id']}", json={"crm_stage": "producing"}).status_code == 200
    jobs = client.get("/api/print-jobs").json()["print_jobs"]
    assert len(jobs) == 1
    return quote, jobs[0]


def move_job(client, job_id, stage):
    response = client.patch(
        f"/api/print-jobs/{job_id}/stage", json={"stage": stage, "confirmation": "quero"}
    )
    assert response.status_code == 200, response.text


def test_pending_job_leaves_the_queue_without_asking(client, company):
    quote, job = producing_job(client, company)

    response = client.patch(f"/api/quotes/{quote['id']}", json={"crm_stage": "negotiation"})
    assert response.status_code == 200, response.text
    assert response.json()["removedJobs"] == [job["id"]]
    assert response.json()["quote"]["crmStage"] == "negotiation"
    assert client.get("/api/print-jobs").json()["print_jobs"] == []
    events = client.get("/api/job-stage-events").json()["job_stage_events"]
    assert events == []


def test_started_job_needs_confirmation_before_leaving(client, company):
    quote, job = producing_job(client, company)
    move_job(client, job["id"], "printing")

    response = client.patch(f"/api/quotes/{quote['id']}", json={"crm_stage": "closed"})
    assert response.status_code == 409
    data = response.json()
    assert data["code"] == "production_job_started"
    assert "Imprimindo" in data["confirm"]
    # Nada mudou sem a confirmação.
    assert client.get("/api/quotes").json()["quotes"][0]["crmStage"] == "producing"
    assert len(client.get("/api/print-jobs").json()["print_jobs"]) == 1

    response = client.patch(
        f"/api/quotes/{quote['id']}",
        json={"crm_stage": "closed", "remove_production_job": True},
    )
    assert response.status_code == 200, response.text
    assert response.json()["quote"]["crmStage"] == "closed"
    assert client.get("/api/print-jobs").json()["print_jobs"] == []


def test_prep_stage_also_counts_as_started(client, company):
    quote, job = producing_job(client, company)
    move_job(client, job["id"], "prep")
    response = client.patch(f"/api/quotes/{quote['id']}", json={"crm_stage": "budget"})
    assert response.status_code == 409


def test_cancelled_quote_also_leaves_production(client, company):
    quote, job = producing_job(client, company)
    response = client.patch(f"/api/quotes/{quote['id']}", json={"status": "cancelled"})
    assert response.status_code == 200, response.text
    assert response.json()["quote"]["crmStage"] == "lost"
    assert client.get("/api/print-jobs").json()["print_jobs"] == []


def test_cancel_with_started_job_rolls_back_without_confirmation(client, company):
    quote, job = producing_job(client, company)
    move_job(client, job["id"], "printing")
    response = client.patch(
        f"/api/quotes/{quote['id']}",
        json={"status": "cancelled", "items": [{"description": "Outro", "quantity": 1, "unit_price": 1}]},
    )
    assert response.status_code == 409
    saved = client.get("/api/quotes").json()["quotes"][0]
    assert saved["status"] == "draft"
    assert saved["total"] == 100.0


def test_resending_a_producing_quote_keeps_the_job(client, company):
    quote, job = producing_job(client, company)
    response = client.patch(f"/api/quotes/{quote['id']}", json={"status": "sent"})
    assert response.status_code == 200, response.text
    assert response.json()["quote"]["crmStage"] == "producing"
    assert len(client.get("/api/print-jobs").json()["print_jobs"]) == 1


def test_moving_forward_to_billed_keeps_the_job(client, company):
    quote, job = producing_job(client, company)
    response = client.patch(f"/api/quotes/{quote['id']}", json={"crm_stage": "billed"})
    assert response.status_code == 200
    assert response.json()["removedJobs"] == []
    assert len(client.get("/api/print-jobs").json()["print_jobs"]) == 1


def test_done_job_gives_filament_back_and_keeps_failure_records(client, company, tmp_path):
    import sqlite3

    material = client.post(
        "/api/materials",
        json={"name": "PLA Preto", "filament_type": "pla", "cost_per_unit": 0.1},
    ).json()["material"]
    lot = client.post(
        "/api/material-lots",
        json={
            "material_id": material["id"],
            "quantity": 1000,
            "total_cost": 100,
            "unit": "g",
            "code": "L1",
            "purchased_at": 1,
        },
    )
    assert lot.status_code == 201, lot.text
    quote, job = producing_job(client, company)
    with sqlite3.connect(tmp_path / "test.db") as raw:
        raw.execute(
            "UPDATE print_jobs SET material_id = ?, filament_used = 120 WHERE id = ?",
            (material["id"], job["id"]),
        )
    def stock():
        materials = client.get("/api/materials").json()["materials"]
        return next(m for m in materials if m["id"] == material["id"])["currentStock"]

    before = stock()
    failure = client.post(
        "/api/nonconformances",
        json={
            "defect": "warping",
            "phase": "printing",
            "disposition": "scrap",
            "print_job_id": job["id"],
            "grams_lost": 30,
            "hours_lost": 1,
            "details": "Descolou",
        },
    )
    assert failure.status_code == 201, failure.text
    move_job(client, job["id"], "done")
    assert stock() == pytest.approx(before - 150)

    response = client.patch(f"/api/quotes/{quote['id']}", json={"crm_stage": "closed"})
    assert response.status_code == 409
    confirm = response.json()["confirm"]
    assert "120 g de filamento" in confirm
    assert "1 registro(s) de falha" in confirm

    response = client.patch(
        f"/api/quotes/{quote['id']}",
        json={"crm_stage": "closed", "remove_production_job": True},
    )
    assert response.status_code == 200, response.text
    # A saída do job volta; o refugo da falha continua baixado.
    assert stock() == pytest.approx(before - 30)
    records = client.get("/api/nonconformances").json()["nonconformances"]
    assert len(records) == 1
    assert records[0]["printJobId"] is None
    assert "Job removido" in records[0]["details"]
