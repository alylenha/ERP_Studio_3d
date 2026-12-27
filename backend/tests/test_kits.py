"""Kits: composição, preço sugerido ou específico, aviso ao ajustar filho e produção."""

from __future__ import annotations

import json
import sqlite3

import pytest
from fastapi.testclient import TestClient

from app import db as db_module
from app import mercadolivre as ml


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("APP_DB", str(tmp_path / "test.db"))
    db_module._initialized.clear()
    from app.main import app

    with TestClient(app) as test_client:
        yield test_client
    db_module._initialized.clear()


def product(client, name, cost, sell, **extra):
    inputs = {"taxPct": 10, "platformPct": 0, "cardPct": 0, "platformFixed": 0, **extra.pop("inputs", {})}
    body = {"name": name, "cost_price": cost, "sell_price": sell, "inputs": json.dumps(inputs), **extra}
    response = client.post("/api/products", json=body)
    assert response.status_code == 201, response.text
    return response.json()["product"]["id"]


def items(*pairs):
    return [{"product_id": product_id, "quantity": quantity} for product_id, quantity in pairs]


def make_kit(client, entries, **extra):
    return client.post("/api/kits", json={"name": "Kit Mesa", "items": entries, **extra})


def get(client, product_id):
    rows = client.get("/api/products").json()["products"]
    return next(row for row in rows if row["id"] == product_id)


def versions(client, product_id):
    rows = client.get("/api/product-versions", params={"product_id": product_id}).json()
    return {row["version"]: row for row in rows["product_versions"]}


def adjust(client, product_id, cost, sell, **extra):
    body = {"cost_price": cost, "sell_price": sell, "inputs": json.dumps({"taxPct": 10}), **extra}
    return client.post(f"/api/products/{product_id}/versions", json=body)


def refresh(client, kit_id, **body):
    return client.post(f"/api/kits/{kit_id}/refresh", json={"confirmation": "atualizar", **body})


@pytest.fixture()
def catalog(client):
    vaso = product(client, "Vaso", 10, 30, weight_g=100, print_hours=2)
    base = product(client, "Base", 5, 20, weight_g=50, print_hours=1)
    kit = make_kit(client, items((vaso, 2), (base, 1))).json()["product"]["id"]
    return {"vaso": vaso, "base": base, "kit": kit}


# ---------- composição e preço ----------


def test_kit_suggests_sum_of_children(client, catalog):
    kit = get(client, catalog["kit"])
    assert kit["isKit"] and kit["currentVersion"] == 1
    assert (kit["costPrice"], kit["sellPrice"]) == (25, 80)
    assert (kit["weightG"], kit["printHours"]) == (250, 5)
    # 10% de taxas: 80 − 8 − 25 = 47 de lucro.
    assert kit["marginPct"] == pytest.approx(58.75)
    assert kit["kit"]["manualPrice"] is None and not kit["kit"]["stale"]
    assert [(i["name"], i["quantity"]) for i in kit["kit"]["items"]] == [("Vaso", 2), ("Base", 1)]
    # Os produtos unitários continuam como estavam.
    vaso = get(client, catalog["vaso"])
    assert not vaso["isKit"] and vaso["kit"] is None and vaso["sellPrice"] == 30


def test_specific_price_is_kept_beside_the_suggestion(client, catalog):
    kit_id = make_kit(client, items((catalog["vaso"], 2)), sell_price=50).json()["product"]["id"]
    kit = get(client, kit_id)
    assert (kit["sellPrice"], kit["kit"]["manualPrice"], kit["kit"]["suggestedPrice"]) == (50, 50, 60)
    assert kit["marginPct"] == pytest.approx(50)


def test_fixed_fee_is_charged_once_per_sale(client):
    a = product(client, "A", 5, 20, inputs={"taxPct": 0, "platformFixed": 6})
    b = product(client, "B", 5, 20, inputs={"taxPct": 0, "platformFixed": 4})
    kit = get(client, make_kit(client, items((a, 1), (b, 1))).json()["product"]["id"])
    assert kit["marginPct"] == pytest.approx((40 - 10 - 6) / 40 * 100)


