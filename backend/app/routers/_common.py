"""Helpers compartilhados pelos routers."""

from __future__ import annotations

import math
import sqlite3
import time
import uuid
from typing import Any

from fastapi import Request
from fastapi.responses import JSONResponse


def now_ms() -> int:
    return int(time.time() * 1000)


def new_id() -> str:
    return str(uuid.uuid4())


def error(message: str, status: int = 400) -> JSONResponse:
    return JSONResponse({"error": message}, status_code=status)


async def json_body(request: Request) -> Any:
    try:
        return await request.json()
    except Exception:
        return None


def text(value: Any) -> str | None:
    if value is None:
        return None
    stripped = str(value).strip()
    return stripped or None


def finite_float(value: Any) -> float:
    """float() que recusa NaN e infinito (ValueError).

    O json do Python aceita os literais NaN/Infinity e float() aceita "inf" e
    "nan"; no SQLite um NaN vira NULL e um infinito salvo quebra o JSON de toda
    listagem que o inclua.
    """
    parsed = float(value)
    if not math.isfinite(parsed):
        raise ValueError("número não finito")
    return parsed


def num(value: Any, default: float | None = None) -> float | None:
    try:
        return finite_float(value)
    except (TypeError, ValueError):
        return default


def whole(value: Any, default: int = 0) -> int:
    parsed = num(value)
    return default if parsed is None else int(parsed)


def flag(value: Any) -> int:
    """Booleans viram 0/1 como no D1."""
    if isinstance(value, str):
        return 0 if value.strip().lower() in {"", "0", "false", "no"} else 1
    return 1 if value else 0


def confirmed(body: Any) -> bool:
    if isinstance(body, dict):
        value = body.get("confirmation")
        if isinstance(value, str):
            return value.strip().lower() == "apagar"
    return False


def json_or(value: Any, fallback: Any) -> str:
    import json

    if isinstance(value, str):
        return value
    return json.dumps(fallback if value is None else value)


def company_ref(body: dict) -> tuple[bool, str | None]:
    """Cliente vindo da tela: aceita `company_id` (coluna) ou `partner_id` (nome da tela/Worker).

    Retorna (informado?, id ou None). Ausente nos dois = não informado.
    """
    for key in ("company_id", "partner_id"):
        if key in body:
            value = body.get(key)
            return True, (str(value).strip() or None) if value else None
    return False, None


def required_text(body: dict, key: str, current: Any, message: str) -> tuple[str, str | None]:
    """Texto obrigatório num PATCH: ausente mantém o atual, vazio é erro."""
    value = text(body[key]) if key in body else text(current)
    return value or "", None if value else message


def kept_text(body: dict, key: str, current: Any) -> str | None:
    """Campo opcional num PATCH: ausente mantém o que já estava, vazio limpa."""
    return text(body[key]) if key in body else current


