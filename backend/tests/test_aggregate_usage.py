"""Itens agregados: compra em unidades, ficha técnica e baixa FIFO no job."""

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


def create_aggregate(client, **overrides):
    payload = {
        "name": "Argola dourada 25 mm",
        "category": "aggregate",
        "unit": "un",
        "cost_per_unit": 0.5,
        "minimum_stock": 2,
        "supplier": "Metal Forte",
        "location": "Caixa A3",
    }
    payload.update(overrides)
    response = client.post("/api/materials", json=payload)
    assert response.status_code == 201, response.text
    return response.json()["material"]


def buy(client, material_id, quantity, total_cost, purchased_at, code, unit="kg"):
    response = client.post(
        "/api/material-lots",
        json={
            "material_id": material_id,
            "quantity": quantity,
            "total_cost": total_cost,
            "unit": unit,
            "code": code,
            "purchased_at": purchased_at,
        },
    )
    assert response.status_code == 201, response.text
    return response.json()["material_lot"]


def create_product(client, aggregates, **overrides):
    payload = {
        "name": "Chaveiro personalizado",
        "weight_g": 20,
        "cost_price": 1,
        "sell_price": 5,
        "margin_pct": 80,
        "inputs": {"aggregates": aggregates},
    }
    payload.update(overrides)
    response = client.post("/api/products", json=payload)
    assert response.status_code == 201, response.text
    return response.json()["product"]


def create_job(client, **overrides):
    payload = {"name": "Lote de chaveiros", "stage": "pending"}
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


def components_of(client, product_id):
    return client.get(f"/api/product-components?product_id={product_id}").json()[
        "product_components"
    ]


def job_components_of(client, job_id):
    return client.get(f"/api/job-components?print_job_id={job_id}").json()["job_components"]


def consumptions_of(client, job_id):
    return client.get(f"/api/job-component-consumptions?print_job_id={job_id}").json()[
        "job_component_consumptions"
    ]


def test_aggregate_is_stored_in_its_own_category_and_unit(client):
    material = create_aggregate(client)

    assert material["category"] == "aggregate"
    assert material["unit"] == "un"
    assert material["filamentType"] is None
    assert material["colorHex"] is None
    assert material["supplier"] == "Metal Forte"
    assert material["location"] == "Caixa A3"


def test_filament_without_category_keeps_the_old_behaviour(client):
    response = client.post(
        "/api/materials", json={"name": "PLA antigo", "filament_type": "pla"}
    )
    assert response.status_code == 201, response.text
    material = response.json()["material"]
    assert material["category"] == "filament"
    assert material["unit"] == "g"


def test_purchase_lot_always_uses_the_material_unit(client):
    material = create_aggregate(client, current_stock=0)
    lot = buy(client, material["id"], 10, 4.0, 1_700_000_000_000, "ARG-01", unit="kg")

    assert lot["unit"] == "un"
    assert lot["unitCost"] == pytest.approx(0.4)
    assert stock_of(client, material["id"])["currentStock"] == pytest.approx(10)


def test_product_version_saves_the_stock_linked_components(client):
    material = create_aggregate(client)
    product = create_product(
        client,
        [{"materialId": material["id"], "name": "Argola", "quantity": 2, "unitCost": 99}],
    )

    components = components_of(client, product["id"])
    assert len(components) == 1
    assert components[0]["materialId"] == material["id"]
    assert components[0]["materialName"] == material["name"]
    assert components[0]["unit"] == "un"
    assert components[0]["quantity"] == pytest.approx(2)
    assert components[0]["unitCost"] == pytest.approx(0.5)

    # Uma nova versão troca a composição vigente.
    response = client.post(
        f"/api/products/{product['id']}/versions",
        json={
            "inputs": {
                "aggregates": [{"materialId": material["id"], "quantity": 3}],
            },
            "cost_price": 1.5,
            "sell_price": 6,
        },
    )
    assert response.status_code == 201, response.text
    components = components_of(client, product["id"])
    assert len(components) == 1
    assert components[0]["quantity"] == pytest.approx(3)