@pytest.mark.parametrize("quantity", [0, -1, 1.5, "x", None, 10000])
def test_kit_rejects_bad_quantity(client, catalog, quantity):
    assert make_kit(client, items((catalog["vaso"], quantity), (catalog["base"], 1))).status_code == 400


def test_kit_rejects_bad_composition(client, catalog):
    vaso, base = catalog["vaso"], catalog["base"]
    for entries in (None, [], items((vaso, 1)), items((vaso, 1), (vaso, 1)), items(("nada", 2)),
                    items((catalog["kit"], 1), (base, 1)), ["x"]):
        assert make_kit(client, entries).status_code == 400, entries
    assert make_kit(client, items((vaso, 2)), sell_price=0).status_code == 400
    assert make_kit(client, items((vaso, 2)), name=" ").status_code == 400
    assert len(client.get("/api/products").json()["products"]) == 3


def test_edit_kit_creates_version_and_old_one_comes_back(client, catalog):
    kit_id = catalog["kit"]
    response = client.put(
        f"/api/kits/{kit_id}",
        json={"name": "Kit Grande", "items": items((catalog["base"], 3)), "sell_price": 55},
    )
    assert response.status_code == 200, response.text
    kit = get(client, kit_id)
    assert (kit["name"], kit["costPrice"], kit["sellPrice"], kit["currentVersion"]) == ("Kit Grande", 15, 55, 2)
    first = versions(client, kit_id)[1]
    assert client.post(f"/api/products/{kit_id}/versions/{first['id']}/activate").status_code == 200
    kit = get(client, kit_id)
    assert (kit["name"], kit["costPrice"], kit["sellPrice"], kit["weightG"]) == ("Kit Mesa", 25, 80, 250)
    assert [i["quantity"] for i in kit["kit"]["items"]] == [2, 1] and not kit["kit"]["stale"]


def test_calculator_and_kit_editor_do_not_mix(client, catalog):
    assert adjust(client, catalog["kit"], 1, 2).status_code == 409
    body = {"name": "X", "items": items((catalog["base"], 2))}
    assert client.put(f"/api/kits/{catalog['vaso']}", json=body).status_code == 404


# ---------- ajuste no filho ----------


def test_child_adjust_asks_first_and_saves_nothing(client, catalog):
    response = adjust(client, catalog["vaso"], 12, 35)
    assert response.status_code == 409
    data = response.json()
    assert data["code"] == "kit_impact"
    (kit,) = data["kits"]
    assert (kit["costBefore"], kit["costAfter"]) == (25, 29)
    assert (kit["sellBefore"], kit["sellAfter"]) == (80, 90)
    assert [(i["name"], i["changed"]) for i in kit["items"]] == [("Vaso", True), ("Base", False)]
    assert get(client, catalog["vaso"])["currentVersion"] == 1


def test_apply_updates_child_and_kit(client, catalog):
    assert adjust(client, catalog["vaso"], 12, 35, kit_action="apply").status_code == 201
    kit = get(client, catalog["kit"])
    assert (kit["costPrice"], kit["sellPrice"], kit["currentVersion"]) == (29, 90, 2)
    assert not kit["kit"]["stale"]
    assert versions(client, catalog["kit"])[2]["label"] == "Atualização: Vaso"


def test_apply_keeps_specific_price(client, catalog):
    kit_id = make_kit(client, items((catalog["vaso"], 2)), sell_price=50).json()["product"]["id"]
    (_, impact) = adjust(client, catalog["vaso"], 12, 35).json()["kits"]
    preview = impact if impact["kitId"] == kit_id else _
    assert preview["manualPrice"] and preview["sellAfter"] == 50
    adjust(client, catalog["vaso"], 12, 35, kit_action="apply")
    kit = get(client, kit_id)
    assert (kit["costPrice"], kit["sellPrice"], kit["kit"]["suggestedPrice"]) == (24, 50, 70)
    assert kit["marginPct"] == pytest.approx(preview["marginAfter"])


