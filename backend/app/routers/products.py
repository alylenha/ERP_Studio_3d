"""Produtos e versões de precificação."""

from __future__ import annotations

import json
import sqlite3
from typing import Any

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse

from ..auth import current_user
from ..component_usage import sync_product_components
from ..db import db_dep
from .photos import delete_product_photos
from ._common import confirmed, error, json_body, json_or, new_id, now_ms, num, text

router = APIRouter()

PRODUCT_SELECT = (
    "SELECT id, name, sku, description, material_id, production_lot_id, weight_g, print_hours, "
    "cost_price, sell_price, margin_pct, current_version, cost_breakdown, active, created_at, "
    "updated_at FROM products"
)

VERSION_COLUMNS = (
    "id, product_id, version, label, notes, inputs, cost_breakdown, cost_price, sell_price, "
    "margin_pct, production_lot_id, created_at"
)

PRODUCT_COMPONENT_SELECT = (
    "SELECT pc.id, pc.product_id, pc.material_id, pc.quantity, pc.position, pc.created_at, "
    "pc.updated_at, m.name AS material_name, m.unit AS unit, m.cost_per_unit AS unit_cost, "
    "m.category AS material_category "
    "FROM product_components pc "
    "LEFT JOIN materials m ON m.id = pc.material_id AND m.owner_sub = pc.owner_sub "
    "WHERE pc.owner_sub = ?"
)


