"""Cadastro de kits (veja app/kits.py para as regras)."""

from __future__ import annotations

import sqlite3
from typing import Any

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse

from ..auth import current_user
from ..db import db_dep
from ..kits import (
    MAX_KIT_ITEMS,
    MAX_QUANTITY,
    current_extras,
    fresh_item,
    load_items,
    read_extras,
    refresh_kit,
    save_kit,
)
from ._common import error, json_body, now_ms, num, text

router = APIRouter()


def _read_items(
    conn: sqlite3.Connection, owner: str, raw: Any, saved: dict[str, dict], minimum: int
) -> tuple[list[dict], str | None]:
    """Valida a composição. Filho que já estava no kit mantém a foto gravada:
    editar o kit não atualiza preço de filho às escondidas."""
    if not isinstance(raw, list) or not all(isinstance(entry, dict) for entry in raw):
        return [], "Composição do kit inválida."
    quantities: dict[str, int] = {}
    for entry in raw:
        product_id = text(entry.get("product_id"))
        quantity = num(entry.get("quantity"))
        if not product_id:
            return [], "Escolha o produto em cada linha do kit."
        if quantity is None or quantity < 1 or quantity != int(quantity) or quantity > MAX_QUANTITY:
            return [], f"A quantidade de cada produto precisa ser um número inteiro de 1 a {MAX_QUANTITY}."
        if product_id in quantities:
            return [], "O mesmo produto aparece duas vezes. Some as quantidades numa linha só."
        quantities[product_id] = int(quantity)
    if len(quantities) > MAX_KIT_ITEMS:
        return [], f"Use no máximo {MAX_KIT_ITEMS} produtos por kit."
    if sum(quantities.values()) < minimum:
        return [], "Um kit precisa de pelo menos duas peças, ou de um produto com agregados."
    items = []
    for product_id, quantity in quantities.items():
        fresh = fresh_item(conn, owner, product_id, quantity)
        if fresh is None:
            return [], "Um dos produtos do kit não existe mais. Recarregue a página."
        if fresh["is_kit"]:
            return [], f'"{fresh["name"]}" já é um kit, e um kit não entra dentro de outro.'
        kept = saved.get(product_id)
        items.append({**kept, "quantity": quantity} if kept else fresh)
    return items, None


async def _save(
    request: Request, conn: sqlite3.Connection, owner: str, kit_id: str | None
) -> JSONResponse:
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    name = text(body.get("name"))
    if not name:
        return error("Informe o nome do kit.")
    saved: dict[str, dict] = {}
    if kit_id is not None:
        kit = conn.execute(
            "SELECT is_kit FROM products WHERE id = ? AND owner_sub = ?", (kit_id, owner)
        ).fetchone()
        if kit is None or not kit["is_kit"]:
            return error("Kit não encontrado.", 404)
        saved = {
            item["product_id"]: item for item in load_items(conn, owner, kit_id).get(kit_id, [])
        }
    extras, problem = read_extras(
        conn, owner, body, current_extras(conn, owner, kit_id) if kit_id else {}
    )
    if problem:
        return error(problem)
    minimum = 1 if any(extras.values()) else 2
    items, problem = _read_items(conn, owner, body.get("items"), saved, minimum)
    if problem:
        return error(problem)
    # Sem preço, o kit acompanha a soma dos filhos.
    price = None
    if body.get("sell_price") is not None:
        price = num(body.get("sell_price"))
        if price is None or price <= 0:
            return error("O preço específico do kit precisa ser maior que zero.")
    sku = text(body.get("sku"))
    identity = {
        "name": name,
        "sku": sku[:40] if sku else None,
        "description": text(body.get("description")),
    }
    saved_id = save_kit(
        conn,
        owner,
        kit_id,
        identity,
        items,
        price,
        extras,
        now_ms(),
        text(body.get("version_label")),
        text(body.get("version_notes")),
    )
    return JSONResponse({"product": {"id": saved_id}}, status_code=200 if kit_id else 201)


@router.post("/api/kits")
async def create_kit(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    return await _save(request, conn, user["sub"], None)


@router.put("/api/kits/{kit_id}")
async def update_kit(
    kit_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    return await _save(request, conn, user["sub"], kit_id)


@router.post("/api/kits/{kit_id}/refresh")
async def refresh(
    kit_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    """Atualiza os filhos desatualizados. body: {confirmation: "atualizar", product_ids?}"""
    body: Any = await json_body(request)
    if not isinstance(body, dict) or (text(body.get("confirmation")) or "").lower() != "atualizar":
        return error('Digite "atualizar" para confirmar.')
    owner = user["sub"]
    if kit_id not in load_items(conn, owner, kit_id):
        return error("Kit não encontrado.", 404)
    raw = body.get("product_ids")
    if raw is not None and not isinstance(raw, list):
        return error("Dados inválidos.")
    wanted = {str(value) for value in raw} if raw is not None else None
    updated = refresh_kit(conn, owner, kit_id, wanted, now_ms())
    if not updated:
        return error("O kit já está com os valores atuais.", 409)
    return {"updated": updated}
