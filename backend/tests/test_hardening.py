"""Proteções gerais da API: números inválidos, CSRF e exclusão de lote consumido."""

from __future__ import annotations

import math

import pytest
from fastapi.testclient import TestClient

from app import db as db_module


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("APP_DB", str(tmp_path / "test.db"))
    monkeypatch.delenv("APP_AUTH_PASSWORD", raising=False)
    db_module._initialized.clear()
    from app.main import app

    with TestClient(app) as test_client:
        yield test_client
    db_module._initialized.clear()


def post_raw(client, url, raw_json: str, **headers):
    """Envia JSON cru: o json do Python aceita os literais NaN e Infinity."""
    return client.post(
        url,
        content=raw_json.encode("utf-8"),
        headers={"Content-Type": "application/json", **headers},
    )


@pytest.fixture()
def account_and_company(client):
    company = client.post("/api/companies", json={"name": "Cliente"}).json()["company"]
    account = client.post("/api/cash-accounts", json={"name": "Caixa"}).json()["cash_account"]
    return account, company


# ------------------------------------------------------ números não finitos


@pytest.mark.parametrize("amount", ['"Infinity"', '"nan"', "NaN", "Infinity", "1e999"])
def test_lancamento_recusa_valor_nao_finito(client, account_and_company, amount):
    account, company = account_and_company
    response = post_raw(
        client,
        "/api/cash-movements",
        '{"cash_account_id": "%s", "type": "in", "amount": %s, "description": "Venda", '
        '"party_type": "customer", "party_id": "%s", "date": 1763318400000}'
        % (account["id"], amount, company["id"]),
    )
    assert response.status_code == 400
    # A listagem continua funcionando (um Infinity salvo quebraria o JSON).
    assert client.get("/api/cash-movements").status_code == 200
    assert client.get("/api/cash-accounts").status_code == 200


def test_saldo_inicial_nao_finito_nao_e_gravado(client):
    response = post_raw(client, "/api/cash-accounts", '{"name": "Caixa", "opening_balance": NaN}')
    assert response.status_code in (201, 400)
    listed = client.get("/api/cash-accounts")
    assert listed.status_code == 200
    for account in listed.json()["cash_accounts"]:
        assert math.isfinite(account["openingBalance"])


def test_job_com_numero_gigante_nao_derruba_a_api(client):
    response = post_raw(
        client, "/api/print-jobs", '{"name": "Peça", "filament_used": 1e999, "print_time": NaN}'
    )
    assert response.status_code in (201, 400)
    listed = client.get("/api/print-jobs")
    assert listed.status_code == 200


def test_lote_recusa_quantidade_infinita(client):
    material = client.post(
        "/api/materials", json={"name": "PLA Preto", "filament_type": "pla", "cost_per_unit": 0.1}
    ).json()["material"]
    response = post_raw(
        client,
        "/api/material-lots",
        '{"material_id": "%s", "quantity": Infinity, "total_cost": 10}' % material["id"],
    )
    assert response.status_code == 400


def test_importacao_csv_ignora_valor_infinito(client, account_and_company):
    account, _ = account_and_company
    csv = (
        "Tipo,Valor,Descrição,Data\n"
        "Entrada,10,Venda boa,16/11/2026\n"
        "Entrada,inf,Venda infinita,17/11/2026\n"
    )
    response = client.post(
        f"/api/import/cash-movements?account_id={account['id']}",
        content=csv.encode("utf-8"),
        headers={"Content-Type": "text/csv; charset=utf-8"},
    )
    assert response.status_code == 200
    assert response.json()["imported"] == 1
    listed = client.get("/api/cash-movements")
    assert listed.status_code == 200
    movements = listed.json()["cash_movements"]
    assert [movement["amount"] for movement in movements] == [10]


# ------------------------------------------------------------------- CSRF


def test_post_de_outro_site_e_bloqueado(client):
    response = post_raw(
        client, "/api/companies", '{"name": "Invasor"}', **{"Sec-Fetch-Site": "cross-site"}
    )
    assert response.status_code == 403
    assert client.get("/api/companies").json()["companies"] == []