def start_of_today_br(now: float) -> int:
    """Meia-noite de hoje no horário de Brasília, em ms (vencimento é por dia)."""
    offset = 3 * 3_600_000
    day = 86_400_000
    return int((now - offset) // day * day + offset)


def return_to_lot(
    conn: sqlite3.Connection, owner: str, lot_id: str | None, quantity: float, now: int
) -> float:
    """Devolve ao lote sem passar do que foi comprado; retorna quanto coube.

    O estoque do material soma só o que coube: se o lote foi corrigido por ajuste
    depois da baixa, somar tudo criaria saldo que não existe.
    """
    lot = conn.execute(
        "SELECT quantity, remaining_quantity FROM material_lots WHERE id = ? AND owner_sub = ?",
        (lot_id, owner),
    ).fetchone()
    if lot is None:
        return quantity
    room = float(lot["quantity"] or 0) - float(lot["remaining_quantity"] or 0)
    back = max(0.0, min(quantity, room))
    if back > 0:
        conn.execute(
            "UPDATE material_lots SET remaining_quantity = remaining_quantity + ?, updated_at = ? "
            "WHERE id = ? AND owner_sub = ?",
            (back, now, lot_id, owner),
        )
    return back


def usable_lots(
    conn: sqlite3.Connection,
    owner: str,
    material_id: str,
    reuse: dict[str, float] | None = None,
) -> tuple[list[dict], float]:
    """Lotes que podem ser consumidos, do mais antigo ao mais novo, e o saldo em lotes.

    Lote bloqueado por defeito fica de fora. O saldo dele, porém, conta no total em
    lotes: sem isso ele pareceria "estoque sem lote" e seria consumido do mesmo jeito.

    `reuse` = gramas que este mesmo job já tinha tirado de cada lote. Editar um job
    finalizado refaz a baixa, e o que já foi impresso saiu mesmo daquele rolo: até
    essa quantidade, o lote continua valendo mesmo bloqueado depois.
    """
    rows = conn.execute(
        "SELECT l.id, l.code, l.quantity, l.remaining_quantity, l.total_cost, "
        "b.id AS block_id FROM material_lots l "
        "LEFT JOIN material_lot_blocks b ON b.material_lot_id = l.id AND b.released_at IS NULL "
        "WHERE l.owner_sub = ? AND l.material_id = ? AND l.remaining_quantity > 0 "
        "AND COALESCE(l.status, 'received') = 'received' "
        "ORDER BY l.purchased_at ASC, l.created_at ASC, l.id ASC",
        (owner, material_id),
    ).fetchall()
    in_lots = 0.0
    lots: list[dict] = []
    for row in rows:
        remaining = float(row["remaining_quantity"] or 0)
        in_lots += remaining
        usable = remaining
        if row["block_id"]:
            usable = min(remaining, (reuse or {}).get(row["id"], 0.0))
        if usable <= 0:
            continue
        bought = float(row["quantity"] or 0)
        lots.append(
            {
                "id": row["id"],
                "code": row["code"],
                "usable": usable,
                "unit_cost": (float(row["total_cost"] or 0) / bought) if bought > 0 else 0.0,
            }
        )
    return lots, in_lots


def blocked_stock(conn: sqlite3.Connection, owner: str, material_id: str) -> float:
    """Saldo do material preso em lotes bloqueados."""
    return float(
        conn.execute(
            "SELECT COALESCE(SUM(l.remaining_quantity), 0) FROM material_lots l "
            "JOIN material_lot_blocks b ON b.material_lot_id = l.id AND b.released_at IS NULL "
            "WHERE l.owner_sub = ? AND l.material_id = ? AND l.status = 'received'",
            (owner, material_id),
        ).fetchone()[0]
        or 0
    )


# Somas por material para listas e alertas (alias `m` = materials).
MATERIAL_STOCK_EXTRAS = (
    "(SELECT COALESCE(SUM(l.remaining_quantity), 0) FROM material_lots l "
    "JOIN material_lot_blocks b ON b.material_lot_id = l.id AND b.released_at IS NULL "
    "WHERE l.owner_sub = m.owner_sub AND l.material_id = m.id AND l.status = 'received') "
    "AS blocked_stock, "
    "(SELECT COALESCE(SUM(l.quantity), 0) FROM material_lots l "
    "WHERE l.owner_sub = m.owner_sub AND l.material_id = m.id AND l.status = 'ordered') "
    "AS on_order"
)


def stock_level(row: Any) -> str:
    """Situação do item: 'empty', 'low', 'reorder' ou 'ok'.

    Conta só o que dá para usar (sem os lotes bloqueados). O ponto de pedido ainda
    soma o que já foi comprado e está a caminho, para não pedir duas vezes. Sem mínimo
    nem ponto de pedido definidos, o item não é acompanhado.
    """
    minimum = float(row["minimum_stock"] or 0)
    reorder = float(row["reorder_point"] or 0)
    available = float(row["current_stock"] or 0) - float(row["blocked_stock"] or 0)
    if minimum <= 0 and reorder <= 0:
        return "ok"
    if available <= 1e-6:
        return "empty"
    if minimum > 0 and available <= minimum:
        return "low"
    if reorder > 0 and available + float(row["on_order"] or 0) <= reorder:
        return "reorder"
    return "ok"
