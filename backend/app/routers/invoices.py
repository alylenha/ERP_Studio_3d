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
        "createdAt": row["created_at"],
    }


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
    invoice = {
        "id": invoice_id,
        "number": body.get("number"),
        "company_id": company_id,
        "subtotal": _number(body.get("subtotal"), 0.0),
        "tax_rate": _number(body.get("tax_rate"), 0.0),
        "total": _number(body.get("total"), 0.0),
        "status": body.get("status") or "draft",
        "issue_date": body.get("issue_date") or now,
        "due_date": body.get("due_date"),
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
    # Libera o mês da recorrência para poder ser gerado de novo.
    conn.execute(
        "DELETE FROM recurring_invoice_occurrences WHERE invoice_id = ? AND owner_sub = ?",
        (invoice_id, owner),
    )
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


# ------------------------------------------------------ baixas e estornos


@router.get("/api/invoice-settlements")
def list_settlements(
    conn: sqlite3.Connection = Depends(db_dep), user: dict = Depends(current_user)
):
    rows = conn.execute(
        "SELECT id, invoice_id, cash_movement_id, amount, created_at FROM invoice_settlements "
        "WHERE owner_sub = ? ORDER BY created_at DESC, id DESC",
        (user["sub"],),
    ).fetchall()
    return {"invoice_settlements": [map_settlement(row) for row in rows]}


@router.post("/api/invoices/{invoice_id}/settle")
async def settle_invoice(
    invoice_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    account_id = body.get("cash_account_id") if isinstance(body, dict) else None
    if not account_id:
        return _error("Selecione um caixa para baixar a fatura.")
    owner = user["sub"]

    invoice = conn.execute(
        "SELECT id, number, company_id, total, status FROM invoices WHERE id = ? AND owner_sub = ?",
        (invoice_id, owner),
    ).fetchone()
    if invoice is None:
        return _error("Fatura não encontrada.", 404)
    if str(invoice["status"]).lower() in PAID_STATUSES:
        return _error("Esta fatura já está baixada.", 409)

    account = conn.execute(
        "SELECT id FROM cash_accounts WHERE id = ? AND owner_sub = ?", (account_id, owner)
    ).fetchone()
    if account is None:
        return _error("Caixa não encontrado.")
    customer = conn.execute(
        "SELECT id FROM companies WHERE id = ? AND owner_sub = ?", (invoice["company_id"], owner)
    ).fetchone()
    if customer is None:
        return _error(
            "A fatura não está vinculada a um cliente cadastrado. Edite a fatura antes de baixar."
        )

    now = _now()
    date = body.get("date")
    when = int(date) if isinstance(date, (int, float)) else now
    movement_id = str(uuid.uuid4())
    settlement_id = str(uuid.uuid4())
    total = float(invoice["total"] or 0)

    conn.execute(
        "INSERT INTO cash_movements (id, owner_sub, cash_account_id, type, amount, description, "
        "category, party_type, party_id, date, created_at, updated_at) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            movement_id,
            owner,
            account_id,
            "in",
            total,
            f"Baixa da fatura #{invoice['number']}",
            "Recebimento de fatura",
            "customer",
            invoice["company_id"],
            when,
            now,
            now,
        ),
    )
    conn.execute(
        "UPDATE invoices SET status = ?, paid_date = ?, updated_at = ? WHERE id = ? AND owner_sub = ?",
        ("paid", now, now, invoice_id, owner),
    )
    conn.execute(
        "INSERT INTO invoice_settlements (id, owner_sub, invoice_id, cash_movement_id, amount, "
        "created_at) VALUES (?, ?, ?, ?, ?, ?)",
        (settlement_id, owner, invoice_id, movement_id, total, now),
    )
    return JSONResponse(
        {"ok": True, "movement_id": movement_id, "settlement_id": settlement_id}, status_code=201
    )


@router.post("/api/invoices/{invoice_id}/reverse")
def reverse_invoice(
    invoice_id: str,
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    owner = user["sub"]
    invoice = conn.execute(
        "SELECT id FROM invoices WHERE id = ? AND owner_sub = ?", (invoice_id, owner)
    ).fetchone()
    if invoice is None:
        return _error("Fatura não encontrada.", 404)
    settlement = conn.execute(
        "SELECT id, cash_movement_id FROM invoice_settlements WHERE invoice_id = ? "
        "AND owner_sub = ? ORDER BY created_at DESC LIMIT 1",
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
    conn.execute(
        "UPDATE invoices SET status = 'unpaid', paid_date = NULL, updated_at = ? "
        "WHERE id = ? AND owner_sub = ?",
        (_now(), invoice_id, owner),
    )
    return {"ok": True}
