"""Insumos de acabamento e montagem: cadastro, uso FIFO, desfazer e alerta."""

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


def create_supply(client, **overrides):
    payload = {
        "name": "Tinta spray",
        "category": "aggregate",
        "supply_group": "finishing",
        "unit": "lata",
        "brand": "Colorgin",
        "color_name": "Preto fosco",
        "spec": "400 ml",
        "minimum_stock": 1,
        "cost_per_unit": 30,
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
            "unit": "lata",
            "code": code,
            "purchased_at": purchased_at,
        },
    )
    assert response.status_code == 201, response.text
    return response.json()["material_lot"]


def material(client, material_id):
    materials = client.get("/api/materials").json()["materials"]
    return next(item for item in materials if item["id"] == material_id)


def lots(client):
    return {lot["code"]: lot for lot in client.get("/api/material-lots").json()["material_lots"]}


def test_supply_keeps_group_brand_color_and_spec(client):
    supply = create_supply(client)
    assert supply["supplyGroup"] == "finishing"
    assert supply["brand"] == "Colorgin"
    assert supply["colorName"] == "Preto fosco"
    assert supply["spec"] == "400 ml"
    assert supply["unit"] == "lata"

    listed = material(client, supply["id"])
    assert listed["supplyGroup"] == "finishing"
    assert listed["spec"] == "400 ml"
    assert listed["category"] == "aggregate"

    response = client.patch(
        f"/api/materials/{supply['id']}",
        json={"supply_group": "assembly", "spec": "Grão 400"},
    )
    assert response.status_code == 200, response.text
    updated = material(client, supply["id"])
    assert updated["supplyGroup"] == "assembly"
    assert updated["spec"] == "Grão 400"
    # Campos ausentes no PATCH ficam como estavam.
    assert updated["colorName"] == "Preto fosco"


def test_invalid_group_becomes_plain_aggregate_and_filament_ignores_group(client):
    plain = create_supply(client, supply_group="qualquer")
    assert plain["supplyGroup"] is None

    filament = client.post(
        "/api/materials",
        json={
            "category": "filament",
            "filament_type": "PLA",
            "brand": "Voolt",
            "color_name": "Branco",
            "supply_group": "finishing",
            "spec": "x",
        },
    ).json()["material"]
    assert filament["supplyGroup"] is None
    assert filament["spec"] is None


def test_usage_takes_oldest_lot_first_and_can_be_undone(client):
    supply = create_supply(client, minimum_stock=2)
    buy(client, supply["id"], 2, 50, 1_000, "OLD")
    buy(client, supply["id"], 3, 90, 2_000, "NEW")
    assert material(client, supply["id"])["currentStock"] == 5

    response = client.post(
        f"/api/materials/{supply['id']}/usages",
        json={"quantity": 3, "notes": "Pintura do lote 12"},
    )
    assert response.status_code == 201, response.text
    usage = response.json()["material_usage"]
    assert usage["quantity"] == 3
    # 2 latas a R$ 25 + 1 lata a R$ 30.
    assert usage["totalCost"] == pytest.approx(80)
    assert usage["notes"] == "Pintura do lote 12"

    after = material(client, supply["id"])
    assert after["currentStock"] == 2
    current_lots = lots(client)
    assert current_lots["OLD"]["remainingQuantity"] == 0
    assert current_lots["NEW"]["remainingQuantity"] == 2

    listed = client.get(f"/api/material-usages?material_id={supply['id']}").json()
    assert [item["id"] for item in listed["material_usages"]] == [usage["id"]]

    refused = client.request("DELETE", f"/api/material-usages/{usage['id']}", json={})
    assert refused.status_code == 400

    undone = client.request(
        "DELETE", f"/api/material-usages/{usage['id']}", json={"confirmation": "apagar"}
    )
    assert undone.status_code == 200, undone.text
    assert material(client, supply["id"])["currentStock"] == 5
    restored = lots(client)
    assert restored["OLD"]["remainingQuantity"] == 2
    assert restored["NEW"]["remainingQuantity"] == 3
    assert client.get("/api/material-usages").json()["material_usages"] == []


