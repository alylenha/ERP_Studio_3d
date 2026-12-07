"""Integração com o Mercado Livre (consulta periódica) e avisos pelo ntfy.

A API do Mercado Livre e o ntfy são simulados com httpx.MockTransport:
nenhum teste sai para a internet.
"""

from __future__ import annotations

import json
from urllib.parse import parse_qs

import httpx
import pytest
from fastapi.testclient import TestClient

from app import db as db_module
from app import mercadolivre as ml
from app.routers._common import now_ms

DAY = 86_400_000


class FakeML:
    """Estado da API falsa: pedidos, envios, tokens e avisos recebidos pelo ntfy."""

    def __init__(self):
        self.orders: list[dict] = []
        self.shipments: dict[str, dict] = {}
        self.ntfy: list[dict] = []
        self.token_calls: list[dict] = []
        self.refresh_count = 0
        self.searches: list[dict] = []

    def handler(self, request: httpx.Request) -> httpx.Response:
        url = request.url
        if url.host == "ntfy.sh":
            self.ntfy.append(json.loads(request.content))
            return httpx.Response(200, json={"id": "x"})
        if url.path == "/oauth/token":
            form = {k: v[0] for k, v in parse_qs(request.content.decode()).items()}
            self.token_calls.append(form)
            if form["grant_type"] == "refresh_token":
                self.refresh_count += 1
            return httpx.Response(
                200,
                json={
                    "access_token": f"APP_USR-access-{len(self.token_calls)}",
                    "refresh_token": f"TG-refresh-{len(self.token_calls)}",
                    "expires_in": 21600,
                    "user_id": 777,
                },
            )
        assert request.headers["Authorization"].startswith("Bearer APP_USR-access-")
        if url.path == "/users/me":
            return httpx.Response(200, json={"id": 777, "nickname": "PATOBOIA"})
        if url.path == "/orders/search":
            params = dict(url.params)
            self.searches.append(params)
            assert params["seller"] == "777"
            offset = int(params.get("offset", 0))
            limit = int(params.get("limit", 50))
            # Como na API real: a busca do vendedor esconde os cancelados.
            visible = [o for o in self.orders if o["status"] != "cancelled"]
            page = visible[offset : offset + limit]
            return httpx.Response(200, json={"results": page, "paging": {"total": len(visible)}})
        if url.path.startswith("/orders/"):
            order_id = url.path.split("/")[2]
            for found in self.orders:
                if str(found["id"]) == order_id:
                    return httpx.Response(200, json=found)
            return httpx.Response(404, json={})
        if url.path.startswith("/shipments/"):
            parts = url.path.split("/")
            shipment = self.shipments.get(parts[2])
            if shipment is None:
                return httpx.Response(404, json={})
            if len(parts) > 3 and parts[3] == "sla":
                if not shipment.get("_limit"):
                    return httpx.Response(404, json={"message": "failed to retrieve data"})
                return httpx.Response(200, json={"status": "on_time", "expected_date": f"{shipment['_limit']}T23:59:59-03:00"})
            assert request.headers.get("x-format-new") == "true"
            return httpx.Response(200, json={k: v for k, v in shipment.items() if k != "_limit"})
        return httpx.Response(404, json={"message": "not found"})


@pytest.fixture()
def fake(monkeypatch):
    api = FakeML()
    monkeypatch.setattr(ml, "transport", httpx.MockTransport(api.handler))
    return api


@pytest.fixture()
def client(tmp_path, monkeypatch, fake):
    monkeypatch.setenv("APP_DB", str(tmp_path / "test.db"))
    db_module._initialized.clear()
    from app.main import app

    with TestClient(app) as test_client:
        yield test_client
    db_module._initialized.clear()


def run(sql: str, *params):
    with db_module.get_db() as conn:
        conn.execute(sql, params)


def query(sql: str, *params):
    with db_module.get_db() as conn:
        return [dict(r) for r in conn.execute(sql, params).fetchall()]


