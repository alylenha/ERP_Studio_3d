"""Prazo e impressora do job, ponto de pedido e bloqueio de lote com defeito."""

from __future__ import annotations

import sqlite3

import pytest
from fastapi.testclient import TestClient

from app import db as db_module
from app.routers._common import now_ms, start_of_today_br

DAY = 86_400_000


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("APP_DB", str(tmp_path / "test.db"))
    db_module._initialized.clear()
    from app.main import app

    with TestClient(app) as test_client:
        yield test_client
    db_module._initialized.clear()


def material(client, **overrides):
    payload = {"name": "PLA Preto", "filament_type": "PLA", "cost_per_unit": 0.1, **overrides}
    response = client.post("/api/materials", json=payload)
    assert response.status_code == 201, response.text
    return response.json()["material"]["id"]


def argola(client, **overrides):
    return material(client, name="Argola", category="aggregate", filament_type=None, unit="un", **overrides)


def buy(client, material_id, quantity=1000, at=1, status="received"):
    response = client.post(
        "/api/material-lots",
        json={"material_id": material_id, "quantity": quantity, "total_cost": 100,
              "code": f"L{at}", "purchased_at": at, "status": status},
    )
    assert response.status_code == 201, response.text
    return response.json()["material_lot"]["id"]


def job(client, **overrides):
    response = client.post("/api/print-jobs", json={"name": "Peça", **overrides})
    assert response.status_code == 201, response.text
    return response.json()["print_job"]


def get_job(client, job_id):
    return next(j for j in client.get("/api/print-jobs").json()["print_jobs"] if j["id"] == job_id)


def left(client, lot_id):
    lots = client.get("/api/material-lots").json()["material_lots"]
    return next(lot for lot in lots if lot["id"] == lot_id)["remainingQuantity"]


def mat(client, material_id):
    return next(m for m in client.get("/api/materials").json()["materials"] if m["id"] == material_id)


def block(client, lot_id, **body):
    return client.post(f"/api/material-lots/{lot_id}/block", json={"reason": "humidity", **body})


def alerts(client):
    return {a["id"]: a for a in client.get("/api/ai/alerts").json()["alerts"]}


# ------------------------------------------------------- prazo e impressora


def test_job_guarda_prazo_e_impressora_e_audita_a_mudanca(client):
    due = start_of_today_br(now_ms()) + 3 * DAY
    created = job(client, due_at=due + 5_000, printer="  A1   Mini ")
    assert (created["dueAt"], created["printer"]) == (due, "A1 Mini")
    saved = get_job(client, created["id"])
    assert (saved["dueAt"], saved["printer"]) == (due, "A1 Mini")

    revised = client.post(
        f"/api/print-jobs/{created['id']}/revise", json={"due_at": due + DAY, "printer": "P1S"}
    )
    assert {c["field"] for c in revised.json()["changes"]} == {"due_at", "printer"}
    change = next(c for c in revised.json()["changes"] if c["field"] == "due_at")
    assert change["before"] != change["after"] and change["after"].count("/") == 2

    cleared = client.post(
        f"/api/print-jobs/{created['id']}/revise", json={"due_at": None, "printer": ""}
    )
    assert cleared.json()["changed"] is True
    saved = get_job(client, created["id"])
    assert saved["dueAt"] is None and saved["printer"] is None


def test_patch_sem_os_campos_mantem_prazo_e_impressora(client):
    due = start_of_today_br(now_ms())
    created = job(client, due_at=due, printer="A1")
    assert client.patch(f"/api/print-jobs/{created['id']}", json={"status": "completed"}).status_code == 200
    saved = get_job(client, created["id"])
    assert (saved["stage"], saved["dueAt"], saved["printer"]) == ("done", due, "A1")


def test_prazo_absurdo_e_recusado(client):
    for bad in ("amanhã", -62_000_000_000_000, 5):
        assert client.post("/api/print-jobs", json={"name": "x", "due_at": bad}).status_code == 400
    created = job(client)
    assert client.post(f"/api/print-jobs/{created['id']}/revise", json={"due_at": 5}).status_code == 400


def test_mesma_impressora_com_outra_escrita_nao_duplica(client):
    job(client, printer="A1 Mini")
    assert job(client, printer="a1 mini")["printer"] == "A1 Mini"


def test_falha_herda_a_impressora_do_job(client):
    pla = material(client, current_stock=500)
    created = job(client, material_id=pla, filament_used=50, printer="P1S")
    body = {"print_job_id": created["id"], "defect": "warping", "phase": "printing",
            "disposition": "scrap", "grams_lost": 10, "hours_lost": 1, "details": "descolou"}
    response = client.post("/api/nonconformances", json=body)
    assert response.status_code == 201, response.text
    assert response.json()["nonconformance"]["printer"] == "P1S"


