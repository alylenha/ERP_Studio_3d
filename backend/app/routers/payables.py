"""Contas a pagar: compromissos com fornecedores (ou devolução a cliente).

Uma conta a pagar não mexe no saldo dos caixas enquanto está em aberto. Ao ser
paga, gera uma saída em cash_movements (como a baixa de uma fatura gera uma
entrada). Compras de material (lotes) criam a conta automaticamente: paga na
hora ou com vencimento.
"""

from __future__ import annotations

import sqlite3
from typing import Any

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse

from ..auth import current_user
from ..db import db_dep
from ..reconcile import LOCKED_MESSAGE, is_reconciled, release_movement
from ._common import error, json_body, new_id, now_ms, num, text

router = APIRouter()

PAYABLE_STATUSES = {"open", "paid", "cancelled"}

PAYABLE_SELECT = (
    "SELECT p.id, p.description, p.amount, p.category, p.supplier_id, p.due_date, p.status, "
    "p.paid_at, p.cash_movement_id, p.refund_movement_id, p.material_lot_id, p.notes, "
    "p.created_at, p.updated_at, p.company_id, COALESCE(s.name, c.name) AS supplier_name, "
    "m.cash_account_id AS cash_account_id, m.bank_line_id AS bank_line_id "
    "FROM payables p "
    "LEFT JOIN suppliers s ON s.id = p.supplier_id AND s.owner_sub = p.owner_sub "
    "LEFT JOIN companies c ON c.id = p.company_id AND c.owner_sub = p.owner_sub "
    "LEFT JOIN cash_movements m ON m.id = p.cash_movement_id AND m.owner_sub = p.owner_sub "
    "WHERE p.owner_sub = ?"
)