def connect(client, fake) -> None:
    r = client.put(
        "/api/mercadolivre/settings",
        json={"clientId": "123456", "clientSecret": "segredo", "redirectUri": "https://localhost/ml"},
    )
    assert r.status_code == 200, r.text
    start = client.post("/api/mercadolivre/oauth/start").json()["url"]
    assert start.startswith("https://auth.mercadolivre.com.br/authorization?")
    state = parse_qs(start.split("?", 1)[1])["state"][0]
    assert "code_challenge" in start
    r = client.post(
        "/api/mercadolivre/oauth/exchange",
        json={"code": f"https://localhost/ml?code=TG-abc&state={state}"},
    )
    assert r.status_code == 200, r.text
    assert r.json()["connected"] is True
    assert r.json()["sellerNickname"] == "PATOBOIA"


def order(order_id, item="MLB111", qty=1, status="paid", shipping="S1", sku=None, tags=None, title="Vaso Geo"):
    return {
        "id": order_id,
        "status": status,
        "tags": tags or ["paid"],
        "date_created": "2026-12-06T10:00:00.000-03:00",
        "total_amount": 50.0 * qty,
        "buyer": {"id": 9, "nickname": "COMPRADOR1"},
        "shipping": {"id": shipping} if shipping else {},
        "order_items": [
            {
                "item": {"id": item, "title": title, "variation_id": None, "seller_sku": sku},
                "quantity": qty,
                "unit_price": 50.0,
            }
        ],
    }


def product(pid="p1", sku="VASO-01"):
    now = now_ms()
    run(
        "INSERT INTO materials (id, owner_sub, name, category, unit, current_stock, minimum_stock, "
        "created_at, updated_at) VALUES ('m1', 'local', 'PLA Preto', 'filament', 'g', 1000, 0, ?, ?)",
        now, now,
    )
    run(
        "INSERT INTO products (id, owner_sub, name, sku, material_id, weight_g, print_hours, cost_price, "
        "sell_price, created_at, updated_at) VALUES (?, 'local', 'Vaso Geométrico', ?, 'm1', 80, 2, 10, 50, ?, ?)",
        pid, sku, now, now,
    )


def test_oauth_salva_tokens_cifrados(client, fake):
    connect(client, fake)
    row = query("SELECT client_secret, access_token, refresh_token, seller_id FROM ml_settings")[0]
    assert row["seller_id"] == "777"
    for column in ("client_secret", "access_token", "refresh_token"):
        assert row[column].startswith("enc:v1:"), column
    form = fake.token_calls[0]
    assert form["grant_type"] == "authorization_code" and form["code"] == "TG-abc"
    assert form["code_verifier"]


def test_state_errado_recusado(client, fake):
    client.put(
        "/api/mercadolivre/settings",
        json={"clientId": "123456", "clientSecret": "s", "redirectUri": "https://localhost/ml"},
    )
    client.post("/api/mercadolivre/oauth/start")
    r = client.post("/api/mercadolivre/oauth/exchange", json={"code": "https://x/?code=a&state=outro"})
    assert r.status_code == 400
    assert not fake.token_calls


def test_pedido_pago_vira_job_pendente_com_ficha(client, fake):
    connect(client, fake)
    product()
    run(
        "INSERT INTO ml_listing_links (id, owner_sub, item_id, variation_id, product_id, pieces_per_unit, "
        "created_at, updated_at) VALUES ('l1', 'local', 'MLB111', '', 'p1', 1, 0, 0)"
    )
    fake.orders = [order(2000001, qty=2)]
    fake.shipments["S1"] = {"id": "S1", "status": "ready_to_ship", "logistic_type": "drop_off", "_limit": "2030-01-10"}
    r = client.post("/api/mercadolivre/sync")
    assert r.status_code == 200, r.text
    assert r.json()["summary"]["jobs"] == 1
    job = query("SELECT * FROM print_jobs")[0]
    assert job["stage"] == "pending" and job["status"] == "pending"
    assert job["product_id"] == "p1" and job["material_id"] == "m1"
    assert job["quantity"] == 2 and job["filament_used"] == 160 and job["print_time"] == 240
    assert job["sell_price"] == 100 and job["ml_order_id"] == "2000001"
    assert job["customer_name"] == "ML · COMPRADOR1"
    saved = query("SELECT handling_limit FROM ml_orders")[0]
    assert saved["handling_limit"] == "2030-01-10"  # veio do SLA (expected_date)

    # Consultar de novo não duplica.
    client.post("/api/mercadolivre/sync")
    assert len(query("SELECT id FROM print_jobs")) == 1