def test_ignore_keeps_kit_and_raises_alert(client, catalog):
    assert adjust(client, catalog["vaso"], 12, 35, kit_action="ignore").status_code == 201
    assert get(client, catalog["vaso"])["sellPrice"] == 35
    kit = get(client, catalog["kit"])
    assert (kit["costPrice"], kit["sellPrice"], kit["currentVersion"]) == (25, 80, 1)
    assert kit["kit"]["stale"]
    assert [i["stale"] for i in kit["kit"]["items"]] == [True, False]
    assert kit["kit"]["items"][0]["currentSellPrice"] == 35


def test_editing_a_stale_kit_does_not_refresh_it_silently(client, catalog):
    adjust(client, catalog["vaso"], 12, 35, kit_action="ignore")
    body = {"name": "Kit", "items": items((catalog["vaso"], 3), (catalog["base"], 1))}
    client.put(f"/api/kits/{catalog['kit']}", json=body)
    kit = get(client, catalog["kit"])
    assert kit["costPrice"] == 35 and kit["kit"]["stale"]


def test_refresh_needs_the_word_and_clears_alert(client, catalog):
    adjust(client, catalog["vaso"], 12, 35, kit_action="ignore")
    url = f"/api/kits/{catalog['kit']}/refresh"
    for body in ({}, {"confirmation": "sim"}, None):
        assert client.post(url, json=body).status_code == 400
    assert get(client, catalog["kit"])["kit"]["stale"]
    assert refresh(client, catalog["kit"]).json()["updated"] == ["Vaso"]
    kit = get(client, catalog["kit"])
    assert (kit["costPrice"], kit["sellPrice"]) == (29, 90) and not kit["kit"]["stale"]
    assert refresh(client, catalog["kit"]).status_code == 409


def test_refresh_only_the_chosen_child(client, catalog):
    adjust(client, catalog["vaso"], 12, 35, kit_action="ignore")
    adjust(client, catalog["base"], 6, 22, kit_action="ignore")
    assert refresh(client, catalog["kit"], product_ids=[catalog["base"]]).json()["updated"] == ["Base"]
    assert [i["stale"] for i in get(client, catalog["kit"])["kit"]["items"]] == [True, False]


def test_adjust_without_price_change_does_not_ask(client, catalog):
    assert adjust(client, catalog["vaso"], 10, 30, name="Vaso liso").status_code == 201
    kit = get(client, catalog["kit"])
    assert kit["kit"]["items"][0]["name"] == "Vaso liso" and not kit["kit"]["stale"]
    adjust(client, catalog["vaso"], 12, 35, kit_action="ignore")
    # Kit já desatualizado: mudar só o nome não pergunta de novo.
    assert adjust(client, catalog["vaso"], 12, 35, name="Vaso").status_code == 201


def test_activating_child_version_also_asks(client, catalog):
    adjust(client, catalog["vaso"], 12, 35, kit_action="apply")
    url = f"/api/products/{catalog['vaso']}/versions/{versions(client, catalog['vaso'])[1]['id']}/activate"
    assert client.post(url).json()["code"] == "kit_impact"
    assert get(client, catalog["vaso"])["currentVersion"] == 2
    assert client.post(url, json={"kit_action": "apply"}).status_code == 200
    assert get(client, catalog["kit"])["sellPrice"] == 80


# ---------- exclusão ----------


def test_child_in_kit_cannot_be_deleted(client, catalog):
    def delete(product_id):
        return client.request("DELETE", f"/api/products/{product_id}", json={"confirmation": "apagar"})

    response = delete(catalog["vaso"])
    assert response.status_code == 409 and "Kit Mesa" in response.json()["error"]
    assert delete(catalog["kit"]).status_code == 200
    assert delete(catalog["vaso"]).status_code == 200


def test_old_kit_version_with_deleted_child_is_refused(client, catalog):
    client.put(f"/api/kits/{catalog['kit']}", json={"name": "K", "items": items((catalog["base"], 2))})
    client.request("DELETE", f"/api/products/{catalog['vaso']}", json={"confirmation": "apagar"})
    first = versions(client, catalog["kit"])[1]
    response = client.post(f"/api/products/{catalog['kit']}/versions/{first['id']}/activate")
    assert response.status_code == 409
    assert get(client, catalog["kit"])["currentVersion"] == 2


# ---------- produção ----------


def jobs(client):
    return client.get("/api/print-jobs").json()["print_jobs"]