def test_alerta_de_job_atrasado_e_vencendo(client):
    today = start_of_today_br(now_ms())
    job(client, name="Atrasado", due_at=today - DAY)
    job(client, name="Hoje", due_at=today)
    job(client, name="Longe", due_at=today + 5 * DAY)
    job(client, name="Pronto", due_at=today - DAY, stage="done")
    found = alerts(client)
    assert found["ops-jobs-late"]["title"] == "1 job atrasado"
    assert found["ops-jobs-late"]["items"][0].startswith("Atrasado")
    assert [i.split(":")[0] for i in found["ops-jobs-due"]["items"]] == ["Hoje"]


# ----------------------------------------------------------- ponto de pedido


def test_ponto_de_pedido_gera_alerta_e_some_com_a_compra_a_caminho(client):
    pla = material(client, current_stock=400, minimum_stock=200, reorder_point=500)
    found = alerts(client)
    assert "stock-low" not in found
    assert "ponto de pedido 500" in found["stock-reorder"]["items"][0]
    buy(client, pla, 1000, status="ordered")
    assert mat(client, pla)["onOrder"] == 1000
    assert "stock-reorder" not in alerts(client)


def test_item_aparece_so_no_alerta_mais_grave(client):
    material(client, name="Minimo", current_stock=100, minimum_stock=200, reorder_point=500)
    material(client, name="Zerado", current_stock=0, reorder_point=500)
    material(client, name="Folgado", current_stock=900, minimum_stock=200, reorder_point=500)
    material(client, name="Sem limites", current_stock=0)
    found = alerts(client)
    assert "stock-reorder" not in found
    assert len(found["stock-low"]["items"]) == 1 and len(found["stock-empty"]["items"]) == 1


# --------------------------------------------------------- lote com defeito


def test_job_pula_o_lote_bloqueado_mesmo_sendo_o_mais_antigo(client):
    pla = material(client)
    bad, good = buy(client, pla, at=1), buy(client, pla, at=2)
    assert block(client, bad).status_code == 200
    job(client, material_id=pla, filament_used=300, stage="done")
    assert (left(client, bad), left(client, good)) == (1000, 700)
    # O bloqueado continua no saldo físico, separado.
    assert (mat(client, pla)["currentStock"], mat(client, pla)["blockedStock"]) == (1700, 1000)


def test_so_lote_bloqueado_vira_falta_e_nao_estoque_sem_lote(client):
    pla = material(client)
    bad = buy(client, pla)
    block(client, bad)
    job(client, material_id=pla, filament_used=300, stage="done")
    assert left(client, bad) == 1000 and mat(client, pla)["currentStock"] == 1000
    logs = client.get("/api/production-logs").json()["production_logs"]
    assert len(logs) == 1 and "Faltaram" in logs[0]["notes"]


def test_refugo_tambem_nao_usa_lote_bloqueado(client):
    pla = material(client)
    bad, good = buy(client, pla, at=1), buy(client, pla, at=2)
    block(client, bad)
    body = {"material_id": pla, "defect": "warping", "phase": "printing", "disposition": "scrap",
            "grams_lost": 10, "hours_lost": 1, "details": "descolou"}
    assert client.post("/api/nonconformances", json=body).status_code == 201
    assert (left(client, bad), left(client, good)) == (1000, 990)


def test_agregado_e_uso_de_insumo_nao_usam_lote_bloqueado(client):
    ring = argola(client)
    bad, good = buy(client, ring, 10, at=1), buy(client, ring, 10, at=2)
    block(client, bad, reason="damaged")
    product = client.post(
        "/api/products",
        json={"name": "Chaveiro", "inputs": {"aggregates": [
            {"name": "Argola", "materialId": ring, "quantity": 2, "unitCost": 1}]}},
    )
    assert product.status_code == 201, product.text
    job(client, product_id=product.json()["product"]["id"], quantity=2, stage="done")
    assert (left(client, bad), left(client, good)) == (10, 6)

    over = client.post(f"/api/materials/{ring}/usages", json={"quantity": 7})
    assert over.status_code == 409 and "bloqueado" in over.json()["error"]
    assert client.post(f"/api/materials/{ring}/usages", json={"quantity": 6}).status_code == 201
    assert (left(client, bad), left(client, good)) == (10, 0)


def test_editar_job_pronto_nao_troca_o_rolo_que_ele_ja_usou(client):
    pla = material(client)
    bad = buy(client, pla, at=1)
    done = job(client, material_id=pla, filament_used=300, stage="done")
    good = buy(client, pla, at=2)
    block(client, bad)
    client.post(f"/api/print-jobs/{done['id']}/revise", json={"filament_used": 250})
    assert (left(client, bad), left(client, good)) == (750, 1000)
    # O que passa do já impresso sai de outro lote.
    client.post(f"/api/print-jobs/{done['id']}/revise", json={"filament_used": 400})
    assert (left(client, bad), left(client, good)) == (750, 850)


