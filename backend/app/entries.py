"""Todo lançamento do caixa nasce de uma fatura.

Entrada = conta a receber (`invoices`); saída = conta a pagar (`payables`). O
dinheiro só aparece em `cash_movements` quando a fatura é baixada. Quem registra
algo que já aconteceu (CSV, linha do extrato sem fatura) usa `create_settled`,
que cria a fatura e já dá a baixa.
"""

from __future__ import annotations

import re
import sqlite3

from fastapi.responses import JSONResponse

from .routers._common import new_id, now_ms
from .routers.invoices import settle
from .routers.payables import create_payable, pay_payable

RECEIVABLE_PREFIX = "CR-"


def next_receivable_number(conn: sqlite3.Connection, owner: str) -> str:
    """Próximo número livre das contas a receber avulsas: CR-0001, CR-0002…"""
    highest = 0
    for row in conn.execute(
        "SELECT number FROM invoices WHERE owner_sub = ? AND number LIKE ?",
        (owner, f"{RECEIVABLE_PREFIX}%"),
    ):
        match = re.fullmatch(rf"{RECEIVABLE_PREFIX}(\d+)", row["number"])
        if match:
            highest = max(highest, int(match.group(1)))
    return f"{RECEIVABLE_PREFIX}{highest + 1:04d}"


def create_receivable(
    conn: sqlite3.Connection,
    owner: str,
    *,
    description: str,
    amount: float,
    party_type: str,
    party_id: str,
    category: str | None = None,
    due_date: int | None = None,
    issue_date: int | None = None,
) -> str:
    """Conta a receber avulsa. Aceita fornecedor (reembolso, rendimento, aporte)."""
    now = now_ms()
    invoice_id = new_id()
    conn.execute(
        "INSERT INTO invoices (id, owner_sub, number, company_id, supplier_id, description, "
        "category, subtotal, tax_rate, total, status, issue_date, due_date, paid_date, "
        "created_at, updated_at) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'unpaid', ?, ?, NULL, ?, ?)",
        (
            invoice_id,
            owner,
            next_receivable_number(conn, owner),
            party_id if party_type == "customer" else None,
            party_id if party_type == "supplier" else None,
            description,
            category,
            amount,
            amount,
            issue_date or now,
            due_date,
            now,
            now,
        ),
    )
    conn.execute(
        "INSERT INTO invoice_items (id, invoice_id, description, quantity, unit_price, total, "
        "owner_sub, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)",
        (new_id(), invoice_id, description, amount, amount, owner, now, now),
    )
    return invoice_id


def create_entry(
    conn: sqlite3.Connection,
    owner: str,
    *,
    type: str,
    amount: float,
    description: str,
    party_type: str,
    party_id: str,
    category: str | None = None,
    due_date: int | None = None,
    issue_date: int | None = None,
) -> str:
    """Cria a fatura em aberto: a receber (type "in") ou a pagar ("out")."""
    if type == "in":
        return create_receivable(
            conn,
            owner,
            description=description,
            amount=amount,
            party_type=party_type,
            party_id=party_id,
            category=category,
            due_date=due_date,
            issue_date=issue_date,
        )
    return create_payable(
        conn,
        owner,
        description=description,
        amount=amount,
        supplier_id=party_id if party_type == "supplier" else None,
        company_id=party_id if party_type == "customer" else None,
        due_date=due_date,
        category=category,
    )


def settle_entry(
    conn: sqlite3.Connection,
    owner: str,
    type: str,
    entry_id: str,
    account_id: str,
    date: int,
    movement_id: str | None = None,
) -> str | JSONResponse:
    """Baixa a fatura inteira no caixa; devolve o id do lançamento ou o erro."""
    movement_id = movement_id or new_id()
    if type == "in":
        result = settle(conn, owner, entry_id, account_id, when=date, movement_id=movement_id)
        return result if isinstance(result, JSONResponse) else movement_id
    problem = pay_payable(conn, owner, entry_id, account_id, date, movement_id=movement_id)
    return problem or movement_id


def create_settled(
    conn: sqlite3.Connection,
    owner: str,
    *,
    account_id: str,
    date: int,
    movement_id: str | None = None,
    **entry,
) -> str | JSONResponse:
    """Fatura criada e baixada no mesmo ato."""
    entry_id = create_entry(conn, owner, due_date=date, issue_date=date, **entry)
    return settle_entry(conn, owner, entry["type"], entry_id, account_id, date, movement_id)
