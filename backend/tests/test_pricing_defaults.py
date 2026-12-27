"""Padrões de custo da calculadora: leitura vazia, gravação, validação e isolamento."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from app import db as db_module

URL = "/api/pricing/defaults"


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("APP_DB", str(tmp_path / "test.db"))
    monkeypatch.delenv("APP_USER_ID", raising=False)
    db_module._initialized.clear()
    from app.main import app

    with TestClient(app) as test_client:
        yield test_client
    db_module._initialized.clear()


def test_empty_defaults_fall_back_to_factory(client):
    response = client.get(URL)
    assert response.status_code == 200
    assert response.json() == {"defaults": None, "updatedAt": None}


def test_round_trip_keeps_only_operating_costs(client):
    payload = {
        "energyTariff": 1.12,
        "machineHourCost": 2.5,
        "laborRate": 55,
        "prepMinutes": 12,
        "taxPct": 6,
        "marginPct": 35,
        "roundPrice": False,
        "finishing": [
            {"name": "Caixa", "quantity": 1, "unitCost": 0.8},
            {"name": "", "quantity": 1, "unitCost": 0},  # linha vazia é descartada
        ],
        # Dados de cada peça nunca viram padrão.
        "pieces": 50,
        "weightG": 120,
        "printHours": 9,
        "productionLotId": "lote-1",
    }
    saved = client.put(URL, json={"defaults": payload})
    assert saved.status_code == 200, saved.text
    body = saved.json()
    assert body["updatedAt"] > 0
    defaults = body["defaults"]
    assert defaults["energyTariff"] == 1.12
    assert defaults["marginPct"] == 35
    assert defaults["roundPrice"] is False
    assert defaults["finishing"] == [{"name": "Caixa", "quantity": 1, "unitCost": 0.8}]
    for key in ("pieces", "weightG", "printHours", "productionLotId"):
        assert key not in defaults

    again = client.get(URL).json()
    assert again["defaults"] == defaults


@pytest.mark.parametrize(
    "payload",
    [
        {"energyTariff": -1},
        {"taxPct": 101},
        {"marginPct": 96},
        {"laborRate": "40"},
        {"laborRate": True},
        {"roundPrice": "sim"},
        {"finishing": "Caixa"},
        {"finishing": [{"name": "x" * 81, "quantity": 1, "unitCost": 1}]},
        {"finishing": [{"name": "Caixa", "quantity": -1, "unitCost": 1}]},
        {"finishing": [{"name": f"i{n}", "quantity": 1, "unitCost": 1} for n in range(21)]},
    ],
)
def test_rejects_invalid_values(client, payload):
    response = client.put(URL, json={"defaults": payload})
    assert response.status_code == 400
    assert response.json()["error"]
    assert client.get(URL).json()["defaults"] is None


def test_rejects_non_finite_numbers(client):
    # O json do Python aceita NaN/Infinity; o servidor precisa recusar.
    response = client.put(
        URL,
        content=b'{"defaults": {"energyTariff": NaN}}',
        headers={"Content-Type": "application/json"},
    )
    assert response.status_code == 400


def test_rejects_missing_body(client):
    assert client.put(URL, json={"defaults": None}).status_code == 400
    assert client.put(URL, json=[1, 2]).status_code == 400


def test_defaults_are_per_user(client, monkeypatch):
    monkeypatch.setenv("APP_USER_ID", "ana")
    assert client.put(URL, json={"defaults": {"laborRate": 60}}).status_code == 200
    monkeypatch.setenv("APP_USER_ID", "bia")
    assert client.get(URL).json()["defaults"] is None
    monkeypatch.setenv("APP_USER_ID", "ana")
    assert client.get(URL).json()["defaults"] == {"laborRate": 60}


def test_delete_restores_factory(client):
    client.put(URL, json={"defaults": {"laborRate": 60}})
    assert client.delete(URL).status_code == 200
    assert client.get(URL).json()["defaults"] is None


def test_packaging_group_survives_round_trip(client):
    items = [
        {"name": "Verniz", "quantity": 1, "unitCost": 2},
        {"name": "Caixa", "quantity": 1, "unitCost": 0.8, "group": "packaging"},
        {"name": "Lixa", "quantity": 1, "unitCost": 0.1, "group": "outro"},
    ]
    saved = client.put(URL, json={"defaults": {"finishing": items}})
    assert saved.status_code == 200, saved.text
    stored = client.get(URL).json()["defaults"]["finishing"]
    assert [item.get("group") for item in stored] == [None, "packaging", None]
