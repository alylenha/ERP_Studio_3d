"""Caixas e lançamentos: CRUD, exportação e importação de CSV.

Nenhum lançamento nasce solto: ele é a baixa de uma conta a receber (invoices)
ou de uma conta a pagar (payables). Ver ..entries.
"""

from __future__ import annotations

import csv
import io
import re
import sqlite3
import time
import uuid
from typing import Any

from fastapi import APIRouter, Depends, Query, Request, Response
from fastapi.responses import JSONResponse

from ..auth import current_user
from ..db import db_dep
from ..entries import create_entry, create_settled, settle_entry
from ..reconcile import LOCKED_MESSAGE, is_reconciled, reconciled_count
from ._common import finite_float, json_body
from .payables import movement_locked_by_payable

router = APIRouter()

OUT_TYPES = {"out", "saida", "saída", "despesa", "debito", "débito"}
SUPPLIER_TYPES = {"supplier", "fornecedor"}


def _now() -> int:
    return int(time.time() * 1000)


def map_account(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "name": row["name"],
        "description": row["description"],
        "openingBalance": row["opening_balance"],
        "balance": row["opening_balance"] + float(row["movement_total"] or 0),
        "movementCount": int(row["movement_count"] or 0),
        "active": bool(row["active"]),
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


def map_movement(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "cashAccountId": row["cash_account_id"],
        "type": "out" if row["type"] == "out" else "in",
        "amount": row["amount"],
        "description": row["description"],
        "category": row["category"],
        "partyType": "supplier" if row["party_type"] == "supplier" else "customer",
        "partyId": row["party_id"],
        "date": row["date"],
        "bankLineId": row["bank_line_id"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


def _error(message: str, status: int = 400) -> JSONResponse:
    return JSONResponse({"error": message}, status_code=status)


def _account_exists(conn: sqlite3.Connection, account_id: str, owner: str) -> bool:
    row = conn.execute(
        "SELECT id FROM cash_accounts WHERE id = ? AND owner_sub = ?",
        (account_id, owner),
    ).fetchone()
    return row is not None


def _party_exists(conn: sqlite3.Connection, party_type: str, party_id: str, owner: str) -> bool:
    table = "companies" if party_type == "customer" else "suppliers"
    row = conn.execute(
        f"SELECT id FROM {table} WHERE id = ? AND owner_sub = ?", (party_id, owner)
    ).fetchone()
    return row is not None


# ---------------------------------------------------------------- caixas


@router.get("/api/cash-accounts")
def list_accounts(conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)):
    rows = conn.execute(
        """
        SELECT a.id, a.name, a.description, a.opening_balance, a.active,
               a.created_at, a.updated_at,
               COALESCE(SUM(CASE WHEN m.type = 'in' THEN m.amount
                                 WHEN m.type = 'out' THEN -m.amount ELSE 0 END), 0) AS movement_total,
               COUNT(m.id) AS movement_count
        FROM cash_accounts a
        LEFT JOIN cash_movements m
               ON m.cash_account_id = a.id AND m.owner_sub = a.owner_sub
        WHERE a.owner_sub = ?
        GROUP BY a.id
        ORDER BY a.created_at ASC, a.id ASC
        """,
        (user["sub"],),
    ).fetchall()
    return {"cash_accounts": [map_account(row) for row in rows]}


@router.post("/api/cash-accounts")
async def create_account(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return _error("Dados inválidos.")
    name = body.get("name")
    if not isinstance(name, str) or not name.strip():
        return _error("Informe o nome do caixa.")
    raw_opening = body.get("opening_balance", body.get("openingBalance", 0))
    try:
        opening = finite_float(raw_opening or 0)
    except (TypeError, ValueError):
        opening = 0.0
    now = _now()
    account_id = str(uuid.uuid4())
    conn.execute(
        """INSERT INTO cash_accounts
           (id, owner_sub, name, description, opening_balance, active, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 1, ?, ?)""",
        (account_id, user["sub"], name.strip(), body.get("description") or None, opening, now, now),
    )
    return JSONResponse(
        {
            "cash_account": {
                "id": account_id,
                "name": name.strip(),
                "description": body.get("description") or None,
                "openingBalance": opening,
                "balance": opening,
                "movementCount": 0,
                "active": True,
                "createdAt": now,
                "updatedAt": now,
            }
        },
        status_code=201,
    )


@router.patch("/api/cash-accounts/{account_id}")
async def update_account(
    account_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return _error("Dados inválidos.")

    sets: list[str] = []
    values: list[Any] = []

    if "name" in body:
        name = body["name"].strip() if isinstance(body["name"], str) else ""
        if not name:
            return _error("Informe o nome do caixa.")
        sets.append("name = ?")
        values.append(name)
    if "description" in body:
        description = body["description"].strip() if isinstance(body["description"], str) else ""
        sets.append("description = ?")
        values.append(description or None)
    opening = body.get("opening_balance", body.get("openingBalance"))
    if opening is not None:
        try:
            parsed = finite_float(opening)
        except (TypeError, ValueError):
            return _error("Saldo inicial inválido.")
        sets.append("opening_balance = ?")
        values.append(parsed)
    if "active" in body:
        sets.append("active = ?")
        values.append(0 if body["active"] in (False, 0, "0") else 1)
    if not sets:
        return _error("Nada para atualizar.")

    sets.append("updated_at = ?")
    values.extend([_now(), account_id, user["sub"]])
    cursor = conn.execute(
        f"UPDATE cash_accounts SET {', '.join(sets)} WHERE id = ? AND owner_sub = ?", values
    )
    if cursor.rowcount == 0:
        return _error("Caixa não encontrado.", 404)
    return {"ok": True}


@router.delete("/api/cash-accounts/{account_id}")
def delete_account(
    account_id: str,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    used = conn.execute(
        "SELECT id FROM cash_movements WHERE cash_account_id = ? AND owner_sub = ? LIMIT 1",
        (account_id, user["sub"]),
    ).fetchone()
    if used:
        return _error("Remova os lançamentos deste caixa antes de excluí-lo.", 409)
    cursor = conn.execute(
        "DELETE FROM cash_accounts WHERE id = ? AND owner_sub = ?", (account_id, user["sub"])
    )
    if cursor.rowcount == 0:
        return _error("Caixa não encontrado.", 404)
    return {"ok": True}


# ------------------------------------------------------------ lançamentos

MOVEMENT_COLUMNS = (
    "id, cash_account_id, type, amount, description, category, "
    "party_type, party_id, date, bank_line_id, created_at, updated_at"
)


@router.get("/api/cash-movements")
def list_movements(
    account_id: str | None = Query(default=None),
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    query = f"SELECT {MOVEMENT_COLUMNS} FROM cash_movements WHERE owner_sub = ?"
    params: list[Any] = [user["sub"]]
    if account_id:
        query += " AND cash_account_id = ?"
        params.append(account_id)
    query += " ORDER BY date DESC, created_at DESC, id DESC"
    rows = conn.execute(query, params).fetchall()
    return {"cash_movements": [map_movement(row) for row in rows]}


def _validate_movement(
    body: Any, conn: sqlite3.Connection, user: dict, *, needs_account: bool = True
) -> tuple[dict | None, JSONResponse | None]:
    if not isinstance(body, dict):
        return None, _error("Dados inválidos.")
    movement_type = body.get("type")
    if movement_type not in ("in", "out"):
        return None, _error("O tipo deve ser entrada ou saída.")
    try:
        amount = finite_float(body.get("amount"))
    except (TypeError, ValueError):
        return None, _error("O valor deve ser maior que zero.")
    if amount <= 0:
        return None, _error("O valor deve ser maior que zero.")
    description = body.get("description")
    description = description.strip() if isinstance(description, str) else ""
    if not description:
        return None, _error("Informe uma descrição.")
    account_id = body.get("cash_account_id")
    if not account_id and needs_account:
        return None, _error("Selecione um caixa.")
    if account_id and not _account_exists(conn, account_id, user["sub"]):
        return None, _error("Caixa não encontrado.")
    party_type = body.get("party_type")
    if party_type not in ("customer", "supplier"):
        return None, _error("Vincule a movimentação a um cliente ou fornecedor.")
    party_id = body.get("party_id")
    if not party_id or not _party_exists(conn, party_type, party_id, user["sub"]):
        return None, _error("Cliente ou fornecedor não encontrado.")
    return {
        "cash_account_id": account_id,
        "type": movement_type,
        "amount": amount,
        "description": description,
        "category": body.get("category") or None,
        "party_type": party_type,
        "party_id": party_id,
        "date": int(body["date"]) if isinstance(body.get("date"), (int, float)) else _now(),
    }, None


@router.post("/api/cash-movements")
async def create_movement(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    data, problem = _validate_movement(await json_body(request), conn, user)
    if problem:
        return problem
    movement_id = create_settled(
        conn,
        user["sub"],
        type=data["type"],
        amount=data["amount"],
        description=data["description"],
        category=data["category"],
        party_type=data["party_type"],
        party_id=data["party_id"],
        account_id=data["cash_account_id"],
        date=data["date"],
    )
    if isinstance(movement_id, JSONResponse):
        conn.rollback()
        return movement_id
    row = conn.execute(
        f"SELECT {MOVEMENT_COLUMNS} FROM cash_movements WHERE id = ? AND owner_sub = ?",
        (movement_id, user["sub"]),
    ).fetchone()
    return JSONResponse({"cash_movement": map_movement(row)}, status_code=201)


@router.post("/api/finance-entries")
async def create_finance_entry(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    """Novo lançamento: cria a conta a receber ("in") ou a pagar ("out").

    Sem `cash_account_id` a conta fica em aberto; com ele, já é baixada na data
    informada em `date`.
    """
    body: Any = await json_body(request)
    data, problem = _validate_movement(body, conn, user, needs_account=False)
    if problem:
        return problem
    due = body.get("due_date")
    account_id = data["cash_account_id"]
    due_date = int(due) if isinstance(due, (int, float)) and not isinstance(due, bool) else None
    entry_id = create_entry(
        conn,
        user["sub"],
        type=data["type"],
        amount=data["amount"],
        description=data["description"],
        category=data["category"],
        party_type=data["party_type"],
        party_id=data["party_id"],
        due_date=due_date or data["date"],
        issue_date=data["date"] if account_id else None,
    )
    movement_id = None
    if account_id:
        movement_id = settle_entry(
            conn, user["sub"], data["type"], entry_id, account_id, data["date"]
        )
        if isinstance(movement_id, JSONResponse):
            conn.rollback()
            return movement_id
    return JSONResponse(
        {
            "ok": True,
            "kind": "receivable" if data["type"] == "in" else "payable",
            "id": entry_id,
            "movement_id": movement_id,
        },
        status_code=201,
    )


def _linked_change_problem(
    conn: sqlite3.Connection, owner: str, movement_id: str, current: sqlite3.Row, data: dict
) -> JSONResponse | None:
    """Lançamento ligado a fatura ou conta a pagar: valor e tipo pertencem à origem.

    Data, caixa, descrição e categoria continuam editáveis.
    """
    same_type = data["type"] == current["type"]
    same_amount = abs(data["amount"] - float(current["amount"] or 0)) <= 0.005
    same_account = data["cash_account_id"] == current["cash_account_id"]
    if current["bank_line_id"] and not (same_type and same_amount and same_account):
        return _error(LOCKED_MESSAGE, 409)
    same_party = (data["party_type"], data["party_id"]) == (current["party_type"], current["party_id"])
    settlement = conn.execute(
        "SELECT 1 FROM invoice_settlements WHERE cash_movement_id = ? AND owner_sub = ? LIMIT 1",
        (movement_id, owner),
    ).fetchone()
    if settlement and not (same_type and same_amount and same_party):
        return _error(
            "Este lançamento é uma baixa de fatura. Para mudar valor, tipo ou cliente, "
            "estorne a baixa e receba de novo.",
            409,
        )
    refund = conn.execute(
        "SELECT 1 FROM payables WHERE refund_movement_id = ? AND owner_sub = ? LIMIT 1",
        (movement_id, owner),
    ).fetchone()
    if refund and not (same_type and same_amount):
        return _error("Este lançamento é o estorno de uma conta a pagar: valor e tipo não mudam.", 409)
    if not same_type and movement_locked_by_payable(conn, owner, movement_id):
        return _error("Este lançamento é o pagamento de uma conta a pagar: o tipo não muda.", 409)
    return None


@router.patch("/api/cash-movements/{movement_id}")
async def update_movement(
    movement_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    data, problem = _validate_movement(await json_body(request), conn, user)
    if problem:
        return problem
    current = conn.execute(
        "SELECT type, amount, party_type, party_id, cash_account_id, bank_line_id FROM cash_movements WHERE id = ? AND owner_sub = ?",
        (movement_id, user["sub"]),
    ).fetchone()
    if current is None:
        return _error("Lançamento não encontrado.", 404)
    problem = _linked_change_problem(conn, user["sub"], movement_id, current, data)
    if problem:
        return problem
    cursor = conn.execute(
        """UPDATE cash_movements
              SET cash_account_id = ?, type = ?, amount = ?, description = ?, category = ?,
                  party_type = ?, party_id = ?, date = ?, updated_at = ?
            WHERE id = ? AND owner_sub = ?""",
        (
            data["cash_account_id"],
            data["type"],
            data["amount"],
            data["description"],
            data["category"],
            data["party_type"],
            data["party_id"],
            data["date"],
            _now(),
            movement_id,
            user["sub"],
        ),
    )
    if cursor.rowcount == 0:
        return _error("Lançamento não encontrado.", 404)
    # Pagamento de conta a pagar: o valor da conta (e da compra) acompanha.
    conn.execute(
        "UPDATE payables SET amount = ? WHERE cash_movement_id = ? AND owner_sub = ?",
        (data["amount"], movement_id, user["sub"]),
    )
    conn.execute(
        "UPDATE material_lots SET total_cost = ? WHERE owner_sub = ? AND id IN "
        "(SELECT material_lot_id FROM payables WHERE cash_movement_id = ? AND owner_sub = ?)",
        (data["amount"], user["sub"], movement_id, user["sub"]),
    )
    return {"ok": True}


@router.delete("/api/cash-movements/{movement_id}")
async def delete_movement(
    movement_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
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
    if is_reconciled(conn, user["sub"], movement_id):
        return _error(LOCKED_MESSAGE, 409)
    settlement = conn.execute(
        "SELECT id FROM invoice_settlements WHERE cash_movement_id = ? AND owner_sub = ? LIMIT 1",
        (movement_id, user["sub"]),
    ).fetchone()
    if settlement:
        return _error("Este lançamento é uma baixa de fatura. Use o estorno da baixa.", 409)
    if movement_locked_by_payable(conn, user["sub"], movement_id):
        return _error(
            "Este lançamento é o pagamento (ou estorno) de uma conta a pagar. "
            "Use o estorno na aba A pagar.",
            409,
        )
    cursor = conn.execute(
        "DELETE FROM cash_movements WHERE id = ? AND owner_sub = ?", (movement_id, user["sub"])
    )
    if cursor.rowcount == 0:
        return _error("Lançamento não encontrado.", 404)
    return {"ok": True}


MAX_BULK_DELETE = 500


@router.post("/api/cash-movements/bulk-delete")
async def bulk_delete_movements(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    """Exclui vários lançamentos de uma vez (seleção com Ctrl/Shift no Fluxo).

    Mesmas regras da exclusão individual, e tudo ou nada: se algum lançamento
    for baixa de fatura ou pagamento/estorno de conta a pagar, nada é apagado.
    """
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return _error("Dados inválidos.")
    confirmation = body.get("confirmation")
    if not isinstance(confirmation, str) or confirmation.strip().lower() != "apagar":
        return _error('Digite "apagar" para confirmar a exclusão.')
    raw_ids = body.get("ids")
    if not isinstance(raw_ids, list) or not raw_ids:
        return _error("Selecione ao menos um lançamento.")
    ids = list(dict.fromkeys(item for item in raw_ids if isinstance(item, str) and item))
    if not ids or len(ids) > MAX_BULK_DELETE:
        return _error(f"Selecione de 1 a {MAX_BULK_DELETE} lançamentos.")
    owner = user["sub"]
    marks = ",".join("?" for _ in ids)
    found = {
        row["id"]
        for row in conn.execute(
            f"SELECT id FROM cash_movements WHERE owner_sub = ? AND id IN ({marks})",
            (owner, *ids),
        )
    }
    if len(found) != len(ids):
        return _error("Algum lançamento selecionado não existe mais. Atualize a tela.", 404)
    linked = reconciled_count(conn, owner, ids)
    if linked:
        return _error(
            f"{linked} lançamento(s) estão conciliados com o extrato. "
            "Desfaça a conciliação antes.",
            409,
        )
    settled = conn.execute(
        f"SELECT COUNT(DISTINCT cash_movement_id) AS total FROM invoice_settlements "
        f"WHERE owner_sub = ? AND cash_movement_id IN ({marks})",
        (owner, *ids),
    ).fetchone()["total"]
    if settled:
        return _error(
            f"{settled} lançamento(s) são baixa de fatura. Use o estorno da baixa.", 409
        )
    locked = conn.execute(
        f"SELECT COUNT(*) AS total FROM payables WHERE owner_sub = ? AND "
        f"(cash_movement_id IN ({marks}) OR refund_movement_id IN ({marks}))",
        (owner, *ids, *ids),
    ).fetchone()["total"]
    if locked:
        return _error(
            f"{locked} lançamento(s) são pagamento (ou estorno) de conta a pagar. "
            "Use o estorno na aba A pagar.",
            409,
        )
    removed = conn.execute(
        f"DELETE FROM cash_movements WHERE owner_sub = ? AND id IN ({marks})", (owner, *ids)
    ).rowcount
    return {"ok": True, "removed": removed}


# ------------------------------------------------------------------- CSV


def _csv_escape(value: Any) -> str:
    text = "" if value is None else str(value)
    if any(char in text for char in (',', '"', '\n', '\r')):
        return '"' + text.replace('"', '""') + '"'
    return text


def _export_csv(movements: list[dict]) -> str:
    header = ["ID", "Conta", "Tipo", "Valor", "Descrição", "Categoria", "Tipo Parte", "ID Parte", "Data"]
    lines = [",".join(header)]
    for movement in movements:
        lines.append(
            ",".join(
                _csv_escape(value)
                for value in (
                    movement["id"],
                    movement["cashAccountId"],
                    movement["type"],
                    movement["amount"],
                    movement["description"],
                    movement["category"] or "",
                    movement["partyType"],
                    movement["partyId"],
                    movement["date"],
                )
            )
        )
    return "\n".join(lines)


def _decode_csv(payload: bytes) -> str:
    """O Excel em português salva CSV em Windows-1252, não em UTF-8."""
    try:
        return payload.decode("utf-8-sig")
    except UnicodeDecodeError:
        return payload.decode("cp1252", "replace")


def _parse_amount(raw: str) -> float | None:
    cleaned = raw.replace("R$", "").strip().replace(" ", "")
    if not cleaned:
        return None
    if re.fullmatch(r"[+-]?[1-9]\d{0,2}(\.\d{3})+", cleaned):
        # "1.500" é mil e quinhentos (padrão brasileiro), não 1,5.
        cleaned = cleaned.replace(".", "")
    last_comma = cleaned.rfind(",")
    last_dot = cleaned.rfind(".")
    normalized = (
        cleaned.replace(".", "").replace(",", ".")
        if last_comma > last_dot
        else cleaned.replace(",", "")
    )
    try:
        return finite_float(normalized)
    except ValueError:
        return None


def _parse_date(raw: str) -> int | None:
    value = raw.strip()
    if not value:
        return None
    if value.isdigit() and len(value) >= 10:
        return int(value)
    for separator in ("/", "-", "."):
        parts = value.split(separator)
        if len(parts) == 3 and all(part.isdigit() for part in parts):
            if len(parts[0]) == 4:  # aaaa-mm-dd
                year, month, day = (int(part) for part in parts)
            else:  # dd/mm/aaaa
                day, month, year = (int(part) for part in parts)
            try:
                from datetime import datetime

                return int(datetime(year, month, day, 12).timestamp() * 1000)
            except ValueError:
                return None
    return None


def _parse_csv(text: str) -> list[dict]:
    text = text.lstrip("\ufeff")
    # O Excel em português separa as colunas com ponto e vírgula.
    first_line = next((line for line in text.splitlines() if line.strip()), "")
    delimiter = ";" if first_line.count(";") > first_line.count(",") else ","
    reader = csv.reader(io.StringIO(text), delimiter=delimiter)
    rows = [row for row in reader if any(cell.strip() for cell in row)]
    if len(rows) < 2:
        return []
    header = [cell.strip().lower() for cell in rows[0]]

    def index(*names: str) -> int:
        for name in names:
            if name in header:
                return header.index(name)
        return -1

    i_id = index("id")
    i_account = index("conta", "cash_account_id", "cashaccountid", "conta_id", "id conta")
    i_type = index("tipo", "type")
    i_amount = index("valor", "valor (r$)", "amount")
    i_description = index("descrição", "descricao", "description")
    i_category = index("categoria", "category")
    i_party_type = index("tipo parte", "party_type", "partytype")
    i_party_id = index("id parte", "party_id", "partyid")
    i_date = index("data", "date")

    def pick(row: list[str], position: int) -> str:
        return row[position].strip() if 0 <= position < len(row) else ""

    movements: list[dict] = []
    for row in rows[1:]:
        type_raw = pick(row, i_type).lower()
        party_raw = pick(row, i_party_type).lower()
        movements.append(
            {
                "id": pick(row, i_id),
                "cash_account_id": pick(row, i_account),
                "type": "out" if type_raw in OUT_TYPES else "in",
                "amount": _parse_amount(pick(row, i_amount)),
                "description": pick(row, i_description),
                "category": pick(row, i_category) or None,
                "party_type": "supplier" if party_raw in SUPPLIER_TYPES else "customer",
                "party_id": pick(row, i_party_id),
                "date": _parse_date(pick(row, i_date)),
            }
        )
    return movements


@router.get("/api/export/cash-movements/csv")
def export_cash_movements_csv(
    account_id: str | None = Query(default=None),
    cash_account_id: str | None = Query(default=None),
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    account = account_id or cash_account_id
    query = f"SELECT {MOVEMENT_COLUMNS} FROM cash_movements WHERE owner_sub = ?"
    params: list[Any] = [user["sub"]]
    if account:
        if not _account_exists(conn, account, user["sub"]):
            return _error("Caixa não encontrado.", 404)
        query += " AND cash_account_id = ?"
        params.append(account)
    query += " ORDER BY date DESC, created_at DESC, id DESC"
    rows = conn.execute(query, params).fetchall()
    movements = [map_movement(row) for row in rows]
    suffix = f"-conta-{account}" if account else ""
    return Response(
        content=_export_csv(movements),
        media_type="text/csv; charset=utf-8",
        headers={
            "Content-Disposition": f'attachment; filename="movimentos-caixa{suffix}.csv"',
            "Cache-Control": "private, no-store",
        },
    )


@router.post("/api/import/cash-movements")
async def import_cash_movements(
    request: Request,
    account_id: str | None = Query(default=None),
    cash_account_id: str | None = Query(default=None),
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    owner = user["sub"]
    forced_account = account_id or cash_account_id
    if forced_account and not _account_exists(conn, forced_account, owner):
        return _error("Caixa não encontrado.", 404)

    payload = await request.body()
    movements = _parse_csv(_decode_csv(payload))
    if not movements:
        return _error("Nenhum lançamento válido encontrado no CSV.")

    fallback_company = conn.execute(
        "SELECT id FROM companies WHERE owner_sub = ? ORDER BY created_at ASC, id ASC LIMIT 1",
        (owner,),
    ).fetchone()
    fallback_supplier = conn.execute(
        "SELECT id FROM suppliers WHERE owner_sub = ? ORDER BY created_at ASC, id ASC LIMIT 1",
        (owner,),
    ).fetchone()

    now = _now()
    imported = 0
    skipped = 0
    errors: list[str] = []

    for movement in movements:
        cash_account = forced_account or movement["cash_account_id"]
        if not cash_account:
            errors.append("Linha sem caixa (Conta/cash_account_id).")
            continue
        if not forced_account and not _account_exists(conn, cash_account, owner):
            errors.append(f"Caixa não encontrado: {cash_account}")
            continue

        provided_id = movement["id"]
        if provided_id:
            existing = conn.execute(
                "SELECT id FROM cash_movements WHERE id = ? AND owner_sub = ?",
                (provided_id, owner),
            ).fetchone()
            if existing:
                skipped += 1
                continue

        amount = movement["amount"]
        description = movement["description"]
        if amount is None or amount <= 0 or not description:
            errors.append("Linha inválida (descrição ou valor).")
            continue

        party_type = movement["party_type"]
        party_id = movement["party_id"]
        party = None
        if party_id:
            table = "suppliers" if party_type == "supplier" else "companies"
            party = conn.execute(
                f"SELECT id FROM {table} WHERE id = ? AND owner_sub = ?", (party_id, owner)
            ).fetchone()
        if party is None:
            if party_type == "supplier" and fallback_supplier is not None:
                party_id = fallback_supplier["id"]
            elif fallback_company is not None:
                party_type = "customer"
                party_id = fallback_company["id"]
            elif fallback_supplier is not None:
                party_type = "supplier"
                party_id = fallback_supplier["id"]
        if not party_id:
            errors.append("Nenhum cliente/fornecedor disponível para vincular o lançamento.")
            continue

        # Histórico já realizado: entra como fatura criada e baixada.
        result = create_settled(
            conn,
            owner,
            type=movement["type"],
            amount=amount,
            description=description,
            category=movement["category"],
            party_type=party_type,
            party_id=party_id,
            account_id=cash_account,
            date=movement["date"] or now,
            movement_id=provided_id or None,
        )
        if isinstance(result, JSONResponse):
            conn.rollback()
            return result
        imported += 1

    if not imported and not skipped:
        return _error("Não foi possível importar lançamentos.")
    return {"imported": imported, "skipped": skipped, "errors": errors[:10]}
