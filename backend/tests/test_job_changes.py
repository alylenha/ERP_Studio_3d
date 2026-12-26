"""Editar, cancelar e reativar jobs com trilha de auditoria."""

from __future__ import annotations

import sqlite3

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


def create_aggregate(client, name="Argola dourada"):
    response = client.post(
        "/api/materials",
        json={"name": name, "category": "aggregate", "unit": "un", "cost_per_unit": 0.5},
    )
    assert response.status_code == 201, response.text
    return response.json()["material"]


def create_filament(client, name="PLA Preto"):
    response = client.post(
        "/api/materials",
        json={"name": name, "brand": "Volt", "filament_type": "PLA", "color_name": "Preto"},
    )
    assert response.status_code == 201, response.text
    return response.json()["material"]


def buy(client, material_id, quantity, total_cost, code, unit="un"):
    response = client.post(
        "/api/material-lots",
        json={
            "material_id": material_id,
            "quantity": quantity,
            "total_cost": total_cost,
            "unit": unit,
            "code": code,
            "purchased_at": 1_000,
        },
    )
    assert response.status_code == 201, response.text


def create_product(client, aggregates, name="Chaveiro", **overrides):
    payload = {
        "name": name,
        "weight_g": 20,
        "print_hours": 0.5,
        "cost_price": 2,
        "sell_price": 10,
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


def job_of(client, job_id):
    return next(j for j in client.get("/api/print-jobs").json()["print_jobs"] if j["id"] == job_id)


def changes_of(client, job_id):
    response = client.get(f"/api/print-jobs/{job_id}/changes")
    assert response.status_code == 200, response.text
    return response.json()["job_changes"]


def components_of(client, job_id):
    return client.get(f"/api/job-components?print_job_id={job_id}").json()["job_components"]


def stock_of(client, material_id):
    materials = client.get("/api/materials").json()["materials"]
    return next(m for m in materials if m["id"] == material_id)["currentStock"]


def move(client, job_id, stage):
    return client.patch(
        f"/api/print-jobs/{job_id}/stage", json={"stage": stage, "confirmation": "quero"}
    )


def test_edit_quantity_records_before_and_after_and_scales_components(client):
    ring = create_aggregate(client)
    product = create_product(client, [{"materialId": ring["id"], "quantity": 2}])
    job = create_job(client, product_id=product["id"], quantity=3)
    assert job["quantity"] == 3
    assert components_of(client, job["id"])[0]["quantity"] == 6

    response = client.post(
        f"/api/print-jobs/{job['id']}/revise",
        json={"quantity": 5, "filament_used": 100, "reason": "Cliente pediu mais 2"},
    )
    assert response.status_code == 200, response.text
    assert response.json()["changed"] is True

    saved = job_of(client, job["id"])
    assert saved["quantity"] == 5
    assert saved["filamentUsed"] == 100
    assert components_of(client, job["id"])[0]["quantity"] == 10

    [change] = changes_of(client, job["id"])
    assert change["action"] == "edit"
    assert change["reason"] == "Cliente pediu mais 2"
    assert change["actor"]
    by_field = {item["field"]: item for item in change["changes"]}
    assert by_field["quantity"]["before"] == "3"
    assert by_field["quantity"]["after"] == "5"
    assert by_field["filament_used"]["after"] == "100"
    assert "components" in by_field


def test_edit_without_changes_records_nothing(client):
    job = create_job(client, quantity=2)
    response = client.post(f"/api/print-jobs/{job['id']}/revise", json={"quantity": 2})
    assert response.json()["changed"] is False
    assert changes_of(client, job["id"]) == []


def test_change_product_swaps_components_and_shows_names(client):
    ring = create_aggregate(client, "Argola")
    box = create_aggregate(client, "Caixinha")
    first = create_product(client, [{"materialId": ring["id"], "quantity": 1}], name="Chaveiro")
    second = create_product(client, [{"materialId": box["id"], "quantity": 1}], name="Ímã")
    job = create_job(client, product_id=first["id"], quantity=2)

    response = client.post(
        f"/api/print-jobs/{job['id']}/revise", json={"product_id": second["id"]}
    )
    assert response.status_code == 200, response.text
    components = components_of(client, job["id"])
    assert [(c["materialName"], c["quantity"]) for c in components] == [("Caixinha", 2)]
    product_change = next(
        c for c in changes_of(client, job["id"])[0]["changes"] if c["field"] == "product_id"
    )
    assert product_change["before"] == "Chaveiro"
    assert product_change["after"] == "Ímã"


def test_editing_a_finished_job_redoes_the_stock_out(client):
    ring = create_aggregate(client)
    buy(client, ring["id"], 20, 10, "L1")
    product = create_product(client, [{"materialId": ring["id"], "quantity": 1}])
    job = create_job(client, product_id=product["id"], quantity=2)
    assert move(client, job["id"], "done").status_code == 200
    assert stock_of(client, ring["id"]) == 18

    impact = client.get(f"/api/print-jobs/{job['id']}/impact").json()
    assert impact["done"] is True
    assert impact["canCancel"] is False
    assert any("baixa" in line for line in impact["editWarnings"])

    response = client.post(f"/api/print-jobs/{job['id']}/revise", json={"quantity": 5})
    assert response.json()["restocked"] is True
    assert stock_of(client, ring["id"]) == 15


def test_revise_validates_input(client):
    job = create_job(client)
    url = f"/api/print-jobs/{job['id']}/revise"
    assert client.post(url, json={"quantity": 0}).status_code == 400
    assert client.post(url, json={"name": "  "}).status_code == 400
    assert client.post(url, json={"sell_price": -1}).status_code == 400
    assert client.post(url, json={"product_id": "nao-existe"}).status_code == 404
    assert client.post(url, json={"priority": "xyz"}).status_code == 400
    assert client.post("/api/print-jobs/nao-existe/revise", json={}).status_code == 404


def test_cancel_keeps_the_job_with_reason_and_blocks_changes(client):
    job = create_job(client)
    url = f"/api/print-jobs/{job['id']}/cancel"
    assert client.post(url, json={"confirmation": "cancelar"}).status_code == 400
    assert client.post(url, json={"reason": "Cliente desistiu"}).status_code == 400

    response = client.post(url, json={"reason": "Cliente desistiu", "confirmation": "cancelar"})
    assert response.status_code == 200, response.text

    saved = job_of(client, job["id"])
    assert saved["status"] == "cancelled"
    assert saved["cancelReason"] == "Cliente desistiu"
    assert saved["cancelledAt"]
    # Cancelado não muda de fase nem é editado até ser reativado.
    assert move(client, job["id"], "printing").status_code == 409
    assert (
        client.post(f"/api/print-jobs/{job['id']}/revise", json={"quantity": 3}).status_code
        == 409
    )
    assert client.patch(f"/api/print-jobs/{job['id']}", json={"name": "x"}).status_code == 409
    assert client.post(url, json={"reason": "de novo", "confirmation": "cancelar"}).status_code == 409

    [change] = changes_of(client, job["id"])
    assert change["action"] == "cancel"
    assert change["reason"] == "Cliente desistiu"


def test_finished_job_cannot_be_cancelled(client):
    job = create_job(client)
    assert move(client, job["id"], "done").status_code == 200
    response = client.post(
        f"/api/print-jobs/{job['id']}/cancel",
        json={"reason": "Cliente desistiu", "confirmation": "cancelar"},
    )
    assert response.status_code == 409
    assert "Finalizados" in response.json()["error"]


def test_reactivate_returns_to_the_stage_status(client):
    job = create_job(client)
    assert move(client, job["id"], "printing").status_code == 200
    client.post(
        f"/api/print-jobs/{job['id']}/cancel",
        json={"reason": "Pausado pelo cliente", "confirmation": "cancelar"},
    )
    response = client.post(
        f"/api/print-jobs/{job['id']}/reactivate", json={"reason": "Cliente voltou"}
    )
    assert response.status_code == 200, response.text
    saved = job_of(client, job["id"])
    assert saved["status"] == "printing"
    assert saved["stage"] == "printing"
    assert saved["cancelledAt"] is None
    actions = [c["action"] for c in changes_of(client, job["id"])]
    assert actions == ["reactivate", "cancel"]
    assert move(client, job["id"], "assembly").status_code == 200


def test_legacy_patch_edit_is_audited(client):
    job = create_job(client, sell_price=10)
    response = client.patch(
        f"/api/print-jobs/{job['id']}",
        json={"name": "Novo nome", "status": "pending", "sell_price": 12, "priority": "normal"},
    )
    assert response.status_code == 200, response.text
    [change] = changes_of(client, job["id"])
    fields = {c["field"] for c in change["changes"]}
    assert {"name", "sell_price"} <= fields


def test_trail_survives_job_removal(client):
    job = create_job(client)
    client.post(f"/api/print-jobs/{job['id']}/revise", json={"quantity": 2})
    assert client.request("DELETE", f"/api/print-jobs/{job['id']}", json={"confirmation": "apagar"}).status_code == 200
    actions = [c["action"] for c in changes_of(client, job["id"])]
    assert actions == ["delete", "edit"]


def test_quote_jobs_store_quantity_and_old_jobs_are_backfilled(client, tmp_path):
    db_file = tmp_path / "legacy.db"
    conn = sqlite3.connect(db_file)
    conn.execute(
        "CREATE TABLE print_jobs (id TEXT PRIMARY KEY, owner_sub TEXT NOT NULL, name TEXT NOT NULL,"
        " description TEXT, status TEXT NOT NULL DEFAULT 'pending', priority TEXT NOT NULL "
        "DEFAULT 'normal', material TEXT, filament_used REAL NOT NULL DEFAULT 0, print_time "
        "INTEGER NOT NULL DEFAULT 0, volume_used REAL NOT NULL DEFAULT 0, final_weight REAL NOT "
        "NULL DEFAULT 0, sell_price REAL NOT NULL DEFAULT 0, cost_price REAL NOT NULL DEFAULT 0, "
        "customer_name TEXT, company_id TEXT, started_at INTEGER, completed_at INTEGER, "
        "created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)"
    )
    conn.execute(
        "INSERT INTO print_jobs (id, owner_sub, name, description, created_at, updated_at) "
        "VALUES ('a', 'local', 'Q1', 'Chaveiro ×4', 1, 1), "
        "('b', 'local', 'Q2', 'Peça avulsa', 1, 1)"
    )
    conn.commit()
    conn.close()
    db_module._initialized.clear()
    import os

    os.environ["APP_DB"] = str(db_file)
    try:
        with db_module.get_db() as migrated:
            rows = dict(migrated.execute("SELECT id, quantity FROM print_jobs").fetchall())
    finally:
        db_module._initialized.clear()
    assert rows == {"a": 4, "b": 1}
