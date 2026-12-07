"""Alertas de pontos críticos e a análise opcional por IA (Gemini)."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from app import db as db_module
from app.routers import ai as ai_router
from app.routers._common import now_ms

DAY = 86_400_000


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("APP_DB", str(tmp_path / "test.db"))
    db_module._initialized.clear()
    from app.main import app

    with TestClient(app) as test_client:
        yield test_client
    db_module._initialized.clear()


def run(sql: str, *params):
    with db_module.get_db() as conn:
        conn.execute(sql, params)
        conn.commit()


def ids(client) -> dict:
    response = client.get("/api/ai/alerts")
    assert response.status_code == 200, response.text
    return {alert["id"]: alert for alert in response.json()["alerts"]}


def test_sem_dados_sem_alertas(client):
    body = client.get("/api/ai/alerts").json()
    assert body["alerts"] == []
    assert body["counts"] == {"critical": 0, "warning": 0}
    assert body["aiEnabled"] is False


def test_estoque_zerado_baixo_e_fila_sem_filamento(client):
    now = now_ms()
    run(
        "INSERT INTO materials (id, owner_sub, name, category, unit, current_stock, minimum_stock, "
        "created_at, updated_at) VALUES ('m1', 'local', 'PLA Preto', 'filament', 'g', 150, 200, ?, ?)",
        now, now,
    )
    run(
        "INSERT INTO materials (id, owner_sub, name, category, unit, current_stock, minimum_stock, "
        "created_at, updated_at) VALUES ('m2', 'local', 'Lixa 400', 'aggregate', 'un', 0, 2, ?, ?)",
        now, now,
    )
    run(
        "INSERT INTO print_jobs (id, owner_sub, name, status, material_id, filament_used, "
        "created_at, updated_at) VALUES ('j1', 'local', 'Vaso', 'pending', 'm1', 400, ?, ?)",
        now, now,
    )
    alerts = ids(client)
    assert alerts["stock-empty"]["severity"] == "critical"
    assert "Lixa 400" in alerts["stock-empty"]["items"][0]
    assert alerts["stock-low"]["severity"] == "warning"
    assert "PLA Preto" in alerts["stock-low"]["items"][0]
    assert "fila pede 400 g, há 150 g" in alerts["stock-queue-short"]["items"][0]


def test_financeiro_vencidos_e_caixa(client):
    now = now_ms()
    run(
        "INSERT INTO companies (id, owner_sub, name, created_at, updated_at) "
        "VALUES ('c1', 'local', 'Cliente Sigiloso', ?, ?)", now, now,
    )
    run(
        "INSERT INTO invoices (id, owner_sub, number, company_id, total, status, issue_date, "
        "due_date, created_at, updated_at) VALUES ('i1', 'local', 'F-001', 'c1', 300, 'sent', ?, ?, ?, ?)",
        now - 20 * DAY, now - 10 * DAY, now, now,
    )
    # Fatura parcelada: só a parcela vencida entra.
    run(
        "INSERT INTO invoices (id, owner_sub, number, company_id, total, status, issue_date, "
        "due_date, created_at, updated_at) VALUES ('i2', 'local', 'F-002', 'c1', 200, 'sent', ?, ?, ?, ?)",
        now, now + 60 * DAY, now, now,
    )
    run(
        "INSERT INTO invoice_installments (id, owner_sub, invoice_id, seq, amount, due_date, "
        "status, created_at, updated_at) VALUES ('p1', 'local', 'i2', 1, 100, ?, 'open', ?, ?)",
        now - 2 * DAY, now, now,
    )
    run(
        "INSERT INTO invoice_installments (id, owner_sub, invoice_id, seq, amount, due_date, "
        "status, created_at, updated_at) VALUES ('p2', 'local', 'i2', 2, 100, ?, 'open', ?, ?)",
        now + 30 * DAY, now, now,
    )
    run(
        "INSERT INTO payables (id, owner_sub, description, amount, due_date, status, created_at, "
        "updated_at) VALUES ('a1', 'local', 'Filamento', 90, ?, 'open', ?, ?)",
        now - DAY, now, now,
    )
    run(
        "INSERT INTO payables (id, owner_sub, description, amount, due_date, status, created_at, "
        "updated_at) VALUES ('a2', 'local', 'Energia', 50, ?, 'open', ?, ?)",
        now + 3 * DAY, now, now,
    )
    run(
        "INSERT INTO cash_accounts (id, owner_sub, name, opening_balance, active, created_at, "
        "updated_at) VALUES ('k1', 'local', 'Banco', 100, 1, ?, ?)", now, now,
    )
    alerts = ids(client)
    received = alerts["fin-receivables-overdue"]
    assert "R$ 400,00" in received["title"]
    assert len(received["items"]) == 2
    assert alerts["fin-payables-overdue"]["severity"] == "critical"
    assert alerts["fin-payables-due"]["severity"] == "warning"
    # 100 + 0 a receber em 7 dias - 140 a pagar = -40
    assert "R$ -40,00" in alerts["fin-cash-projection"]["title"]
    ordered = [a["severity"] for a in client.get("/api/ai/alerts").json()["alerts"]]
    assert ordered == sorted(ordered, key=lambda s: s != "critical")


def test_operacoes_jobs_parados_e_rnc(client):
    now = now_ms()
    run(
        "INSERT INTO print_jobs (id, owner_sub, name, status, priority, created_at, updated_at) "
        "VALUES ('j1', 'local', 'Suporte', 'pending', 'high', ?, ?)",
        now - 10 * DAY, now - 10 * DAY,
    )
    run(
        "INSERT INTO print_jobs (id, owner_sub, name, status, created_at, updated_at) "
        "VALUES ('j2', 'local', 'Peça X', 'failed', ?, ?)", now, now,
    )
    run(
        "INSERT INTO nonconformances (id, owner_sub, defect, phase, disposition, action_due, "
        "status, occurred_at, created_at, updated_at) "
        "VALUES ('n1', 'local', 'warping', 'printing', 'scrap', ?, 'open', ?, ?, ?)",
        now - DAY, now - 5 * DAY, now, now,
    )
    alerts = ids(client)
    assert alerts["ops-jobs-stale"]["severity"] == "critical"
    assert alerts["ops-jobs-failed"]["items"] == ["Peça X"]
    assert alerts["ops-nc-action-late"]["severity"] == "critical"
    assert "ops-nc-open" not in alerts


def test_analise_desligada_por_padrao_e_sem_nomes_de_clientes(client, monkeypatch):
    assert client.post("/api/ai/alerts/analyze").status_code == 409

    response = client.put(
        "/api/ai/settings",
        json={
            "preset": "google",
            "baseUrl": ai_router.GOOGLE_BASE_URL,
            "model": "gemini-3.8-flash",
            "apiKey": "chave-teste",
        },
    )
    assert response.status_code == 200, response.text
    settings = response.json()["settings"]
    assert settings["preset"] == "google"
    assert settings["alertsAi"] is False
    assert "chave-teste" not in response.text
    assert client.post("/api/ai/alerts/analyze").status_code == 409

    response = client.put(
        "/api/ai/settings",
        json={
            "preset": "google",
            "baseUrl": ai_router.GOOGLE_BASE_URL,
            "model": "gemini-3.8-flash",
            "alertsAi": True,
        },
    )
    assert response.json()["settings"]["alertsAi"] is True
    assert response.json()["settings"]["hasKey"] is True
    assert client.get("/api/ai/alerts").json()["aiEnabled"] is True

    now = now_ms()
    run(
        "INSERT INTO companies (id, owner_sub, name, created_at, updated_at) "
        "VALUES ('c1', 'local', 'Cliente Sigiloso', ?, ?)", now, now,
    )
    run(
        "INSERT INTO invoices (id, owner_sub, number, company_id, total, status, issue_date, "
        "due_date, created_at, updated_at) VALUES ('i1', 'local', 'F-001', 'c1', 300, 'sent', ?, ?, ?, ?)",
        now, now - DAY, now, now,
    )

    captured = {}

    async def fake_complete(settings, messages):
        captured["settings"] = settings
        captured["messages"] = messages
        return {"reply": "**Prioridade de hoje**: cobrar F-001.", "model": settings["model"]}

    monkeypatch.setattr(ai_router, "complete", fake_complete)
    response = client.post("/api/ai/alerts/analyze")
    assert response.status_code == 200, response.text
    body = response.json()
    assert "Prioridade" in body["analysis"]
    sent = "\n".join(message["content"] for message in captured["messages"])
    assert "recebimento vencido" in sent
    assert "Cliente Sigiloso" not in sent
    assert captured["settings"]["apiKey"] == "chave-teste"


def test_payload_gemini_limita_raciocinio():
    payload = ai_router._payload(
        {"preset": "google", "model": "gemini-3.8-flash"}, [{"role": "user", "content": "oi"}], False
    )
    assert payload["reasoning_effort"] == "low"
    assert payload["max_tokens"] >= 2000
    other = ai_router._payload({"preset": "ollama", "model": "x"}, [], False)
    assert "reasoning_effort" not in other
