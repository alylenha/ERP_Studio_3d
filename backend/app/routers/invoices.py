"""Faturas, itens da fatura, baixas e estornos."""

from __future__ import annotations

import sqlite3
import time
import uuid
from typing import Any

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse

from ..auth import current_user
from ..db import db_dep
from ._common import company_ref, json_body, num

router = APIRouter()

PAID_STATUSES = {"paid", "paga", "pago"}
CANCELLED = "cancelled"
CENT = 0.005


def _now() -> int:
    return int(time.time() * 1000)


def _error(message: str, status: int = 400) -> JSONResponse:
    return JSONResponse({"error": message}, status_code=status)


def _number(value: Any, default: float | None = None) -> float | None:
    return num(value, default)


def map_invoice(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "number": row["number"],
        "companyId": row["company_id"],
        "partnerId": row["company_id"],
        "subtotal": row["subtotal"],
        "taxRate": row["tax_rate"],
        "total": row["total"],
        "status": row["status"],
        "issueDate": row["issue_date"],
        "dueDate": row["due_date"],
        "paidDate": row["paid_date"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


def map_invoice_item(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "invoiceId": row["invoice_id"],
        "description": row["description"],
        "quantity": row["quantity"],
        "unitPrice": row["unit_price"],
        "total": row["total"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


def map_settlement(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "invoiceId": row["invoice_id"],
        "cashMovementId": row["cash_movement_id"],
        "amount": row["amount"],
        "installmentId": row["installment_id"] if "installment_id" in row.keys() else None,
        "createdAt": row["created_at"],
    }


def map_installment(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "invoiceId": row["invoice_id"],
        "seq": row["seq"],
        "amount": row["amount"],
        "dueDate": row["due_date"],
        "isDownPayment": bool(row["is_down_payment"]),
        "status": row["status"],
        "paidDate": row["paid_date"],
        "cashMovementId": row["cash_movement_id"],
    }


DAY_MS = 86_400_000
MAX_INSTALLMENTS = 24


class PlanError(ValueError):
    pass


def build_schedule(total: float, plan: dict, default_first_due: int) -> list[dict]:
    """Parcelas a partir do plano da tela.

    plan = {count, down_payment, interval_days, first_due_date}. Com entrada, ela é a
    parcela 1 (vence no primeiro vencimento) e o restante se divide igualmente nas
    demais, a cada `interval_days`. Sem entrada, o total se divide em `count` parcelas
    iguais. Centavos que sobram da divisão vão para a última parcela.
    Devolve [] para à vista (count 1).
    """
    count = num(plan.get("count"), 1)
    if count is None or count != int(count) or not 1 <= count <= MAX_INSTALLMENTS:
        raise PlanError(f"O número de parcelas deve ser de 1 a {MAX_INSTALLMENTS}.")
    count = int(count)
    if count == 1:
        return []
    interval = num(plan.get("interval_days"), 30)
    if interval is None or interval != int(interval) or not 1 <= interval <= 365:
        raise PlanError("O intervalo entre parcelas deve ser de 1 a 365 dias.")
    first_due = num(plan.get("first_due_date"), None)
    first_due = int(first_due) if first_due is not None else int(default_first_due)
    total_cents = round((total or 0) * 100)
    if total_cents <= 0:
        raise PlanError("Informe o valor da fatura antes de parcelar.")
    down = num(plan.get("down_payment"), 0) or 0
    down_cents = round(down * 100)
    if down_cents < 0:
        raise PlanError("A entrada não pode ser negativa.")
    if down_cents >= total_cents:
        raise PlanError("A entrada deve ser menor que o valor total da fatura.")
    amounts: list[int] = []
    if down_cents > 0:
        amounts.append(down_cents)
    rest_count = count - len(amounts)
    rest = total_cents - down_cents
    base = rest // rest_count
    if base <= 0:
        raise PlanError("Valor pequeno demais para tantas parcelas.")
    amounts += [base] * rest_count
    amounts[-1] += rest - base * rest_count
    return [
        {
            "seq": index + 1,
            "amount": cents / 100,
            "due_date": first_due + index * int(interval) * DAY_MS,
            "is_down_payment": 1 if (index == 0 and down_cents > 0) else 0,
        }
        for index, cents in enumerate(amounts)
    ]


def _write_schedule(
    conn: sqlite3.Connection, owner: str, invoice_id: str, schedule: list[dict], now: int
) -> None:
    conn.execute(
        "DELETE FROM invoice_installments WHERE invoice_id = ? AND owner_sub = ?", (invoice_id, owner)
    )
    for part in schedule:
        conn.execute(
            "INSERT INTO invoice_installments (id, owner_sub, invoice_id, seq, amount, due_date, "
            "is_down_payment, status, paid_date, cash_movement_id, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, 'open', NULL, NULL, ?, ?)",
            (
                str(uuid.uuid4()),
                owner,
                invoice_id,
                part["seq"],
                part["amount"],
                part["due_date"],
                part["is_down_payment"],
                now,
                now,
            ),
        )


def _open_installments(conn: sqlite3.Connection, owner: str, invoice_id: str) -> list[sqlite3.Row]:
    return conn.execute(
        "SELECT id, seq, amount, due_date, is_down_payment FROM invoice_installments "
        "WHERE invoice_id = ? AND owner_sub = ? AND status != 'paid' ORDER BY seq",
        (invoice_id, owner),
    ).fetchall()


def _installment_count(conn: sqlite3.Connection, owner: str, invoice_id: str) -> int:
    row = conn.execute(
        "SELECT COUNT(*) AS total FROM invoice_installments WHERE invoice_id = ? AND owner_sub = ?",
        (invoice_id, owner),
    ).fetchone()
    return int(row["total"] or 0)


INVOICE_COLUMNS = (
    "id, number, company_id, subtotal, tax_rate, total, status, "
    "issue_date, due_date, paid_date, created_at, updated_at"
)


@router.get("/api/invoices")
def list_invoices(conn: sqlite3.Connection = Depends(db_dep), user: dict = Depends(current_user)):
    rows = conn.execute(
        f"SELECT {INVOICE_COLUMNS} FROM invoices WHERE owner_sub = ? "
        "ORDER BY created_at DESC, id DESC",
        (user["sub"],),
    ).fetchall()
    return {"invoices": [map_invoice(row) for row in rows]}


@router.post("/api/invoices")
async def create_invoice(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict) or not str(body.get("number") or "").strip():
        return _error("Informe o número da fatura.")
    # A tela manda partner_id; company_id continua aceito.
    company_id = company_ref(body)[1]
    if not company_id or conn.execute(
        "SELECT 1 FROM companies WHERE id = ? AND owner_sub = ?", (company_id, user["sub"])
    ).fetchone() is None:
        return _error("Selecione um cliente cadastrado.")
    now = _now()
    invoice_id = str(uuid.uuid4())
    schedule: list[dict] = []
    plan = body.get("installments")
    if isinstance(plan, dict):
        if str(body.get("status") or "").lower() in PAID_STATUSES and num(plan.get("count"), 1) != 1:
            return _error("Uma fatura já paga não pode ser parcelada. Crie como não paga e baixe a entrada.")
        try:
            schedule = build_schedule(
                _number(body.get("total"), 0.0) or 0.0, plan, body.get("issue_date") or now
            )
        except PlanError as error:
            return _error(str(error))
    invoice = {
        "id": invoice_id,
        "number": body.get("number"),
        "company_id": company_id,
        "subtotal": _number(body.get("subtotal"), 0.0),
        "tax_rate": _number(body.get("tax_rate"), 0.0),
        "total": _number(body.get("total"), 0.0),
        "status": body.get("status") or "draft",
        "issue_date": body.get("issue_date") or now,
        "due_date": schedule[0]["due_date"] if schedule else body.get("due_date"),
    }
    conn.execute(
        "INSERT INTO invoices (id, number, company_id, subtotal, tax_rate, total, status, "
        "issue_date, due_date, paid_date, owner_sub, created_at, updated_at) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)",
        (
            invoice_id,
            invoice["number"],
            invoice["company_id"],
            invoice["subtotal"],
            invoice["tax_rate"],
            invoice["total"],
            invoice["status"],
            invoice["issue_date"],
            invoice["due_date"],
            user["sub"],
            now,
            now,
        ),
    )
    if schedule:
        _write_schedule(conn, user["sub"], invoice_id, schedule, now)
    items = body.get("items")
    if isinstance(items, list):
        for item in items:
            quantity = _number(item.get("quantity"), 0.0) or 0.0
            unit_price = _number(item.get("unit_price"), 0.0) or 0.0
            conn.execute(
                "INSERT INTO invoice_items (id, invoice_id, description, quantity, unit_price, "
                "total, owner_sub, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    str(uuid.uuid4()),
                    invoice_id,
                    item.get("description") or "",
                    quantity,
                    unit_price,
                    quantity * unit_price,
                    user["sub"],
                    now,
                    now,
                ),
            )
    return JSONResponse(
        {
            "invoice": {
                "id": invoice_id,
                "number": invoice["number"],
                "companyId": invoice["company_id"],
                "partnerId": invoice["company_id"],
                "subtotal": invoice["subtotal"],
                "taxRate": invoice["tax_rate"],
                "total": invoice["total"],
                "status": invoice["status"],
                "issueDate": invoice["issue_date"],
                "dueDate": invoice["due_date"],
                "paidDate": None,
                "createdAt": now,
                "updatedAt": now,
            }
        },
        status_code=201,
    )


@router.patch("/api/invoices/{invoice_id}")
async def update_invoice(
    invoice_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return _error("Invalid data.")
    has_company, company_id = company_ref(body)
    if not has_company:
        row = conn.execute(
            "SELECT company_id FROM invoices WHERE id = ? AND owner_sub = ?", (invoice_id, user["sub"])
        ).fetchone()
        company_id = row["company_id"] if row else None
    current = conn.execute(
        "SELECT total FROM invoices WHERE id = ? AND owner_sub = ?", (invoice_id, user["sub"])
    ).fetchone()
    if (
        current is not None
        and abs(float(current["total"] or 0) - (_number(body.get("total"), 0.0) or 0.0)) > 0.005
        and _installment_count(conn, user["sub"], invoice_id)
    ):
        return _error(
            "Esta fatura está parcelada. Volte o parcelamento para à vista antes de mudar o valor.",
            409,
        )
    conn.execute(
        "UPDATE invoices SET number = ?, company_id = ?, subtotal = ?, tax_rate = ?, total = ?, "
        "status = ?, issue_date = ?, due_date = ?, paid_date = ?, updated_at = ? "
        "WHERE id = ? AND owner_sub = ?",
        (
            body.get("number"),
            company_id,
            _number(body.get("subtotal"), 0.0),
            _number(body.get("tax_rate"), 0.0),
            _number(body.get("total"), 0.0),
            body.get("status"),
            body.get("issue_date"),
            body.get("due_date"),
            body.get("paid_date"),
            _now(),
            invoice_id,
            user["sub"],
        ),
    )
    return {"ok": True}


@router.delete("/api/invoices/{invoice_id}")
async def delete_invoice(
    invoice_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    try:
        body = await json_body(request)
    except Exception:
        body = None
    confirmation = ""
    if isinstance(body, dict) and isinstance(body.get("confirmation"), str):
        confirmation = body["confirmation"].strip().lower()
    if confirmation != "apagar":
        return _error('Digite "apagar" para confirmar a exclusão.')

    owner = user["sub"]
    invoice = conn.execute(
        "SELECT id, status FROM invoices WHERE id = ? AND owner_sub = ?", (invoice_id, owner)
    ).fetchone()
    if invoice is None:
        return _error("Fatura não encontrada.", 404)
    if str(invoice["status"]).lower() in PAID_STATUSES:
        return _error("Faturas pagas não podem ser excluídas. Estorne a baixa primeiro.", 409)
    settlement = conn.execute(
        "SELECT id FROM invoice_settlements WHERE invoice_id = ? AND owner_sub = ? LIMIT 1",
        (invoice_id, owner),
    ).fetchone()
    if settlement:
        return _error("Estorne a baixa desta fatura antes de excluí-la.", 409)

    conn.execute(
        "DELETE FROM invoice_items WHERE invoice_id = ? AND owner_sub = ?", (invoice_id, owner)
    )
    conn.execute(
        "DELETE FROM invoice_installments WHERE invoice_id = ? AND owner_sub = ?", (invoice_id, owner)
    )
    # Libera o mês da recorrência para poder ser gerado de novo.
    conn.execute(
        "DELETE FROM recurring_invoice_occurrences WHERE invoice_id = ? AND owner_sub = ?",
        (invoice_id, owner),
    )
    # Peças do estoque de prontos baixadas por esta fatura voltam ao estoque.
    from .finished_stock import return_for_invoice

    return_for_invoice(conn, owner, invoice_id, _now())
    conn.execute("DELETE FROM invoices WHERE id = ? AND owner_sub = ?", (invoice_id, owner))
    return {"ok": True}


# --------------------------------------------------------- itens da fatura


@router.get("/api/invoice-items")
def list_invoice_items(
    conn: sqlite3.Connection = Depends(db_dep), user: dict = Depends(current_user)
):
    rows = conn.execute(
        "SELECT id, invoice_id, description, quantity, unit_price, total, created_at, updated_at "
        "FROM invoice_items WHERE owner_sub = ? ORDER BY created_at DESC, id DESC",
        (user["sub"],),
    ).fetchall()
    return {"invoice_items": [map_invoice_item(row) for row in rows]}


@router.post("/api/invoice-items")
async def create_invoice_item(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    invoice_id = body.get("invoice_id") if isinstance(body, dict) else None
    if not invoice_id:
        return _error("Informe a fatura do item.")
    invoice = conn.execute(
        "SELECT id FROM invoices WHERE id = ? AND owner_sub = ?", (invoice_id, user["sub"])
    ).fetchone()
    if invoice is None:
        return _error("Fatura não encontrada.", 404)
    description = str(body.get("description") or "").strip()
    if not description:
        return _error("Informe a descrição do item.")
    quantity = _number(body.get("quantity"), 1.0) or 1.0
    unit_price = _number(body.get("unit_price"), 0.0) or 0.0
    now = _now()
    item_id = str(uuid.uuid4())
    conn.execute(
        "INSERT INTO invoice_items (id, invoice_id, description, quantity, unit_price, total, "
        "owner_sub, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (item_id, invoice_id, description, quantity, unit_price, quantity * unit_price, user["sub"], now, now),
    )
    return JSONResponse(
        {
            "invoice_item": {
                "id": item_id,
                "invoiceId": invoice_id,
                "description": description,
                "quantity": quantity,
                "unitPrice": unit_price,
                "total": quantity * unit_price,
                "createdAt": now,
                "updatedAt": now,
            }
        },
        status_code=201,
    )


@router.patch("/api/invoice-items/{item_id}")
async def update_invoice_item(
    item_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return _error("Invalid data.")
    conn.execute(
        "UPDATE invoice_items SET description = ?, quantity = ?, unit_price = ?, total = ?, "
        "updated_at = ? WHERE id = ? AND owner_sub = ?",
        (
            body.get("description"),
            _number(body.get("quantity"), 0.0),
            _number(body.get("unit_price"), 0.0),
            _number(body.get("total"), 0.0),
            _now(),
            item_id,
            user["sub"],
        ),
    )
    return {"ok": True}


@router.delete("/api/invoice-items/{item_id}")
def delete_invoice_item(
    item_id: str,
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    conn.execute(
        "DELETE FROM invoice_items WHERE id = ? AND owner_sub = ?", (item_id, user["sub"])
    )
    return {"ok": True}


# ------------------------------------------------------------- parcelas


@router.get("/api/invoice-installments")
def list_installments(
    conn: sqlite3.Connection = Depends(db_dep), user: dict = Depends(current_user)
):
    rows = conn.execute(
        "SELECT id, invoice_id, seq, amount, due_date, is_down_payment, status, paid_date, "
        "cash_movement_id FROM invoice_installments WHERE owner_sub = ? ORDER BY invoice_id, seq",
        (user["sub"],),
    ).fetchall()
    return {"invoice_installments": [map_installment(row) for row in rows]}


@router.put("/api/invoices/{invoice_id}/installments")
async def set_installments(
    invoice_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    """Ajusta o parcelamento enquanto nada foi recebido. count 1 = à vista."""
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return _error("Dados inválidos.")
    owner = user["sub"]
    invoice = conn.execute(
        "SELECT id, total, status, issue_date, due_date FROM invoices WHERE id = ? AND owner_sub = ?",
        (invoice_id, owner),
    ).fetchone()
    if invoice is None:
        return _error("Fatura não encontrada.", 404)
    if str(invoice["status"]).lower() in PAID_STATUSES:
        return _error("Esta fatura já está paga.", 409)
    if str(invoice["status"]).lower() == CANCELLED:
        return _error("Esta fatura está cancelada.", 409)
    if conn.execute(
        "SELECT 1 FROM invoice_settlements WHERE invoice_id = ? AND owner_sub = ? LIMIT 1",
        (invoice_id, owner),
    ).fetchone():
        return _error("Esta fatura já tem recebimento. Estorne as baixas antes de mudar o parcelamento.", 409)
    try:
        schedule = build_schedule(
            float(invoice["total"] or 0), body, invoice["due_date"] or invoice["issue_date"] or _now()
        )
    except PlanError as error:
        return _error(str(error))
    now = _now()
    _write_schedule(conn, owner, invoice_id, schedule, now)
    if schedule:
        due = schedule[0]["due_date"]
    else:
        first = num(body.get("first_due_date"), None)
        due = int(first) if first is not None else invoice["due_date"]
    conn.execute(
        "UPDATE invoices SET due_date = ?, updated_at = ? WHERE id = ? AND owner_sub = ?",
        (due, now, invoice_id, owner),
    )
    rows = conn.execute(
        "SELECT id, invoice_id, seq, amount, due_date, is_down_payment, status, paid_date, "
        "cash_movement_id FROM invoice_installments WHERE invoice_id = ? AND owner_sub = ? ORDER BY seq",
        (invoice_id, owner),
    ).fetchall()
    return {"ok": True, "dueDate": due, "invoice_installments": [map_installment(row) for row in rows]}


# ------------------------------------------------------ baixas e estornos


@router.get("/api/invoice-settlements")
def list_settlements(
    conn: sqlite3.Connection = Depends(db_dep), user: dict = Depends(current_user)
):
    rows = conn.execute(
        "SELECT id, invoice_id, cash_movement_id, amount, installment_id, created_at "
        "FROM invoice_settlements WHERE owner_sub = ? ORDER BY created_at DESC, id DESC",
        (user["sub"],),
    ).fetchall()
    return {"invoice_settlements": [map_settlement(row) for row in rows]}


# Baixa (recebimento). Aceita valor parcial: o que faltar continua em aberto na
# mesma parcela (ou na fatura, se for à vista). Status e vencimento são sempre
# recalculados a partir das baixas existentes (refresh_invoice).


def _received(conn: sqlite3.Connection, owner: str, invoice_id: str, installment_id: str | None = None) -> float:
    if installment_id:
        row = conn.execute(
            "SELECT COALESCE(SUM(amount), 0) AS total FROM invoice_settlements "
            "WHERE invoice_id = ? AND owner_sub = ? AND installment_id = ?",
            (invoice_id, owner, installment_id),
        ).fetchone()
    else:
        row = conn.execute(
            "SELECT COALESCE(SUM(amount), 0) AS total FROM invoice_settlements "
            "WHERE invoice_id = ? AND owner_sub = ?",
            (invoice_id, owner),
        ).fetchone()
    return float(row["total"] or 0)


def refresh_invoice(conn: sqlite3.Connection, owner: str, invoice_id: str) -> None:
    """Recalcula status das parcelas e da fatura a partir das baixas."""
    invoice = conn.execute(
        "SELECT total, status, paid_date FROM invoices WHERE id = ? AND owner_sub = ?",
        (invoice_id, owner),
    ).fetchone()
    if invoice is None:
        return
    now = _now()
    parts = conn.execute(
        "SELECT id, amount, due_date FROM invoice_installments WHERE invoice_id = ? AND owner_sub = ? "
        "ORDER BY seq",
        (invoice_id, owner),
    ).fetchall()
    next_due = None
    for part in parts:
        last = conn.execute(
            "SELECT s.cash_movement_id, m.date FROM invoice_settlements s "
            "LEFT JOIN cash_movements m ON m.id = s.cash_movement_id AND m.owner_sub = s.owner_sub "
            "WHERE s.invoice_id = ? AND s.owner_sub = ? AND s.installment_id = ? "
            "ORDER BY s.created_at DESC, s.rowid DESC LIMIT 1",
            (invoice_id, owner, part["id"]),
        ).fetchone()
        got = _received(conn, owner, invoice_id, part["id"])
        if got >= float(part["amount"] or 0) - CENT:
            status, paid_date = "paid", (last["date"] if last and last["date"] else now)
        else:
            status, paid_date = ("partial" if got > CENT else "open"), None
            if next_due is None:
                next_due = part["due_date"]
        conn.execute(
            "UPDATE invoice_installments SET status = ?, paid_date = ?, cash_movement_id = ?, updated_at = ? "
            "WHERE id = ? AND owner_sub = ?",
            (status, paid_date, last["cash_movement_id"] if last else None, now, part["id"], owner),
        )
    if str(invoice["status"]).lower() == CANCELLED:
        return
    got = _received(conn, owner, invoice_id)
    total = float(invoice["total"] or 0)
    current = str(invoice["status"]).lower()
    if got > CENT and got >= total - CENT:
        status, paid_date = "paid", invoice["paid_date"] or now
    elif got > CENT:
        status, paid_date = "partial", None
    else:
        status = "unpaid" if current in PAID_STATUSES or current == "partial" else invoice["status"]
        paid_date = None
    if parts and next_due is not None:
        conn.execute(
            "UPDATE invoices SET status = ?, paid_date = ?, due_date = ?, updated_at = ? "
            "WHERE id = ? AND owner_sub = ?",
            (status, paid_date, next_due, now, invoice_id, owner),
        )
    else:
        conn.execute(
            "UPDATE invoices SET status = ?, paid_date = ?, updated_at = ? WHERE id = ? AND owner_sub = ?",
            (status, paid_date, now, invoice_id, owner),
        )


def settle(
    conn: sqlite3.Connection,
    owner: str,
    invoice_id: str,
    account_id: Any,
    *,
    when: int | None = None,
    installment_id: Any = None,
    amount: Any = None,
) -> dict | JSONResponse:
    """Registra um recebimento (total ou parcial) e devolve {movement_id, settlement_id}."""
    if not account_id:
        return _error("Selecione um caixa para baixar a fatura.")
    invoice = conn.execute(
        "SELECT id, number, company_id, total, status FROM invoices WHERE id = ? AND owner_sub = ?",
        (invoice_id, owner),
    ).fetchone()
    if invoice is None:
        return _error("Fatura não encontrada.", 404)
    status = str(invoice["status"]).lower()
    if status in PAID_STATUSES:
        return _error("Esta fatura já está baixada.", 409)
    if status == CANCELLED:
        return _error("Esta fatura está cancelada. Reabra a fatura para receber.", 409)
    if conn.execute(
        "SELECT id FROM cash_accounts WHERE id = ? AND owner_sub = ?", (account_id, owner)
    ).fetchone() is None:
        return _error("Caixa não encontrado.")
    if conn.execute(
        "SELECT id FROM companies WHERE id = ? AND owner_sub = ?", (invoice["company_id"], owner)
    ).fetchone() is None:
        return _error(
            "A fatura não está vinculada a um cliente cadastrado. Edite a fatura antes de baixar."
        )

    installment = None
    open_parts = _open_installments(conn, owner, invoice_id)
    if installment_id:
        installment = next((part for part in open_parts if part["id"] == installment_id), None)
        if installment is None:
            return _error("Parcela não encontrada ou já recebida.", 409)
    elif open_parts:
        installment = open_parts[0]
    if installment is not None:
        balance = float(installment["amount"] or 0) - _received(conn, owner, invoice_id, installment["id"])
    else:
        balance = float(invoice["total"] or 0) - _received(conn, owner, invoice_id)
    balance = round(balance, 2)
    if amount is None or amount == "":
        value = balance
    else:
        parsed = num(amount, None)
        if parsed is None:
            return _error("Valor recebido inválido.")
        value = round(parsed, 2)
    if value <= 0:
        return _error("Informe um valor recebido maior que zero.")
    if value > balance + CENT:
        where = "nesta parcela" if installment is not None else "nesta fatura"
        shown = f"{balance:,.2f}".replace(",", "_").replace(".", ",").replace("_", ".")
        return _error(f"O valor passa do que falta receber {where}: R$ {shown}.")

    now = _now()
    stamp = int(when) if isinstance(when, (int, float)) else now
    movement_id = str(uuid.uuid4())
    settlement_id = str(uuid.uuid4())
    description = f"Baixa da fatura #{invoice['number']}"
    if installment is not None:
        label = "entrada" if installment["is_down_payment"] else "parcela"
        description += f" ({label} {installment['seq']}/{_installment_count(conn, owner, invoice_id)})"
    if value < balance - CENT:
        description += " - parcial"
    conn.execute(
        "INSERT INTO cash_movements (id, owner_sub, cash_account_id, type, amount, description, "
        "category, party_type, party_id, date, created_at, updated_at) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            movement_id,
            owner,
            account_id,
            "in",
            value,
            description,
            "Recebimento de fatura",
            "customer",
            invoice["company_id"],
            stamp,
            now,
            now,
        ),
    )
    conn.execute(
        "INSERT INTO invoice_settlements (id, owner_sub, invoice_id, cash_movement_id, amount, "
        "installment_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        (
            settlement_id,
            owner,
            invoice_id,
            movement_id,
            value,
            installment["id"] if installment is not None else None,
            now,
        ),
    )
    refresh_invoice(conn, owner, invoice_id)
    return {"movement_id": movement_id, "settlement_id": settlement_id, "amount": value}


@router.post("/api/invoices/{invoice_id}/settle")
async def settle_invoice(
    invoice_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        body = {}
    date = body.get("date")
    result = settle(
        conn,
        user["sub"],
        invoice_id,
        body.get("cash_account_id"),
        when=int(date) if isinstance(date, (int, float)) else None,
        installment_id=body.get("installment_id"),
        amount=body.get("amount"),
    )
    if isinstance(result, JSONResponse):
        return result
    return JSONResponse({"ok": True, **result}, status_code=201)


@router.post("/api/invoices/{invoice_id}/reverse")
async def reverse_invoice(
    invoice_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    """Estorna uma baixa: a indicada em `settlement_id` ou a última da fatura."""
    try:
        body = await json_body(request)
    except Exception:
        body = None
    wanted = body.get("settlement_id") if isinstance(body, dict) else None
    owner = user["sub"]
    invoice = conn.execute(
        "SELECT id, status FROM invoices WHERE id = ? AND owner_sub = ?", (invoice_id, owner)
    ).fetchone()
    if invoice is None:
        return _error("Fatura não encontrada.", 404)
    if str(invoice["status"]).lower() == CANCELLED:
        return _error("Esta fatura está cancelada. Reabra a fatura antes de estornar.", 409)
    if wanted:
        settlement = conn.execute(
            "SELECT id, cash_movement_id FROM invoice_settlements "
            "WHERE id = ? AND invoice_id = ? AND owner_sub = ?",
            (wanted, invoice_id, owner),
        ).fetchone()
    else:
        settlement = conn.execute(
            "SELECT id, cash_movement_id FROM invoice_settlements WHERE invoice_id = ? "
            "AND owner_sub = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
            (invoice_id, owner),
        ).fetchone()
    if settlement is None:
        return _error("Esta fatura não possui baixa vinculada a um caixa.", 409)

    conn.execute(
        "DELETE FROM cash_movements WHERE id = ? AND owner_sub = ?",
        (settlement["cash_movement_id"], owner),
    )
    conn.execute(
        "DELETE FROM invoice_settlements WHERE id = ? AND owner_sub = ?",
        (settlement["id"], owner),
    )
    refresh_invoice(conn, owner, invoice_id)
    return {"ok": True}


# --------------------------------------------------- cancelar e reabrir


@router.post("/api/invoices/{invoice_id}/cancel")
def cancel_invoice(
    invoice_id: str,
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    """Cancela o que falta receber. O que já entrou no caixa continua lá."""
    owner = user["sub"]
    invoice = conn.execute(
        "SELECT id, status FROM invoices WHERE id = ? AND owner_sub = ?", (invoice_id, owner)
    ).fetchone()
    if invoice is None:
        return _error("Fatura não encontrada.", 404)
    status = str(invoice["status"]).lower()
    if status == CANCELLED:
        return _error("Esta fatura já está cancelada.", 409)
    if status in PAID_STATUSES:
        return _error("Esta fatura já foi recebida por inteiro; não há saldo para cancelar.", 409)
    conn.execute(
        "UPDATE invoices SET status = ?, updated_at = ? WHERE id = ? AND owner_sub = ?",
        (CANCELLED, _now(), invoice_id, owner),
    )
    return {"ok": True, "received": _received(conn, owner, invoice_id)}


@router.post("/api/invoices/{invoice_id}/reopen")
def reopen_invoice(
    invoice_id: str,
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    owner = user["sub"]
    invoice = conn.execute(
        "SELECT id, status FROM invoices WHERE id = ? AND owner_sub = ?", (invoice_id, owner)
    ).fetchone()
    if invoice is None:
        return _error("Fatura não encontrada.", 404)
    if str(invoice["status"]).lower() != CANCELLED:
        return _error("Esta fatura não está cancelada.", 409)
    conn.execute(
        "UPDATE invoices SET status = 'unpaid', updated_at = ? WHERE id = ? AND owner_sub = ?",
        (_now(), invoice_id, owner),
    )
    refresh_invoice(conn, owner, invoice_id)
    return {"ok": True}
