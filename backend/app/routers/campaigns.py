"""Campanhas para separar os produtos (regras em app/campaigns.py)."""

from __future__ import annotations

import sqlite3
from typing import Any

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse

from ..auth import current_user
from ..campaigns import link_products
from ..db import db_dep
from ._common import confirmed, error, flag, json_body, new_id, now_ms, text

router = APIRouter()

MAX_NAME = 80


def _payload(conn: sqlite3.Connection, owner: str, campaign_id: str | None = None) -> list[dict]:
    where, params = "owner_sub = ?", [owner]
    if campaign_id is not None:
        where, params = "owner_sub = ? AND id = ?", [owner, campaign_id]
    rows = conn.execute(
        "SELECT id, name, is_current, created_at, updated_at FROM product_campaigns "
        f"WHERE {where} ORDER BY is_current DESC, created_at DESC, id",
        params,
    ).fetchall()
    linked: dict[str, list[str]] = {row["id"]: [] for row in rows}
    for item in conn.execute(
        "SELECT campaign_id, product_id FROM product_campaign_items WHERE owner_sub = ?", (owner,)
    ):
        if item["campaign_id"] in linked:
            linked[item["campaign_id"]].append(item["product_id"])
    return [
        {
            "id": row["id"],
            "name": row["name"],
            "current": bool(row["is_current"]),
            "productIds": linked[row["id"]],
            "createdAt": row["created_at"],
            "updatedAt": row["updated_at"],
        }
        for row in rows
    ]


def _exists(conn: sqlite3.Connection, owner: str, campaign_id: str) -> bool:
    return (
        conn.execute(
            "SELECT 1 FROM product_campaigns WHERE id = ? AND owner_sub = ?", (campaign_id, owner)
        ).fetchone()
        is not None
    )


def _name_error(
    conn: sqlite3.Connection, owner: str, name: str | None, campaign_id: str | None
) -> JSONResponse | None:
    if not name:
        return error("Informe o nome da campanha.")
    if len(name) > MAX_NAME:
        return error(f"O nome da campanha passa de {MAX_NAME} caracteres.")
    # casefold no Python: o NOCASE do SQLite não iguala letras acentuadas.
    for row in conn.execute(
        "SELECT id, name FROM product_campaigns WHERE owner_sub = ?", (owner,)
    ):
        if row["id"] != campaign_id and row["name"].casefold() == name.casefold():
            return error(f'Já existe a campanha "{row["name"]}".', 409)
    return None


def _known_ids(
    conn: sqlite3.Connection, owner: str, table: str, raw: Any
) -> list[str] | None:
    """Ids sem repetição, ou None se a lista é inválida ou cita algo que não existe."""
    if not isinstance(raw, list) or not all(isinstance(value, str) for value in raw):
        return None
    known = {
        row["id"] for row in conn.execute(f"SELECT id FROM {table} WHERE owner_sub = ?", (owner,))
    }
    wanted = list(dict.fromkeys(raw))
    return wanted if all(value in known for value in wanted) else None


def _set_current(conn: sqlite3.Connection, owner: str, campaign_id: str, current: int) -> None:
    if current:
        conn.execute(
            "UPDATE product_campaigns SET is_current = 0 WHERE owner_sub = ? AND id != ?",
            (owner, campaign_id),
        )
    conn.execute(
        "UPDATE product_campaigns SET is_current = ? WHERE id = ? AND owner_sub = ?",
        (current, campaign_id, owner),
    )


