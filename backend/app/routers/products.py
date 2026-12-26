"""Produtos e versões de precificação."""

from __future__ import annotations

import json
import re
import sqlite3
from typing import Any
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse

from ..auth import current_user
from ..component_usage import sync_product_components
from ..db import db_dep
from ..kits import (
    KIT_ACTIONS,
    apply_child,
    child_impact,
    kits_payload,
    missing_children,
    restore_items,
)
from .photos import delete_product_photos
from .product_files import delete_product_files
from ._common import confirmed, error, json_body, json_or, new_id, now_ms, num, text

router = APIRouter()

PRODUCT_SELECT = (
    "SELECT id, name, sku, description, material_id, production_lot_id, weight_g, print_hours, "
    "cost_price, sell_price, margin_pct, current_version, cost_breakdown, active, created_at, "
    "updated_at, is_kit FROM products"
)

VERSION_COLUMNS = (
    "id, product_id, version, label, notes, inputs, cost_breakdown, cost_price, sell_price, "
    "margin_pct, production_lot_id, created_at, name, sku, description, tech_links, tech_notes"
)

MAX_LINKS = 20
MAX_NOTES = 20000
_SCHEME = re.compile(r"^[a-z][a-z0-9+.-]*:", re.IGNORECASE)
_HOST_PORT = re.compile(r"^[^/:]+:\d+(/|$)")

PRODUCT_COMPONENT_SELECT = (
    "SELECT pc.id, pc.product_id, pc.material_id, pc.quantity, pc.position, pc.created_at, "
    "pc.updated_at, m.name AS material_name, m.unit AS unit, m.cost_per_unit AS unit_cost, "
    "m.category AS material_category "
    "FROM product_components pc "
    "LEFT JOIN materials m ON m.id = pc.material_id AND m.owner_sub = pc.owner_sub "
    "WHERE pc.owner_sub = ?"
)


def map_product(row: sqlite3.Row, kit: dict | None = None) -> dict:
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
        "isKit": bool(row["is_kit"]),
        "kit": kit,
    }


def _kit_impact_response(impact: list[dict]) -> JSONResponse:
    """409 com o resumo: a tela pergunta e repete o pedido com `kit_action`."""
    names = ", ".join(kit["name"] for kit in impact)
    return JSONResponse(
        {
            "error": f"Este ajuste muda {len(impact)} kit(s): {names}. "
            "Escolha se aplica o ajuste aos kits ou ignora.",
            "code": "kit_impact",
            "kits": impact,
        },
        status_code=409,
    )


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
        "name": row["name"],
        "sku": row["sku"],
        "description": row["description"],
        "techLinks": _stored_links(row["tech_links"]),
        "techNotes": row["tech_notes"],
    }


def _stored_links(raw: str | None) -> list[dict]:
    try:
        links = json.loads(raw or "[]")
    except ValueError:
        return []
    return links if isinstance(links, list) else []


def _clean_url(raw: Any) -> str | None:
    """Endereço http(s) pronto para virar link, ou None quando não serve.

    Só http e https: "javascript:" e afins virariam código ao clicar.
    """
    url = str(raw or "").strip()
    if not _SCHEME.match(url) or _HOST_PORT.match(url):
        url = f"https://{url}"
    try:
        parts = urlsplit(url)
        host = parts.hostname
    except ValueError:
        return None
    if parts.scheme.lower() not in ("http", "https") or not host:
        return None
    if len(url) > 2000 or re.search(r"\s", url):
        return None
    return url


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
    kits = kits_payload(conn, user["sub"])
    return {"products": [map_product(row, kits.get(row["id"])) for row in rows]}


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
        "cost_breakdown, cost_price, sell_price, margin_pct, production_lot_id, created_at, "
        "name, sku, description) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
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
            name,
            sku,
            description,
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
                "isKit": False,
                "kit": None,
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
    # A versão vigente acompanha: ela é o retrato do produto como está agora.
    conn.execute(
        "UPDATE product_versions SET (name, sku, description) = "
        "(SELECT name, sku, description FROM products WHERE id = ?) "
        "WHERE product_id = ? AND owner_sub = ? AND version = "
        "(SELECT current_version FROM products WHERE id = ?)",
        (product_id, product_id, owner, product_id),
    )
    row = conn.execute(
        f"{PRODUCT_SELECT} WHERE id = ? AND owner_sub = ?", (product_id, owner)
    ).fetchone()
    return {"product": map_product(row, kits_payload(conn, owner, product_id).get(product_id))}


