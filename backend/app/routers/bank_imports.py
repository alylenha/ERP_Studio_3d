"""Extratos bancários e conciliação com o caixa.

O arquivo é lido no navegador, que aplica o perfil do banco (MercadoPago, etc.)
e manda para cá só linhas normalizadas: data, valor com sinal, descrição e uma
chave estável da linha (import_key). Aqui ficam as regras:

- as linhas vão para bank_statement_lines e NÃO mexem no saldo do caixa;
- a chave (owner, caixa, import_key) é única: reimportar o mesmo extrato, ou um
  extrato que se sobrepõe a outro, não duplica nada;
- conciliar é vincular a linha a lançamentos já baixados no caixa (mesmo caixa,
  mesmo sentido, soma igual). Fatura em aberto não concilia: primeiro a baixa;
- linha sem fatura nenhuma (tarifa, rendimento) pode gerar a fatura já baixada;
- importações antigas criavam o lançamento direto no caixa. Quando ele repete um
  lançamento que já existia, dá para juntar os dois.
"""

from __future__ import annotations

import sqlite3
import time
import uuid
from typing import Any

from fastapi import APIRouter, Depends, Query, Request
from fastapi.responses import JSONResponse

from ..auth import current_user
from ..db import db_dep
from ..entries import create_settled
from ._common import confirmed, finite_float, json_body, text

router = APIRouter()

MAX_LINES = 2000
DAY_MS = 24 * 60 * 60 * 1000
# Sugestão de vínculo: mesmo valor e até 5 dias entre a baixa e o extrato.
SUGGEST_WINDOW_MS = 5 * DAY_MS
# Repetição da importação antiga: até 1 dia e meio (datas sem hora).
DUPLICATE_WINDOW_MS = 36 * 60 * 60 * 1000
CENT = 0.005
PROFILES = {"mercadopago", "c6", "generic"}


def _now() -> int:
    return int(time.time() * 1000)


def _error(message: str, status: int = 400, **extra: Any) -> JSONResponse:
    return JSONResponse({"error": message, **extra}, status_code=status)


def map_import(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "cashAccountId": row["cash_account_id"],
        "profile": row["profile"],
        "fileName": row["file_name"],
        "fileHash": row["file_hash"],
        "periodStart": row["period_start"],
        "periodEnd": row["period_end"],
        "lineCount": row["line_count"],
        "importedCount": row["imported_count"],
        "skippedCount": row["skipped_count"],
        "totalIn": row["total_in"],
        "totalOut": row["total_out"],
        "createdAt": row["created_at"],
    }


IMPORT_COLUMNS = (
    "id, cash_account_id, profile, file_name, file_hash, period_start, period_end, "
    "line_count, imported_count, skipped_count, total_in, total_out, created_at"
)


def _account_exists(conn: sqlite3.Connection, account_id: Any, owner: str) -> bool:
    if not isinstance(account_id, str) or not account_id:
        return False
    return (
        conn.execute(
            "SELECT 1 FROM cash_accounts WHERE id = ? AND owner_sub = ?", (account_id, owner)
        ).fetchone()
        is not None
    )


def _key(raw: Any) -> str | None:
    if not isinstance(raw, str):
        return None
    key = raw.strip()
    return key if 0 < len(key) <= 200 else None


def _amount(raw: Any) -> float | None:
    try:
        value = finite_float(raw)
    except (TypeError, ValueError):
        return None
    return value if value != 0 else None


def _date(raw: Any) -> int | None:
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        return None
    return int(raw)


