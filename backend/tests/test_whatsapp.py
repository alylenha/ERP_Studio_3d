"""Integração WhatsApp: configuração, modelos e envio com confirmação (sem rede)."""

from __future__ import annotations

import sqlite3

import pytest
from fastapi.testclient import TestClient

from app import db as db_module
from app.routers import whatsapp


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("APP_DB", str(tmp_path / "test.db"))
    db_module._initialized.clear()
    from app.main import app

    with TestClient(app) as test_client:
        test_client.db_path = tmp_path / "test.db"
        yield test_client
    db_module._initialized.clear()


@pytest.fixture()
def calls(monkeypatch):
    recorded: list = []

    async def fake(method, url, token, payload=None):
        recorded.append({"method": method, "url": url, "token": token, "payload": payload})
        if method == "GET":
            return 200, {"display_phone_number": "+55 11 0000-0000", "verified_name": "Teste"}
        return 200, {"messages": [{"id": "wamid.TESTE"}]}

    monkeypatch.setattr(whatsapp, "graph_request", fake)
    return recorded


def configure(client):
    return client.put(
        "/api/whatsapp/settings",
        json={"provider": "meta", "phoneNumberId": "123456", "accessToken": "TOKEN-SECRETO"},
    )


def test_normalize_phone():
    assert whatsapp.normalize_phone("(11) 90000-0000") == "5511900000000"
    assert whatsapp.normalize_phone("+1 415 555 0100") == "14155550100"
    assert whatsapp.normalize_phone("11 3000-0000") == "551130000000"
    assert whatsapp.normalize_phone("0055 11 900000000") == "5511900000000"
    assert whatsapp.normalize_phone("90000-0000") is None


def test_defaults_to_web_without_api(client):
    settings = client.get("/api/whatsapp/settings").json()["settings"]
    assert settings["provider"] == "web"
    assert settings["apiReady"] is False and settings["configured"] is False


def test_token_is_encrypted_and_never_returned(client):
    response = configure(client)
    assert response.status_code == 200
    settings = response.json()["settings"]
    assert settings["hasToken"] is True and settings["apiReady"] is True
    assert "TOKEN-SECRETO" not in response.text
    raw = sqlite3.connect(client.db_path).execute("SELECT access_token FROM whatsapp_settings").fetchone()[0]
    assert raw.startswith("enc:v1:") and "TOKEN-SECRETO" not in raw
    # Salvar de novo sem token mantém o token guardado.
    again = client.put("/api/whatsapp/settings", json={"provider": "meta", "phoneNumberId": "123456"})
    assert again.json()["settings"]["hasToken"] is True


def test_meta_requires_phone_number_id(client):
    response = client.put("/api/whatsapp/settings", json={"provider": "meta"})
    assert response.status_code == 400


def test_templates_crud(client):
    created = client.post(
        "/api/whatsapp/templates", json={"name": "Orçamento", "body": "Olá {cliente}, segue o orçamento {orcamento}."}
    )
    assert created.status_code == 201
    template = created.json()["template"]
    assert template["language"] == "pt_BR"
    bad = client.post("/api/whatsapp/templates", json={"name": "X", "body": "Y", "metaTemplateName": "Com Espaço"})
    assert bad.status_code == 400
    patched = client.patch(
        f"/api/whatsapp/templates/{template['id']}",
        json={"name": "Orçamento", "body": "Oi {cliente}", "metaTemplateName": "orcamento_v1"},
    )
    assert patched.status_code == 200
    listed = client.get("/api/whatsapp/templates").json()["templates"]
    assert listed[0]["metaTemplateName"] == "orcamento_v1"
    client.delete(f"/api/whatsapp/templates/{template['id']}")
    assert client.get("/api/whatsapp/templates").json()["templates"] == []


def test_send_requires_confirmation_and_api(client, calls):
    no_api = client.post("/api/whatsapp/send", json={"to": "11900000000", "body": "Oi", "confirm": True})
    assert no_api.status_code == 400
    configure(client)
    unconfirmed = client.post("/api/whatsapp/send", json={"to": "11900000000", "body": "Oi"})
    assert unconfirmed.status_code == 400
    assert calls == []


