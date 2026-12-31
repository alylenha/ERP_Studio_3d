"""Saída de filamento: cada job concluído consome os lotes de compra em FIFO.

O `production_logs` vira o razão do material: uma linha por lote consumido, com
`material_lot_id`, gramas e custo da compra naquele momento. Concluir o job
baixa o lote e o estoque do material; sair de "Concluído" devolve tudo, então
mover o card de volta não perde histórico nem estoque.
"""

from __future__ import annotations

import sqlite3

from .routers._common import new_id, return_to_lot, usable_lots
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


def _release_logs(
    conn: sqlite3.Connection, owner: str, column: str, value: str, now: int
) -> int:
    """Devolve ao lote e ao estoque as gramas das linhas do razão e as apaga."""
    assert column in ("print_job_id", "nonconformance_id")
    rows = conn.execute(
        f"SELECT id, material_lot_id, material_id, weight_used, source FROM production_logs "
        f"WHERE owner_sub = ? AND {column} = ?",
        (owner, value),
    ).fetchall()
    for row in rows:
        weight = float(row["weight_used"] or 0)
        # Falta ("shortfall") nunca saiu do estoque: não tem o que devolver.
        if weight <= 0 or not (row["material_lot_id"] or row["source"] == "stock"):
            continue
        if row["material_lot_id"]:
            weight = return_to_lot(conn, owner, row["material_lot_id"], weight, now)
        if row["material_id"] and weight > 0:
            conn.execute(
                "UPDATE materials SET current_stock = current_stock + ?, updated_at = ? "
                "WHERE id = ? AND owner_sub = ?",
                (weight, now, row["material_id"], owner),
            )
    conn.execute(
        f"DELETE FROM production_logs WHERE owner_sub = ? AND {column} = ?",
        (owner, value),
    )
    return len(rows)


def release_job_usage(conn: sqlite3.Connection, owner: str, job_id: str, now: int) -> int:
    """Desfaz a saída registrada para o job e devolve lote + estoque.

    Só pega linhas com `print_job_id`; o refugo de uma não conformidade fica
    ligado à RNC (print_job_id NULL) e não volta quando o job muda de fase.
    """
    return _release_logs(conn, owner, "print_job_id", job_id, now)


def release_nonconformance_usage(
    conn: sqlite3.Connection, owner: str, nonconformance_id: str, now: int
) -> int:
    """Devolve o filamento perdido registrado por uma não conformidade."""
    return _release_logs(conn, owner, "nonconformance_id", nonconformance_id, now)


def consume_fifo(
    conn: sqlite3.Connection,
    owner: str,
    material_id: str,
    grams: float,
    now: int,
    *,
    job_id: str | None = None,
    nonconformance_id: str | None = None,
    success: bool = True,
    reuse: dict[str, float] | None = None,
) -> float:
    """Baixa `grams` dos lotes mais antigos e grava o razão. Retorna o que faltou.

    Acabando os lotes, usa o saldo do material que não está em lote nenhum
    (estoque inicial do cadastro), como já acontece com os agregados. Lote bloqueado
    por defeito não é consumido (ver `usable_lots`, que também explica `reuse`).
    """
    remaining = grams
    consumed = 0.0
    lots, in_lots = usable_lots(conn, owner, material_id, reuse)
    material = conn.execute(
        "SELECT current_stock, cost_per_unit FROM materials WHERE id = ? AND owner_sub = ?",
        (material_id, owner),
    ).fetchone()
    stock = float(material["current_stock"] or 0) if material else 0.0
    untracked = max(0.0, stock - in_lots)
    insert = (
        "INSERT INTO production_logs (id, owner_sub, print_job_id, nonconformance_id, "
        "material_id, material_lot_id, source, weight_used, duration_minutes, success, notes, "
        "created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)"
    )
    flag = 1 if success else 0
    for lot in lots:
        if remaining <= 1e-6:
            break
        take = min(remaining, lot["usable"])
        unit_cost = lot["unit_cost"]
        conn.execute(
            insert,
            (
                new_id(),
                owner,
                job_id,
                nonconformance_id,
                material_id,
                lot["id"],
                "lot",
                take,
                flag,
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

    if remaining > 1e-6 and untracked > 1e-6:
        take = min(remaining, untracked)
        cost = float(material["cost_per_unit"] or 0)
        conn.execute(
            insert,
            (
                new_id(),
                owner,
                job_id,
                nonconformance_id,
                material_id,
                None,
                "stock",
                take,
                flag,
                f"Estoque sem lote · R$ {cost:.4f}/g",
                now,
                now,
            ),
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
            insert,
            (
                new_id(),
                owner,
                job_id,
                nonconformance_id,
                material_id,
                None,
                "shortfall",
                remaining,
                flag,
                f"Faltaram {remaining:.0f} g em estoque",
                now,
                now,
            ),
        )
        return remaining
    return 0.0


def sync_job_usage(conn: sqlite3.Connection, owner: str, job_id: str, now: int) -> None:
    """Recalcula a saída do job: solta o que havia e consome de novo se concluído."""
    used = {
        row["material_lot_id"]: float(row["grams"] or 0)
        for row in conn.execute(
            "SELECT material_lot_id, SUM(weight_used) AS grams FROM production_logs "
            "WHERE owner_sub = ? AND print_job_id = ? AND material_lot_id IS NOT NULL "
            "GROUP BY material_lot_id",
            (owner, job_id),
        )
    }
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
    consume_fifo(conn, owner, material_id, grams, now, job_id=job_id, reuse=used)
