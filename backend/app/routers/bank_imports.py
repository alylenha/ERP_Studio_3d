"""Importação de extratos bancários (XLSX/CSV) para os caixas.

O arquivo é lido no navegador, que aplica o perfil do banco (MercadoPago,
etc.) e manda para cá só linhas normalizadas: data, valor com sinal,
descrição e uma chave estável da linha (import_key). Aqui ficam as regras:

- os lançamentos vão para cash_movements (o mesmo fluxo de caixa de sempre);
- a chave (owner, caixa, import_key) é única: reimportar o mesmo extrato, ou
  um extrato que se sobrepõe a outro, não duplica nada;
- a prévia aponta lançamentos manuais parecidos (mesmo valor, tipo e data
  próxima) para a pessoa decidir se já estão no caixa;
- cada importação fica registrada em bank_imports e pode ser desfeita
  enquanto nenhum lançamento dela tiver virado baixa de fatura ou pagamento.

Paridade: src/worker/bank-imports.ts.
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
from ._common import finite_float, json_body

router = APIRouter()

MAX_LINES = 2000
# Lançamento manual "parecido": mesmo caixa, tipo e valor, até 1 dia e meio de
# diferença (datas sem hora entram ao meio-dia).
SIMILAR_WINDOW_MS = 36 * 60 * 60 * 1000
PROFILES = {"mercadopago", "generic"}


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


def _existing_keys(conn: sqlite3.Connection, owner: str, account_id: str) -> set[str]:
    rows = conn.execute(
        "SELECT import_key FROM cash_movements "
        "WHERE owner_sub = ? AND cash_account_id = ? AND import_key IS NOT NULL",
        (owner, account_id),
    ).fetchall()
    return {row["import_key"] for row in rows}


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
    return {"bank_imports": [map_import(row) for row in conn.execute(query, params).fetchall()]}


@router.post("/api/bank-imports/preview")
async def preview_import(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return _error("Dados inválidos.")
    owner = user["sub"]
    account_id = body.get("cash_account_id")
    if not _account_exists(conn, account_id, owner):
        return _error("Selecione um caixa.")
    lines = body.get("lines")
    if not isinstance(lines, list) or not lines:
        return _error("O extrato não tem lançamentos.")
    if len(lines) > MAX_LINES:
        return _error(f"O extrato passa de {MAX_LINES} linhas. Divida o arquivo.")

    previous = None
    file_hash = body.get("file_hash")
    if isinstance(file_hash, str) and file_hash:
        row = conn.execute(
            f"SELECT {IMPORT_COLUMNS} FROM bank_imports "
            "WHERE owner_sub = ? AND cash_account_id = ? AND file_hash = ? "
            "ORDER BY created_at DESC LIMIT 1",
            (owner, account_id, file_hash),
        ).fetchone()
        previous = map_import(row) if row else None

    keys = _existing_keys(conn, owner, account_id)
    manual = [
        dict(row)
        for row in conn.execute(
            "SELECT id, type, amount, description, date FROM cash_movements "
            "WHERE owner_sub = ? AND cash_account_id = ? AND import_key IS NULL",
            (owner, account_id),
        ).fetchall()
    ]
    used: set[str] = set()
    result = []
    for line in lines:
        if not isinstance(line, dict):
            result.append({"key": None, "status": "invalid"})
            continue
        key = _key(line.get("key"))
        amount = _amount(line.get("amount"))
        date = _date(line.get("date"))
        if key is None or amount is None or date is None:
            result.append({"key": key, "status": "invalid"})
            continue
        if key in keys:
            result.append({"key": key, "status": "imported"})
            continue
        kind = "in" if amount > 0 else "out"
        match = next(
            (
                movement
                for movement in manual
                if movement["id"] not in used
                and movement["type"] == kind
                and abs(movement["amount"] - abs(amount)) < 0.005
                and abs(movement["date"] - date) <= SIMILAR_WINDOW_MS
            ),
            None,
        )
        if match:
            used.add(match["id"])
            result.append(
                {
                    "key": key,
                    "status": "similar",
                    "similar": {
                        "id": match["id"],
                        "description": match["description"],
                        "date": match["date"],
                    },
                }
            )
        else:
            result.append({"key": key, "status": "new"})
    return {"previous_import": previous, "lines": result}


@router.post("/api/bank-imports")
async def commit_import(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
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
        return _error("Selecione ao menos um lançamento para importar.")
    if len(lines) > MAX_LINES:
        return _error(f"O extrato passa de {MAX_LINES} linhas. Divida o arquivo.")

    # Valida tudo antes de gravar: ou a importação entra inteira, ou nada entra.
    parties = {
        "customer": {
            row["id"]
            for row in conn.execute("SELECT id FROM companies WHERE owner_sub = ?", (owner,))
        },
        "supplier": {
            row["id"]
            for row in conn.execute("SELECT id FROM suppliers WHERE owner_sub = ?", (owner,))
        },
    }
    clean: list[dict] = []
    seen: set[str] = set()
    for number, line in enumerate(lines, start=1):
        if not isinstance(line, dict):
            return _error(f"Linha {number}: dados inválidos.", line=number)
        key = _key(line.get("key"))
        amount = _amount(line.get("amount"))
        date = _date(line.get("date"))
        description = line.get("description")
        description = description.strip()[:200] if isinstance(description, str) else ""
        if key is None or amount is None or date is None or not description:
            return _error(f"Linha {number}: data, valor ou descrição inválidos.", line=number)
        if key in seen:
            continue
        seen.add(key)
        party_type = line.get("party_type")
        party_id = line.get("party_id")
        if party_type not in parties or party_id not in parties[party_type]:
            return _error(
                f"Linha {number}: vincule a um cliente ou fornecedor.", line=number
            )
        category = line.get("category")
        clean.append(
            {
                "key": key,
                "type": "in" if amount > 0 else "out",
                "amount": round(abs(amount), 2),
                "date": date,
                "description": description,
                "category": category.strip()[:80] if isinstance(category, str) and category.strip() else None,
                "party_type": party_type,
                "party_id": party_id,
            }
        )

    keys = _existing_keys(conn, owner, account_id)
    batch_id = str(uuid.uuid4())
    now = _now()
    imported = skipped = 0
    total_in = total_out = 0.0
    for line in clean:
        if line["key"] in keys:
            skipped += 1
            continue
        conn.execute(
            """INSERT INTO cash_movements
               (id, owner_sub, cash_account_id, type, amount, description, category,
                party_type, party_id, date, created_at, updated_at, import_key, import_batch_id)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                str(uuid.uuid4()),
                owner,
                account_id,
                line["type"],
                line["amount"],
                line["description"],
                line["category"],
                line["party_type"],
                line["party_id"],
                line["date"],
                now,
                now,
                line["key"],
                batch_id,
            ),
        )
        keys.add(line["key"])
        imported += 1
        if line["type"] == "in":
            total_in += line["amount"]
        else:
            total_out += line["amount"]

    if not imported:
        return _error("Todos os lançamentos selecionados já tinham sido importados.", 409)

    dates = [line["date"] for line in clean]
    file_name = body.get("file_name")
    file_hash = body.get("file_hash")
    row = {
        "id": batch_id,
        "cash_account_id": account_id,
        "profile": profile,
        "file_name": file_name.strip()[:200] if isinstance(file_name, str) else None,
        "file_hash": file_hash[:128] if isinstance(file_hash, str) and file_hash else None,
        "period_start": _date(body.get("period_start")) or min(dates),
        "period_end": _date(body.get("period_end")) or max(dates),
        "line_count": len(lines),
        "imported_count": imported,
        "skipped_count": skipped,
        "total_in": round(total_in, 2),
        "total_out": round(total_out, 2),
        "created_at": now,
    }
    conn.execute(
        """INSERT INTO bank_imports
           (id, owner_sub, cash_account_id, profile, file_name, file_hash, period_start,
            period_end, line_count, imported_count, skipped_count, total_in, total_out, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        (
            row["id"],
            owner,
            row["cash_account_id"],
            row["profile"],
            row["file_name"],
            row["file_hash"],
            row["period_start"],
            row["period_end"],
            row["line_count"],
            row["imported_count"],
            row["skipped_count"],
            row["total_in"],
            row["total_out"],
            row["created_at"],
        ),
    )
    return JSONResponse(
        {"bank_import": map_import(row), "imported": imported, "skipped": skipped},
        status_code=201,
    )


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
    removed = conn.execute(
        "DELETE FROM cash_movements WHERE owner_sub = ? AND import_batch_id = ?",
        (owner, import_id),
    ).rowcount
    conn.execute("DELETE FROM bank_imports WHERE id = ? AND owner_sub = ?", (import_id, owner))
    return {"ok": True, "removed": removed}
