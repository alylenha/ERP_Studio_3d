"""Estoque de produtos prontos: entrada, reserva no orçamento, produção só do
restante, baixa ao faturar e devolução ao excluir a fatura."""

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


def make_product(client, name="Vaso", cost=12, price=40):
    return client.post(
        "/api/products", json={"name": name, "cost_price": cost, "sell_price": price}
    ).json()["product"]


def company(client):
    return client.post("/api/companies", json={"name": "Cliente Teste"}).json()["company"]


def entry(client, product_id, quantity, kind="purchase", unit_cost=None, **extra):
    payload = {"product_id": product_id, "kind": kind, "quantity": quantity, **extra}
    if unit_cost is not None:
        payload["unit_cost"] = unit_cost
    return client.post("/api/finished-stock/moves", json=payload)


def stock_row(client, product_id):
    rows = client.get("/api/finished-stock").json()["finished_stock"]
    return next((row for row in rows if row["productId"] == product_id), None)


def quote(client, partner_id, items):
    response = client.post(
        "/api/quotes", json={"partner_id": partner_id, "status": "sent", "items": items}
    )
    return response


def jobs_of(client, quote_id):
    number = next(q for q in client.get("/api/quotes").json()["quotes"] if q["id"] == quote_id)["number"]
    return [
        j for j in client.get("/api/print-jobs").json()["print_jobs"] if j["name"].startswith(number)
    ]


def test_entry_average_cost_and_listing(client):
    vaso = make_product(client)
    assert entry(client, vaso["id"], 4, unit_cost=10).status_code == 201
    assert entry(client, vaso["id"], 2, kind="production").status_code == 201  # custo do produto (12)
    row = stock_row(client, vaso["id"])
    assert row["onHand"] == 6
    assert row["available"] == 6
    assert row["averageCost"] == pytest.approx((4 * 10 + 2 * 12) / 6)
    moves = client.get(f"/api/finished-stock/moves?product_id={vaso['id']}").json()[
        "finished_stock_moves"
    ]
    assert {m["kind"] for m in moves} == {"purchase", "production"}


def test_invalid_entries(client):
    vaso = make_product(client)
    assert entry(client, vaso["id"], 0).status_code == 400
    assert entry(client, vaso["id"], -1).status_code == 400  # compra negativa
    assert entry(client, "nao-existe", 1).status_code == 400
    assert entry(client, vaso["id"], -1, kind="adjust").status_code == 400  # ficaria negativo


def test_quote_fully_from_stock_skips_production_and_bills(client):
    vaso = make_product(client)
    entry(client, vaso["id"], 5, unit_cost=10)
    partner = company(client)
    created = quote(
        client,
        partner["id"],
        [{"product_id": vaso["id"], "description": "Vaso", "quantity": 3, "unit_price": 40, "from_stock": 3}],
    )
    assert created.status_code == 201
    quote_id = created.json()["quote"]["id"]
    row = stock_row(client, vaso["id"])
    assert row["reserved"] == 3 and row["available"] == 2 and row["onHand"] == 5

    items = client.get(f"/api/quote-items?quote_id={quote_id}").json()["quote_items"]
    assert items[0]["fromStock"] == 3

    # Ir para Produzindo não abre job: tudo sai do estoque.
    moved = client.patch(f"/api/quotes/{quote_id}", json={"crm_stage": "producing"})
    assert moved.status_code == 200
    assert jobs_of(client, quote_id) == []

    billed = client.post(f"/api/quotes/{quote_id}/convert")
    assert billed.status_code == 201
    invoice_id = billed.json()["invoice_id"]
    row = stock_row(client, vaso["id"])
    assert row["onHand"] == 2 and row["reserved"] == 0 and row["available"] == 2
    sale = [
        m
        for m in client.get("/api/finished-stock/moves").json()["finished_stock_moves"]
        if m["kind"] == "sale"
    ]
    assert len(sale) == 1
    assert sale[0]["quantity"] == -3
    assert sale[0]["invoiceId"] == invoice_id
    assert sale[0]["quoteId"] == quote_id
    assert sale[0]["unitCost"] == pytest.approx(10)

    # Excluir a fatura devolve as peças.
    deleted = client.request(
        "DELETE", f"/api/invoices/{invoice_id}", json={"confirmation": "apagar"}
    )
    assert deleted.status_code == 200
    assert stock_row(client, vaso["id"])["onHand"] == 5
    kinds = [m["kind"] for m in client.get("/api/finished-stock/moves").json()["finished_stock_moves"]]
    assert "return" in kinds