def map_product(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "name": row["name"],
        "sku": row["sku"],
        "description": row["description"],
        "materialId": row["material_id"],
        "productionLotId": row["production_lot_id"],
        "weightG": row["weight_g"],
        "printHours": row["print_hours"],
        "costPrice": row["cost_price"],
        "sellPrice": row["sell_price"],
        "marginPct": row["margin_pct"],
        "currentVersion": row["current_version"],
        "costBreakdown": row["cost_breakdown"],
        "active": bool(row["active"]),
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


def map_version(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "productId": row["product_id"],
        "version": row["version"],
        "label": row["label"],
        "notes": row["notes"],
        "inputs": row["inputs"],
        "costBreakdown": row["cost_breakdown"],
        "costPrice": row["cost_price"],
        "sellPrice": row["sell_price"],
        "marginPct": row["margin_pct"],
        "productionLotId": row["production_lot_id"],
        "createdAt": row["created_at"],
    }


def map_product_component(row: sqlite3.Row) -> dict:
    quantity = row["quantity"] or 0
    unit_cost = row["unit_cost"] or 0
    return {
        "id": row["id"],
        "productId": row["product_id"],
        "materialId": row["material_id"],
        "materialName": row["material_name"],
        "unit": row["unit"] or "un",
        "quantity": quantity,
        "unitCost": unit_cost,
        "total": quantity * unit_cost,
        "position": row["position"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


@router.get("/api/products")
def list_products(conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)):
    rows = conn.execute(
        f"{PRODUCT_SELECT} WHERE owner_sub = ? ORDER BY active DESC, name COLLATE NOCASE",
        (user["sub"],),
    ).fetchall()
    return {"products": [map_product(row) for row in rows]}


@router.post("/api/products")
async def create_product(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    name = str(body.get("name") or "").strip()
    if not name:
        return error("Informe o nome do produto.")
    owner = user["sub"]
    now = now_ms()
    product_id = new_id()
    version_id = new_id()
    sku = text(body.get("sku"))
    sku = sku[:40] if sku else None
    description = text(body.get("description"))
    material_id = text(body.get("material_id"))
    production_lot_id = text(body.get("production_lot_id"))
    weight_g = num(body.get("weight_g"), 0.0) or 0.0
    print_hours = num(body.get("print_hours"), 0.0) or 0.0
    cost_price = num(body.get("cost_price"), 0.0) or 0.0
    sell_price = num(body.get("sell_price"), 0.0) or 0.0
    margin_pct = num(body.get("margin_pct"), 0.0) or 0.0
    if min(weight_g, print_hours, cost_price, sell_price) < 0:
        return error("Peso, horas, custo e preço não podem ser negativos.")
    inputs = json_or(body.get("inputs"), {})
    breakdown = json_or(body.get("cost_breakdown"), [])
    label = text(body.get("version_label"))
    version_notes = text(body.get("version_notes"))
    conn.execute(
        "INSERT INTO products (id, owner_sub, name, sku, description, material_id, "
        "production_lot_id, weight_g, print_hours, cost_price, sell_price, margin_pct, "
        "current_version, cost_breakdown, active, created_at, updated_at) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 1, ?, ?)",
        (
            product_id,
            owner,
            name,
            sku,
            description,
            material_id,
            production_lot_id,
            weight_g,
            print_hours,
            cost_price,
            sell_price,
            margin_pct,
            breakdown,
            now,
            now,
        ),
    )
    conn.execute(
        "INSERT INTO product_versions (id, owner_sub, product_id, version, label, notes, inputs, "
        "cost_breakdown, cost_price, sell_price, margin_pct, production_lot_id, created_at) "
        "VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            version_id,
            owner,
            product_id,
            label,
            version_notes,
            inputs,
            breakdown,
            cost_price,
            sell_price,
            margin_pct,
            production_lot_id,
            now,
        ),
    )
    sync_product_components(conn, owner, product_id, inputs, now)
    return JSONResponse(
        {
            "product": {
                "id": product_id,
                "name": name,
                "sku": sku,
                "description": description,
                "materialId": material_id,
                "productionLotId": production_lot_id,
                "weightG": weight_g,
                "printHours": print_hours,
                "costPrice": cost_price,
                "sellPrice": sell_price,
                "marginPct": margin_pct,
                "currentVersion": 1,
                "costBreakdown": breakdown,
                "active": True,
                "createdAt": now,
                "updatedAt": now,
            }
        },
        status_code=201,
    )


@router.patch("/api/products/{product_id}")
async def update_product(
    product_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    owner = user["sub"]
    existing = conn.execute(
        "SELECT id FROM products WHERE id = ? AND owner_sub = ?", (product_id, owner)
    ).fetchone()
    if existing is None:
        return error("Produto não encontrado.", 404)
    updates: list[str] = []
    values: list[Any] = []
    if "name" in body:
        name = str(body.get("name") or "").strip()
        if not name:
            return error("Informe o nome do produto.")
        updates.append("name = ?")
        values.append(name)
    if "sku" in body:
        sku = str(body["sku"]).strip()[:40] if body.get("sku") else None
        updates.append("sku = ?")
        values.append(sku)
    if "description" in body:
        updates.append("description = ?")
        values.append(str(body["description"]).strip() if body.get("description") else None)
    if "active" in body:
        updates.append("active = ?")
        values.append(1 if body.get("active") else 0)
    if not updates:
        return error("Nenhuma alteração informada.")
    updates.append("updated_at = ?")
    values.extend([now_ms(), product_id, owner])
    conn.execute(
        f"UPDATE products SET {', '.join(updates)} WHERE id = ? AND owner_sub = ?",
        tuple(values),
    )
    row = conn.execute(
        f"{PRODUCT_SELECT} WHERE id = ? AND owner_sub = ?", (product_id, owner)
    ).fetchone()
    return {"product": map_product(row)}


# Só o que ainda vai usar o produto trava a exclusão. Job não entra: ele guarda a
# própria cópia do nome, das gramas e dos agregados.
PRODUCT_LINKS = (
    (
        "SELECT 1 FROM quote_items i JOIN quotes q ON q.id = i.quote_id AND q.owner_sub = i.owner_sub "
        "WHERE i.owner_sub = ? AND i.product_id = ? AND q.converted_invoice_id IS NULL "
        "AND q.crm_stage != 'lost' LIMIT 1",
        "orçamento em aberto",
    ),
    (
        "SELECT 1 FROM ml_listing_links WHERE owner_sub = ? AND product_id = ? LIMIT 1",
        "anúncio do Mercado Livre",
    ),
)


@router.delete("/api/products/{product_id}")
async def delete_product(
    product_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not confirmed(body):
        return error('Digite "apagar" para confirmar a exclusão.')
    owner = user["sub"]
    existing = conn.execute(
        "SELECT id FROM products WHERE id = ? AND owner_sub = ?", (product_id, owner)
    ).fetchone()
    if existing is None:
        return error("Produto não encontrado.", 404)
    stock = conn.execute(
        "SELECT COALESCE(SUM(quantity), 0) FROM product_stock_moves "
        "WHERE owner_sub = ? AND product_id = ?",
        (owner, product_id),
    ).fetchone()[0]
    if float(stock or 0) > 1e-9:
        return error(
            f"Este produto tem {float(stock):g} peça(s) no estoque de prontos. "
            "Dê baixa (acerto) antes de excluir, ou só desative o produto.",
            409,
        )
    in_use = [
        label
        for query, label in PRODUCT_LINKS
        if conn.execute(query, (owner, product_id)).fetchone()
    ]
    if in_use:
        return error(
            f"Este produto está em uso em: {', '.join(in_use)}. Remova o vínculo antes de "
            "excluir, ou só desative o produto.",
            409,
        )
    conn.execute(
        "DELETE FROM product_versions WHERE product_id = ? AND owner_sub = ?", (product_id, owner)
    )
    conn.execute(
        "DELETE FROM product_checklist_items WHERE product_id = ? AND owner_sub = ?",
        (product_id, owner),
    )
    conn.execute(
        "DELETE FROM product_components WHERE product_id = ? AND owner_sub = ?",
        (product_id, owner),
    )
    delete_product_photos(conn, owner, product_id)
    conn.execute("DELETE FROM products WHERE id = ? AND owner_sub = ?", (product_id, owner))
    return {"ok": True}


@router.get("/api/product-components")
def list_product_components(
    product_id: str | None = None,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    owner = user["sub"]
    if product_id:
        rows = conn.execute(
            f"{PRODUCT_COMPONENT_SELECT} AND pc.product_id = ? "
            "ORDER BY pc.position ASC, pc.created_at ASC",
            (owner, product_id),
        ).fetchall()
    else:
        rows = conn.execute(
            f"{PRODUCT_COMPONENT_SELECT} ORDER BY pc.product_id, pc.position ASC, pc.created_at ASC",
            (owner,),
        ).fetchall()
    return {"product_components": [map_product_component(row) for row in rows]}


@router.get("/api/product-versions")
def list_product_versions(
    product_id: str | None = None,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    owner = user["sub"]
    if product_id:
        rows = conn.execute(
            f"SELECT {VERSION_COLUMNS} FROM product_versions WHERE owner_sub = ? "
            "AND product_id = ? ORDER BY version DESC",
            (owner, product_id),
        ).fetchall()
    else:
        rows = conn.execute(
            f"SELECT {VERSION_COLUMNS} FROM product_versions WHERE owner_sub = ? "
            "ORDER BY created_at DESC",
            (owner,),
        ).fetchall()
    return {"product_versions": [map_version(row) for row in rows]}


@router.post("/api/products/{product_id}/versions")
async def create_product_version(
    product_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    owner = user["sub"]
    product = conn.execute(
        "SELECT id, current_version, material_id FROM products WHERE id = ? AND owner_sub = ?",
        (product_id, owner),
    ).fetchone()
    if product is None:
        return error("Produto não encontrado.", 404)
    max_row = conn.execute(
        "SELECT MAX(version) AS version FROM product_versions "
        "WHERE product_id = ? AND owner_sub = ?",
        (product_id, owner),
    ).fetchone()
    current_version = product["current_version"] or 0
    next_version = max(max_row["version"] or 0, current_version) + 1
    weight_g = num(body.get("weight_g"), 0.0) or 0.0
    print_hours = num(body.get("print_hours"), 0.0) or 0.0
    cost_price = num(body.get("cost_price"), 0.0) or 0.0
    sell_price = num(body.get("sell_price"), 0.0) or 0.0
    margin_pct = num(body.get("margin_pct"), 0.0) or 0.0
    if min(weight_g, print_hours, cost_price, sell_price) < 0:
        return error("Peso, horas, custo e preço não podem ser negativos.")
    inputs = json_or(body.get("inputs"), {})
    breakdown = json_or(body.get("cost_breakdown"), [])
    production_lot_id = text(body.get("production_lot_id"))
    label = text(body.get("version_label"))
    version_notes = text(body.get("version_notes"))
    now = now_ms()
    version_id = new_id()
    conn.execute(
        "INSERT INTO product_versions (id, owner_sub, product_id, version, label, notes, inputs, "
        "cost_breakdown, cost_price, sell_price, margin_pct, production_lot_id, created_at) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            version_id,
            owner,
            product_id,
            next_version,
            label,
            version_notes,
            inputs,
            breakdown,
            cost_price,
            sell_price,
            margin_pct,
            production_lot_id,
            now,
        ),
    )
    sync_product_components(conn, owner, product_id, inputs, now)
    # A nova versão já passa a ser o preço usado por jobs e orçamentos.
    conn.execute(
        "UPDATE products SET weight_g = ?, print_hours = ?, cost_price = ?, sell_price = ?, "
        "margin_pct = ?, current_version = ?, cost_breakdown = ?, production_lot_id = ?, "
        "material_id = ?, updated_at = ? WHERE id = ? AND owner_sub = ?",
        (
            weight_g,
            print_hours,
            cost_price,
            sell_price,
            margin_pct,
            next_version,
            breakdown,
            production_lot_id,
            text(body.get("material_id")) if "material_id" in body else product["material_id"],
            now,
            product_id,
            owner,
        ),
    )
    return JSONResponse(
        {
            "product_version": {
                "id": version_id,
                "productId": product_id,
                "version": next_version,
                "label": label,
                "notes": version_notes,
                "inputs": inputs,
                "costBreakdown": breakdown,
                "costPrice": cost_price,
                "sellPrice": sell_price,
                "marginPct": margin_pct,
                "productionLotId": production_lot_id,
                "createdAt": now,
            }
        },
        status_code=201,
    )


def _version_specs(raw_inputs: Any, product: sqlite3.Row) -> dict[str, Any]:
    """Peso, horas e filamento guardados na calculadora da versão."""
    try:
        inputs = json.loads(raw_inputs or "{}")
    except (TypeError, ValueError):
        inputs = {}
    if not isinstance(inputs, dict):
        inputs = {}
    weight = num(inputs.get("weightG"))
    pieces = max(num(inputs.get("pieces"), 1.0) or 1.0, 1.0)
    hours = num(inputs.get("printHours"))
    return {
        "weight_g": weight if weight is not None else product["weight_g"],
        "print_hours": hours / pieces if hours is not None else product["print_hours"],
        "material_id": (
            text(inputs.get("materialId")) if "materialId" in inputs else product["material_id"]
        ),
    }


@router.post("/api/products/{product_id}/versions/{version_id}/activate")
def activate_product_version(
    product_id: str,
    version_id: str,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    owner = user["sub"]
    version = conn.execute(
        f"SELECT {VERSION_COLUMNS} FROM product_versions "
        "WHERE id = ? AND product_id = ? AND owner_sub = ?",
        (version_id, product_id, owner),
    ).fetchone()
    if version is None:
        return error("Versão não encontrada.", 404)
    product = conn.execute(
        "SELECT weight_g, print_hours, material_id FROM products WHERE id = ? AND owner_sub = ?",
        (product_id, owner),
    ).fetchone()
    if product is None:
        return error("Produto não encontrado.", 404)
    # Peso, horas e filamento também são da versão: sem isso o job usaria o preço
    # de uma versão com as gramas de outra.
    specs = _version_specs(version["inputs"], product)
    conn.execute(
        "UPDATE products SET cost_price = ?, sell_price = ?, margin_pct = ?, "
        "current_version = ?, cost_breakdown = ?, production_lot_id = ?, weight_g = ?, "
        "print_hours = ?, material_id = ?, updated_at = ? WHERE id = ? AND owner_sub = ?",
        (
            version["cost_price"],
            version["sell_price"],
            version["margin_pct"],
            version["version"],
            version["cost_breakdown"],
            version["production_lot_id"],
            specs["weight_g"],
            specs["print_hours"],
            specs["material_id"],
            now_ms(),
            product_id,
            owner,
        ),
    )
    sync_product_components(conn, owner, product_id, version["inputs"], now_ms())
    return {"ok": True}


@router.delete("/api/product-versions/{version_id}")
async def delete_product_version(
    version_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not confirmed(body):
        return error('Digite "apagar" para confirmar a exclusão.')
    owner = user["sub"]
    version = conn.execute(
        "SELECT id, product_id, version FROM product_versions WHERE id = ? AND owner_sub = ?",
        (version_id, owner),
    ).fetchone()
    if version is None:
        return error("Versão não encontrada.", 404)
    product = conn.execute(
        "SELECT current_version FROM products WHERE id = ? AND owner_sub = ?",
        (version["product_id"], owner),
    ).fetchone()
    if product is not None and product["current_version"] == version["version"]:
        return error(
            "A versão vigente não pode ser excluída. Torne outra versão vigente primeiro.", 409
        )
    total = conn.execute(
        "SELECT COUNT(*) AS total FROM product_versions WHERE product_id = ? AND owner_sub = ?",
        (version["product_id"], owner),
    ).fetchone()
    if (total["total"] or 0) <= 1:
        return error("O produto precisa manter pelo menos uma versão.", 409)
    conn.execute("DELETE FROM product_versions WHERE id = ? AND owner_sub = ?", (version_id, owner))
    return {"ok": True}
