"""Aviso de e-mail de venda do Mercado Livre (Gmail metadados → ntfy).

Google e ntfy simulados com httpx.MockTransport: nenhum teste sai para a internet.
"""

from __future__ import annotations

import json
from urllib.parse import parse_qs

import httpx
import pytest
from fastapi.testclient import TestClient

from app import db as db_module
from app import gmail_alerts as gm
from app import mercadolivre as ml
from app.routers._common import now_ms

CLIENT_ID = "123-abc.apps.googleusercontent.com"
DMARC_OK = (
    "mx.google.com; dkim=pass header.i=@mercadolivre.com.br; spf=pass smtp.mailfrom=x; "
    "dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=mercadolivre.com.br"
)
DMARC_FAIL = "mx.google.com; spf=fail smtp.mailfrom=golpe.com; dmarc=fail (p=REJECT) header.from=mercadolivre.com.br"


def mail(mid, subject, sender="no-reply@mercadolivre.com.br", auth=DMARC_OK, date=None, labels=None):
    return {
        "id": mid,
        "internalDate": str(date if date is not None else now_ms()),
        "labelIds": labels or ["INBOX"],
        "payload": {
            "headers": [
                {"name": "From", "value": f"Mercado Livre <{sender}>"},
                {"name": "Subject", "value": subject},
                {"name": "Authentication-Results", "value": auth},
            ]
        },
    }


class FakeGoogle:
    def __init__(self):
        self.messages: dict[str, dict] = {}
        self.added: list[str] = []  # ordem de chegada (histórico)
        self.history_gone = False
        self.ntfy: list[dict] = []
        self.token_calls: list[dict] = []
        self.get_params: list[dict] = []
        self.refresh_fails = False
        self.revoked = False

    def deliver(self, message: dict) -> None:
        self.messages[message["id"]] = message
        self.added.append(message["id"])

    def handler(self, request: httpx.Request) -> httpx.Response:
        url = request.url
        if url.host == "ntfy.sh":
            self.ntfy.append(json.loads(request.content))
            return httpx.Response(200, json={"id": "x"})
        if url.host == "oauth2.googleapis.com" and url.path == "/token":
            form = {k: v[0] for k, v in parse_qs(request.content.decode()).items()}
            self.token_calls.append(form)
            if form["grant_type"] == "refresh_token" and self.refresh_fails:
                return httpx.Response(400, json={"error": "invalid_grant"})
            body = {"access_token": f"ya29.{len(self.token_calls)}", "expires_in": 3599, "scope": gm.SCOPE}
            if form["grant_type"] == "authorization_code":
                body["refresh_token"] = "1//refresh"
            return httpx.Response(200, json=body)
        if url.path == "/revoke":
            self.revoked = True
            return httpx.Response(200)
        assert request.headers["Authorization"].startswith("Bearer ya29.")
        path = url.path.replace("/gmail/v1/users/me", "")
        if path == "/profile":
            return httpx.Response(200, json={"emailAddress": "loja@example.com", "historyId": str(len(self.added))})
        if path == "/history":
            if self.history_gone:
                return httpx.Response(404, json={})
            start = int(url.params["startHistoryId"])
            new = self.added[start:]
            history = [{"messagesAdded": [{"message": {"id": mid}}]} for mid in new]
            return httpx.Response(200, json={"history": history, "historyId": str(len(self.added))})
        if path == "/messages":
            assert "q" not in url.params  # o escopo de metadados não aceita busca
            ids = list(reversed(self.added))
            return httpx.Response(200, json={"messages": [{"id": i} for i in ids]})
        if path.startswith("/messages/"):
            params = dict(url.params)
            self.get_params.append({"format": params.get("format"), "headers": url.params.get_list("metadataHeaders")})
            found = self.messages.get(path.split("/")[2])
            return httpx.Response(200, json=found) if found else httpx.Response(404, json={})
        return httpx.Response(404, json={})


@pytest.fixture()
def fake(monkeypatch):
    api = FakeGoogle()
    mock = httpx.MockTransport(api.handler)
    monkeypatch.setattr(gm, "transport", mock)
    monkeypatch.setattr(ml, "transport", mock)
    return api


@pytest.fixture()
def client(tmp_path, monkeypatch, fake):
    monkeypatch.setenv("APP_DB", str(tmp_path / "test.db"))
    db_module._initialized.clear()
    from app.main import app

    with TestClient(app) as test_client:
        yield test_client
    db_module._initialized.clear()


def query(sql: str, *params):
    with db_module.get_db() as conn:
        return [dict(r) for r in conn.execute(sql, params).fetchall()]


def connect(client, fake, ntfy=True):
    if ntfy:
        assert client.put("/api/notifications/ntfy", json={"enabled": True}).status_code == 200
    r = client.put(
        "/api/gmail/settings",
        json={"clientId": CLIENT_ID, "clientSecret": "GOCSPX-x", "redirectUri": "http://localhost:3000/api/gmail/callback"},
    )
    assert r.status_code == 200, r.text
    url = client.post("/api/gmail/oauth/start").json()["url"]
    query_ = parse_qs(url.split("?", 1)[1])
    assert query_["scope"] == [gm.SCOPE]
    assert query_["access_type"] == ["offline"] and query_["code_challenge_method"] == ["S256"]
    r = client.get("/api/gmail/callback", params={"code": "4/abc", "state": query_["state"][0]})
    assert r.status_code == 200, r.text
    return client.get("/api/gmail/settings").json()