def test_desbloquear_devolve_ao_consumo_e_guarda_historico(client):
    pla = material(client)
    lot = buy(client, pla)
    assert block(client, lot, notes="bolhas").json()["material_lot"]["blockReasonLabel"].startswith("Úmido")
    assert block(client, lot).status_code == 409
    assert client.post(f"/api/material-lots/{lot}/unblock", json={}).status_code == 400
    freed = client.post(f"/api/material-lots/{lot}/unblock", json={"notes": "sequei 6 h"})
    assert freed.json()["material_lot"]["blockedAt"] is None
    job(client, material_id=pla, filament_used=300, stage="done")
    assert left(client, lot) == 700
    history = client.get(f"/api/material-lots/{lot}/blocks").json()["material_lot_blocks"]
    assert [(h["notes"], h["releaseNotes"]) for h in history] == [("bolhas", "sequei 6 h")]
    assert block(client, lot).status_code == 200


def test_regras_do_bloqueio(client):
    pla = material(client)
    ordered = buy(client, pla, status="ordered")
    assert block(client, ordered).status_code == 409
    lot = buy(client, pla, at=2)
    assert block(client, lot, reason="xyz").status_code == 400
    assert block(client, lot, reason="other").status_code == 400
    assert block(client, "nada").status_code == 404
    assert block(client, lot).status_code == 200
    # Bloqueio é histórico: o lote não pode ser apagado, mas pode ser baixado como perda.
    gone = client.request("DELETE", f"/api/material-lots/{lot}", json={"confirmation": "apagar"})
    assert gone.status_code == 409
    lost = client.post(f"/api/material-lots/{lot}/adjust", json={"new_quantity": 0, "reason": "loss"})
    assert lost.status_code == 200 and mat(client, pla)["blockedStock"] == 0


def test_alertas_nao_contam_o_lote_bloqueado(client):
    pla = material(client, minimum_stock=200, reorder_point=500)
    block(client, buy(client, pla))
    job(client, material_id=pla, filament_used=300)
    found = alerts(client)
    assert "1000 em lote bloqueado" in found["stock-empty"]["items"][0]
    assert "há 0 g" in found["stock-queue-short"]["items"][0]


# ---------------------------------------------------------------- migração


def test_banco_antigo_ganha_as_colunas_sem_perder_jobs(tmp_path, monkeypatch):
    path = tmp_path / "old.db"
    monkeypatch.setenv("APP_DB", str(path))
    db_module._initialized.clear()
    db_module.connect().close()
    raw = sqlite3.connect(path)
    raw.execute("DROP TABLE material_lot_blocks")
    raw.execute("ALTER TABLE print_jobs DROP COLUMN due_at")
    raw.execute("ALTER TABLE print_jobs DROP COLUMN printer")
    raw.execute("INSERT INTO ml_orders (id, owner_sub, order_id, handling_limit, created_at, updated_at) "
                "VALUES ('o', 'u', '77', '2026-12-31', 1, 1)")
    for job_id, order in (("ml", "77"), ("comum", None)):
        raw.execute("INSERT INTO print_jobs (id, owner_sub, name, ml_order_id, created_at, updated_at) "
                    "VALUES (?, 'u', 'x', ?, 1, 1)", (job_id, order))
    raw.commit()
    raw.close()
    db_module._initialized.clear()
    conn = db_module.connect()
    from app.mercadolivre import due_ms

    rows = {r["id"]: r["due_at"] for r in conn.execute("SELECT id, due_at FROM print_jobs")}
    assert rows == {"ml": due_ms("2026-12-31"), "comum": None}
    assert start_of_today_br(rows["ml"]) == rows["ml"]
    conn.close()
    db_module._initialized.clear()


def test_prazo_do_mercado_livre_acompanha_o_pedido_menos_quando_editado(client):
    from app.mercadolivre import due_ms, upsert_order

    with db_module.get_db() as conn:
        order = {"id": 9, "status": "paid"}
        upsert_order(conn, "u", order, None, 1, "2026-12-30")
        for job_id, due in (("auto", due_ms("2026-12-30")), ("manual", due_ms("2026-12-28"))):
            conn.execute("INSERT INTO print_jobs (id, owner_sub, name, ml_order_id, due_at, created_at, "
                         "updated_at) VALUES (?, 'u', 'x', '9', ?, 1, 1)", (job_id, due))
        upsert_order(conn, "u", order, None, 2, "2027-01-04")
        rows = {r["id"]: r["due_at"] for r in conn.execute("SELECT id, due_at FROM print_jobs")}
    assert rows == {"auto": due_ms("2027-01-04"), "manual": due_ms("2026-12-28")}
