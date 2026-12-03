"""Saída de filamento: cada job concluído consome os lotes de compra em FIFO.

O `production_logs` vira o razão do material: uma linha por lote consumido, com
`material_lot_id`, gramas e custo da compra naquele momento. Concluir o job
baixa o lote e o estoque do material; sair de "Concluído" devolve tudo, então
mover o card de volta não perde histórico nem estoque.
"""

from __future__ import annotations

import sqlite3

from .routers._common import new_id
from .stages import stage_for_status


def material_label(conn: sqlite3.Connection, owner: str, material_id: str | None) -> str | None:
    """Rótulo curto guardado no job: marca, tipo, acabamento e cor."""
    if not material_id:
        return None
    row = conn.execute(
        "SELECT name, brand, filament_type, finish, color_name FROM materials "
        "WHERE id = ? AND owner_sub = ?",
        (material_id, owner),
    ).fetchone()
    if row is None:
        return None
    parts = [row["brand"], row["filament_type"], row["finish"], row["color_name"]]
    label = " ".join(str(part).strip() for part in parts if part and str(part).strip())
    return label or row["name"]


def release_job_usage(conn: sqlite3.Connection, owner: str, job_id: str, now: int) -> int:
    """Desfaz a saída registrada para o job e devolve lote + estoque."""
    rows = conn.execute(
        "SELECT id, material_lot_id, material_id, weight_used FROM production_logs "
        "WHERE owner_sub = ? AND print_job_id = ?",
        (owner, job_id),
    ).fetchall()
    for row in rows:
        weight = float(row["weight_used"] or 0)
        if not row["material_lot_id"] or weight <= 0:
            continue
        conn.execute(
            "UPDATE material_lots SET remaining_quantity = MIN(quantity, remaining_quantity + ?), "
            "updated_at = ? WHERE id = ? AND owner_sub = ?",
            (weight, now, row["material_lot_id"], owner),
        )
        if row["material_id"]:
            conn.execute(
                "UPDATE materials SET current_stock = current_stock + ?, updated_at = ? "
                "WHERE id = ? AND owner_sub = ?",
                (weight, now, row["material_id"], owner),
            )
    conn.execute(
        "DELETE FROM production_logs WHERE owner_sub = ? AND print_job_id = ?",
        (owner, job_id),
    )
    return len(rows)


def sync_job_usage(conn: sqlite3.Connection, owner: str, job_id: str, now: int) -> None:
    """Recalcula a saída do job: solta o que havia e consome de novo se concluído."""
    release_job_usage(conn, owner, job_id, now)
    job = conn.execute(
        "SELECT material_id, filament_used, stage, status FROM print_jobs "
        "WHERE id = ? AND owner_sub = ?",
        (job_id, owner),
    ).fetchone()
    if job is None:
        return
    stage = job["stage"] or stage_for_status(job["status"])
    material_id = job["material_id"]
    grams = float(job["filament_used"] or 0)
    if stage != "done" or not material_id or grams <= 0:
        return

    remaining = grams
    consumed = 0.0
    lots = conn.execute(
        "SELECT id, code, quantity, remaining_quantity, total_cost FROM material_lots "
        "WHERE owner_sub = ? AND material_id = ? AND remaining_quantity > 0 "
        "ORDER BY purchased_at ASC, created_at ASC, id ASC",
        (owner, material_id),
    ).fetchall()
    for lot in lots:
        if remaining <= 1e-6:
            break
        available = float(lot["remaining_quantity"] or 0)
        take = min(remaining, available)
        if take <= 0:
            continue
        bought = float(lot["quantity"] or 0)
        unit_cost = (float(lot["total_cost"] or 0) / bought) if bought > 0 else 0.0
        conn.execute(
            "INSERT INTO production_logs (id, owner_sub, print_job_id, material_id, "
            "material_lot_id, weight_used, duration_minutes, success, notes, created_at, "
            "updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, 1, ?, ?, ?)",
            (
                new_id(),
                owner,
                job_id,
                material_id,
                lot["id"],
                take,
                f"{lot['code']} · R$ {unit_cost:.4f}/g",
                now,
                now,
            ),
        )
        conn.execute(
            "UPDATE material_lots SET remaining_quantity = remaining_quantity - ?, "
            "updated_at = ? WHERE id = ? AND owner_sub = ?",
            (take, now, lot["id"], owner),
        )
        remaining -= take
        consumed += take

    if consumed > 0:
        conn.execute(
            "UPDATE materials SET current_stock = MAX(0, current_stock - ?), updated_at = ? "
            "WHERE id = ? AND owner_sub = ?",
            (consumed, now, material_id, owner),
        )
    if remaining > 1e-6:
        # Falta de estoque não trava a produção: fica registrada para reposição.
        conn.execute(
            "INSERT INTO production_logs (id, owner_sub, print_job_id, material_id, "
            "material_lot_id, weight_used, duration_minutes, success, notes, created_at, "
            "updated_at) VALUES (?, ?, ?, ?, NULL, ?, 0, 1, ?, ?, ?)",
            (
                new_id(),
                owner,
                job_id,
                material_id,
                remaining,
                f"Faltaram {remaining:.0f} g em estoque",
                now,
                now,
            ),
        )