def map_payable(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "description": row["description"],
        "amount": row["amount"],
        "category": row["category"],
        "supplierId": row["supplier_id"],
        "companyId": row["company_id"],
        "supplierName": row["supplier_name"],
        "dueDate": row["due_date"],
        "status": row["status"],
        "paidAt": row["paid_at"],
        "cashMovementId": row["cash_movement_id"],
        "cashAccountId": row["cash_account_id"],
        "reconciled": row["bank_line_id"] is not None,
        "refundMovementId": row["refund_movement_id"],
        "materialLotId": row["material_lot_id"],
        "notes": row["notes"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


def get_payable(conn: sqlite3.Connection, owner: str, payable_id: str) -> sqlite3.Row | None:
    return conn.execute(f"{PAYABLE_SELECT} AND p.id = ?", (owner, payable_id)).fetchone()


def _account_ok(conn: sqlite3.Connection, owner: str, account_id: Any) -> bool:
    if not isinstance(account_id, str) or not account_id:
        return False
    return (
        conn.execute(
            "SELECT 1 FROM cash_accounts WHERE id = ? AND owner_sub = ?", (account_id, owner)
        ).fetchone()
        is not None
    )


def create_payable(
    conn: sqlite3.Connection,
    owner: str,
    *,
    description: str,
    amount: float,
    supplier_id: str | None,
    due_date: int | None,
    category: str | None = None,
    material_lot_id: str | None = None,
    notes: str | None = None,
    company_id: str | None = None,
) -> str:
    now = now_ms()
    payable_id = new_id()
    conn.execute(
        "INSERT INTO payables (id, owner_sub, description, amount, category, supplier_id, company_id, "
        "due_date, status, material_lot_id, notes, created_at, updated_at) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)",
        (
            payable_id,
            owner,
            description,
            amount,
            category,
            supplier_id,
            company_id,
            due_date,
            material_lot_id,
            notes,
            now,
            now,
        ),
    )
    return payable_id


def pay_payable(
    conn: sqlite3.Connection,
    owner: str,
    payable_id: str,
    account_id: str,
    date: int | None,
    movement_id: str | None = None,
) -> JSONResponse | None:
    """Marca como paga e lança a saída no caixa. Devolve um erro ou None."""
    payable = get_payable(conn, owner, payable_id)
    if payable is None:
        return error("Conta a pagar não encontrada.", 404)
    if payable["status"] != "open":
        return error("Só é possível pagar uma conta em aberto.", 409)
    if not _account_ok(conn, owner, account_id):
        return error("Selecione o caixa de onde saiu o pagamento.")
    party_type = "supplier" if payable["supplier_id"] else "customer"
    party_id = payable["supplier_id"] or payable["company_id"]
    if not party_id:
        return error("Vincule um fornecedor à conta antes de pagar.")
    now = now_ms()
    paid_at = int(date) if date is not None else now
    movement_id = movement_id or new_id()
    conn.execute(
        "INSERT INTO cash_movements (id, owner_sub, cash_account_id, type, amount, description, "
        "category, party_type, party_id, date, created_at, updated_at) "
        "VALUES (?, ?, ?, 'out', ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            movement_id,
            owner,
            account_id,
            payable["amount"],
            payable["description"],
            payable["category"],
            party_type,
            party_id,
            paid_at,
            now,
            now,
        ),
    )
    conn.execute(
        "UPDATE payables SET status = 'paid', paid_at = ?, cash_movement_id = ?, updated_at = ? "
        "WHERE id = ? AND owner_sub = ?",
        (paid_at, movement_id, now, payable_id, owner),
    )
    return None


def set_payable_amount(conn: sqlite3.Connection, owner: str, payable_id: str, amount: float) -> None:
    """Ajusta o valor (ex.: compra chegou com preço diferente) e a saída já paga."""
    now = now_ms()
    payable = get_payable(conn, owner, payable_id)
    if payable is None or payable["status"] == "cancelled":
        return
    conn.execute(
        "UPDATE payables SET amount = ?, updated_at = ? WHERE id = ? AND owner_sub = ?",
        (amount, now, payable_id, owner),
    )
    if payable["cash_movement_id"]:
        if abs(float(payable["amount"] or 0) - amount) > 0.005:
            # O valor deixou de bater com o extrato: a linha volta a pendente.
            release_movement(conn, owner, payable["cash_movement_id"])
        conn.execute(
            "UPDATE cash_movements SET amount = ?, updated_at = ? WHERE id = ? AND owner_sub = ?",
            (amount, now, payable["cash_movement_id"], owner),
        )


def cancel_payable(conn: sqlite3.Connection, owner: str, payable_id: str) -> None:
    """Cancela a conta. Se já estava paga, lança o estorno (entrada) no mesmo caixa."""
    payable = get_payable(conn, owner, payable_id)
    if payable is None or payable["status"] == "cancelled":
        return
    now = now_ms()
    refund_id = None
    if payable["status"] == "paid" and payable["cash_account_id"]:
        refund_id = new_id()
        conn.execute(
            "INSERT INTO cash_movements (id, owner_sub, cash_account_id, type, amount, "
            "description, category, party_type, party_id, date, created_at, updated_at) "
            "VALUES (?, ?, ?, 'in', ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                refund_id,
                owner,
                payable["cash_account_id"],
                payable["amount"],
                f"Estorno: {payable['description']}",
                payable["category"],
                "supplier" if payable["supplier_id"] else "customer",
                payable["supplier_id"] or payable["company_id"],
                now,
                now,
                now,
            ),
        )
    conn.execute(
        "UPDATE payables SET status = 'cancelled', refund_movement_id = ?, updated_at = ? "
        "WHERE id = ? AND owner_sub = ?",
        (refund_id, now, payable_id, owner),
    )


def movement_locked_by_payable(conn: sqlite3.Connection, owner: str, movement_id: str) -> bool:
    return (
        conn.execute(
            "SELECT 1 FROM payables WHERE owner_sub = ? AND "
            "(cash_movement_id = ? OR refund_movement_id = ?) LIMIT 1",
            (owner, movement_id, movement_id),
        ).fetchone()
        is not None
    )


# ------------------------------------------------------------------ rotas


@router.get("/api/payables")
def list_payables(conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)):
    rows = conn.execute(
        f"{PAYABLE_SELECT} ORDER BY CASE p.status WHEN 'open' THEN 0 ELSE 1 END, "
        "COALESCE(p.due_date, p.created_at) ASC, p.id ASC",
        (user["sub"],),
    ).fetchall()
    return {"payables": [map_payable(row) for row in rows]}


