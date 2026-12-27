"""Padrões de custo da calculadora de preço (um registro por usuário).

Guarda só os custos de operação que se repetem entre cálculos. Os dados de
cada peça (quantidade, peso, tempo, lote, material e agregados) ficam de fora.
A mesma regra existe em TypeScript (src/shared/pricing-defaults.ts); mantenha
as duas listas iguais.
"""

from __future__ import annotations

import json
import math
import sqlite3
from typing import Any

from fastapi import APIRouter, Depends, Request

from ..auth import current_user
from ..db import db_dep
from ._common import error, json_body, now_ms

router = APIRouter()

# Limite máximo de cada campo numérico; o mínimo é sempre 0.
LIMITS: dict[str, float] = {
    "purgePct": 100,
    "manualCostPerKg": 100_000,
    "powerWatts": 100_000,
    "energyTariff": 1_000,
    "machineHourCost": 100_000,
    "laborRate": 100_000,
    "prepMinutes": 10_000,
    "finishMinutes": 10_000,
    "packingMinutes": 10_000,
    "overheadCost": 1_000_000,
    "acquisitionPerPiece": 100_000,
    "shippingPerPiece": 100_000,
    "taxPct": 100,
    "platformPct": 100,
    "platformFixed": 100_000,
    "piecesPerOrder": 100_000,
    "cardPct": 100,
    "marginPct": 95,
    "failurePct": 90,
}

LABELS: dict[str, str] = {
    "purgePct": "Purga / torre",
    "manualCostPerKg": "Filamento",
    "powerWatts": "Potência média",
    "energyTariff": "Tarifa de energia",
    "machineHourCost": "Depreciação e manutenção",
    "laborRate": "Valor da hora",
    "prepMinutes": "Preparação / fatiamento",
    "finishMinutes": "Acabamento (mão de obra)",
    "packingMinutes": "Embalagem / expedição",
    "overheadCost": "Overhead fixo do lote",
    "acquisitionPerPiece": "Aquisição de cliente",
    "shippingPerPiece": "Frete subsidiado",
    "taxPct": "Impostos",
    "platformPct": "Taxa da plataforma",
    "platformFixed": "Taxa fixa por venda",
    "piecesPerOrder": "Peças por pedido",
    "cardPct": "Antecipação / cartão",
    "marginPct": "Margem desejada",
    "failurePct": "Falha / refugo",
}

MAX_FINISHING_ITEMS = 20
MAX_ITEM_NAME = 80


def _number(value: Any) -> float | None:
    # bool é subclasse de int: True não pode virar 1.
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    parsed = float(value)
    return parsed if math.isfinite(parsed) else None


def _fmt(limit: float) -> str:
    return str(int(limit)) if float(limit).is_integer() else str(limit)


def sanitize(raw: Any) -> tuple[dict | None, str | None]:
    """Valida os padrões. Devolve (valor, None) ou (None, mensagem de erro)."""
    if not isinstance(raw, dict):
        return None, "Padrões inválidos."
    value: dict[str, Any] = {}

    for key, limit in LIMITS.items():
        if raw.get(key) is None:
            continue
        parsed = _number(raw[key])
        if parsed is None or parsed < 0 or parsed > limit:
            return None, f"{LABELS[key]}: informe um número entre 0 e {_fmt(limit)}."
        value[key] = parsed

    if raw.get("roundPrice") is not None:
        if not isinstance(raw["roundPrice"], bool):
            return None, "Arredondamento inválido."
        value["roundPrice"] = raw["roundPrice"]

    if raw.get("finishing") is not None:
        finishing = raw["finishing"]
        if not isinstance(finishing, list):
            return None, "Itens de acabamento inválidos."
        if len(finishing) > MAX_FINISHING_ITEMS:
            return None, f"Use no máximo {MAX_FINISHING_ITEMS} itens de acabamento."
        items = []
        for entry in finishing:
            if not isinstance(entry, dict):
                return None, "Itens de acabamento inválidos."
            name = entry.get("name").strip() if isinstance(entry.get("name"), str) else ""
            quantity = _number(entry.get("quantity"))
            unit_cost = _number(entry.get("unitCost"))
            if len(name) > MAX_ITEM_NAME:
                return None, "Nome de item de acabamento longo demais."
            if quantity is None or quantity < 0 or quantity > 100_000:
                return None, "Quantidade de item de acabamento inválida."
            if unit_cost is None or unit_cost < 0 or unit_cost > 100_000:
                return None, "Custo de item de acabamento inválido."
            if not name and unit_cost == 0:
                continue
            item = {"name": name, "quantity": quantity, "unitCost": unit_cost}
            # Sem grupo, o item é de Acabamento.
            if entry.get("group") == "packaging":
                item["group"] = "packaging"
            items.append(item)
        value["finishing"] = items

    return value, None


def read_defaults(conn: sqlite3.Connection, owner: str) -> tuple[dict | None, int | None]:
    row = conn.execute(
        "SELECT data, updated_at FROM pricing_settings WHERE owner_sub = ?", (owner,)
    ).fetchone()
    if not row:
        return None, None
    try:
        stored = json.loads(row["data"] or "{}")
    except json.JSONDecodeError:
        return None, None
    # Revalida o que está no banco: um limite que mudou não quebra a tela.
    value, failure = sanitize(stored)
    if failure is not None:
        return None, None
    return value, int(row["updated_at"])


@router.get("/api/pricing/defaults")
def get_defaults(conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)):
    defaults, updated_at = read_defaults(conn, user["sub"])
    return {"defaults": defaults, "updatedAt": updated_at}


@router.put("/api/pricing/defaults")
async def put_defaults(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    value, failure = sanitize(body.get("defaults"))
    if failure is not None:
        return error(failure)
    owner = user["sub"]
    conn.execute(
        "INSERT INTO pricing_settings (owner_sub, data, updated_at) VALUES (?, ?, ?) "
        "ON CONFLICT(owner_sub) DO UPDATE SET data = excluded.data, "
        "updated_at = excluded.updated_at",
        (owner, json.dumps(value, ensure_ascii=False), now_ms()),
    )
    defaults, updated_at = read_defaults(conn, owner)
    return {"defaults": defaults, "updatedAt": updated_at}


@router.delete("/api/pricing/defaults")
def delete_defaults(conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)):
    """Volta aos valores de fábrica da calculadora."""
    conn.execute("DELETE FROM pricing_settings WHERE owner_sub = ?", (user["sub"],))
    return {"defaults": None, "updatedAt": None}
