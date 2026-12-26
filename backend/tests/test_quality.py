"""Não conformidades (RNC): refugo baixa estoque, job volta à fila, indicadores."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from app import db as db_module
from app.routers import quality as quality_router


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("APP_DB", str(tmp_path / "test.db"))
    db_module._initialized.clear()
    from app.main import app

    with TestClient(app) as test_client:
        yield test_client
    db_module._initialized.clear()


def filament(client, name="PETG Preto"):
    response = client.post("/api/materials", json={"name": name, "filament_type": "petg"})
    assert response.status_code == 201, response.text
    return response.json()["material"]


def buy(client, material_id, grams, code, purchased_at):
    response = client.post(
        "/api/material-lots",
        json={
            "material_id": material_id,
            "quantity": grams,
            "total_cost": grams / 10,
            "code": code,
            "purchased_at": purchased_at,
        },
    )
    assert response.status_code == 201, response.text
    return response.json()["material_lot"]


def job(client, material_id, grams=200, **extra):
    payload = {"name": "Suporte", "material_id": material_id, "filament_used": grams, **extra}
    response = client.post("/api/print-jobs", json=payload)
    assert response.status_code == 201, response.text
    return response.json()["print_job"]


def move(client, job_id, stage):
    response = client.patch(
        f"/api/print-jobs/{job_id}/stage", json={"stage": stage, "confirmation": "quero"}
    )
    assert response.status_code == 200, response.text


def stock(client, material_id):
    materials = client.get("/api/materials").json()["materials"]
    return next(m for m in materials if m["id"] == material_id)["currentStock"]


def register(client, **extra):
    payload = {
        "defect": "warping",
        "phase": "printing",
        "disposition": "scrap",
        "details": "Descolou da mesa no canto",
        "hours_lost": 1.5,
        **extra,
    }
    # Falha de produção exige filamento perdido: sem um informado, usa um rolo novo.
    if payload["phase"] != "customer" and "grams_lost" not in extra and "material_id" not in extra:
        material = filament(client, name=f"PLA teste {id(payload)}")
        buy(client, material["id"], 1000, f"ROLO-{id(payload)}", 1_700_000_000_000)
        payload.update(material_id=material["id"], grams_lost=10)
    return client.post("/api/nonconformances", json=payload)


def stage_of(client, job_id):
    jobs = client.get("/api/print-jobs").json()["print_jobs"]
    return next(j for j in jobs if j["id"] == job_id)["stage"]


# --------------------------------------------------------------- cadastro


def test_opcoes_trazem_o_catalogo_de_defeitos(client):
    data = client.get("/api/nonconformances/options").json()
    assert {"value": "warping", "label": "Descolou da mesa / warping"} in data["defects"]
    assert [p["value"] for p in data["phases"]] == [
        "printing",
        "inspection",
        "post_processing",
        "customer",
    ]


@pytest.mark.parametrize(
    "override",
    [{"defect": "xyz"}, {"phase": "ontem"}, {"disposition": "jogar fora"}, {"grams_lost": -5}],
)
def test_valida_listas_fixas_e_numeros(client, override):
    assert register(client, **override).status_code == 400


@pytest.mark.parametrize(
    "override",
    [{"details": ""}, {"details": "   "}, {"grams_lost": 0}, {"hours_lost": 0}, {"hours_lost": None}],
)
def test_falha_exige_motivo_filamento_e_tempo(client, override):
    material = filament(client)
    buy(client, material["id"], 500, "ROLO", 1_700_000_000_000)
    base = {"material_id": material["id"], "grams_lost": 20}
    response = register(client, **{**base, **override})
    assert response.status_code == 400, response.text
    assert stock(client, material["id"]) == pytest.approx(500)


def test_reclamacao_do_cliente_nao_exige_perdas(client):
    response = register(
        client, phase="customer", disposition="accept", defect="cosmetic", details="", hours_lost=0
    )
    assert response.status_code == 201, response.text


def test_editar_nao_apaga_motivo_nem_tempo(client):
    nc = register(client).json()["nonconformance"]
    url = f"/api/nonconformances/{nc['id']}"
    assert client.patch(url, json={"details": ""}).status_code == 400
    assert client.patch(url, json={"hours_lost": 0}).status_code == 400
    assert client.patch(url, json={"root_cause": "Mesa suja"}).status_code == 200


def test_gramas_perdidas_exigem_filamento(client):
    response = register(client, grams_lost=50)
    assert response.status_code == 400


# ------------------------------------------------------ refugo e estoque


def test_refugo_baixa_estoque_fifo_e_aponta_os_lotes(client):
    material = filament(client)
    buy(client, material["id"], 100, "ROLO-A", 1_700_000_000_000)
    buy(client, material["id"], 1000, "ROLO-B", 1_700_000_100_000)

    response = register(client, material_id=material["id"], grams_lost=150, printer="Ender 3")
    assert response.status_code == 201, response.text
    nc = response.json()["nonconformance"]

    assert stock(client, material["id"]) == pytest.approx(950)
    assert [(lot["code"], lot["grams"]) for lot in nc["lots"]] == [("ROLO-A", 100), ("ROLO-B", 50)]
    logs = client.get("/api/production-logs").json()["production_logs"]
    assert {log["success"] for log in logs} == {False}


def test_refugo_sobrevive_a_todas_as_mudancas_do_job(client):
    material = filament(client)
    buy(client, material["id"], 1000, "ROLO", 1_700_000_000_000)
    printing = job(client, material["id"], grams=200, stage="printing")

    assert register(
        client, print_job_id=printing["id"], grams_lost=80, disposition="scrap"
    ).status_code == 201
    assert stock(client, material["id"]) == pytest.approx(920)

    move(client, printing["id"], "done")
    assert stock(client, material["id"]) == pytest.approx(720)
    move(client, printing["id"], "printing")
    assert stock(client, material["id"]) == pytest.approx(920)

    move(client, printing["id"], "done")
    patched = client.patch(
        f"/api/print-jobs/{printing['id']}",
        json={
            "name": "Suporte",
            "priority": "normal",
            "material_id": material["id"],
            "filament_used": 100,
            "status": "completed",
        },
    )
    assert patched.status_code == 200
    assert stock(client, material["id"]) == pytest.approx(820)

    assert client.request("DELETE", f"/api/print-jobs/{printing['id']}", json={"confirmation": "apagar"}).status_code == 200
    # O job some e devolve as 100 g dele; as 80 g do refugo continuam baixadas.
    assert stock(client, material["id"]) == pytest.approx(920)


def test_falha_com_reimpressao_devolve_o_job_para_a_fila(client):
    material = filament(client)
    buy(client, material["id"], 1000, "ROLO", 1_700_000_000_000)
    finished = job(client, material["id"], grams=200)
    move(client, finished["id"], "done")
    assert stock(client, material["id"]) == pytest.approx(800)

    response = register(
        client,
        print_job_id=finished["id"],
        phase="inspection",
        grams_lost=200,
        requeue=True,
    )
    assert response.status_code == 201
    assert response.json()["requeued"] is True
    assert response.json()["nonconformance"]["materialId"] == material["id"]

    assert stage_of(client, finished["id"]) == "pending"
    # A baixa do job foi desfeita (vai imprimir de novo); o refugo ficou.
    assert stock(client, material["id"]) == pytest.approx(800)
    events = client.get("/api/job-stage-events").json()["job_stage_events"]
    assert any(e["toStage"] == "pending" and e["fromStage"] == "done" for e in events)


def test_apagar_registro_devolve_o_refugo(client):
    material = filament(client)
    buy(client, material["id"], 500, "ROLO", 1_700_000_000_000)
    nc = register(client, material_id=material["id"], grams_lost=120).json()["nonconformance"]

    assert client.request("DELETE", f"/api/nonconformances/{nc['id']}", json={}).status_code == 400
    response = client.request(
        "DELETE", f"/api/nonconformances/{nc['id']}", json={"confirmation": "apagar"}
    )
    assert response.status_code == 200
    assert stock(client, material["id"]) == pytest.approx(500)
    assert client.get("/api/production-logs").json()["production_logs"] == []


def test_lote_com_refugo_nao_pode_ser_apagado_nem_a_saida_avulsa(client):
    material = filament(client)
    lot = buy(client, material["id"], 500, "ROLO", 1_700_000_000_000)
    register(client, material_id=material["id"], grams_lost=50)

    response = client.request(
        "DELETE", f"/api/material-lots/{lot['id']}", json={"confirmation": "apagar"}
    )
    assert response.status_code == 409
    log = client.get("/api/production-logs").json()["production_logs"][0]
    assert client.delete(f"/api/production-logs/{log['id']}").status_code == 409


# ------------------------------------------------------- ação corretiva


def test_fechar_com_acao_corretiva_exige_verificacao_de_eficacia(client):
    nc = register(client, corrective_action="Limpar a mesa com álcool isopropílico").json()[
        "nonconformance"
    ]
    url = f"/api/nonconformances/{nc['id']}"
    assert client.patch(url, json={"status": "closed"}).status_code == 400

    response = client.patch(
        url, json={"effectiveness_check": "10 impressões sem warping", "status": "closed"}
    )
    assert response.status_code == 200
    closed = response.json()["nonconformance"]
    assert closed["status"] == "closed"
    assert closed["closedAt"]


def test_gramas_e_filamento_nao_mudam_depois(client):
    nc = register(client).json()["nonconformance"]
    response = client.patch(f"/api/nonconformances/{nc['id']}", json={"grams_lost": 10})
    assert response.status_code == 400


# ---------------------------------------------------------- indicadores


def test_indicadores_com_banco_vazio(client):
    response = client.get("/api/quality/summary")
    assert response.status_code == 200
    data = response.json()
    assert data["successRate"] is None
    assert data["scrapRate"] is None
    assert data["complaintsPer100"] is None
    assert data["repeats"] == []


def test_indicadores_e_alerta_de_defeito_repetido(client):
    material = filament(client)
    buy(client, material["id"], 5000, "ROLO", 1_700_000_000_000)
    for _ in range(3):
        done_job = job(client, material["id"], grams=100)
        move(client, done_job["id"], "done")
    for _ in range(3):
        register(client, material_id=material["id"], grams_lost=10, printer="Ender 3")
    register(client, phase="customer", disposition="accept", defect="cosmetic")

    data = client.get("/api/quality/summary").json()
    assert data["jobsDone"] == 3
    assert data["failures"] == 3
    assert data["successRate"] == pytest.approx(0.5)
    assert data["scrapRate"] == pytest.approx(30 / 330)
    assert data["complaintsPer100"] == pytest.approx(100 / 3)
    targets = {(r["dimension"], r["target"]) for r in data["repeats"]}
    assert ("printer", "Ender 3") in targets
    assert ("material", material["name"]) in targets


def test_acao_corretiva_parada_ha_mais_de_30_dias(client, monkeypatch):
    register(client, corrective_action="Trocar o bico")
    later = quality_router.now_ms() + 31 * quality_router.DAY_MS
    monkeypatch.setattr(quality_router, "now_ms", lambda: later)
    data = client.get("/api/quality/summary").json()
    assert data["staleActions"] == 1
    assert data["openCount"] == 1