def test_quote_with_kit_opens_one_job_per_child(client, catalog):
    entries = [{"product_id": catalog["kit"], "description": "Kit Mesa", "quantity": 2, "unit_price": 80}]
    quote = client.post("/api/quotes", json={"items": entries}).json()["quote"]
    assert client.patch(f"/api/quotes/{quote['id']}", json={"crm_stage": "producing"}).status_code == 200
    found = {job["productId"]: job for job in jobs(client)}
    assert set(found) == {catalog["vaso"], catalog["base"]}
    vaso, base = found[catalog["vaso"]], found[catalog["base"]]
    assert (vaso["quantity"], vaso["filamentUsed"], vaso["printTime"], vaso["costPrice"]) == (4, 400, 480, 40)
    assert (base["quantity"], base["filamentUsed"]) == (2, 100)
    assert (vaso["sellPrice"], base["sellPrice"]) == (120, 40)
    assert vaso["name"].endswith("Vaso") and vaso["description"].endswith("×4")


def test_kit_is_refused_as_a_single_job(client, catalog):
    body = {"name": "Job", "product_id": catalog["kit"]}
    assert client.post("/api/print-jobs", json=body).status_code == 400
    job = client.post("/api/print-jobs", json={"name": "Job"}).json()["print_job"]["id"]
    assert client.patch(f"/api/print-jobs/{job}", json={"product_id": catalog["kit"]}).status_code == 400
    assert [item["productId"] for item in jobs(client)] == [None]


def test_mercado_livre_order_with_kit(client, catalog):
    order = {
        "id": 1, "buyer": {"nickname": "C"},
        "order_items": [{"item": {"id": "MLB1", "title": "Kit"}, "quantity": 1, "unit_price": 80}],
    }
    with db_module.get_db() as conn:
        owner = conn.execute("SELECT owner_sub FROM products").fetchone()[0]
        # Pedido chega antes do vínculo: um job sem produto; vincular o divide.
        assert ml.create_jobs_for_order(conn, owner, order, {"handling_limit": None}, 1) == 1
        ml.save_link(conn, owner, "MLB1", "", catalog["kit"], 1, "Kit")
        assert ml.link_open_jobs(conn, owner, "MLB1", "") == 1
    split = {job["productId"]: job for job in jobs(client)}
    assert (split[catalog["vaso"]]["quantity"], split[catalog["vaso"]]["sellPrice"]) == (2, 60)
    assert (split[catalog["base"]]["filamentUsed"], split[catalog["base"]]["sellPrice"]) == (50, 20)
    with db_module.get_db() as conn:
        assert ml.link_open_jobs(conn, owner, "MLB1", "") == 0
        assert ml.create_jobs_for_order(conn, owner, {**order, "id": 2}, {"handling_limit": None}, 1) == 2
    assert len(jobs(client)) == 4


# ---------- agregados do kit ----------


@pytest.fixture()
def caixa(client):
    body = {"category": "aggregate", "name": "Caixa", "unit": "un", "cost_per_unit": 3, "current_stock": 20}
    response = client.post("/api/materials", json=body)
    assert response.status_code == 201, response.text
    return response.json()["material"]["id"]


def box(caixa, **extra):
    return {"name": "Caixa", "quantity": 2, "unitCost": 3, "materialId": caixa, "group": "packaging", **extra}


FITA = {"name": "Fita", "quantity": 1, "unitCost": 4, "discountPct": 50}


def with_extras(client, catalog, caixa, **extra):
    entries = items((catalog["vaso"], 2), (catalog["base"], 1))
    return make_kit(client, entries, aggregates=[FITA], finishing=[box(caixa)], **extra)


def stock_of(client, material_id):
    rows = client.get("/api/materials").json()["materials"]
    return next(row for row in rows if row["id"] == material_id)["currentStock"]


def test_aggregates_enter_cost_and_suggestion(client, catalog, caixa):
    kit = get(client, with_extras(client, catalog, caixa).json()["product"]["id"])
    # Produtos 25/80 + caixa 6 + fita 4 com 50% de desconto.
    assert (kit["costPrice"], kit["sellPrice"], kit["kit"]["suggestedPrice"]) == (33, 88, 88)
    assert kit["kit"]["finishing"][0]["group"] == "packaging"
    assert [line["value"] for line in json.loads(kit["costBreakdown"])] == [20, 5, 2, 6]