@router.get("/api/bank-imports")
def list_imports(
    account_id: str | None = Query(default=None),
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    query = f"SELECT {IMPORT_COLUMNS} FROM bank_imports WHERE owner_sub = ?"
    params: list[Any] = [user["sub"]]
    if account_id:
        query += " AND cash_account_id = ?"
        params.append(account_id)
    query += " ORDER BY created_at DESC, id DESC"
    # Importação antiga: quantos lançamentos ela criou direto no caixa (saem ao desfazer).
    created = {
        row["import_batch_id"]: row["total"]
        for row in conn.execute(
            "SELECT import_batch_id, COUNT(*) AS total FROM cash_movements "
            "WHERE owner_sub = ? AND import_batch_id IS NOT NULL GROUP BY import_batch_id",
            (user["sub"],),
        )
    }
    return {
        "bank_imports": [
            {**map_import(row), "createdMovements": created.get(row["id"], 0)}
            for row in conn.execute(query, params).fetchall()
        ]
    }


def _signed(movement: sqlite3.Row) -> float:
    amount = float(movement["amount"] or 0)
    return -amount if movement["type"] == "out" else amount


def _align(lines: list, movements: list, window: int) -> dict[str, str]:
    """Pares em ordem de data: o maior número possível e, no empate, os mais próximos."""
    # best[j] = (-pares, distância total, pares) usando as linhas vistas e j lançamentos.
    best: list[tuple] = [(0, 0, None)] * (len(movements) + 1)
    for line in lines:
        row = [best[0]]
        for j, movement in enumerate(movements, start=1):
            option = min(best[j], row[j - 1], key=lambda item: item[:2])
            distance = abs(movement["date"] - line["date"])
            if distance <= window:
                count, total, chain = best[j - 1]
                paired = (count - 1, total + distance, (line["id"], movement["id"], chain))
                option = min(option, paired, key=lambda item: item[:2])
            row.append(option)
        best = row
    pairs: dict[str, str] = {}
    chain = best[-1][2]
    while chain:
        line_id, movement_id, chain = chain
        pairs[line_id] = movement_id
    return pairs


def closest_pairs(lines: list, movements: list, window: int) -> dict[str, str]:
    """Casa linha e lançamento de mesmo valor e datas próximas, um para um.

    Devolve {id da linha: id do lançamento}. Valores que se repetem (rendimento
    diário) são casados em ordem de data, para um não tomar o par do outro.
    """
    groups: dict[int, tuple[list, list]] = {}
    for line in lines:
        groups.setdefault(round(line["amount"] * 100), ([], []))[0].append(line)
    for movement in movements:
        cents = round(_signed(movement) * 100)
        if cents in groups:
            groups[cents][1].append(movement)
    pairs: dict[str, str] = {}
    for group_lines, group_movements in groups.values():
        pairs.update(
            _align(
                sorted(group_lines, key=lambda item: item["date"]),
                sorted(group_movements, key=lambda item: item["date"]),
                window,
            )
        )
    return pairs


def _duplicates(conn: sqlite3.Connection, owner: str, account_id: str) -> list[dict]:
    """Lançamentos criados pela importação antiga que repetem outro do caixa."""
    imported = conn.execute(
        """SELECT m.bank_line_id AS id, m.id AS movement_id, m.description, m.date, l.amount
             FROM cash_movements m
             JOIN bank_statement_lines l ON l.id = m.bank_line_id AND l.owner_sub = m.owner_sub
            WHERE m.owner_sub = ? AND m.cash_account_id = ? AND m.import_batch_id IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM invoice_settlements s
                              WHERE s.owner_sub = m.owner_sub AND s.cash_movement_id = m.id)
              AND NOT EXISTS (SELECT 1 FROM payables p WHERE p.owner_sub = m.owner_sub
                              AND (p.cash_movement_id = m.id OR p.refund_movement_id = m.id))""",
        (owner, account_id),
    ).fetchall()
    others = conn.execute(
        "SELECT id, type, amount, description, date FROM cash_movements WHERE owner_sub = ? "
        "AND cash_account_id = ? AND bank_line_id IS NULL AND import_batch_id IS NULL",
        (owner, account_id),
    ).fetchall()
    pairs = closest_pairs(imported, others, DUPLICATE_WINDOW_MS)
    kept = {row["id"]: row for row in others}
    return [
        {
            "lineId": row["id"],
            "amount": row["amount"],
            "removeId": row["movement_id"],
            "removeDescription": row["description"],
            "removeDate": row["date"],
            "keepId": pairs[row["id"]],
            "keepDescription": kept[pairs[row["id"]]]["description"],
            "keepDate": kept[pairs[row["id"]]]["date"],
        }
        for row in sorted(imported, key=lambda item: item["date"])
        if row["id"] in pairs
    ]


@router.get("/api/bank-lines")
def list_lines(
    account_id: str = Query(),
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    """Linhas do extrato do caixa, com o que já está vinculado e as sugestões."""
    owner = user["sub"]
    if not _account_exists(conn, account_id, owner):
        return _error("Caixa não encontrado.", 404)
    lines = conn.execute(
        "SELECT id, bank_import_id, date, amount, description, counterparty, category "
        "FROM bank_statement_lines WHERE owner_sub = ? AND cash_account_id = ? "
        "ORDER BY date DESC, created_at DESC, id DESC",
        (owner, account_id),
    ).fetchall()
    movements = conn.execute(
        "SELECT id, type, amount, date, bank_line_id FROM cash_movements "
        "WHERE owner_sub = ? AND cash_account_id = ?",
        (owner, account_id),
    ).fetchall()
    linked: dict[str, list[str]] = {}
    for movement in movements:
        if movement["bank_line_id"]:
            linked.setdefault(movement["bank_line_id"], []).append(movement["id"])
    suggested = closest_pairs(
        [line for line in lines if line["id"] not in linked],
        [movement for movement in movements if not movement["bank_line_id"]],
        SUGGEST_WINDOW_MS,
    )
    return {
        "bank_lines": [
            {
                "id": line["id"],
                "bankImportId": line["bank_import_id"],
                "date": line["date"],
                "amount": line["amount"],
                "description": line["description"],
                "counterparty": line["counterparty"],
                "category": line["category"],
                "movementIds": linked.get(line["id"], []),
                "suggestedMovementId": suggested.get(line["id"]),
            }
            for line in lines
        ],
        "duplicates": _duplicates(conn, owner, account_id),
    }


@router.post("/api/bank-imports")
async def commit_import(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    """Guarda as linhas do extrato para conciliar. O caixa não muda."""
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return _error("Dados inválidos.")
    owner = user["sub"]
    account_id = body.get("cash_account_id")
    if not _account_exists(conn, account_id, owner):
        return _error("Selecione um caixa.")
    profile = body.get("profile") if body.get("profile") in PROFILES else "generic"
    lines = body.get("lines")
    if not isinstance(lines, list) or not lines:
        return _error("O extrato não tem lançamentos.")
    if len(lines) > MAX_LINES:
        return _error(f"O extrato passa de {MAX_LINES} linhas. Divida o arquivo.")

    # Valida tudo antes de gravar: ou o extrato entra inteiro, ou nada entra.
    clean: dict[str, dict] = {}
    for number, line in enumerate(lines, start=1):
        if not isinstance(line, dict):
            return _error(f"Linha {number}: dados inválidos.", line=number)
        key = _key(line.get("key"))
        amount = _amount(line.get("amount"))
        date = _date(line.get("date"))
        description = text(line.get("description"))
        if key is None or amount is None or date is None or not description:
            return _error(f"Linha {number}: data, valor ou descrição inválidos.", line=number)
        clean.setdefault(
            key,
            {
                "amount": round(amount, 2),
                "date": date,
                "description": description[:200],
                "counterparty": (text(line.get("counterparty")) or "")[:200] or None,
                "category": (text(line.get("category")) or "")[:80] or None,
            },
        )
    known = {
        row["import_key"]
        for row in conn.execute(
            "SELECT import_key FROM bank_statement_lines WHERE owner_sub = ? AND cash_account_id = ?",
            (owner, account_id),
        )
    }
    fresh = {key: line for key, line in clean.items() if key not in known}
    skipped = len(clean) - len(fresh)
    if not fresh:
        return {"bank_import": None, "imported": 0, "skipped": skipped}

    batch_id = str(uuid.uuid4())
    now = _now()
    for key, line in fresh.items():
        conn.execute(
            """INSERT INTO bank_statement_lines
               (id, owner_sub, cash_account_id, bank_import_id, import_key, date, amount,
                description, counterparty, category, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                str(uuid.uuid4()),
                owner,
                account_id,
                batch_id,
                key,
                line["date"],
                line["amount"],
                line["description"],
                line["counterparty"],
                line["category"],
                now,
            ),
        )
    dates = [line["date"] for line in clean.values()]
    file_name = body.get("file_name")
    file_hash = body.get("file_hash")
    conn.execute(
        """INSERT INTO bank_imports
           (id, owner_sub, cash_account_id, profile, file_name, file_hash, period_start,
            period_end, line_count, imported_count, skipped_count, total_in, total_out, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        (
            batch_id,
            owner,
            account_id,
            profile,
            file_name.strip()[:200] if isinstance(file_name, str) else None,
            file_hash[:128] if isinstance(file_hash, str) and file_hash else None,
            min(dates),
            max(dates),
            len(lines),
            len(fresh),
            skipped,
            round(sum(line["amount"] for line in fresh.values() if line["amount"] > 0), 2),
            round(-sum(line["amount"] for line in fresh.values() if line["amount"] < 0), 2),
            now,
        ),
    )
    row = conn.execute(
        f"SELECT {IMPORT_COLUMNS} FROM bank_imports WHERE id = ?", (batch_id,)
    ).fetchone()
    return JSONResponse(
        {"bank_import": map_import(row), "imported": len(fresh), "skipped": skipped},
        status_code=201,
    )


# ---------------------------------------------------------- conciliação


def _pending_line(
    conn: sqlite3.Connection, owner: str, line_id: Any
) -> tuple[sqlite3.Row | None, JSONResponse | None]:
    line = conn.execute(
        "SELECT id, cash_account_id, date, amount, description, category "
        "FROM bank_statement_lines WHERE id = ? AND owner_sub = ?",
        (line_id if isinstance(line_id, str) else "", owner),
    ).fetchone()
    if line is None:
        return None, _error("Linha do extrato não encontrada. Atualize a tela.", 404)
    if conn.execute(
        "SELECT 1 FROM cash_movements WHERE owner_sub = ? AND bank_line_id = ? LIMIT 1",
        (owner, line["id"]),
    ).fetchone():
        return None, _error(f'"{line["description"]}" já está conciliada.', 409)
    return line, None


def _link(
    conn: sqlite3.Connection, owner: str, line: sqlite3.Row, movement_ids: Any
) -> JSONResponse | None:
    ids = list(dict.fromkeys(movement_ids)) if isinstance(movement_ids, list) else []
    if not ids or not all(isinstance(item, str) for item in ids):
        return _error("Escolha o lançamento do caixa que corresponde à linha do extrato.")
    total = 0.0
    for movement_id in ids:
        movement = conn.execute(
            "SELECT cash_account_id, type, amount, description, bank_line_id FROM cash_movements "
            "WHERE id = ? AND owner_sub = ?",
            (movement_id, owner),
        ).fetchone()
        if movement is None:
            return _error(
                "Só dá para conciliar com lançamento já baixado no caixa. "
                "Dê baixa na fatura primeiro.",
                409,
            )
        if movement["bank_line_id"]:
            return _error(f'"{movement["description"]}" já está conciliado com outra linha.', 409)
        if movement["cash_account_id"] != line["cash_account_id"]:
            return _error(f'"{movement["description"]}" é de outro caixa.', 409)
        if (movement["type"] == "in") != (line["amount"] > 0):
            return _error("Entrada só concilia com entrada, e saída com saída.", 409)
        total += _signed(movement)
    if abs(total - line["amount"]) > CENT:
        return _error(
            "A soma dos lançamentos não bate com o valor da linha do extrato.", 409
        )
    for movement_id in ids:
        conn.execute(
            "UPDATE cash_movements SET bank_line_id = ? WHERE id = ? AND owner_sub = ?",
            (line["id"], movement_id, owner),
        )
    return None


async def _items(request: Request, key: str) -> list[dict] | None:
    body: Any = await json_body(request)
    items = body.get(key) if isinstance(body, dict) else None
    if not isinstance(items, list) or not 0 < len(items) <= MAX_LINES:
        return None
    return items if all(isinstance(item, dict) for item in items) else None


@router.post("/api/bank-lines/reconcile")
async def reconcile_lines(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    """{links: [{line_id, movement_ids}]}: tudo ou nada."""
    links = await _items(request, "links")
    if links is None:
        return _error("Escolha ao menos uma linha para conciliar.")
    owner = user["sub"]
    for item in links:
        line, problem = _pending_line(conn, owner, item.get("line_id"))
        problem = problem or _link(conn, owner, line, item.get("movement_ids"))
        if problem:
            conn.rollback()
            return problem
    return {"ok": True, "reconciled": len(links)}


@router.post("/api/bank-lines/{line_id}/unreconcile")
def unreconcile_line(
    line_id: str,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    released = conn.execute(
        "UPDATE cash_movements SET bank_line_id = NULL WHERE owner_sub = ? AND bank_line_id = ?",
        (user["sub"], line_id),
    ).rowcount
    if not released:
        return _error("Esta linha não está conciliada.", 409)
    return {"ok": True, "released": released}


@router.post("/api/bank-lines/settle")
async def settle_lines(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    """Linhas sem fatura: cria a conta (a pagar ou a receber), baixa e concilia.

    {lines: [{line_id, party_type, party_id, category, description}]}: tudo ou nada.
    """
    items = await _items(request, "lines")
    if items is None:
        return _error("Escolha ao menos uma linha.")
    owner = user["sub"]
    tables = {"customer": "companies", "supplier": "suppliers"}
    for item in items:
        line, problem = _pending_line(conn, owner, item.get("line_id"))
        if problem:
            conn.rollback()
            return problem
        table = tables.get(item.get("party_type"))
        party_id = item.get("party_id")
        if (
            not table
            or not isinstance(party_id, str)
            or conn.execute(
                f"SELECT 1 FROM {table} WHERE id = ? AND owner_sub = ?", (party_id, owner)
            ).fetchone()
            is None
        ):
            conn.rollback()
            return _error(f'Escolha o cliente ou fornecedor de "{line["description"]}".')
        result = create_settled(
            conn,
            owner,
            type="in" if line["amount"] > 0 else "out",
            amount=abs(line["amount"]),
            description=(text(item.get("description")) or line["description"])[:200],
            category=(text(item.get("category")) or line["category"] or "")[:80] or None,
            party_type=item["party_type"],
            party_id=party_id,
            account_id=line["cash_account_id"],
            date=line["date"],
        )
        problem = (
            result if isinstance(result, JSONResponse) else _link(conn, owner, line, [result])
        )
        if problem:
            conn.rollback()
            return problem
    return JSONResponse({"ok": True, "settled": len(items)}, status_code=201)


@router.post("/api/bank-lines/merge-duplicates")
async def merge_duplicates(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    """Junta o lançamento da importação antiga com o que ele repete.

    {cash_account_id, line_ids, confirmation: "apagar"}: apaga o criado pela
    importação e concilia a linha do extrato com o que já existia.
    """
    body: Any = await json_body(request)
    if not isinstance(body, dict) or not confirmed(body):
        return _error("Confirme a remoção dos lançamentos repetidos.")
    owner = user["sub"]
    wanted = body.get("line_ids")
    if not isinstance(wanted, list) or not wanted:
        return _error("Escolha ao menos um lançamento repetido.")
    found = {
        item["lineId"]: item
        for item in _duplicates(conn, owner, str(body.get("cash_account_id") or ""))
    }
    if any(line_id not in found for line_id in wanted):
        return _error("A lista de repetidos mudou. Atualize a tela.", 409)
    for line_id in dict.fromkeys(wanted):
        pair = found[line_id]
        conn.execute(
            "DELETE FROM cash_movements WHERE id = ? AND owner_sub = ?", (pair["removeId"], owner)
        )
        conn.execute(
            "UPDATE cash_movements SET bank_line_id = ? WHERE id = ? AND owner_sub = ?",
            (line_id, pair["keepId"], owner),
        )
    return {"ok": True, "merged": len(set(wanted))}


@router.delete("/api/bank-imports/{import_id}")
def undo_import(
    import_id: str,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    owner = user["sub"]
    batch = conn.execute(
        "SELECT id FROM bank_imports WHERE id = ? AND owner_sub = ?", (import_id, owner)
    ).fetchone()
    if batch is None:
        return _error("Importação não encontrada.", 404)
    locked = conn.execute(
        """SELECT COUNT(*) AS total FROM cash_movements m
           WHERE m.owner_sub = ? AND m.import_batch_id = ? AND (
             EXISTS (SELECT 1 FROM invoice_settlements s
                     WHERE s.owner_sub = m.owner_sub AND s.cash_movement_id = m.id)
             OR EXISTS (SELECT 1 FROM payables p WHERE p.owner_sub = m.owner_sub
                        AND (p.cash_movement_id = m.id OR p.refund_movement_id = m.id)))""",
        (owner, import_id),
    ).fetchone()["total"]
    if locked:
        return _error(
            f"{locked} lançamento(s) desta importação já viraram baixa de fatura ou "
            "pagamento de conta. Desfaça esses vínculos antes.",
            409,
        )
    # As faturas e baixas continuam; só o vínculo com o extrato é desfeito.
    conn.execute(
        "UPDATE cash_movements SET bank_line_id = NULL WHERE owner_sub = ? AND bank_line_id IN "
        "(SELECT id FROM bank_statement_lines WHERE owner_sub = ? AND bank_import_id = ?)",
        (owner, owner, import_id),
    )
    lines = conn.execute(
        "DELETE FROM bank_statement_lines WHERE owner_sub = ? AND bank_import_id = ?",
        (owner, import_id),
    ).rowcount
    # Importação antiga: os lançamentos que ela criou direto no caixa saem junto.
    removed = conn.execute(
        "DELETE FROM cash_movements WHERE owner_sub = ? AND import_batch_id = ?",
        (owner, import_id),
    ).rowcount
    conn.execute("DELETE FROM bank_imports WHERE id = ? AND owner_sub = ?", (import_id, owner))
    return {"ok": True, "lines": lines, "removed": removed}
