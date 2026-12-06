"""Itens agregados: ficha técnica do produto e baixa no job.

O produto guarda a composição vigente em `product_components`. Ao criar um job,
essa composição vira uma foto em `job_components`; concluir o job consome os
lotes de compra em FIFO, depois o estoque sem lote e, se ainda faltar, registra
a falta sem travar a produção. Sair de "Finalizados" devolve tudo.
"""

from __future__ import annotations

import json
import sqlite3
from typing import Any

from .routers._common import new_id, num
from .stages import stage_for_status


def _inputs_dict(raw: Any) -> dict:
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str):
        try:
            parsed = json.loads(raw)
        except (TypeError, ValueError):
            return {}
        return parsed if isinstance(parsed, dict) else {}
    return {}


def sync_product_components(
    conn: sqlite3.Connection,
    owner: str,
    product_id: str,
    inputs: Any,
    now: int,
) -> int:
    """Sincroniza a ficha técnica com os itens ligados ao estoque.

    Entram os insumos agregados e os itens de acabamento/embalagem que têm
    `materialId`. Itens livres (sem vínculo) só contam no custo.
    """
    data = _inputs_dict(inputs)
    aggregates = []
    for key in ("aggregates", "finishing"):
        if isinstance(data.get(key), list):
            aggregates.extend(data[key])
    conn.execute(
        "DELETE FROM product_components WHERE owner_sub = ? AND product_id = ?",
        (owner, product_id),
    )
    position = 0
    for item in aggregates:
        if not isinstance(item, dict):
            continue
        material_id = item.get("materialId")
        quantity = num(item.get("quantity"), 0.0) or 0.0
        if not isinstance(material_id, str) or not material_id or quantity <= 0:
            continue
        # Só agregados entram na ficha: filamento já é baixado pelo job.
        material = conn.execute(
            "SELECT id FROM materials WHERE id = ? AND owner_sub = ? AND category = 'aggregate'",
            (material_id, owner),
        ).fetchone()
        if material is None:
            continue
        conn.execute(
            "INSERT INTO product_components (id, owner_sub, product_id, material_id, quantity, "
            "position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (new_id(), owner, product_id, material_id, quantity, position, now, now),
        )
        position += 1
    return position


def copy_product_components(
    conn: sqlite3.Connection,
    owner: str,
    product_id: str,
    job_id: str,
    now: int,
    pieces: float = 1.0,
) -> int:
    """Copia a ficha do produto para o job, com nome/unidade/custo da época.

    `pieces` multiplica a ficha (ficha é por peça; o job do orçamento faz N peças).
    """
    factor = pieces if pieces and pieces > 0 else 1.0
    rows = conn.execute(
        "SELECT pc.material_id, pc.quantity, pc.position, m.name, m.unit, m.cost_per_unit "
        "FROM product_components pc "
        "JOIN materials m ON m.id = pc.material_id AND m.owner_sub = pc.owner_sub "
        "WHERE pc.owner_sub = ? AND pc.product_id = ? "
        "ORDER BY pc.position ASC, pc.created_at ASC",
        (owner, product_id),
    ).fetchall()
    for row in rows:
        conn.execute(
            "INSERT INTO job_components (id, owner_sub, print_job_id, material_id, material_name, "
            "unit, quantity, unit_cost, position, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                new_id(),
                owner,
                job_id,
                row["material_id"],
                row["name"],
                row["unit"] or "un",
                (row["quantity"] or 0) * factor,
                row["cost_per_unit"] or 0,
                row["position"] or 0,
                now,
                now,
            ),
        )
    return len(rows)


def replace_job_components(
    conn: sqlite3.Connection,
    owner: str,
    job_id: str,
    product_id: str,
    now: int,
) -> int:
    """Troca a foto do job quando o produto vinculado muda."""
    release_job_component_usage(conn, owner, job_id, now)
    conn.execute(
        "DELETE FROM job_components WHERE owner_sub = ? AND print_job_id = ?", (owner, job_id)
    )
    return copy_product_components(conn, owner, product_id, job_id, now)


def release_job_component_usage(
    conn: sqlite3.Connection,
    owner: str,
    job_id: str,
    now: int,
) -> int:
    """Desfaz a baixa dos agregados e devolve lote + estoque."""
    rows = conn.execute(
        "SELECT id, material_id, material_lot_id, quantity, source "
        "FROM job_component_consumptions WHERE owner_sub = ? AND print_job_id = ?",
        (owner, job_id),
    ).fetchall()
    for row in rows:
        quantity = float(row["quantity"] or 0)
        if quantity <= 0:
            continue
        if row["material_lot_id"]:
            conn.execute(
                "UPDATE material_lots SET remaining_quantity = "
                "MIN(quantity, remaining_quantity + ?), updated_at = ? "
                "WHERE id = ? AND owner_sub = ?",
                (quantity, now, row["material_lot_id"], owner),
            )
        if row["source"] in {"lot", "stock"} and row["material_id"]:
            conn.execute(
                "UPDATE materials SET current_stock = current_stock + ?, updated_at = ? "
                "WHERE id = ? AND owner_sub = ?",
                (quantity, now, row["material_id"], owner),
            )
    conn.execute(
        "DELETE FROM job_component_consumptions WHERE owner_sub = ? AND print_job_id = ?",
        (owner, job_id),
    )
    return len(rows)


