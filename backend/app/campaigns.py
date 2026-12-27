"""Campanhas de produtos ("Volta às aulas", "Natal").

Um produto pode estar em várias campanhas. No máximo uma campanha é a atual: os
produtos cadastrados enquanto ela vale já entram nela.
"""

from __future__ import annotations

import sqlite3


def link_products(
    conn: sqlite3.Connection, owner: str, campaign_id: str, product_ids: list[str], now: int
) -> None:
    conn.executemany(
        "INSERT OR IGNORE INTO product_campaign_items "
        "(owner_sub, campaign_id, product_id, created_at) VALUES (?, ?, ?, ?)",
        [(owner, campaign_id, product_id, now) for product_id in product_ids],
    )


def join_current_campaign(conn: sqlite3.Connection, owner: str, product_id: str, now: int) -> None:
    """Coloca o produto recém-cadastrado na campanha atual, se houver uma."""
    row = conn.execute(
        "SELECT id FROM product_campaigns WHERE owner_sub = ? AND is_current = 1", (owner,)
    ).fetchone()
    if row is not None:
        link_products(conn, owner, row["id"], [product_id], now)
