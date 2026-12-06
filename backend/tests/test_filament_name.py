"""Filamento sem nome: o nome padrão é marca + tipo + acabamento + cor."""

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


def post(client, **payload):
    payload.setdefault("category", "filament")
    return client.post("/api/materials", json=payload)


def test_blank_name_uses_brand_type_finish_color(client):
    response = post(
        client, name="  ", brand="Volt", filament_type="pla", finish="marmore", color_name="Branco"
    )
    assert response.status_code == 201, response.text
    assert response.json()["material"]["name"] == "Volt PLA Mármore Branco"


def test_blank_parts_and_common_finish_are_skipped(client):
    response = post(client, filament_type="petg", finish="comum", color_name="Preto")
    assert response.status_code == 201, response.text
    assert response.json()["material"]["name"] == "PETG Preto"


def test_typed_name_is_kept(client):
    response = post(client, name="Meu PLA", brand="Volt", filament_type="pla")
    assert response.json()["material"]["name"] == "Meu PLA"


def test_nothing_to_build_name_is_rejected(client):
    assert post(client).status_code == 400


def test_aggregate_still_requires_name(client):
    response = client.post("/api/materials", json={"category": "aggregate", "unit": "un"})
    assert response.status_code == 400
