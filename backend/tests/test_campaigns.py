"""Campanhas: separação dos produtos, campanha atual e limpeza dos vínculos."""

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


def product(client, name="Estojo"):
    response = client.post("/api/products", json={"name": name, "sell_price": 10, "cost_price": 4})
    assert response.status_code == 201, response.text
    return response.json()["product"]["id"]


def campaign(client, name="Volta às aulas", **extra):
    response = client.post("/api/product-campaigns", json={"name": name, **extra})
    assert response.status_code == 201, response.text
    return response.json()["product_campaign"]["id"]


def campaigns(client):
    rows = client.get("/api/product-campaigns").json()["product_campaigns"]
    return {row["name"]: row for row in rows}


def test_create_with_products_leaves_the_others_out(client):
    inside, outside = product(client), product(client, "Vaso")
    campaign(client, product_ids=[inside, inside])
    row = campaigns(client)["Volta às aulas"]
    assert row["productIds"] == [inside]
    assert row["current"] is False
    assert outside not in row["productIds"]


def test_new_products_and_kits_join_only_the_current_campaign(client):
    old = product(client, "Antigo")
    campaign(client, "Natal")
    campaign(client, current=True)
    new = product(client, "Régua")
    kit = client.post(
        "/api/kits", json={"name": "Kit escolar", "items": [{"product_id": new, "quantity": 2}]}
    )
    assert kit.status_code in (200, 201), kit.text
    rows = campaigns(client)
    assert set(rows["Volta às aulas"]["productIds"]) == {new, kit.json()["product"]["id"]}
    assert rows["Natal"]["productIds"] == []
    assert all(old not in row["productIds"] for row in rows.values())


def test_new_version_does_not_put_the_product_back(client):
    item = product(client)
    campaign(client, current=True)
    response = client.post(f"/api/products/{item}/versions", json={"sell_price": 12})
    assert response.status_code == 201, response.text
    assert campaigns(client)["Volta às aulas"]["productIds"] == []


def test_only_one_current_campaign(client):
    first = campaign(client, "Natal", current=True)
    second = campaign(client, current=True)
    assert [row["current"] for row in campaigns(client).values()] == [True, False]
    client.patch(f"/api/product-campaigns/{first}", json={"current": True})
    rows = campaigns(client)
    assert rows["Natal"]["current"] and not rows["Volta às aulas"]["current"]
    client.patch(f"/api/product-campaigns/{first}", json={"current": False})
    assert not any(row["current"] for row in campaigns(client).values())
    assert second


def test_product_in_more_than_one_campaign(client):
    item = product(client)
    first, second = campaign(client, "Natal"), campaign(client)
    url = f"/api/products/{item}/campaigns"
    assert client.put(url, json={"campaign_ids": [first, second]}).status_code == 200
    assert all(row["productIds"] == [item] for row in campaigns(client).values())
    assert client.put(url, json={"campaign_ids": [second]}).status_code == 200
    rows = campaigns(client)
    assert rows["Natal"]["productIds"] == [] and rows["Volta às aulas"]["productIds"] == [item]
    assert client.put(url, json={"campaign_ids": ["nada"]}).status_code == 400
    assert client.put(url, json={}).status_code == 400
    assert campaigns(client)["Volta às aulas"]["productIds"] == [item]


def test_rename_keeps_products_and_refuses_repeated_name(client):
    item = product(client)
    first = campaign(client, "Páscoa", product_ids=[item])
    campaign(client)
    url = f"/api/product-campaigns/{first}"
    assert client.patch(url, json={"name": "VOLTA ÀS AULAS"}).status_code == 409
    assert client.patch(url, json={"name": " "}).status_code == 400
    assert client.patch(url, json={"name": "PÁSCOA"}).status_code == 200
    assert campaigns(client)["PÁSCOA"]["productIds"] == [item]
    assert client.patch(url, json={"product_ids": []}).status_code == 200
    assert campaigns(client)["PÁSCOA"]["productIds"] == []


def test_failed_update_changes_nothing(client):
    item = product(client)
    target = campaign(client, product_ids=[item])
    response = client.patch(
        f"/api/product-campaigns/{target}", json={"name": "Outra", "product_ids": ["nada"]}
    )
    assert response.status_code == 400
    assert campaigns(client)["Volta às aulas"]["productIds"] == [item]


def test_delete_campaign_keeps_products(client):
    item = product(client)
    target = campaign(client, product_ids=[item])
    url = f"/api/product-campaigns/{target}"
    assert client.request("DELETE", url, json={}).status_code == 400
    assert client.request("DELETE", url, json={"confirmation": "apagar"}).status_code == 200
    assert campaigns(client) == {}
    assert [row["id"] for row in client.get("/api/products").json()["products"]] == [item]


def test_delete_product_clears_the_link(client):
    item = product(client)
    campaign(client, product_ids=[item])
    response = client.request("DELETE", f"/api/products/{item}", json={"confirmation": "apagar"})
    assert response.status_code == 200, response.text
    assert campaigns(client)["Volta às aulas"]["productIds"] == []