def test_job_copies_the_product_components_and_consumes_fifo_lots(client):
    material = create_aggregate(client, current_stock=0)
    first = buy(client, material["id"], 1, 0.4, 1_700_000_000_000, "ARG-01")
    second = buy(client, material["id"], 3, 1.5, 1_700_100_000_000, "ARG-02")
    product = create_product(
        client, [{"materialId": material["id"], "quantity": 2}]
    )
    job = create_job(client, product_id=product["id"])

    snapshot = job_components_of(client, job["id"])
    assert len(snapshot) == 1
    assert snapshot[0]["quantity"] == pytest.approx(2)
    assert snapshot[0]["unitCost"] == pytest.approx(0.5)

    finish(client, job["id"])

    rows = consumptions_of(client, job["id"])
    assert [row["source"] for row in rows] == ["lot", "lot"]
    assert {row["materialLotId"] for row in rows} == {first["id"], second["id"]}
    assert sum(row["quantity"] for row in rows) == pytest.approx(2)
    assert stock_of(client, material["id"])["currentStock"] == pytest.approx(2)

    lots = client.get("/api/material-lots").json()["material_lots"]
    remaining = {lot["id"]: lot["remainingQuantity"] for lot in lots}
    assert remaining[first["id"]] == pytest.approx(0)
    assert remaining[second["id"]] == pytest.approx(2)


def test_stock_without_lot_is_consumed_after_the_lots(client):
    material = create_aggregate(client, current_stock=5)
    product = create_product(
        client, [{"materialId": material["id"], "quantity": 2}]
    )
    job = create_job(client, product_id=product["id"])

    finish(client, job["id"])

    rows = consumptions_of(client, job["id"])
    assert len(rows) == 1
    assert rows[0]["source"] == "stock"
    assert rows[0]["materialLotId"] is None
    assert stock_of(client, material["id"])["currentStock"] == pytest.approx(3)


def test_missing_aggregate_is_recorded_without_blocking_the_job(client):
    material = create_aggregate(client, current_stock=0)
    product = create_product(
        client, [{"materialId": material["id"], "quantity": 2}]
    )
    job = create_job(client, product_id=product["id"])

    finish(client, job["id"])

    rows = consumptions_of(client, job["id"])
    assert len(rows) == 1
    assert rows[0]["source"] == "shortfall"
    assert rows[0]["quantity"] == pytest.approx(2)
    assert stock_of(client, material["id"])["currentStock"] == pytest.approx(0)
    jobs = client.get("/api/print-jobs").json()["print_jobs"]
    assert next(item for item in jobs if item["id"] == job["id"])["stage"] == "done"


def test_reopening_the_job_returns_the_aggregates(client):
    material = create_aggregate(client, current_stock=0)
    buy(client, material["id"], 5, 2.5, 1_700_000_000_000, "ARG-01")
    product = create_product(
        client, [{"materialId": material["id"], "quantity": 2}]
    )
    job = create_job(client, product_id=product["id"])
    finish(client, job["id"])
    assert stock_of(client, material["id"])["currentStock"] == pytest.approx(3)

    reopen(client, job["id"])

    assert consumptions_of(client, job["id"]) == []
    assert stock_of(client, material["id"])["currentStock"] == pytest.approx(5)


def test_material_used_in_a_product_cannot_be_deleted(client):
    material = create_aggregate(client)
    create_product(client, [{"materialId": material["id"], "quantity": 1}])

    response = client.delete(f"/api/materials/{material['id']}")
    assert response.status_code == 409
    assert "ficha técnica" in response.json()["error"]


def test_material_used_only_in_a_job_snapshot_cannot_be_deleted(client):
    material = create_aggregate(client)
    product = create_product(client, [{"materialId": material["id"], "quantity": 1}])
    create_job(client, product_id=product["id"])
    deleted = client.request(
        "DELETE", f"/api/products/{product['id']}", json={"confirmation": "apagar"}
    )
    assert deleted.status_code == 200, deleted.text
    assert components_of(client, product["id"]) == []

    response = client.delete(f"/api/materials/{material['id']}")
    assert response.status_code == 409
    assert "job" in response.json()["error"]