@router.post("/api/payables")
async def create_payable_route(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    owner = user["sub"]
    description = text(body.get("description"))
    if not description:
        return error("Informe uma descrição.")
    amount = num(body.get("amount"))
    if amount is None or amount <= 0:
        return error("O valor deve ser maior que zero.")
    supplier_id = body.get("supplier_id") if isinstance(body.get("supplier_id"), str) else None
    if not supplier_id or conn.execute(
        "SELECT 1 FROM suppliers WHERE id = ? AND owner_sub = ?", (supplier_id, owner)
    ).fetchone() is None:
        return error("Selecione o fornecedor.")
    due = num(body.get("due_date"))
    payable_id = create_payable(
        conn,
        owner,
        description=description[:200],
        amount=amount,
        supplier_id=supplier_id,
        due_date=int(due) if due is not None else None,
        category=text(body.get("category")),
        notes=text(body.get("notes")),
    )
    return JSONResponse({"payable": map_payable(get_payable(conn, owner, payable_id))}, status_code=201)


@router.patch("/api/payables/{payable_id}")
async def update_payable(
    payable_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    owner = user["sub"]
    payable = get_payable(conn, owner, payable_id)
    if payable is None:
        return error("Conta a pagar não encontrada.", 404)
    updates: list[str] = []
    values: list[Any] = []
    if "description" in body:
        description = text(body.get("description"))
        if not description:
            return error("Informe uma descrição.")
        updates.append("description = ?")
        values.append(description[:200])
    if "due_date" in body:
        due = num(body.get("due_date"))
        updates.append("due_date = ?")
        values.append(int(due) if due is not None else None)
    if "notes" in body:
        updates.append("notes = ?")
        values.append(text(body.get("notes")))
    if "amount" in body:
        amount = num(body.get("amount"))
        if amount is None or amount <= 0:
            return error("O valor deve ser maior que zero.")
        if payable["status"] != "open":
            return error("Só dá para mudar o valor de uma conta em aberto.", 409)
        updates.append("amount = ?")
        values.append(amount)
    if not updates:
        return error("Nenhuma alteração informada.")
    updates.append("updated_at = ?")
    values.extend([now_ms(), payable_id, owner])
    conn.execute(
        f"UPDATE payables SET {', '.join(updates)} WHERE id = ? AND owner_sub = ?", tuple(values)
    )
    return {"payable": map_payable(get_payable(conn, owner, payable_id))}


@router.post("/api/payables/{payable_id}/pay")
async def pay_payable_route(
    payable_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    owner = user["sub"]
    date = num(body.get("date"))
    problem = pay_payable(
        conn, owner, payable_id, body.get("cash_account_id"), int(date) if date is not None else None
    )
    if problem:
        return problem
    return {"payable": map_payable(get_payable(conn, owner, payable_id))}


@router.post("/api/payables/{payable_id}/reverse")
def reverse_payable(
    payable_id: str,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    """Desfaz o pagamento: apaga a saída do caixa e a conta volta a ficar em aberto."""
    owner = user["sub"]
    payable = get_payable(conn, owner, payable_id)
    if payable is None:
        return error("Conta a pagar não encontrada.", 404)
    if payable["status"] != "paid":
        return error("Esta conta não está paga.", 409)
    if is_reconciled(conn, owner, payable["cash_movement_id"]):
        return error(LOCKED_MESSAGE, 409)
    now = now_ms()
    if payable["cash_movement_id"]:
        conn.execute(
            "DELETE FROM cash_movements WHERE id = ? AND owner_sub = ?",
            (payable["cash_movement_id"], owner),
        )
    conn.execute(
        "UPDATE payables SET status = 'open', paid_at = NULL, cash_movement_id = NULL, "
        "updated_at = ? WHERE id = ? AND owner_sub = ?",
        (now, payable_id, owner),
    )
    return {"payable": map_payable(get_payable(conn, owner, payable_id))}


@router.delete("/api/payables/{payable_id}")
async def delete_payable(
    payable_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not (isinstance(body, dict) and str(body.get("confirmation", "")).strip().lower() == "apagar"):
        return error('Digite "apagar" para confirmar a exclusão.')
    owner = user["sub"]
    payable = get_payable(conn, owner, payable_id)
    if payable is None:
        return error("Conta a pagar não encontrada.", 404)
    if payable["material_lot_id"]:
        return error(
            "Esta conta pertence a uma compra do Estoque. Cancele o pedido por lá.", 409
        )
    if payable["status"] == "paid":
        return error("Estorne o pagamento antes de excluir a conta.", 409)
    conn.execute("DELETE FROM payables WHERE id = ? AND owner_sub = ?", (payable_id, owner))
    return {"ok": True}
