"""Ajuste de saldo com motivo e ciclo de vida do lote (nasce, esgota, não volta)."""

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


def create_material(client, **overrides):
    payload = {
        "name": "Volt PLA Preto",
        "filament_type": "pla",
        "color_name": "Preto",
        "spool_weight_g": 1000,
        "cost_per_unit": 0.1,
    }
    payload.update(overrides)
    response = client.post("/api/materials", json=payload)
    assert response.status_code == 201, response.text
    return response.json()["material"]


def buy(client, material_id, quantity=1000, total_cost=100, purchased_at=1, code="L1"):
    response = client.post(
        "/api/material-lots",
        json={
            "material_id": material_id,
            "quantity": quantity,
            "total_cost": total_cost,
            "code": code,
            "purchased_at": purchased_at,
            "status": "received",
        },
    )
    assert response.status_code == 201, response.text
    return response.json()["material_lot"]


def lot_of(client, lot_id):
    lots = client.get("/api/material-lots").json()["material_lots"]
    return next(lot for lot in lots if lot["id"] == lot_id)


def stock_of(client, material_id):
    materials = client.get("/api/materials").json()["materials"]
    return next(m for m in materials if m["id"] == material_id)["currentStock"]


def create_job(client, **overrides):
    payload = {"name": "Suporte", "stage": "pending"}
    payload.update(overrides)
    response = client.post("/api/print-jobs", json=payload)
    assert response.status_code == 201, response.text
    return response.json()["print_job"]


def move(client, job_id, stage):
    response = client.patch(
        f"/api/print-jobs/{job_id}/stage", json={"stage": stage, "confirmation": "quero"}
    )
    assert response.status_code == 200, response.text


def test_lot_adjust_down_records_reason_and_updates_stock(client):
    material = create_material(client)
    lot = buy(client, material["id"])
    response = client.post(
        f"/api/material-lots/{lot['id']}/adjust",
        json={"new_quantity": 850, "reason": "count", "notes": "pesei o rolo"},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["material_lot"]["remainingQuantity"] == 850
    assert body["material_lot"]["status"] == "received"
    adj = body["stock_adjustment"]
    assert (adj["quantityBefore"], adj["quantityAfter"], adj["delta"]) == (1000, 850, -150)
    assert adj["reasonLabel"] == "Contagem / pesagem"
    assert stock_of(client, material["id"]) == 850
    history = client.get(f"/api/stock-adjustments?material_id={material['id']}").json()
    assert len(history["stock_adjustments"]) == 1


def test_lot_adjust_requires_reason_and_caps_at_bought(client):
    material = create_material(client)
    lot = buy(client, material["id"])
    assert client.post(
        f"/api/material-lots/{lot['id']}/adjust", json={"new_quantity": 500}
    ).status_code == 400
    assert client.post(
        f"/api/material-lots/{lot['id']}/adjust",
        json={"new_quantity": 500, "reason": "other"},
    ).status_code == 400
    assert client.post(
        f"/api/material-lots/{lot['id']}/adjust",
        json={"new_quantity": 1200, "reason": "found"},
    ).status_code == 400
    # Para cima dentro do comprado vale (pesagem anterior errada).
    client.post(
        f"/api/material-lots/{lot['id']}/adjust", json={"new_quantity": 600, "reason": "count"}
    )
    response = client.post(
        f"/api/material-lots/{lot['id']}/adjust", json={"new_quantity": 700, "reason": "correction"}
    )
    assert response.status_code == 200
    assert stock_of(client, material["id"]) == 700


def test_closing_lot_depletes_it_and_it_is_never_reused(client):
    material = create_material(client)
    lot = buy(client, material["id"])
    response = client.post(
        f"/api/material-lots/{lot['id']}/adjust", json={"new_quantity": 0, "reason": "spool_end"}
    )
    assert response.status_code == 200
    closed = lot_of(client, lot["id"])
    assert closed["status"] == "depleted"
    assert closed["depletedAt"]
    assert stock_of(client, material["id"]) == 0
    # Não reabre por ajuste.
    again = client.post(
        f"/api/material-lots/{lot['id']}/adjust", json={"new_quantity": 100, "reason": "found"}
    )
    assert again.status_code == 409
    # Não some: tem histórico, não pode ser excluído.
    deleted = client.request(
        "DELETE", f"/api/material-lots/{lot['id']}", json={"confirmation": "apagar"}
    )
    assert deleted.status_code == 409
    # Novo job não consome do lote esgotado.
    job = create_job(client, material_id=material["id"], filament_used=50)
    move(client, job["id"], "done")
    assert lot_of(client, lot["id"])["remainingQuantity"] == 0


def test_job_consumption_depletes_lot_and_undo_restores_it(client):
    material = create_material(client)
    old = buy(client, material["id"], quantity=100, code="OLD", purchased_at=1)
    new = buy(client, material["id"], quantity=1000, code="NEW", purchased_at=2)
    job = create_job(client, material_id=material["id"], filament_used=150)
    move(client, job["id"], "done")
    assert lot_of(client, old["id"])["status"] == "depleted"
    assert lot_of(client, new["id"])["remainingQuantity"] == 950
    # Desfazer a baixa (job volta de fase) devolve ao mesmo lote.
    move(client, job["id"], "printing")
    restored = lot_of(client, old["id"])
    assert restored["status"] == "received"
    assert restored["remainingQuantity"] == 100
    assert restored["depletedAt"] is None


def test_material_adjust_only_touches_stock_without_lot(client):
    material = create_material(client, current_stock=300)
    buy(client, material["id"], quantity=1000)
    assert stock_of(client, material["id"]) == 1300
    # Não pode baixar abaixo do que está em lotes ativos.
    below = client.post(
        f"/api/materials/{material['id']}/adjust", json={"new_quantity": 900, "reason": "count"}
    )
    assert below.status_code == 409
    # Filamento não sobe por ajuste: entrada é compra.
    up = client.post(
        f"/api/materials/{material['id']}/adjust", json={"new_quantity": 1500, "reason": "found"}
    )
    assert up.status_code == 409
    ok = client.post(
        f"/api/materials/{material['id']}/adjust", json={"new_quantity": 1000, "reason": "loss"}
    )
    assert ok.status_code == 200, ok.text
    assert stock_of(client, material["id"]) == 1000


def test_aggregate_can_be_adjusted_up(client):
    material = create_material(
        client, name="Argola", category="aggregate", unit="un", current_stock=10
    )
    response = client.post(
        f"/api/materials/{material['id']}/adjust", json={"new_quantity": 14, "reason": "found"}
    )
    assert response.status_code == 200, response.text
    assert stock_of(client, material["id"]) == 14


def test_edit_does_not_change_stock(client):
    material = create_material(client, current_stock=300)
    response = client.patch(
        f"/api/materials/{material['id']}", json={"current_stock": 9999, "minimum_stock": 50}
    )
    assert response.status_code == 200
    assert stock_of(client, material["id"]) == 300


def test_existing_zeroed_lots_are_marked_depleted(client, tmp_path):
    material = create_material(client)
    lot = buy(client, material["id"])
    import sqlite3

    conn = sqlite3.connect(tmp_path / "test.db")
    conn.execute("DROP TRIGGER material_lots_lifecycle")
    conn.execute("UPDATE material_lots SET remaining_quantity = 0, status = 'received'")
    conn.commit()
    conn.close()
    db_module._initialized.clear()
    assert lot_of(client, lot["id"])["status"] == "depleted"