def test_sem_vinculo_cria_job_e_vincular_aplica_ficha(client, fake):
    connect(client, fake)
    product()
    fake.orders = [order(2000002, item="MLB222", qty=3)]
    fake.shipments["S1"] = {"id": "S1", "logistic_type": "drop_off", "shipping_option": {"estimated_handling_limit": {"date": "2030-01-10T00:00:00.000-03:00"}}}
    client.post("/api/mercadolivre/sync")
    job = query("SELECT * FROM print_jobs")[0]
    assert job["product_id"] is None and job["quantity"] == 3
    over = client.get("/api/mercadolivre/overview").json()
    assert over["unlinked"][0]["itemId"] == "MLB222"
    alerts = {a["id"] for a in client.get("/api/ai/alerts").json()["alerts"]}
    assert "ml-unlinked" in alerts

    r = client.put(
        "/api/mercadolivre/links",
        json={"itemId": "MLB222", "productId": "p1", "piecesPerUnit": 2, "title": "Vaso Geo"},
    )
    assert r.status_code == 200 and r.json()["jobsUpdated"] == 1
    job = query("SELECT * FROM print_jobs")[0]
    assert job["product_id"] == "p1" and job["quantity"] == 6 and job["filament_used"] == 480


def test_sku_igual_vincula_sozinho(client, fake):
    connect(client, fake)
    product(sku="VASO-01")
    fake.orders = [order(2000003, item="MLB333", sku="VASO-01")]
    client.post("/api/mercadolivre/sync")
    assert query("SELECT product_id FROM print_jobs")[0]["product_id"] == "p1"
    assert query("SELECT source FROM ml_listing_links")[0]["source"] == "sku"


def test_full_nao_gera_job_e_nao_pago_espera(client, fake):
    connect(client, fake)
    fake.orders = [order(2000004, shipping="S9"), order(2000005, status="payment_required", shipping=None)]
    fake.shipments["S9"] = {"id": "S9", "logistic_type": "fulfillment"}
    client.post("/api/mercadolivre/sync")
    assert query("SELECT id FROM print_jobs") == []
    rows = {r["order_id"]: r for r in query("SELECT * FROM ml_orders")}
    assert rows["2000004"]["skipped_reason"] == "full"
    assert rows["2000005"]["jobs_created"] == 0
    # Pagou depois: vira job na próxima consulta.
    fake.orders = [order(2000005, shipping=None)]
    client.post("/api/mercadolivre/sync")
    assert len(query("SELECT id FROM print_jobs")) == 1


def test_ntfy_urgente_e_cancelamento(client, fake):
    connect(client, fake)
    r = client.put("/api/notifications/ntfy", json={"enabled": True})
    topic = r.json()["ntfy"]["topic"]
    assert topic.startswith("patoboia-") and len(topic) > 30
    assert query("SELECT ntfy_topic FROM ml_settings")[0]["ntfy_topic"].startswith("enc:v1:")
    today = ml.br_today()
    fake.orders = [order(2000006)]
    fake.shipments["S1"] = {"id": "S1", "logistic_type": "drop_off", "_limit": today}
    client.post("/api/mercadolivre/sync")
    assert len(fake.ntfy) == 1
    sent = fake.ntfy[0]
    assert sent["topic"] == topic and sent["priority"] == 4 and "HOJE" in sent["title"]
    assert "COMPRADOR1" not in sent["title"] + sent["message"]  # nada do comprador no aviso
    alerts = {a["id"] for a in client.get("/api/ai/alerts").json()["alerts"]}
    assert "ml-today" in alerts

    fake.orders = [order(2000006, status="cancelled", tags=[])]
    client.post("/api/mercadolivre/sync")
    assert fake.ntfy[-1]["priority"] == 5 and "cancelado" in fake.ntfy[-1]["title"]
    # Job não é cancelado sozinho: fica para a pessoa decidir.
    assert query("SELECT cancelled_at FROM print_jobs")[0]["cancelled_at"] is None
    client.post("/api/mercadolivre/sync")
    assert sum(1 for n in fake.ntfy if n["priority"] == 5) == 1  # avisa uma vez só


