"""Extrato bancário: importação, conciliação, repetidos e desfazer."""

from __future__ import annotations

import sqlite3

import pytest
from fastapi.testclient import TestClient

from app import db as db_module

DAY = 24 * 60 * 60 * 1000
BASE = 1_787_400_000_000  # agosto/2026


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("APP_DB", str(tmp_path / "test.db"))
    db_module._initialized.clear()
    from app.main import app

    with TestClient(app) as test_client:
        yield test_client
    db_module._initialized.clear()


@pytest.fixture()
def ids(client):
    company = client.post("/api/companies", json={"name": "Cliente Pix"}).json()["company"]
    supplier = client.post("/api/suppliers", json={"name": "Loja"}).json()["supplier"]
    account = client.post("/api/cash-accounts", json={"name": "MercadoPago"}).json()[
        "cash_account"
    ]
    return {"company": company["id"], "supplier": supplier["id"], "account": account["id"]}


def lines():
    return [
        {
            "key": "mercadopago:111:2026-08-22:97151",
            "date": BASE,
            "amount": 971.51,
            "description": "Pix recebido Cliente",
            "category": "Vendas",
        },
        {
            "key": "mercadopago:222:2026-08-24:-3521",
            "date": BASE + 2 * DAY,
            "amount": -35.21,
            "description": "Pagamento Mercado Livre",
        },
    ]


def load(client, ids, payload_lines=None):
    return client.post(
        "/api/bank-imports",
        json={
            "cash_account_id": ids["account"],
            "profile": "mercadopago",
            "file_name": "extrato.xlsx",
            "file_hash": "abc",
            "lines": payload_lines if payload_lines is not None else lines(),
        },
    )


def bank(client, ids):
    return client.get(f"/api/bank-lines?account_id={ids['account']}").json()


def line_of(client, ids, amount):
    return next(line for line in bank(client, ids)["bank_lines"] if line["amount"] == amount)


def cash(client):
    return client.get("/api/cash-movements").json()["cash_movements"]


def entry(client, ids, kind="out", amount=35.21, **extra):
    party = ("supplier", ids["supplier"]) if kind == "out" else ("customer", ids["company"])
    response = client.post(
        "/api/finance-entries",
        json={
            "type": kind,
            "amount": amount,
            "description": "Filamento" if kind == "out" else "Venda",
            "party_type": party[0],
            "party_id": party[1],
            "date": BASE + 2 * DAY + 3_600_000,
            **extra,
        },
    )
    assert response.status_code == 201, response.text
    return response.json()


def paid(client, ids, kind="out", amount=35.21, **extra):
    return entry(client, ids, kind, amount, cash_account_id=ids["account"], **extra)["movement_id"]


def link(client, line_id, *movement_ids):
    return client.post(
        "/api/bank-lines/reconcile",
        json={"links": [{"line_id": line_id, "movement_ids": list(movement_ids)}]},
    )


def test_statement_does_not_touch_the_cash(client, ids):
    response = load(client, ids)
    assert response.status_code == 201, response.text
    body = response.json()
    assert body["imported"] == 2 and body["skipped"] == 0
    assert body["bank_import"]["totalIn"] == 971.51
    assert body["bank_import"]["totalOut"] == 35.21
    assert cash(client) == []
    assert client.get("/api/cash-accounts").json()["cash_accounts"][0]["balance"] == 0
    assert all(not line["movementIds"] for line in bank(client, ids)["bank_lines"])


def test_c6_statement_keeps_its_profile(client, ids):
    response = client.post(
        "/api/bank-imports",
        json={"cash_account_id": ids["account"], "profile": "c6", "lines": lines()},
    )
    assert response.status_code == 201, response.text
    assert response.json()["bank_import"]["profile"] == "c6"


def test_same_or_overlapping_statement_is_not_duplicated(client, ids):
    assert load(client, ids, lines()[:1]).status_code == 201
    second = load(client, ids).json()
    assert (second["imported"], second["skipped"]) == (1, 1)
    third = load(client, ids)
    assert third.status_code == 200
    assert third.json() == {"bank_import": None, "imported": 0, "skipped": 2}
    assert len(bank(client, ids)["bank_lines"]) == 2


def test_import_is_atomic(client, ids):
    bad = lines()
    bad[1]["description"] = " "
    response = load(client, ids, bad)
    assert response.status_code == 400
    assert response.json()["line"] == 2
    assert bank(client, ids)["bank_lines"] == []


def test_only_settled_entries_are_suggested_and_linked(client, ids):
    load(client, ids)
    payable = entry(client, ids)
    line = line_of(client, ids, -35.21)
    assert line["suggestedMovementId"] is None
    # A conta em aberto não é lançamento do caixa.
    assert link(client, line["id"], payable["id"]).status_code == 409

    client.post(
        f"/api/payables/{payable['id']}/pay",
        json={"cash_account_id": ids["account"], "date": BASE + 3 * DAY},
    )
    movement = cash(client)[0]["id"]
    assert line_of(client, ids, -35.21)["suggestedMovementId"] == movement
    assert link(client, line["id"], movement).status_code == 200
    assert line_of(client, ids, -35.21)["movementIds"] == [movement]
    assert client.get("/api/payables").json()["payables"][0]["reconciled"] is True