def test_one_product_with_aggregates_is_a_kit(client, catalog, caixa):
    one = items((catalog["vaso"], 1))
    assert make_kit(client, one).status_code == 400
    assert make_kit(client, one, finishing=[box(caixa)]).status_code == 201


@pytest.mark.parametrize(
    "bad", [{"quantity": 0}, {"quantity": "x"}, {"unitCost": -1}, {"name": " "}, {"materialId": "nada"}]
)
def test_bad_aggregate_is_refused(client, catalog, caixa, bad):
    entries = items((catalog["vaso"], 2))
    assert make_kit(client, entries, finishing=[box(caixa, **bad)]).status_code == 400
    assert make_kit(client, entries, finishing="x").status_code == 400


def test_aggregates_survive_child_update_and_version_change(client, catalog, caixa):
    kit_id = with_extras(client, catalog, caixa).json()["product"]["id"]
    impact = adjust(client, catalog["vaso"], 12, 35).json()["kits"]
    preview = next(kit for kit in impact if kit["kitId"] == kit_id)
    assert (preview["costBefore"], preview["costAfter"], preview["extrasCost"]) == (33, 37, 8)
    adjust(client, catalog["vaso"], 12, 35, kit_action="apply")
    kit = get(client, kit_id)
    assert (kit["costPrice"], kit["sellPrice"]) == (37, 98) and len(kit["kit"]["finishing"]) == 1

    entries = items((catalog["vaso"], 2))
    client.put(f"/api/kits/{kit_id}", json={"name": "K", "items": entries, "aggregates": [], "finishing": []})
    assert get(client, kit_id)["costPrice"] == 24
    first = versions(client, kit_id)[1]
    client.post(f"/api/products/{kit_id}/versions/{first['id']}/activate")
    assert get(client, kit_id)["kit"]["finishing"][0]["name"] == "Caixa"


def test_assembly_job_takes_aggregates_from_stock(client, catalog, caixa):
    kit_id = with_extras(client, catalog, caixa).json()["product"]["id"]
    entries = [{"product_id": kit_id, "description": "Kit", "quantity": 2, "unit_price": 88}]
    quote = client.post("/api/quotes", json={"items": entries}).json()["quote"]
    client.patch(f"/api/quotes/{quote['id']}", json={"crm_stage": "producing"})
    found = {job["productId"]: job for job in jobs(client)}
    assert set(found) == {catalog["vaso"], catalog["base"], kit_id}
    assembly = found[kit_id]
    assert assembly["name"].endswith("Montagem do kit")
    assert (assembly["quantity"], assembly["filamentUsed"], assembly["printTime"], assembly["costPrice"]) == (2, 0, 0, 16)
    assert sum(job["sellPrice"] for job in found.values()) == pytest.approx(176)
    assert sum(job["costPrice"] for job in found.values()) == pytest.approx(66)

    # Editar mantendo o mesmo kit é permitido e escala os agregados.
    body = {"product_id": kit_id, "quantity": 3, "reason": "mais um"}
    assert client.post(f"/api/print-jobs/{assembly['id']}/revise", json=body).status_code == 200
    assert stock_of(client, caixa) == 20
    response = client.patch(f"/api/print-jobs/{assembly['id']}", json={"stage": "done"})
    assert response.status_code == 200, response.text
    assert stock_of(client, caixa) == 14


# ---------- banco antigo ----------


def test_old_database_gains_kits(client, catalog, tmp_path):
    client.request("DELETE", f"/api/products/{catalog['kit']}", json={"confirmation": "apagar"})
    conn = sqlite3.connect(tmp_path / "test.db")
    conn.execute("ALTER TABLE products DROP COLUMN is_kit")
    conn.execute("DROP TABLE product_kit_items")
    conn.commit()
    conn.close()
    db_module._initialized.clear()
    assert not get(client, catalog["vaso"])["isKit"]
    assert make_kit(client, items((catalog["vaso"], 2))).status_code == 201
