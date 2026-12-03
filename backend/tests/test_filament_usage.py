"""Filamento: cadastro com cor, compra em gramas e saída FIFO ao concluir o job."""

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


def create_filament(client, **overrides):
    payload = {
        "name": "Volt PLA Matte Preto",
        "brand": "Volt",
        "filament_type": "pla",
        "finish": "Matte",
        "color_name": "Preto",
        "color_hex": "#1c1c1c",
        "spool_weight_g": 1000,
        "cost_per_unit": 0.12,
        "minimum_stock": 100,
    }
    payload.update(overrides)
    response = client.post("/api/materials", json=payload)
    assert response.status_code == 201, response.text
    return response.json()["material"]


def buy(client, material_id, quantity, total_cost, purchased_at, code):
    response = client.post(
        "/api/material-lots",
        json={
            "material_id": material_id,
            "quantity": quantity,
            "total_cost": total_cost,
            "unit": "kg",
            "code": code,
            "purchased_at": purchased_at,
        },
    )
    assert response.status_code == 201, response.text
    return response.json()["material_lot"]


def create_job(client, **overrides):
    payload = {"name": "Suporte", "stage": "pending"}
    payload.update(overrides)
    response = client.post("/api/print-jobs", json=payload)
    assert response.status_code == 201, response.text
    return response.json()["print_job"]


def finish(client, job_id):
    response = client.patch(
        f"/api/print-jobs/{job_id}/stage", json={"stage": "done", "confirmation": "quero"}
    )
    assert response.status_code == 200, response.text


def reopen(client, job_id, stage="printing"):
    response = client.patch(
        f"/api/print-jobs/{job_id}/stage", json={"stage": stage, "confirmation": "quero"}
    )
    assert response.status_code == 200, response.text


def stock_of(client, material_id):
    materials = client.get("/api/materials").json()["materials"]
    return next(material for material in materials if material["id"] == material_id)


def logs_of(client):
    return client.get("/api/production-logs").json()["production_logs"]


def test_filament_stores_brand_type_finish_and_normalized_hex(client):
    material = create_filament(client)
    assert material["brand"] == "Volt"
    assert material["filamentType"] == "PLA"
    assert material["finish"] == "matte"
    assert material["colorHex"] == "#1C1C1C"
    assert material["unit"] == "g"
    assert material["colorName"] == "Preto"


def test_invalid_hexadecimal_is_rejected(client):
    response = client.post(
        "/api/materials",
        json={"name": "Filamento quebrado", "filament_type": "PLA", "color_hex": "#12345"},
    )
    assert response.status_code == 400
    assert "hexadecimal" in response.json()["error"]


def test_purchase_in_grams_adds_stock_and_keeps_the_material_unit(client):
    material = create_filament(client)
    lot = buy(client, material["id"], 750, 60, 1_700_000_000_000, "ROLO-01")
    assert lot["unit"] == "g"
    assert lot["unitCost"] == pytest.approx(0.08)
    assert stock_of(client, material["id"])["currentStock"] == pytest.approx(750)


def test_concluding_a_job_consumes_the_oldest_lot_first(client):
    material = create_filament(client)
    first = buy(client, material["id"], 500, 50, 1_700_000_000_000, "ROLO-01")
    second = buy(client, material["id"], 300, 30, 1_700_100_000_000, "ROLO-02")
    job = create_job(client, material_id=material["id"], filament_used=600)

    finish(client, job["id"])

    logs = logs_of(client)
    assert sum(log["weightUsed"] for log in logs) == pytest.approx(600)
    assert {log["materialLotId"] for log in logs} == {first["id"], second["id"]}
    assert stock_of(client, material["id"])["currentStock"] == pytest.approx(200)

    lots = client.get("/api/material-lots").json()["material_lots"]
    remaining = {lot["id"]: lot["remainingQuantity"] for lot in lots}
    assert remaining[first["id"]] == pytest.approx(0)
    assert remaining[second["id"]] == pytest.approx(200)

    # Concluir de novo (PATCH no job) não duplica a saída.
    client.patch(
        f"/api/print-jobs/{job['id']}",
        json={
            "name": "Suporte",
            "status": "completed",
            "priority": "normal",
            "material_id": material["id"],
            "filament_used": 600,
        },
    )
    assert sum(log["weightUsed"] for log in logs_of(client)) == pytest.approx(600)


def test_reopening_the_job_returns_the_filament_to_stock(client):
    material = create_filament(client)
    buy(client, material["id"], 500, 50, 1_700_000_000_000, "ROLO-01")
    job = create_job(client, material_id=material["id"], filament_used=200)
    finish(client, job["id"])
    assert stock_of(client, material["id"])["currentStock"] == pytest.approx(300)

    reopen(client, job["id"])

    assert logs_of(client) == []
    assert stock_of(client, material["id"])["currentStock"] == pytest.approx(500)


def test_missing_stock_is_recorded_without_blocking_the_job(client):
    material = create_filament(client)
    buy(client, material["id"], 300, 30, 1_700_000_000_000, "ROLO-01")
    job = create_job(client, material_id=material["id"], filament_used=500)

    finish(client, job["id"])

    logs = logs_of(client)
    assert sum(log["weightUsed"] for log in logs) == pytest.approx(500)
    shortfall = next(log for log in logs if log["materialLotId"] is None)
    assert "Faltaram 200 g" in shortfall["notes"]
    assert stock_of(client, material["id"])["currentStock"] == pytest.approx(0)
    jobs = client.get("/api/print-jobs").json()["print_jobs"]
    assert next(item for item in jobs if item["id"] == job["id"])["stage"] == "done"


def test_changing_grams_of_a_finished_job_recalculates_the_usage(client):
    material = create_filament(client)
    buy(client, material["id"], 900, 90, 1_700_000_000_000, "ROLO-01")
    job = create_job(client, material_id=material["id"], filament_used=600)
    finish(client, job["id"])

    response = client.patch(
        f"/api/print-jobs/{job['id']}",
        json={
            "name": "Suporte",
            "priority": "normal",
            "material_id": material["id"],
            "filament_used": 400,
            "status": "completed",
        },
    )
    assert response.status_code == 200

    assert sum(log["weightUsed"] for log in logs_of(client)) == pytest.approx(400)
    assert stock_of(client, material["id"])["currentStock"] == pytest.approx(500)


def test_job_created_from_a_product_inherits_its_filament_and_weight(client):
    material = create_filament(client)
    product = client.post(
        "/api/products",
        json={"name": "Chaveiro", "material_id": material["id"], "weight_g": 42},
    ).json()["product"]

    job = create_job(client, product_id=product["id"])

    assert job["materialId"] == material["id"]
    assert job["filamentUsed"] == pytest.approx(42)
    assert job["material"] == "Volt PLA matte Preto"