def test_usage_uses_registered_stock_without_lot(client):
    supply = create_supply(client, current_stock=4, cost_per_unit=10)
    response = client.post(f"/api/materials/{supply['id']}/usages", json={"quantity": 1.5})
    assert response.status_code == 201, response.text
    assert response.json()["material_usage"]["totalCost"] == pytest.approx(15)
    assert material(client, supply["id"])["currentStock"] == pytest.approx(2.5)


def test_usage_refuses_more_than_stock_bad_quantity_and_filament(client):
    supply = create_supply(client, current_stock=1)
    too_much = client.post(f"/api/materials/{supply['id']}/usages", json={"quantity": 2})
    assert too_much.status_code == 409
    assert "apenas 1" in too_much.json()["error"]
    zero = client.post(f"/api/materials/{supply['id']}/usages", json={"quantity": 0})
    assert zero.status_code == 400
    missing = client.post("/api/materials/nao-existe/usages", json={"quantity": 1})
    assert missing.status_code == 404

    filament = client.post(
        "/api/materials",
        json={"category": "filament", "filament_type": "PLA", "current_stock": 500},
    ).json()["material"]
    refused = client.post(f"/api/materials/{filament['id']}/usages", json={"quantity": 10})
    assert refused.status_code == 409


def test_ordered_lot_is_not_used(client):
    supply = create_supply(client, current_stock=1, cost_per_unit=10)
    ordered = client.post(
        "/api/material-lots",
        json={
            "material_id": supply["id"],
            "quantity": 5,
            "total_cost": 100,
            "unit": "lata",
            "code": "PED",
            "purchased_at": 1_000,
            "status": "ordered",
        },
    )
    assert ordered.status_code == 201, ordered.text
    assert ordered.json()["material_lot"]["status"] == "ordered"
    response = client.post(f"/api/materials/{supply['id']}/usages", json={"quantity": 2})
    assert response.status_code == 409
    response = client.post(f"/api/materials/{supply['id']}/usages", json={"quantity": 1})
    assert response.status_code == 201, response.text
    assert response.json()["material_usage"]["totalCost"] == pytest.approx(10)
    assert lots(client)["PED"]["remainingQuantity"] == 0


def test_deleting_supply_removes_its_usages(client):
    supply = create_supply(client, current_stock=3)
    client.post(f"/api/materials/{supply['id']}/usages", json={"quantity": 1})
    response = client.delete(f"/api/materials/{supply['id']}")
    assert response.status_code == 200, response.text
    assert client.get("/api/material-usages").json()["material_usages"] == []


def test_old_database_gains_supply_columns(tmp_path, monkeypatch):
    path = tmp_path / "old.db"
    conn = sqlite3.connect(path)
    conn.execute(
        "CREATE TABLE materials (id TEXT PRIMARY KEY, owner_sub TEXT NOT NULL, "
        "name TEXT NOT NULL, unit TEXT NOT NULL DEFAULT 'kg', current_stock REAL NOT NULL "
        "DEFAULT 0, minimum_stock REAL NOT NULL DEFAULT 0, maximum_stock REAL, "
        "cost_per_unit REAL NOT NULL DEFAULT 0, supplier TEXT, reorder_point INTEGER NOT NULL "
        "DEFAULT 0, location TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)"
    )
    conn.execute(
        "INSERT INTO materials (id, owner_sub, name, created_at, updated_at) "
        "VALUES ('m1', 'local', 'Cola', 1, 1)"
    )
    conn.commit()
    conn.close()
    monkeypatch.setenv("APP_DB", str(path))
    db_module._initialized.clear()
    from app.main import app

    with TestClient(app) as test_client:
        listed = test_client.get("/api/materials").json()["materials"]
    db_module._initialized.clear()
    assert listed[0]["name"] == "Cola"
    assert listed[0]["supplyGroup"] is None
    assert listed[0]["spec"] is None
