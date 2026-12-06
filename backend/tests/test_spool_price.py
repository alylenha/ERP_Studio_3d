"""Filamento: o custo por grama sai do preço do rolo ÷ peso do rolo."""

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


def create(client, **overrides):
    payload = {
        "name": "Volt PLA Preto",
        "filament_type": "pla",
        "category": "filament",
        "spool_weight_g": 1000,
        "spool_price": 89.9,
    }
    payload.update(overrides)
    response = client.post("/api/materials", json=payload)
    assert response.status_code == 201, response.text
    return response.json()["material"]


def listed(client, material_id):
    materials = client.get("/api/materials").json()["materials"]
    return next(item for item in materials if item["id"] == material_id)


def test_cost_per_gram_comes_from_spool_price(client):
    # O custo enviado é ignorado: preço e peso do rolo mandam.
    material = create(client, cost_per_unit=5)
    assert material["spoolPrice"] == 89.9
    assert material["costPerUnit"] == pytest.approx(0.0899)
    stored = listed(client, material["id"])
    assert stored["spoolPrice"] == 89.9
    assert stored["costPerUnit"] == pytest.approx(0.0899)


def test_without_price_keeps_informed_cost(client):
    material = create(client, spool_price=None, cost_per_unit=0.12)
    assert material["spoolPrice"] is None
    assert material["costPerUnit"] == pytest.approx(0.12)


def test_update_recalculates_cost(client):
    material = create(client)
    response = client.patch(f"/api/materials/{material['id']}", json={"spool_price": 120})
    assert response.status_code == 200, response.text
    assert listed(client, material["id"])["costPerUnit"] == pytest.approx(0.12)
    response = client.patch(f"/api/materials/{material['id']}", json={"spool_weight_g": 500})
    assert response.status_code == 200, response.text
    assert listed(client, material["id"])["costPerUnit"] == pytest.approx(0.24)


def test_negative_price_is_rejected(client):
    response = client.post(
        "/api/materials",
        json={"name": "PLA", "filament_type": "pla", "spool_weight_g": 1000, "spool_price": -1},
    )
    assert response.status_code == 400


def test_aggregate_ignores_spool_price(client):
    material = create(
        client, category="aggregate", filament_type=None, unit="un", cost_per_unit=0.2
    )
    assert material["spoolPrice"] is None
    assert material["costPerUnit"] == pytest.approx(0.2)


def test_old_database_gets_spool_price_column(tmp_path, monkeypatch):
    path = tmp_path / "old.db"
    conn = sqlite3.connect(path)
    conn.execute(
        "CREATE TABLE materials (id TEXT PRIMARY KEY, owner_sub TEXT NOT NULL, name TEXT NOT NULL, "
        "unit TEXT NOT NULL DEFAULT 'kg', current_stock REAL NOT NULL DEFAULT 0, "
        "minimum_stock REAL NOT NULL DEFAULT 0, maximum_stock REAL, "
        "cost_per_unit REAL NOT NULL DEFAULT 0, supplier TEXT, "
        "reorder_point INTEGER NOT NULL DEFAULT 0, location TEXT, "
        "created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)"
    )
    conn.commit()
    conn.close()
    monkeypatch.setenv("APP_DB", str(path))
    db_module._initialized.clear()
    migrated = db_module.connect()
    columns = {row[1] for row in migrated.execute("PRAGMA table_info(materials)")}
    migrated.close()
    db_module._initialized.clear()
    assert "spool_price" in columns