def test_job_keeps_the_snapshot_when_the_product_gains_a_new_version(client):
    material = create_aggregate(client, current_stock=0)
    buy(client, material["id"], 5, 2.5, 1_700_000_000_000, "ARG-01")
    product = create_product(client, [{"materialId": material["id"], "quantity": 1}])
    job = create_job(client, product_id=product["id"])

    response = client.post(
        f"/api/products/{product['id']}/versions",
        json={
            "inputs": {"aggregates": [{"materialId": material["id"], "quantity": 3}]},
            "cost_price": 1.5,
            "sell_price": 6,
        },
    )
    assert response.status_code == 201, response.text

    finish(client, job["id"])

    rows = consumptions_of(client, job["id"])
    assert sum(row["quantity"] for row in rows) == pytest.approx(1)
    assert stock_of(client, material["id"])["currentStock"] == pytest.approx(4)


def test_activating_a_version_updates_the_product_ficha(client):
    material = create_aggregate(client)
    product = create_product(client, [{"materialId": material["id"], "quantity": 1}])
    created = client.post(
        f"/api/products/{product['id']}/versions",
        json={
            "inputs": {"aggregates": [{"materialId": material["id"], "quantity": 4}]},
            "cost_price": 1.5,
            "sell_price": 6,
        },
    )
    assert created.status_code == 201, created.text
    version = created.json()["product_version"]
    assert components_of(client, product["id"])[0]["quantity"] == pytest.approx(4)

    response = client.post(
        f"/api/products/{product['id']}/versions/{version['id']}/activate"
    )
    assert response.status_code == 200, response.text
    assert components_of(client, product["id"])[0]["quantity"] == pytest.approx(4)


def test_job_linked_after_creation_copies_the_ficha_when_finished(client):
    material = create_aggregate(client, current_stock=10)
    product = create_product(client, [{"materialId": material["id"], "quantity": 2}])
    job = create_job(client)

    # O PATCH do job substitui o registro inteiro, como o formulário da UI faz.
    linked = client.patch(
        f"/api/print-jobs/{job['id']}",
        json={
            "name": job["name"],
            "description": job.get("description"),
            "status": job["status"],
            "stage": job["stage"],
            "priority": job["priority"],
            "material": job["material"],
            "material_id": job.get("materialId"),
            "filament_used": job["filamentUsed"],
            "print_time": job["printTime"],
            "volume_used": job["volumeUsed"],
            "final_weight": job["finalWeight"],
            "sell_price": job["sellPrice"],
            "cost_price": job["costPrice"],
            "customer_name": job.get("customerName"),
            "product_id": product["id"],
        },
    )
    assert linked.status_code == 200, linked.text
    assert len(job_components_of(client, job["id"])) == 1

    finish(client, job["id"])

    assert sum(row["quantity"] for row in consumptions_of(client, job["id"])) == pytest.approx(2)
    assert stock_of(client, material["id"])["currentStock"] == pytest.approx(8)


def test_reopening_returns_the_lot_balance_too(client):
    material = create_aggregate(client, current_stock=0)
    lot = buy(client, material["id"], 5, 2.5, 1_700_000_000_000, "ARG-01")
    product = create_product(client, [{"materialId": material["id"], "quantity": 2}])
    job = create_job(client, product_id=product["id"])
    finish(client, job["id"])

    lots = client.get("/api/material-lots").json()["material_lots"]
    assert next(row for row in lots if row["id"] == lot["id"])["remainingQuantity"] == pytest.approx(
        3
    )

    reopen(client, job["id"])

    lots = client.get("/api/material-lots").json()["material_lots"]
    assert next(row for row in lots if row["id"] == lot["id"])["remainingQuantity"] == pytest.approx(
        5
    )


def test_lot_consumed_by_a_job_cannot_be_deleted(client):
    material = create_aggregate(client, current_stock=0)
    lot = buy(client, material["id"], 5, 2.5, 1_700_000_000_000, "ARG-01")
    product = create_product(client, [{"materialId": material["id"], "quantity": 2}])
    job = create_job(client, product_id=product["id"])
    finish(client, job["id"])

    response = client.request(
        "DELETE", f"/api/material-lots/{lot['id']}", json={"confirmation": "apagar"}
    )
    assert response.status_code == 409
    assert "consumido" in response.json()["error"]