def test_reconciled_entry_is_locked_until_released(client, ids):
    load(client, ids)
    payable = entry(client, ids, cash_account_id=ids["account"])
    invoice = entry(client, ids, "in", 971.51, cash_account_id=ids["account"])
    out_line, in_line = line_of(client, ids, -35.21), line_of(client, ids, 971.51)
    assert link(client, out_line["id"], payable["movement_id"]).status_code == 200
    assert link(client, in_line["id"], invoice["movement_id"]).status_code == 200

    reverse_out = f"/api/payables/{payable['id']}/reverse"
    reverse_in = f"/api/invoices/{invoice['id']}/reverse"
    assert client.post(reverse_out, json={}).status_code == 409
    assert client.post(reverse_in, json={}).status_code == 409
    for line in (out_line, in_line):
        assert client.post(f"/api/bank-lines/{line['id']}/unreconcile").status_code == 200
    assert client.post(f"/api/bank-lines/{out_line['id']}/unreconcile").status_code == 409
    assert client.post(reverse_out, json={}).status_code == 200
    assert client.post(reverse_in, json={}).status_code == 200


def test_one_line_can_cover_two_settlements(client, ids):
    load(client, ids)
    first = paid(client, ids, "in", 900)
    second = paid(client, ids, "in", 71.51)
    line = line_of(client, ids, 971.51)
    assert link(client, line["id"], first).status_code == 409
    assert link(client, line["id"], first, second).status_code == 200
    assert sorted(line_of(client, ids, 971.51)["movementIds"]) == sorted([first, second])


def test_link_refuses_wrong_direction_account_and_reuse(client, ids):
    load(client, ids)
    other = client.post("/api/cash-accounts", json={"name": "Outro"}).json()["cash_account"]["id"]
    line = line_of(client, ids, -35.21)
    assert link(client, line["id"], paid(client, ids, "in")).status_code == 409
    elsewhere = entry(client, ids, cash_account_id=other)["movement_id"]
    assert link(client, line["id"], elsewhere).status_code == 409
    good = paid(client, ids)
    assert link(client, line["id"], good).status_code == 200
    assert link(client, line["id"], paid(client, ids)).status_code == 409
    load(client, ids, [{**lines()[1], "key": "outra"}])
    pending = next(item for item in bank(client, ids)["bank_lines"] if not item["movementIds"] and item["amount"] < 0)
    assert link(client, pending["id"], good).status_code == 409


def test_repeated_values_pair_in_date_order():
    """Rendimento diário de mesmo valor: o mais próximo não pode tomar o par do outro."""
    from app.routers.bank_imports import closest_pairs

    hour = 3_600_000
    lines = [{"id": f"l{i}", "amount": 0.39, "date": (24 * i + 15) * hour} for i in range(2)]
    movements = [
        {"id": f"m{i}", "amount": 0.39, "type": "in", "date": 24 * i * hour} for i in range(2)
    ]
    assert closest_pairs(lines, movements, 36 * hour) == {"l0": "m0", "l1": "m1"}
    # Sobrando lançamento antigo, fica o de data mais próxima.
    assert closest_pairs(lines[1:], movements, 120 * hour) == {"l1": "m1"}


def test_reconcile_is_all_or_nothing(client, ids):
    load(client, ids)
    movement = paid(client, ids)
    response = client.post(
        "/api/bank-lines/reconcile",
        json={
            "links": [
                {"line_id": line_of(client, ids, -35.21)["id"], "movement_ids": [movement]},
                {"line_id": line_of(client, ids, 971.51)["id"], "movement_ids": ["nao-existe"]},
            ]
        },
    )
    assert response.status_code == 409
    assert line_of(client, ids, -35.21)["movementIds"] == []


def test_line_without_invoice_creates_settles_and_links(client, ids):
    load(client, ids)
    payload = [
        {"line_id": line_of(client, ids, 971.51)["id"], "party_type": "supplier", "party_id": ids["supplier"]},
        {"line_id": line_of(client, ids, -35.21)["id"], "party_type": "customer", "party_id": ids["company"]},
    ]
    broken = [payload[0], {**payload[1], "party_id": "nao-existe"}]
    assert client.post("/api/bank-lines/settle", json={"lines": broken}).status_code == 400
    assert cash(client) == [] and client.get("/api/invoices").json()["invoices"] == []

    assert client.post("/api/bank-lines/settle", json={"lines": payload}).status_code == 201
    assert all(len(line["movementIds"]) == 1 for line in bank(client, ids)["bank_lines"])
    invoice = client.get("/api/invoices").json()["invoices"][0]
    assert (invoice["status"], invoice["category"], invoice["supplierId"]) == (
        "paid",
        "Vendas",
        ids["supplier"],
    )
    payable = client.get("/api/payables").json()["payables"][0]
    assert (payable["status"], payable["supplierName"]) == ("paid", "Cliente Pix")
    account = client.get("/api/cash-accounts").json()["cash_accounts"][0]
    assert account["balance"] == pytest.approx(936.30)