@router.get("/api/product-campaigns")
def list_campaigns(
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    return {"product_campaigns": _payload(conn, user["sub"])}


@router.post("/api/product-campaigns")
async def create_campaign(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    """body: {name, current?, product_ids?}"""
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    owner = user["sub"]
    name = text(body.get("name"))
    if (problem := _name_error(conn, owner, name, None)) is not None:
        return problem
    product_ids = _known_ids(conn, owner, "products", body.get("product_ids", []))
    if product_ids is None:
        return error("Lista de produtos inválida. Atualize a tela e tente de novo.")
    now = now_ms()
    campaign_id = new_id()
    conn.execute(
        "INSERT INTO product_campaigns (id, owner_sub, name, is_current, created_at, updated_at) "
        "VALUES (?, ?, ?, 0, ?, ?)",
        (campaign_id, owner, name, now, now),
    )
    _set_current(conn, owner, campaign_id, flag(body.get("current")))
    link_products(conn, owner, campaign_id, product_ids, now)
    return JSONResponse(
        {"product_campaign": _payload(conn, owner, campaign_id)[0]}, status_code=201
    )


@router.patch("/api/product-campaigns/{campaign_id}")
async def update_campaign(
    campaign_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    """body: {name?, current?, product_ids?}; product_ids é a lista completa."""
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    if not any(key in body for key in ("name", "current", "product_ids")):
        return error("Nenhuma alteração informada.")
    owner = user["sub"]
    if not _exists(conn, owner, campaign_id):
        return error("Campanha não encontrada.", 404)
    now = now_ms()
    name = text(body.get("name"))
    if "name" in body and (problem := _name_error(conn, owner, name, campaign_id)) is not None:
        return problem
    product_ids = None
    if "product_ids" in body:
        product_ids = _known_ids(conn, owner, "products", body["product_ids"])
        if product_ids is None:
            return error("Lista de produtos inválida. Atualize a tela e tente de novo.")
    if "name" in body:
        conn.execute(
            "UPDATE product_campaigns SET name = ? WHERE id = ? AND owner_sub = ?",
            (name, campaign_id, owner),
        )
    if "current" in body:
        _set_current(conn, owner, campaign_id, flag(body["current"]))
    if product_ids is not None:
        conn.execute(
            "DELETE FROM product_campaign_items WHERE campaign_id = ? AND owner_sub = ?",
            (campaign_id, owner),
        )
        link_products(conn, owner, campaign_id, product_ids, now)
    conn.execute(
        "UPDATE product_campaigns SET updated_at = ? WHERE id = ? AND owner_sub = ?",
        (now, campaign_id, owner),
    )
    return {"product_campaign": _payload(conn, owner, campaign_id)[0]}


@router.delete("/api/product-campaigns/{campaign_id}")
async def delete_campaign(
    campaign_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    """Exclui só a campanha: os produtos continuam no catálogo."""
    if not confirmed(await json_body(request)):
        return error('Digite "apagar" para confirmar a exclusão.')
    owner = user["sub"]
    if not _exists(conn, owner, campaign_id):
        return error("Campanha não encontrada.", 404)
    conn.execute(
        "DELETE FROM product_campaign_items WHERE campaign_id = ? AND owner_sub = ?",
        (campaign_id, owner),
    )
    conn.execute(
        "DELETE FROM product_campaigns WHERE id = ? AND owner_sub = ?", (campaign_id, owner)
    )
    return {"ok": True}


@router.put("/api/products/{product_id}/campaigns")
async def set_product_campaigns(
    product_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    """body: {campaign_ids}: a lista completa de campanhas do produto."""
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    owner = user["sub"]
    if (
        conn.execute(
            "SELECT 1 FROM products WHERE id = ? AND owner_sub = ?", (product_id, owner)
        ).fetchone()
        is None
    ):
        return error("Produto não encontrado.", 404)
    campaign_ids = _known_ids(conn, owner, "product_campaigns", body.get("campaign_ids"))
    if campaign_ids is None:
        return error("Lista de campanhas inválida. Atualize a tela e tente de novo.")
    conn.execute(
        "DELETE FROM product_campaign_items WHERE product_id = ? AND owner_sub = ?",
        (product_id, owner),
    )
    now = now_ms()
    for campaign_id in campaign_ids:
        link_products(conn, owner, campaign_id, [product_id], now)
    return {"campaignIds": campaign_ids}
