"""Parcelamento da fatura: entrada + restante em 30 dias, baixa por parcela."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from app import db as db_module

DAY = 86_400_000
ISSUE = 1_765_000_000_000


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("APP_DB", str(tmp_path / "test.db"))
    db_module._initialized.clear()
    from app.main import app

    with TestClient(app) as test_client:
        yield test_client
    db_module._initialized.clear()


@pytest.fixture()
def company(client):
    return client.post("/api/companies", json={"name": "Cliente"}).json()["company"]


@pytest.fixture()
def account(client):
    return client.post("/api/cash-accounts", json={"name": "Caixa", "opening_balance": 0}).json()[
        "cash_account"
    ]


def new_invoice(client, company, total=1000, plan=None, status="unpaid"):
    body = {"number": "F-1", "partner_id": company["id"], "total": total, "subtotal": total,
            "status": status, "issue_date": ISSUE}
    if plan is not None:
        body["installments"] = plan
    return client.post("/api/invoices", json=body)


def parts(client, invoice_id):
    rows = client.get("/api/invoice-installments").json()["invoice_installments"]
    return [row for row in rows if row["invoiceId"] == invoice_id]


def balance(client, account):
    accounts = client.get("/api/cash-accounts").json()["cash_accounts"]
    return next(a for a in accounts if a["id"] == account["id"])["balance"]


def test_down_payment_plus_30_days(client, company):
    res = new_invoice(client, company, 1000, {"count": 2, "down_payment": 400, "interval_days": 30,
                                              "first_due_date": ISSUE})
    assert res.status_code == 201
    invoice = res.json()["invoice"]
    assert invoice["dueDate"] == ISSUE
    rows = parts(client, invoice["id"])
    assert [(r["seq"], r["amount"], r["dueDate"], r["isDownPayment"]) for r in rows] == [
        (1, 400, ISSUE, True),
        (2, 600, ISSUE + 30 * DAY, False),
    ]


def test_equal_split_cents_go_to_last(client, company):
    invoice = new_invoice(client, company, 100, {"count": 3, "interval_days": 15}).json()["invoice"]
    rows = parts(client, invoice["id"])
    assert [r["amount"] for r in rows] == [33.33, 33.33, 33.34]
    assert [r["dueDate"] - ISSUE for r in rows] == [0, 15 * DAY, 30 * DAY]
    assert not any(r["isDownPayment"] for r in rows)


@pytest.mark.parametrize(
    "plan",
    [
        {"count": 0},
        {"count": 25},
        {"count": 2, "down_payment": 1000},
        {"count": 2, "down_payment": -1},
        {"count": 2, "interval_days": 0},
    ],
)
def test_invalid_plans(client, company, plan):
    assert new_invoice(client, company, 1000, plan).status_code == 400


def test_invoice_cannot_be_born_paid(client, company):
    """Pago só pela baixa no caixa."""
    assert new_invoice(client, company, 1000, status="paid").status_code == 409
    assert new_invoice(client, company, 1000, {"count": 2}, status="paid").status_code == 409


def test_settle_each_installment_then_reverse(client, company, account):
    invoice = new_invoice(client, company, 1000, {"count": 2, "down_payment": 400,
                                                  "first_due_date": ISSUE}).json()["invoice"]
    iid = invoice["id"]
    first = client.post(f"/api/invoices/{iid}/settle", json={"cash_account_id": account["id"]})
    assert first.status_code == 201
    assert balance(client, account) == 400
    current = next(i for i in client.get("/api/invoices").json()["invoices"] if i["id"] == iid)
    assert current["status"] == "partial"
    assert current["dueDate"] == ISSUE + 30 * DAY
    rows = parts(client, iid)
    assert [r["status"] for r in rows] == ["paid", "open"]
    movements = client.get("/api/cash-movements").json()["cash_movements"]
    assert any("entrada 1/2" in m["description"] for m in movements)

    # Parcelamento travado depois do primeiro recebimento.
    assert client.put(f"/api/invoices/{iid}/installments", json={"count": 1}).status_code == 409

    second = client.post(f"/api/invoices/{iid}/settle", json={"cash_account_id": account["id"]})
    assert second.status_code == 201
    assert balance(client, account) == 1000
    current = next(i for i in client.get("/api/invoices").json()["invoices"] if i["id"] == iid)
    assert current["status"] == "paid"
    assert client.post(f"/api/invoices/{iid}/settle", json={"cash_account_id": account["id"]}).status_code == 409

    # Estorno desfaz a última baixa (parcela 2) e volta para parcial.
    assert client.post(f"/api/invoices/{iid}/reverse").status_code == 200
    current = next(i for i in client.get("/api/invoices").json()["invoices"] if i["id"] == iid)
    assert current["status"] == "partial"
    assert [r["status"] for r in parts(client, iid)] == ["paid", "open"]
    assert balance(client, account) == 400
    assert client.post(f"/api/invoices/{iid}/reverse").status_code == 200
    current = next(i for i in client.get("/api/invoices").json()["invoices"] if i["id"] == iid)
    assert current["status"] == "unpaid"
    assert current["dueDate"] == ISSUE
    assert balance(client, account) == 0


def test_settle_specific_installment(client, company, account):
    invoice = new_invoice(client, company, 300, {"count": 3}).json()["invoice"]
    rows = parts(client, invoice["id"])
    res = client.post(f"/api/invoices/{invoice['id']}/settle",
                      json={"cash_account_id": account["id"], "installment_id": rows[2]["id"]})
    assert res.status_code == 201
    assert [r["status"] for r in parts(client, invoice["id"])] == ["open", "open", "paid"]
    again = client.post(f"/api/invoices/{invoice['id']}/settle",
                        json={"cash_account_id": account["id"], "installment_id": rows[2]["id"]})
    assert again.status_code == 409


def test_draft_invoice_can_receive_down_payment(client, company, account):
    """Faturar não fecha o pedido: rascunho também recebe a entrada."""
    invoice = new_invoice(client, company, 500, {"count": 2, "down_payment": 250},
                          status="draft").json()["invoice"]
    res = client.post(f"/api/invoices/{invoice['id']}/settle", json={"cash_account_id": account["id"]})
    assert res.status_code == 201
    assert balance(client, account) == 250


def test_adjust_plan_later_and_back_to_single(client, company, account):
    invoice = new_invoice(client, company, 800).json()["invoice"]
    assert parts(client, invoice["id"]) == []
    res = client.put(f"/api/invoices/{invoice['id']}/installments",
                     json={"count": 2, "down_payment": 200, "interval_days": 30, "first_due_date": ISSUE})
    assert res.status_code == 200
    assert [r["amount"] for r in res.json()["invoice_installments"]] == [200, 600]
    # Mudar o valor de fatura parcelada é bloqueado.
    patch = client.patch(f"/api/invoices/{invoice['id']}",
                         json={"number": "F-1", "partner_id": company["id"], "total": 900,
                               "status": "unpaid", "issue_date": ISSUE})
    assert patch.status_code == 409
    back = client.put(f"/api/invoices/{invoice['id']}/installments", json={"count": 1})
    assert back.status_code == 200
    assert parts(client, invoice["id"]) == []
    # À vista: baixa do total, como antes.
    client.post(f"/api/invoices/{invoice['id']}/settle", json={"cash_account_id": account["id"]})
    assert balance(client, account) == 800


def test_delete_invoice_removes_installments(client, company):
    invoice = new_invoice(client, company, 100, {"count": 2}).json()["invoice"]
    res = client.request("DELETE", f"/api/invoices/{invoice['id']}", json={"confirmation": "apagar"})
    assert res.status_code == 200
    assert parts(client, invoice["id"]) == []


def test_reverse_specific_settlement(client, company, account):
    invoice = new_invoice(client, company, 300, {"count": 3}).json()["invoice"]
    iid = invoice["id"]
    first = client.post(f"/api/invoices/{iid}/settle", json={"cash_account_id": account["id"]}).json()
    client.post(f"/api/invoices/{iid}/settle", json={"cash_account_id": account["id"]})
    res = client.post(f"/api/invoices/{iid}/reverse", json={"settlement_id": first["settlement_id"]})
    assert res.status_code == 200
    assert [r["status"] for r in parts(client, iid)] == ["open", "paid", "open"]
    current = next(i for i in client.get("/api/invoices").json()["invoices"] if i["id"] == iid)
    assert current["status"] == "partial"
    assert current["dueDate"] == parts(client, iid)[0]["dueDate"]
    assert balance(client, account) == 100
    assert client.post(f"/api/invoices/{iid}/reverse", json={"settlement_id": "nope"}).status_code == 409


# ------------------------------------------------ recebimento parcial


def invoice_by_id(client, iid):
    return next(i for i in client.get("/api/invoices").json()["invoices"] if i["id"] == iid)


def test_partial_payment_of_installment(client, company, account):
    invoice = new_invoice(client, company, 1000, {"count": 2, "down_payment": 400,
                                                  "first_due_date": ISSUE}).json()["invoice"]
    iid = invoice["id"]
    res = client.post(f"/api/invoices/{iid}/settle", json={"cash_account_id": account["id"], "amount": 150})
    assert res.status_code == 201
    rows = parts(client, iid)
    assert [r["status"] for r in rows] == ["partial", "open"]
    assert invoice_by_id(client, iid)["status"] == "partial"
    assert invoice_by_id(client, iid)["dueDate"] == ISSUE  # a entrada ainda não fechou
    # Mais do que falta na parcela é recusado.
    over = client.post(f"/api/invoices/{iid}/settle", json={"cash_account_id": account["id"], "amount": 300})
    assert over.status_code == 400
    # Sem valor = o que falta da parcela (250).
    client.post(f"/api/invoices/{iid}/settle", json={"cash_account_id": account["id"]})
    assert [r["status"] for r in parts(client, iid)] == ["paid", "open"]
    assert invoice_by_id(client, iid)["dueDate"] == ISSUE + 30 * DAY
    assert balance(client, account) == 400
    movements = client.get("/api/cash-movements").json()["cash_movements"]
    assert any(m["description"].endswith("- parcial") for m in movements)
    # Estornar a primeira (parcial) reabre a entrada como parcial.
    settlements = client.get("/api/invoice-settlements").json()["invoice_settlements"]
    first = next(s for s in settlements if s["amount"] == 150)
    client.post(f"/api/invoices/{iid}/reverse", json={"settlement_id": first["id"]})
    assert [r["status"] for r in parts(client, iid)] == ["partial", "open"]
    assert balance(client, account) == 250


def test_partial_payment_single_invoice(client, company, account):
    invoice = new_invoice(client, company, 500).json()["invoice"]
    iid = invoice["id"]
    assert client.post(f"/api/invoices/{iid}/settle", json={"cash_account_id": account["id"], "amount": 200}).status_code == 201
    assert invoice_by_id(client, iid)["status"] == "partial"
    assert client.post(f"/api/invoices/{iid}/settle", json={"cash_account_id": account["id"], "amount": 0}).status_code == 400
    assert client.post(f"/api/invoices/{iid}/settle", json={"cash_account_id": account["id"]}).status_code == 201
    assert invoice_by_id(client, iid)["status"] == "paid"
    assert balance(client, account) == 500


# ------------------------------------------------ cancelar e reabrir


def test_cancel_keeps_received_money(client, company, account):
    invoice = new_invoice(client, company, 1000, {"count": 2, "down_payment": 400}).json()["invoice"]
    iid = invoice["id"]
    client.post(f"/api/invoices/{iid}/settle", json={"cash_account_id": account["id"]})
    res = client.post(f"/api/invoices/{iid}/cancel")
    assert res.status_code == 200
    assert res.json()["received"] == 400
    assert invoice_by_id(client, iid)["status"] == "cancelled"
    assert balance(client, account) == 400
    assert client.post(f"/api/invoices/{iid}/settle", json={"cash_account_id": account["id"]}).status_code == 409
    assert client.post(f"/api/invoices/{iid}/reverse").status_code == 409
    assert client.post(f"/api/invoices/{iid}/cancel").status_code == 409
    assert client.put(f"/api/invoices/{iid}/installments", json={"count": 1}).status_code == 409
    # Excluir continua bloqueado: há recebimento.
    assert client.request("DELETE", f"/api/invoices/{iid}", json={"confirmation": "apagar"}).status_code == 409
    assert client.post(f"/api/invoices/{iid}/reopen").status_code == 200
    assert invoice_by_id(client, iid)["status"] == "partial"
    assert client.post(f"/api/invoices/{iid}/reopen").status_code == 409


def test_cannot_cancel_paid_invoice(client, company, account):
    invoice = new_invoice(client, company, 100).json()["invoice"]
    client.post(f"/api/invoices/{invoice['id']}/settle", json={"cash_account_id": account["id"]})
    assert client.post(f"/api/invoices/{invoice['id']}/cancel").status_code == 409


def test_cancel_without_receipts_can_reopen_as_draft_status(client, company):
    invoice = new_invoice(client, company, 100, status="draft").json()["invoice"]
    assert client.post(f"/api/invoices/{invoice['id']}/cancel").status_code == 200
    assert client.post(f"/api/invoices/{invoice['id']}/reopen").status_code == 200
    assert invoice_by_id(client, invoice["id"])["status"] == "unpaid"


# ------------------------------------------------ sinal no orçamento


def make_quote(client, company, total=1000):
    res = client.post("/api/quotes", json={
        "partner_id": company["id"],
        "items": [{"description": "Peça", "quantity": 1, "unit_price": total}],
    })
    assert res.status_code == 201, res.text
    return res.json()["quote"]


def test_quote_deposit_creates_invoice_and_receives(client, company, account):
    quote = make_quote(client, company)
    stage_before = quote["crmStage"]
    res = client.post(f"/api/quotes/{quote['id']}/deposit", json={
        "amount": 500, "cash_account_id": account["id"], "date": ISSUE, "rest_count": 1, "interval_days": 30,
    })
    assert res.status_code == 201, res.text
    iid = res.json()["invoice_id"]
    assert balance(client, account) == 500
    rows = parts(client, iid)
    assert [(r["amount"], r["status"], r["isDownPayment"]) for r in rows] == [(500, "paid", True), (500, "open", False)]
    assert rows[1]["dueDate"] == ISSUE + 30 * DAY
    inv = invoice_by_id(client, iid)
    assert inv["status"] == "partial"
    q = next(x for x in client.get("/api/quotes").json()["quotes"] if x["id"] == quote["id"])
    assert q["convertedInvoiceId"] == iid
    assert q["crmStage"] == stage_before  # sinal não finaliza o pedido
    # Segundo sinal ou faturar de novo: bloqueado.
    again = client.post(f"/api/quotes/{quote['id']}/deposit", json={"amount": 100, "cash_account_id": account["id"]})
    assert again.status_code == 409


@pytest.mark.parametrize("body", [
    {"amount": 0},
    {"amount": 1000},
    {"amount": 100, "rest_count": 0},
])
def test_quote_deposit_invalid(client, company, account, body):
    quote = make_quote(client, company)
    res = client.post(f"/api/quotes/{quote['id']}/deposit", json={"cash_account_id": account["id"], **body})
    assert res.status_code == 400
    q = next(x for x in client.get("/api/quotes").json()["quotes"] if x["id"] == quote["id"])
    assert q["convertedInvoiceId"] is None
    assert client.get("/api/invoices").json()["invoices"] == []
    assert balance(client, account) == 0
