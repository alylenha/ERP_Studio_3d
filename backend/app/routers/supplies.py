"""Uso de insumos (primer, tinta spray, verniz, lixa, pincel, cola...).

O insumo é um item agregado do Estoque com `supply_group` definido. Ele entra
pela compra (lote) como qualquer agregado; a saída é lançada à mão aqui,
porque um frasco de primer não é gasto por um job específico. A baixa tira dos
lotes mais antigos primeiro (FIFO) e depois do estoque sem lote, e pode ser
desfeita.
"""

from __future__ import annotations

import sqlite3
from typing import Any

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse

from ..auth import current_user
from ..db import db_dep
from ._common import confirmed, error, json_body, new_id, now_ms, num, text

router = APIRouter()

USAGE_SUMMARY = (
    "SELECT u.usage_group, u.material_id, m.name AS material_name, m.unit AS unit, "
    "SUM(u.quantity) AS quantity, SUM(u.quantity * u.unit_cost) AS total_cost, "
    "MAX(u.notes) AS notes, MAX(u.used_at) AS used_at, MAX(u.created_at) AS created_at "
    "FROM material_usages u "
    "LEFT JOIN materials m ON m.id = u.material_id AND m.owner_sub = u.owner_sub "
    "WHERE u.owner_sub = ?"
)


def map_usage(row: sqlite3.Row) -> dict:
    return {
        "id": row["usage_group"],
        "materialId": row["material_id"],
        "materialName": row["material_name"],
        "unit": row["unit"],
        "quantity": float(row["quantity"] or 0),
        "totalCost": float(row["total_cost"] or 0),
        "notes": row["notes"],
        "usedAt": row["used_at"],
        "createdAt": row["created_at"],
    }


def _usage(conn: sqlite3.Connection, owner: str, group: str) -> sqlite3.Row | None:
    return conn.execute(
        USAGE_SUMMARY + " AND u.usage_group = ? GROUP BY u.usage_group", (owner, group)
    ).fetchone()


@router.get("/api/material-usages")
def list_material_usages(
    material_id: str | None = None,
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    query = USAGE_SUMMARY
    params: list[Any] = [user["sub"]]
    if material_id:
        query += " AND u.material_id = ?"
        params.append(material_id)
    rows = conn.execute(
        query + " GROUP BY u.usage_group ORDER BY used_at DESC, created_at DESC LIMIT 200",
        tuple(params),
    ).fetchall()
    return {"material_usages": [map_usage(row) for row in rows]}


@router.post("/api/materials/{material_id}/usages")
async def create_material_usage(
    material_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    owner = user["sub"]
    material = conn.execute(
        "SELECT id, category, unit, current_stock, cost_per_unit FROM materials "
        "WHERE id = ? AND owner_sub = ?",
        (material_id, owner),
    ).fetchone()
    if material is None:
        return error("Insumo não encontrado.", 404)
    if material["category"] != "aggregate":
        return error("O uso de filamento é lançado pelo job ou pelo refugo.", 409)
    quantity = num(body.get("quantity"))
    if quantity is None or quantity <= 0:
        return error("Informe a quantidade usada.")
    stock = float(material["current_stock"] or 0)
    if quantity > stock + 1e-6:
        return error(
            f"O estoque tem apenas {stock:g} {material['unit']}. "
            "Lance a compra antes de registrar o uso.",
            409,
        )
    used_at_raw = num(body.get("used_at"))
    now = now_ms()
    used_at = int(used_at_raw) if used_at_raw is not None else now
    notes = text(body.get("notes"))
    group = new_id()

    lots = conn.execute(
        "SELECT id, quantity, remaining_quantity, total_cost FROM material_lots "
        "WHERE owner_sub = ? AND material_id = ? AND remaining_quantity > 0 "
        "AND COALESCE(status, 'received') = 'received' "
        "ORDER BY purchased_at ASC, created_at ASC, id ASC",
        (owner, material_id),
    ).fetchall()
    remaining = quantity

    def record(lot_id: str | None, take: float, unit_cost: float) -> None:
        conn.execute(
            "INSERT INTO material_usages (id, owner_sub, usage_group, material_id, "
            "material_lot_id, quantity, unit_cost, notes, used_at, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (new_id(), owner, group, material_id, lot_id, take, unit_cost, notes, used_at, now),
        )

    for lot in lots:
        if remaining <= 1e-9:
            break
        take = min(remaining, float(lot["remaining_quantity"] or 0))
        if take <= 0:
            continue
        bought = float(lot["quantity"] or 0)
        unit_cost = (float(lot["total_cost"] or 0) / bought) if bought > 0 else 0.0
        record(lot["id"], take, unit_cost)
        conn.execute(
            "UPDATE material_lots SET remaining_quantity = remaining_quantity - ?, "
            "updated_at = ? WHERE id = ? AND owner_sub = ?",
            (take, now, lot["id"], owner),
        )
        remaining -= take
    if remaining > 1e-9:
        # Estoque cadastrado sem lote de compra: custo do cadastro.
        record(None, remaining, float(material["cost_per_unit"] or 0))

    conn.execute(
        "UPDATE materials SET current_stock = MAX(0, current_stock - ?), updated_at = ? "
        "WHERE id = ? AND owner_sub = ?",
        (quantity, now, material_id, owner),
    )
    return JSONResponse({"material_usage": map_usage(_usage(conn, owner, group))}, status_code=201)


@router.delete("/api/material-usages/{usage_id}")
async def delete_material_usage(
    usage_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    """Desfaz um uso: devolve a quantidade aos mesmos lotes e ao estoque."""
    body: Any = await json_body(request)
    if not confirmed(body):
        return error('Digite "apagar" para confirmar a exclusão.')
    owner = user["sub"]
    rows = conn.execute(
        "SELECT material_id, material_lot_id, quantity FROM material_usages "
        "WHERE usage_group = ? AND owner_sub = ?",
        (usage_id, owner),
    ).fetchall()
    if not rows:
        return error("Uso não encontrado.", 404)
    now = now_ms()
    total = 0.0
    for row in rows:
        quantity = float(row["quantity"] or 0)
        total += quantity
        if row["material_lot_id"]:
            conn.execute(
                "UPDATE material_lots SET remaining_quantity = remaining_quantity + ?, "
                "updated_at = ? WHERE id = ? AND owner_sub = ?",
                (quantity, now, row["material_lot_id"], owner),
            )
    conn.execute(
        "UPDATE materials SET current_stock = current_stock + ?, updated_at = ? "
        "WHERE id = ? AND owner_sub = ?",
        (total, now, rows[0]["material_id"], owner),
    )
    conn.execute(
        "DELETE FROM material_usages WHERE usage_group = ? AND owner_sub = ?", (usage_id, owner)
    )
    return {"ok": True}