def test_prazo_longo_vai_para_o_resumo(client, fake):
    connect(client, fake)
    client.put("/api/notifications/ntfy", json={"enabled": True})
    fake.orders = [order(2000007)]
    fake.shipments["S1"] = {"id": "S1", "logistic_type": "drop_off", "_limit": "2030-01-10"}
    client.post("/api/mercadolivre/sync")
    assert fake.ntfy == []
    r = client.post("/api/notifications/ntfy/digest")
    assert r.status_code == 200
    assert fake.ntfy[-1]["priority"] == 2 and "#2000007" in fake.ntfy[-1]["message"]


def test_agendador_respeita_intervalo_e_resumo_das_8h(client, fake):
    connect(client, fake)
    client.put("/api/notifications/ntfy", json={"enabled": True, "digestHour": 8})
    # 06/12/2026 07:00 em Brasília = 10:00 UTC
    seven = 1796637600000
    with db_module.get_db() as conn:
        first = ml.tick(conn, "local", seven)
        assert first["synced"] is True and first["digest"] is False
        again = ml.tick(conn, "local", seven + 60 * 60_000)  # 08:00: resumo sai e força consulta
        assert again["digest"] is True and again["synced"] is True
        later = ml.tick(conn, "local", seven + 2 * 60 * 60_000)  # 09:00: nada a fazer
        assert later == {"synced": False, "digest": False, "late": 0}
        after4h = ml.tick(conn, "local", seven + 5 * 60 * 60_000)
        assert after4h["synced"] is True
    assert len(fake.searches) == 3


def test_refresh_token_de_uso_unico(client, fake):
    connect(client, fake)
    run("UPDATE ml_settings SET token_expires_at = 1")
    fake.orders = []
    client.post("/api/mercadolivre/sync")
    assert fake.refresh_count == 1
    refresh_form = fake.token_calls[-1]
    assert refresh_form["refresh_token"] == "TG-refresh-1"
    with db_module.get_db() as conn:
        from app.secret_box import decrypt

        saved = conn.execute("SELECT refresh_token FROM ml_settings").fetchone()[0]
        assert decrypt(saved) == "TG-refresh-2"


def test_validacoes(client, fake):
    assert client.put("/api/mercadolivre/settings", json={"clientId": "abc"}).status_code == 400
    assert client.put("/api/mercadolivre/settings", json={"redirectUri": "http://site.com"}).status_code == 400
    assert client.put("/api/mercadolivre/settings", json={"intervalMinutes": 5}).status_code == 400
    assert client.post("/api/mercadolivre/sync").status_code == 400
    assert client.put("/api/notifications/ntfy", json={"server": "http://x"}).status_code == 400
    r = client.get("/api/mercadolivre/settings").json()
    assert r["intervalMinutes"] == 240 and r["connected"] is False


def test_prazo_de_fabricacao_quando_nao_ha_sla(client, fake):
    connect(client, fake)
    pedido = order(2000008)
    pedido["manufacturing_ending_date"] = "2030-02-01T00:00:00.000-03:00"
    fake.orders = [pedido]
    fake.shipments["S1"] = {"id": "S1", "logistic_type": "drop_off", "status": "pending"}
    client.post("/api/mercadolivre/sync")
    assert query("SELECT handling_limit FROM ml_orders")[0]["handling_limit"] == "2030-02-01"


def test_cancelado_some_da_busca_mas_e_detectado(client, fake):
    connect(client, fake)
    client.put("/api/notifications/ntfy", json={"enabled": True})
    fake.orders = [order(2000009)]
    fake.shipments["S1"] = {"id": "S1", "logistic_type": "drop_off", "_limit": "2030-01-10"}
    client.post("/api/mercadolivre/sync")
    fake.orders[0]["status"] = "cancelled"
    client.post("/api/mercadolivre/sync")
    assert fake.ntfy and fake.ntfy[-1]["priority"] == 5
    assert query("SELECT status FROM ml_orders")[0]["status"] == "cancelled"