def test_undo_import_keeps_the_settlements(client, ids):
    batch = load(client, ids).json()["bank_import"]
    movement = paid(client, ids)
    link(client, line_of(client, ids, -35.21)["id"], movement)
    response = client.delete(f"/api/bank-imports/{batch['id']}")
    assert response.status_code == 200
    assert response.json() == {"ok": True, "lines": 2, "removed": 0}
    assert [(m["id"], m["bankLineId"]) for m in cash(client)] == [(movement, None)]
    assert load(client, ids).status_code == 201


def legacy(client, ids, tmp_path, monkeypatch):
    """Banco de antes da conciliação: a importação criava o lançamento no caixa."""
    conn = sqlite3.connect(tmp_path / "test.db")
    owner = conn.execute("SELECT owner_sub FROM cash_accounts LIMIT 1").fetchone()[0]
    conn.execute("DROP INDEX cash_movements_bank_line")
    conn.execute("ALTER TABLE cash_movements DROP COLUMN bank_line_id")
    conn.execute(
        "INSERT INTO bank_imports (id, owner_sub, cash_account_id, profile, created_at)"
        " VALUES ('b1', ?, ?, 'mercadopago', 0)",
        (owner, ids["account"]),
    )
    for movement_id, amount, date, key in (
        ("manual", 35.21, BASE, None),
        ("importado", 35.21, BASE + DAY // 2, "k1"),
        ("so-extrato", 12, BASE, "k2"),
    ):
        conn.execute(
            "INSERT INTO cash_movements (id, owner_sub, cash_account_id, type, amount, description,"
            " party_type, party_id, date, created_at, updated_at, import_key, import_batch_id)"
            " VALUES (?, ?, ?, 'out', ?, ?, 'supplier', ?, ?, 0, 0, ?, ?)",
            (movement_id, owner, ids["account"], amount, movement_id, ids["supplier"], date, key,
             "b1" if key else None),
        )
    conn.commit()
    conn.close()
    db_module._initialized.clear()


def test_old_imports_are_reconciled_and_duplicates_merge(client, ids, tmp_path, monkeypatch):
    legacy(client, ids, tmp_path, monkeypatch)
    state = bank(client, ids)
    assert {line["amount"]: line["movementIds"] for line in state["bank_lines"]} == {
        -35.21: ["importado"],
        -12: ["so-extrato"],
    }
    assert [(d["removeId"], d["keepId"]) for d in state["duplicates"]] == [("importado", "manual")]
    payload = {"cash_account_id": ids["account"], "line_ids": [state["duplicates"][0]["lineId"]]}
    url = "/api/bank-lines/merge-duplicates"
    assert client.post(url, json=payload).status_code == 400
    assert client.post(url, json={**payload, "confirmation": "apagar"}).json()["merged"] == 1
    assert sorted(m["id"] for m in cash(client)) == ["manual", "so-extrato"]
    assert line_of(client, ids, -35.21)["movementIds"] == ["manual"]
    assert bank(client, ids)["duplicates"] == []


def test_undo_old_import_removes_what_it_created(client, ids, tmp_path, monkeypatch):
    legacy(client, ids, tmp_path, monkeypatch)
    assert client.delete("/api/bank-imports/b1").json() == {"ok": True, "lines": 2, "removed": 2}
    assert [m["id"] for m in cash(client)] == ["manual"]


def test_migration_adds_columns_to_old_database(tmp_path, monkeypatch):
    path = tmp_path / "old.db"
    conn = sqlite3.connect(path)
    conn.execute(
        "CREATE TABLE cash_movements (id TEXT PRIMARY KEY, owner_sub TEXT NOT NULL,"
        " cash_account_id TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'in', amount REAL NOT NULL DEFAULT 0,"
        " description TEXT NOT NULL, category TEXT, party_type TEXT NOT NULL DEFAULT 'customer',"
        " party_id TEXT NOT NULL, date INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)"
    )
    conn.execute(
        "INSERT INTO cash_movements VALUES ('m1','u','a','in',5,'antigo',NULL,'customer','c',0,0,0)"
    )
    conn.commit()
    conn.close()
    monkeypatch.setenv("APP_DB", str(path))
    db_module._initialized.clear()
    fresh = db_module.connect()
    columns = {row["name"] for row in fresh.execute("PRAGMA table_info(cash_movements)")}
    assert {"import_key", "import_batch_id"} <= columns
    assert fresh.execute("SELECT description FROM cash_movements").fetchone()[0] == "antigo"
    fresh.close()
    db_module._initialized.clear()