def test_post_da_propria_interface_passa(client):
    response = post_raw(
        client, "/api/companies", '{"name": "Cliente"}', **{"Sec-Fetch-Site": "same-origin"}
    )
    assert response.status_code == 201


def test_sem_sec_fetch_site_origin_de_outro_site_e_bloqueado(client):
    # Em http:// pela rede local o navegador não manda Sec-Fetch-Site.
    response = post_raw(
        client, "/api/companies", '{"name": "Invasor"}', Origin="http://evil.example"
    )
    assert response.status_code == 403
    null_origin = post_raw(client, "/api/companies", '{"name": "Invasor"}', Origin="null")
    assert null_origin.status_code == 403
    assert client.get("/api/companies").json()["companies"] == []


def test_sem_sec_fetch_site_origin_do_proprio_servidor_passa(client):
    response = post_raw(
        client, "/api/companies", '{"name": "Cliente"}', Origin="http://testserver"
    )
    assert response.status_code == 201


@pytest.mark.parametrize(
    "content_type",
    ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", None],
)
def test_gravacao_exige_content_type_json(client, content_type):
    headers = {"Content-Type": content_type} if content_type else {}
    response = client.post("/api/companies", content=b'{"name": "Form"}', headers=headers)
    assert response.status_code == 415
    assert client.get("/api/companies").json()["companies"] == []


def test_json_com_charset_e_post_sem_corpo_passam(client):
    response = client.post(
        "/api/companies",
        content='{"name": "Cliente"}'.encode("utf-8"),
        headers={"Content-Type": "application/json; charset=utf-8"},
    )
    assert response.status_code == 201
    # Sem corpo não há o que validar; a rota responde com o próprio erro.
    assert client.post("/api/companies").status_code == 400


def test_importacao_csv_aceita_text_csv(client, account_and_company):
    account, _ = account_and_company
    response = client.post(
        f"/api/import/cash-movements?account_id={account['id']}",
        content="Tipo,Valor,Descrição,Data\nEntrada,5,Ok,16/11/2026\n".encode("utf-8"),
        headers={"Content-Type": "text/csv"},
    )
    assert response.status_code == 200


def test_get_de_outro_site_continua_liberado(client):
    response = client.get("/api/health", headers={"Sec-Fetch-Site": "cross-site"})
    assert response.status_code == 200


def test_delete_de_outro_site_e_bloqueado(client):
    company = client.post("/api/companies", json={"name": "Cliente"}).json()["company"]
    response = client.request(
        "DELETE",
        f"/api/companies/{company['id']}",
        json={"confirmation": "apagar"},
        headers={"Sec-Fetch-Site": "cross-site"},
    )
    assert response.status_code == 403


# ------------------------------------------- lote consumido por job concluído


def test_lote_consumido_por_job_concluido_nao_pode_ser_apagado(client):
    material = client.post(
        "/api/materials", json={"name": "PETG Branco", "filament_type": "petg"}
    ).json()["material"]
    lot = client.post(
        "/api/material-lots",
        json={"material_id": material["id"], "quantity": 1000, "total_cost": 100, "code": "R1"},
    ).json()["material_lot"]
    job = client.post(
        "/api/print-jobs",
        json={"name": "Suporte", "material_id": material["id"], "filament_used": 200},
    ).json()["print_job"]
    moved = client.patch(f"/api/print-jobs/{job['id']}/stage", json={"stage": "done"})
    assert moved.status_code == 200

    response = client.request(
        "DELETE", f"/api/material-lots/{lot['id']}", json={"confirmation": "apagar"}
    )
    assert response.status_code == 409

    # Reabrir o job devolve as gramas ao lote que ainda existe.
    reopened = client.patch(
        f"/api/print-jobs/{job['id']}/stage", json={"stage": "printing", "confirmation": "quero"}
    )
    assert reopened.status_code == 200
    materials = client.get("/api/materials").json()["materials"]
    assert materials[0]["currentStock"] == pytest.approx(1000)