def _record_consumption(
    conn: sqlite3.Connection,
    owner: str,
    job_id: str,
    component_id: str,
    material_id: str,
    material_lot_id: str | None,
    quantity: float,
    unit_cost: float,
    source: str,
    now: int,
) -> None:
    conn.execute(
        "INSERT INTO job_component_consumptions (id, owner_sub, print_job_id, job_component_id, "
        "material_id, material_lot_id, quantity, unit_cost, source, created_at) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            new_id(),
            owner,
            job_id,
            component_id,
            material_id,
            material_lot_id,
            quantity,
            unit_cost,
            source,
            now,
        ),
    )


def sync_job_component_usage(
    conn: sqlite3.Connection,
    owner: str,
    job_id: str,
    now: int,
) -> None:
    """Recalcula a saída dos agregados: solta o que havia e consome se concluído."""
    release_job_component_usage(conn, owner, job_id, now)
    job = conn.execute(
        "SELECT product_id, stage, status FROM print_jobs WHERE id = ? AND owner_sub = ?",
        (job_id, owner),
    ).fetchone()
    if job is None:
        return
    stage = job["stage"] or stage_for_status(job["status"])
    if stage != "done":
        return

    components = conn.execute(
        "SELECT id, material_id, material_name, unit, quantity FROM job_components "
        "WHERE owner_sub = ? AND print_job_id = ? ORDER BY position ASC, created_at ASC",
        (owner, job_id),
    ).fetchall()
    # Jobs antigos (ou criados antes da ficha existir) ganham a foto agora.
    if not components and job["product_id"]:
        copy_product_components(conn, owner, job["product_id"], job_id, now)
        components = conn.execute(
            "SELECT id, material_id, material_name, unit, quantity FROM job_components "
            "WHERE owner_sub = ? AND print_job_id = ? ORDER BY position ASC, created_at ASC",
            (owner, job_id),
        ).fetchall()

    for component in components:
        remaining = float(component["quantity"] or 0)
        if remaining <= 0:
            continue
        material_id = component["material_id"]
        material = conn.execute(
            "SELECT current_stock, cost_per_unit FROM materials "
            "WHERE id = ? AND owner_sub = ?",
            (material_id, owner),
        ).fetchone()
        current_stock = float(material["current_stock"] or 0) if material else 0.0
        lots = conn.execute(
            "SELECT id, quantity, remaining_quantity, total_cost FROM material_lots "
            "WHERE owner_sub = ? AND material_id = ? AND remaining_quantity > 0 "
            "ORDER BY purchased_at ASC, created_at ASC, id ASC",
            (owner, material_id),
        ).fetchall()
        tracked = sum(float(lot["remaining_quantity"] or 0) for lot in lots)
        # Estoque sem lote é o que sobra depois de descontar os lotes abertos.
        untracked = max(0.0, current_stock - tracked)
        consumed_lots = 0.0
        consumed_stock = 0.0

        for lot in lots:
            if remaining <= 1e-6:
                break
            available = float(lot["remaining_quantity"] or 0)
            take = min(remaining, available)
            if take <= 0:
                continue
            bought = float(lot["quantity"] or 0)
            unit_cost = (float(lot["total_cost"] or 0) / bought) if bought > 0 else 0.0
            _record_consumption(
                conn,
                owner,
                job_id,
                component["id"],
                material_id,
                lot["id"],
                take,
                unit_cost,
                "lot",
                now,
            )
            conn.execute(
                "UPDATE material_lots SET remaining_quantity = remaining_quantity - ?, "
                "updated_at = ? WHERE id = ? AND owner_sub = ?",
                (take, now, lot["id"], owner),
            )
            remaining -= take
            consumed_lots += take

        if remaining > 1e-6 and untracked > 1e-6:
            take = min(remaining, untracked)
            unit_cost = float(material["cost_per_unit"] or 0) if material else 0.0
            _record_consumption(
                conn,
                owner,
                job_id,
                component["id"],
                material_id,
                None,
                take,
                unit_cost,
                "stock",
                now,
            )
            remaining -= take
            consumed_stock += take

        total_out = consumed_lots + consumed_stock
        if total_out > 0:
            conn.execute(
                "UPDATE materials SET current_stock = MAX(0, current_stock - ?), updated_at = ? "
                "WHERE id = ? AND owner_sub = ?",
                (total_out, now, material_id, owner),
            )
        if remaining > 1e-6:
            # Falta não trava o job: fica registrada para reposição.
            _record_consumption(
                conn,
                owner,
                job_id,
                component["id"],
                material_id,
                None,
                remaining,
                0.0,
                "shortfall",
                now,
            )