def test_partial_stock_sends_only_rest_to_production(client):
    vaso = make_product(client)
    entry(client, vaso["id"], 2, unit_cost=10)
    partner = company(client)
    quote_id = quote(
        client,
        partner["id"],
        [{"product_id": vaso["id"], "description": "Vaso", "quantity": 5, "unit_price": 40, "from_stock": 2}],
    ).json()["quote"]["id"]
    client.patch(f"/api/quotes/{quote_id}", json={"crm_stage": "producing"})
    jobs = jobs_of(client, quote_id)
    assert len(jobs) == 1
    assert "×3" in jobs[0]["description"]
    assert jobs[0]["sellPrice"] == pytest.approx(120)  # 3 de 5 peças × 40
    assert jobs[0]["costPrice"] == pytest.approx(36)  # 3 × 12


def test_reservation_limits(client):
    vaso = make_product(client)
    entry(client, vaso["id"], 3, unit_cost=10)
    partner = company(client)
    item = {"product_id": vaso["id"], "description": "Vaso", "quantity": 3, "unit_price": 40}
    first = quote(client, partner["id"], [{**item, "from_stock": 2}])
    assert first.status_code == 201
    # Só sobra 1 livre.
    second = quote(client, partner["id"], [{**item, "from_stock": 2}])
    assert second.status_code == 400
    assert "insuficiente" in second.json()["error"]
    # Mais que a quantidade do item.
    assert quote(client, partner["id"], [{**item, "quantity": 1, "from_stock": 2}]).status_code == 400
    # Item livre não sai do estoque (a reserva é ignorada).
    free = quote(
        client, partner["id"], [{"description": "Livre", "quantity": 1, "unit_price": 5, "from_stock": 1}]
    )
    assert free.status_code == 201
    # Editar o orçamento sem aumentar a reserva continua valendo.
    first_id = first.json()["quote"]["id"]
    again = client.patch(
        f"/api/quotes/{first_id}", json={"items": [{**item, "from_stock": 2, "unit_price": 45}]}
    )
    assert again.status_code == 200
    # Acerto negativo não pode comer a reserva.
    assert entry(client, vaso["id"], -2, kind="adjust").status_code == 400
    assert entry(client, vaso["id"], -1, kind="adjust").status_code == 201
    # Perder o orçamento libera a reserva.
    client.patch(f"/api/quotes/{first_id}", json={"crm_stage": "lost"})
    assert stock_row(client, vaso["id"])["reserved"] == 0


def test_billing_fails_if_stock_vanished(client):
    vaso = make_product(client)
    move = entry(client, vaso["id"], 2, unit_cost=10).json()["move"]
    partner = company(client)
    quote_id = quote(
        client,
        partner["id"],
        [{"product_id": vaso["id"], "description": "Vaso", "quantity": 2, "unit_price": 40, "from_stock": 2}],
    ).json()["quote"]["id"]
    # Apagar a entrada que sustenta a reserva é recusado.
    refused = client.request(
        "DELETE", f"/api/finished-stock/moves/{move['id']}", json={"confirmation": "apagar"}
    )
    assert refused.status_code == 409
    billed = client.post(f"/api/quotes/{quote_id}/convert")
    assert billed.status_code == 201
    # A baixa de venda não se apaga direto.
    sale = next(
        m for m in client.get("/api/finished-stock/moves").json()["finished_stock_moves"] if m["kind"] == "sale"
    )
    assert (
        client.request(
            "DELETE", f"/api/finished-stock/moves/{sale['id']}", json={"confirmation": "apagar"}
        ).status_code
        == 409
    )


def test_production_entry_links_job_once(client):
    vaso = make_product(client)
    job = client.post("/api/print-jobs", json={"name": "Lote vasos", "product_id": vaso["id"]}).json()[
        "print_job"
    ]
    assert entry(client, vaso["id"], 4, kind="production", print_job_id=job["id"]).status_code == 201
    assert entry(client, vaso["id"], 1, kind="production", print_job_id=job["id"]).status_code == 409
    assert entry(client, vaso["id"], 1, kind="purchase", print_job_id=job["id"]).status_code == 400
    moves = client.get("/api/finished-stock/moves").json()["finished_stock_moves"]
    assert moves[0]["printJobName"] == "Lote vasos"


def test_product_with_stock_cannot_be_deleted(client):
    vaso = make_product(client)
    entry(client, vaso["id"], 1, unit_cost=10)
    response = client.request("DELETE", f"/api/products/{vaso['id']}", json={"confirmation": "apagar"})
    assert response.status_code == 409


def test_deposit_consumes_stock(client):
    vaso = make_product(client)
    entry(client, vaso["id"], 2, unit_cost=10)
    partner = company(client)
    account = client.post("/api/cash-accounts", json={"name": "Caixa"}).json()
    account_id = (account.get("cash_account") or account.get("account") or account)["id"]
    quote_id = quote(
        client,
        partner["id"],
        [{"product_id": vaso["id"], "description": "Vaso", "quantity": 2, "unit_price": 40, "from_stock": 2}],
    ).json()["quote"]["id"]
    paid = client.post(
        f"/api/quotes/{quote_id}/deposit", json={"amount": 20, "cash_account_id": account_id}
    )
    assert paid.status_code == 201, paid.json()
    assert stock_row(client, vaso["id"])["onHand"] == 0
