"""Vínculo entre linha do extrato bancário e lançamento baixado no caixa.

`cash_movements.bank_line_id` aponta para a linha do extrato. Uma linha pode ser
coberta por mais de um lançamento (um Pix que pagou duas faturas), desde que a
soma bata com o valor dela. Enquanto existir o vínculo, valor, tipo, caixa e
existência do lançamento ficam travados.
"""

from __future__ import annotations

import sqlite3

LOCKED_MESSAGE = (
    "Este lançamento está conciliado com o extrato. Desfaça a conciliação em "
    "Financeiro › Conciliação antes."
)


def reconciled_count(conn: sqlite3.Connection, owner: str, movement_ids: list[str]) -> int:
    ids = [item for item in movement_ids if item]
    if not ids:
        return 0
    marks = ",".join("?" for _ in ids)
    return conn.execute(
        f"SELECT COUNT(*) FROM cash_movements WHERE owner_sub = ? AND bank_line_id IS NOT NULL "
        f"AND id IN ({marks})",
        (owner, *ids),
    ).fetchone()[0]


def is_reconciled(conn: sqlite3.Connection, owner: str, movement_id: str | None) -> bool:
    return bool(movement_id) and reconciled_count(conn, owner, [movement_id]) > 0


def release_movement(conn: sqlite3.Connection, owner: str, movement_id: str) -> None:
    """Desfaz a conciliação da linha ligada a este lançamento (a linha volta a pendente)."""
    conn.execute(
        "UPDATE cash_movements SET bank_line_id = NULL WHERE owner_sub = ? AND bank_line_id = "
        "(SELECT bank_line_id FROM cash_movements WHERE id = ? AND owner_sub = ?)",
        (owner, movement_id, owner),
    )