def test_send_text_and_template(client, calls):
    configure(client)
    sent = client.post(
        "/api/whatsapp/send", json={"to": "(11) 90000-0000", "body": "Oi", "confirm": True, "quoteId": "q1"}
    )
    assert sent.status_code == 200 and sent.json()["messageId"] == "wamid.TESTE"
    assert calls[-1]["url"].endswith("/v23.0/123456/messages")
    assert calls[-1]["token"] == "TOKEN-SECRETO"
    assert calls[-1]["payload"]["to"] == "5511900000000"
    assert calls[-1]["payload"]["type"] == "text"

    template = client.post(
        "/api/whatsapp/templates",
        json={"name": "Aprovado", "body": "Oi {cliente}", "metaTemplateName": "orcamento_v1"},
    ).json()["template"]
    client.post(
        "/api/whatsapp/send",
        json={"to": "11900000000", "templateId": template["id"], "variables": ["Ana"], "confirm": True},
    )
    payload = calls[-1]["payload"]
    assert payload["type"] == "template"
    assert payload["template"]["name"] == "orcamento_v1"
    assert payload["template"]["components"][0]["parameters"][0]["text"] == "Ana"
    log = sqlite3.connect(client.db_path).execute("SELECT COUNT(*), MIN(status) FROM whatsapp_messages").fetchone()
    assert log == (2, "sent")


def test_send_reports_meta_error(client, monkeypatch):
    async def failing(method, url, token, payload=None):
        return 401, {"error": {"message": "Invalid OAuth access token", "code": 190}}

    monkeypatch.setattr(whatsapp, "graph_request", failing)
    configure(client)
    response = client.post("/api/whatsapp/send", json={"to": "11900000000", "body": "Oi", "confirm": True})
    assert response.status_code == 502
    assert "190" in response.json()["error"]


def test_test_connection(client, calls):
    configure(client)
    result = client.post("/api/whatsapp/test").json()
    assert result["verifiedName"] == "Teste"
    assert "fields=" in calls[-1]["url"]


# ------------------------------------------------------------ OpenWA local


@pytest.fixture()
def openwa_calls(monkeypatch):
    recorded: list = []

    async def fake(method, url, api_key, payload=None):
        recorded.append({"method": method, "url": url, "key": api_key, "payload": payload})
        if method == "GET":
            return 200, {"id": "loja", "status": "ready", "phone": "5511999990000", "pushName": "PatoBoia"}
        return 201, {"messageId": "true_5511900000000@c.us_ABC", "timestamp": 1}

    monkeypatch.setattr(whatsapp, "openwa_request", fake)
    return recorded


def configure_openwa(client, **extra):
    payload = {"provider": "openwa", "openwaSessionId": "loja", "openwaApiKey": "CHAVE-OPENWA"}
    payload.update(extra)
    return client.put("/api/whatsapp/settings", json=payload)


def test_openwa_key_is_encrypted_and_url_defaults_to_localhost(client):
    response = configure_openwa(client)
    assert response.status_code == 200
    settings = response.json()["settings"]
    assert settings["provider"] == "openwa" and settings["apiReady"] is True
    assert settings["openwaUrl"] == "http://localhost:2785" and settings["hasOpenwaKey"] is True
    assert "CHAVE-OPENWA" not in response.text
    raw = sqlite3.connect(client.db_path).execute("SELECT openwa_api_key FROM whatsapp_settings").fetchone()[0]
    assert raw.startswith("enc:v1:") and "CHAVE-OPENWA" not in raw


def test_openwa_only_accepts_local_address(client):
    for url in ("https://example.com", "http://192.168.0.10:2785", "http://localhost:2785/api", "file:///etc"):
        assert configure_openwa(client, openwaUrl=url).status_code == 400
    assert configure_openwa(client, openwaUrl="http://127.0.0.1:3000/").json()["settings"]["openwaUrl"] == (
        "http://127.0.0.1:3000"
    )