def test_conecta_com_escopo_minimo_e_segredos_cifrados(client, fake):
    data = connect(client, fake)
    assert data["connected"] and data["enabled"] and data["account"] == "loja@example.com"
    row = query("SELECT * FROM gmail_settings")[0]
    for column in ("client_secret", "access_token", "refresh_token", "account_email"):
        assert row[column].startswith("enc:v1:"), column
    assert fake.token_calls[0]["code_verifier"]


def test_state_errado_recusado(client, fake):
    client.put("/api/gmail/settings", json={"clientId": CLIENT_ID, "clientSecret": "s", "redirectUri": "http://localhost:3000/x"})
    client.post("/api/gmail/oauth/start")
    r = client.post("/api/gmail/oauth/exchange", json={"code": "http://localhost:3000/x?code=a&state=outro"})
    assert r.status_code == 400
    assert not fake.token_calls


def test_client_id_invalido(client, fake):
    assert client.put("/api/gmail/settings", json={"clientId": "123456"}).status_code == 400


def test_email_de_venda_avisa_uma_vez_sem_conteudo(client, fake):
    fake.deliver(mail("old", "Você vendeu Vaso antigo"))  # antes da conexão: não avisa
    connect(client, fake)
    fake.deliver(mail("m1", "Você vendeu Vaso Geométrico para FULANO"))
    fake.deliver(mail("m2", "Você comprou Headset"))
    fake.deliver(mail("m3", "Promoção imperdível", sender="ofertas@r.mercadolivre.com.br"))
    r = client.post("/api/gmail/check")
    assert r.status_code == 200, r.text
    assert r.json()["summary"]["found"] == 1
    assert len(fake.ntfy) == 1
    sent = fake.ntfy[0]
    assert sent["message"] == "Chegou um e-mail de venda do Mercado Livre."
    assert "Vaso" not in json.dumps(sent) and "FULANO" not in json.dumps(sent)
    # Só metadados, só os três cabeçalhos.
    assert all(p["format"] == "metadata" for p in fake.get_params)
    assert set(fake.get_params[0]["headers"]) == {"From", "Subject", "Authentication-Results"}
    # Não guarda assunto nem remetente.
    assert query("SELECT message_id FROM gmail_seen") == [{"message_id": "m1"}]
    # Segunda verificação: nada novo, nada repetido.
    client.post("/api/gmail/check")
    assert len(fake.ntfy) == 1


def test_varios_emails_viram_um_aviso(client, fake):
    connect(client, fake)
    fake.deliver(mail("a", "Nova venda! Prepare o pacote"))
    fake.deliver(mail("b", "Pedido #2000001 pronto para envio", sender="nao-responder@mercadolivre.com.br"))
    client.post("/api/gmail/check")
    assert [n["message"] for n in fake.ntfy] == ["Chegaram 2 e-mails de venda do Mercado Livre."]


def test_email_falso_falha_no_dmarc(client, fake):
    connect(client, fake)
    fake.deliver(mail("g", "Você vendeu! Clique para receber", auth=DMARC_FAIL))
    fake.deliver(mail("s", "Você vendeu", labels=["SPAM"]))
    r = client.post("/api/gmail/check").json()
    assert r["summary"]["found"] == 0 and r["summary"]["suspicious"] == 1
    assert not fake.ntfy


def test_ntfy_desligado_guarda_pendente_e_avisa_depois(client, fake):
    connect(client, fake, ntfy=False)
    fake.deliver(mail("p", "Você vendeu Vaso"))
    data = client.post("/api/gmail/check").json()
    assert data["settings"]["pending"] == 1 and data["settings"]["lastCheckError"]
    client.put("/api/notifications/ntfy", json={"enabled": True})
    client.post("/api/gmail/check")
    assert len(fake.ntfy) == 1
    assert client.get("/api/gmail/settings").json()["pending"] == 0


def test_historico_expirado_lista_recentes(client, fake):
    connect(client, fake)
    fake.deliver(mail("h", "Você vendeu Vaso"))
    fake.history_gone = True
    r = client.post("/api/gmail/check").json()
    assert r["summary"]["found"] == 1 and len(fake.ntfy) == 1


def test_agendador_respeita_intervalo(client, fake):
    connect(client, fake)
    fake.deliver(mail("t", "Você vendeu Vaso"))
    with db_module.get_db() as conn:
        assert gm.tick(conn, "local") is False  # acabou de conectar
        assert gm.tick(conn, "local", now_ms() + 4 * 3600_000 + 1000) is True
    assert len(fake.ntfy) == 1


def test_autorizacao_expirada_avisa_reconectar(client, fake):
    connect(client, fake)
    with db_module.get_db() as conn:
        conn.execute("UPDATE gmail_settings SET token_expires_at = 0")
    fake.refresh_fails = True
    r = client.post("/api/gmail/check")
    assert r.status_code == 400
    data = client.get("/api/gmail/settings").json()
    assert data["connected"] is False and "Conectar" in data["lastCheckError"]
    assert [n["title"] for n in fake.ntfy] == ["Gmail desconectado"]


def test_desconectar_revoga(client, fake):
    connect(client, fake)
    data = client.post("/api/gmail/disconnect").json()
    assert fake.revoked and data["connected"] is False and data["account"] is None


@pytest.mark.parametrize(
    "subject,expected",
    [
        ("Você vendeu Vaso Geo", True),
        ("Nova venda: prepare o pacote", True),
        ("Pedido 2000001 cancelado", True),
        ("Você comprou Headset", False),
        ("Sua compra está a caminho", False),
        ("Finalize a sua compra de Headset", False),
        ("Devolvemos o seu dinheiro", False),
        ("Revenda autorizada", False),
    ],
)
def test_filtro_de_assunto(subject, expected):
    assert gm.is_sale_subject(subject) is expected