@router.patch("/api/products/{product_id}/sheet")
async def update_product_sheet(
    product_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    """Links e texto livre da ficha técnica, gravados na versão vigente.

    Não cria versão: anotar um link não muda custo nem preço. A próxima versão
    herda a ficha e as anteriores ficam com a que tinham.
    """
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    owner = user["sub"]
    version = conn.execute(
        "SELECT v.id FROM product_versions v JOIN products p ON p.id = v.product_id "
        "AND p.owner_sub = v.owner_sub AND p.current_version = v.version "
        "WHERE p.id = ? AND p.owner_sub = ?",
        (product_id, owner),
    ).fetchone()
    if version is None:
        return error("Produto não encontrado.", 404)
    updates: list[str] = []
    values: list[Any] = []
    if "links" in body:
        raw_links = body.get("links")
        if not isinstance(raw_links, list) or not all(isinstance(x, dict) for x in raw_links):
            return error("Lista de links inválida.")
        filled = [item for item in raw_links if text(item.get("url")) or text(item.get("label"))]
        if len(filled) > MAX_LINKS:
            return error(f"Use no máximo {MAX_LINKS} links por produto.")
        links = []
        for item in filled:
            url = _clean_url(item.get("url"))
            label = (text(item.get("label")) or "")[:120]
            if url is None:
                shown = text(item.get("url")) or label
                return error(f'Link inválido: "{shown[:80]}". Use um endereço http ou https.')
            links.append({"label": label, "url": url})
        updates.append("tech_links = ?")
        values.append(json.dumps(links, ensure_ascii=False))
    if "notes" in body:
        notes = text(body.get("notes"))
        if notes and len(notes) > MAX_NOTES:
            return error(f"O texto passa de {MAX_NOTES} caracteres.")
        updates.append("tech_notes = ?")
        values.append(notes)
    if not updates:
        return error("Nenhuma alteração informada.")
    conn.execute(
        f"UPDATE product_versions SET {', '.join(updates)} WHERE id = ? AND owner_sub = ?",
        (*values, version["id"], owner),
    )
    row = conn.execute(
        f"SELECT {VERSION_COLUMNS} FROM product_versions WHERE id = ? AND owner_sub = ?",
        (version["id"], owner),
    ).fetchone()
    return {"product_version": map_version(row)}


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
    kits = conn.execute(
        "SELECT p.name FROM product_kit_items k JOIN products p ON p.id = k.kit_id "
        "AND p.owner_sub = k.owner_sub WHERE k.owner_sub = ? AND k.product_id = ? "
        "ORDER BY p.name COLLATE NOCASE",
        (owner, product_id),
    ).fetchall()
    if kits:
        return error(
            f"Este produto faz parte de: {', '.join(row['name'] for row in kits)}. Tire o produto "
            "do kit antes de excluir, ou só desative o produto.",
            409,
        )
    conn.execute(
        "DELETE FROM product_kit_items WHERE kit_id = ? AND owner_sub = ?", (product_id, owner)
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
    delete_product_files(conn, owner, product_id)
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
        "SELECT id, current_version, material_id, name, sku, description, is_kit FROM products "
        "WHERE id = ? AND owner_sub = ?",
        (product_id, owner),
    ).fetchone()
    if product is None:
        return error("Produto não encontrado.", 404)
    if product["is_kit"]:
        return error("Este produto é um kit. Use \"Editar kit\" para mudar a composição ou o preço.", 409)
    max_row = conn.execute(
        "SELECT MAX(version) AS version FROM product_versions "
        "WHERE product_id = ? AND owner_sub = ?",
        (product_id, owner),
    ).fetchone()
    current_version = product["current_version"] or 0
    next_version = max(max_row["version"] or 0, current_version) + 1
    # Editar o produto também passa por aqui: quem não manda nome, SKU ou
    # descrição mantém os atuais.
    name = text(body.get("name")) if "name" in body else product["name"]
    if not name:
        return error("Informe o nome do produto.")
    sku = text(body.get("sku")) if "sku" in body else product["sku"]
    sku = sku[:40] if sku else None
    description = text(body.get("description")) if "description" in body else product["description"]
    sheet = conn.execute(
        "SELECT tech_links, tech_notes FROM product_versions "
        "WHERE product_id = ? AND owner_sub = ? AND version = ?",
        (product_id, owner, current_version),
    ).fetchone()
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
    kit_action = body.get("kit_action")
    impact = child_impact(conn, owner, product_id, cost_price, sell_price, inputs)
    if impact and kit_action not in KIT_ACTIONS:
        return _kit_impact_response(impact)
    now = now_ms()
    version_id = new_id()
    conn.execute(
        "INSERT INTO product_versions (id, owner_sub, product_id, version, label, notes, inputs, "
        "cost_breakdown, cost_price, sell_price, margin_pct, production_lot_id, created_at, "
        "name, sku, description, tech_links, tech_notes) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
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
            name,
            sku,
            description,
            sheet["tech_links"] if sheet else None,
            sheet["tech_notes"] if sheet else None,
        ),
    )
    sync_product_components(conn, owner, product_id, inputs, now)
    # A nova versão já passa a ser o preço usado por jobs e orçamentos.
    conn.execute(
        "UPDATE products SET name = ?, sku = ?, description = ?, weight_g = ?, print_hours = ?, cost_price = ?, sell_price = ?, "
        "margin_pct = ?, current_version = ?, cost_breakdown = ?, production_lot_id = ?, "
        "material_id = ?, updated_at = ? WHERE id = ? AND owner_sub = ?",
        (
            name,
            sku,
            description,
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
    if kit_action == "apply":
        apply_child(conn, owner, product_id, impact, now)
    row = conn.execute(
        f"SELECT {VERSION_COLUMNS} FROM product_versions WHERE id = ? AND owner_sub = ?",
        (version_id, owner),
    ).fetchone()
    return JSONResponse({"product_version": map_version(row)}, status_code=201)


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
async def activate_product_version(
    product_id: str,
    version_id: str,
    request: Request,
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
        "SELECT weight_g, print_hours, material_id, name, sku, description, is_kit FROM products WHERE id = ? AND owner_sub = ?",
        (product_id, owner),
    ).fetchone()
    if product is None:
        return error("Produto não encontrado.", 404)
    if product["is_kit"] and missing_children(conn, owner, version["inputs"]):
        return error("Esta versão do kit usa um produto que já foi excluído.", 409)
    body: Any = await json_body(request)
    kit_action = body.get("kit_action") if isinstance(body, dict) else None
    impact = child_impact(
        conn, owner, product_id, version["cost_price"], version["sell_price"], version["inputs"]
    )
    if impact and kit_action not in KIT_ACTIONS:
        return _kit_impact_response(impact)
    # Peso, horas e filamento também são da versão: sem isso o job usaria o preço
    # de uma versão com as gramas de outra.
    specs = _version_specs(version["inputs"], product)
    identity = version if version["name"] else product
    conn.execute(
        "UPDATE products SET cost_price = ?, sell_price = ?, margin_pct = ?, "
        "current_version = ?, cost_breakdown = ?, production_lot_id = ?, weight_g = ?, "
        "print_hours = ?, material_id = ?, name = ?, sku = ?, description = ?, updated_at = ? WHERE id = ? AND owner_sub = ?",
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
            identity["name"],
            identity["sku"],
            identity["description"],
            now_ms(),
            product_id,
            owner,
        ),
    )
    sync_product_components(conn, owner, product_id, version["inputs"], now_ms())
    if product["is_kit"]:
        restore_items(conn, owner, product_id, version["inputs"], now_ms())
    if kit_action == "apply":
        apply_child(conn, owner, product_id, impact, now_ms())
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