def test_openwa_requires_session(client):
    assert client.put("/api/whatsapp/settings", json={"provider": "openwa"}).status_code == 400
    assert configure_openwa(client, openwaSessionId="../admin").status_code == 400


def test_openwa_keeps_meta_token_separate(client):
    configure(client)
    configure_openwa(client)
    raw = sqlite3.connect(client.db_path).execute(
        "SELECT access_token, openwa_api_key FROM whatsapp_settings"
    ).fetchone()
    assert raw[0] and raw[1] and raw[0] != raw[1]
    back = client.put("/api/whatsapp/settings", json={"provider": "meta", "phoneNumberId": "123456"})
    assert back.json()["settings"]["apiReady"] is True


def test_openwa_send_needs_confirmation(client, openwa_calls):
    configure_openwa(client)
    response = client.post("/api/whatsapp/send", json={"to": "11900000000", "body": "Oi"})
    assert response.status_code == 400
    assert openwa_calls == []


def test_openwa_send_text(client, openwa_calls, calls):
    configure_openwa(client)
    template = client.post(
        "/api/whatsapp/templates",
        json={"name": "Aprovado", "body": "Oi {cliente}", "metaTemplateName": "orcamento_v1"},
    ).json()["template"]
    sent = client.post(
        "/api/whatsapp/send",
        json={"to": "(11) 90000-0000", "body": "Oi Ana", "templateId": template["id"], "confirm": True},
    )
    assert sent.status_code == 200
    assert sent.json()["messageId"] == "true_5511900000000@c.us_ABC"
    assert openwa_calls[-1]["url"] == "http://localhost:2785/api/sessions/loja/messages/send-text"
    assert openwa_calls[-1]["key"] == "CHAVE-OPENWA"
    # No OpenWA vai o texto da prévia, nunca o modelo da Meta.
    assert openwa_calls[-1]["payload"] == {"chatId": "5511900000000@c.us", "text": "Oi Ana"}
    assert calls == []
    row = sqlite3.connect(client.db_path).execute("SELECT status, to_phone FROM whatsapp_messages").fetchone()
    assert row == ("sent", "5511900000000")


def test_openwa_errors_are_logged(client, monkeypatch):
    async def refused(method, url, api_key, payload=None):
        return 401, {"statusCode": 401, "message": "Invalid API key"}

    monkeypatch.setattr(whatsapp, "openwa_request", refused)
    configure_openwa(client)
    response = client.post("/api/whatsapp/send", json={"to": "11900000000", "body": "Oi", "confirm": True})
    assert response.status_code == 502 and "chave" in response.json()["error"]
    row = sqlite3.connect(client.db_path).execute("SELECT status FROM whatsapp_messages").fetchone()
    assert row == ("failed",)


def test_openwa_offline(client, monkeypatch):
    import httpx

    async def offline(method, url, api_key, payload=None):
        raise httpx.ConnectError("refused")

    monkeypatch.setattr(whatsapp, "openwa_request", offline)
    configure_openwa(client)
    response = client.post("/api/whatsapp/test")
    assert response.status_code == 502 and "OpenWA" in response.json()["error"]


def test_openwa_test_connection(client, openwa_calls):
    configure_openwa(client)
    result = client.post("/api/whatsapp/test").json()
    assert result["provider"] == "openwa" and result["ready"] is True and result["sessionStatus"] == "ready"
    assert openwa_calls[-1]["url"] == "http://localhost:2785/api/sessions/loja"


def test_country_code_rejects_ddd_mixed_in(client):
    response = client.put("/api/whatsapp/settings", json={"provider": "web", "defaultCountryCode": "5545"})
    assert response.status_code == 400 and "DDI" in response.json()["error"]
    ok = client.put("/api/whatsapp/settings", json={"provider": "web", "defaultCountryCode": "+55"})
    assert ok.json()["settings"]["defaultCountryCode"] == "55"
    # Telefone com DDD 45 sai com o DDI 55 na frente.
    assert whatsapp.normalize_phone("(45) 99999-0000", "55") == "5545999990000"
