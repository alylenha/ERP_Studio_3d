"""Clientes (customers), despesas, materiais e registros de produção."""

from __future__ import annotations

import re
import sqlite3
from typing import Any

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse

from ..auth import current_user
from ..db import db_dep
from ._common import (
    MATERIAL_STOCK_EXTRAS,
    company_ref,
    error,
    json_body,
    kept_text,
    new_id,
    now_ms,
    num,
    required_text,
    text,
)

router = APIRouter()

HEX_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")

# Grupos de insumo de um item agregado. Sem grupo = componente do produto
# (argola, ímã, switch); com grupo = material de acabamento/montagem/embalagem.
SUPPLY_GROUPS = {"finishing", "assembly", "packaging"}


def supply_group(value: Any) -> str | None:
    group = (text(value) or "").lower()
    return group if group in SUPPLY_GROUPS else None


def map_customer(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "companyId": row["company_id"],
        "partnerId": row["company_id"],
        "contactId": row["contact_id"],
        "name": row["name"],
        "email": row["email"],
        "phone": row["phone"],
        "address": row["address"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


def map_expense(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "description": row["description"],
        "amount": row["amount"],
        "category": row["category"],
        "date": row["date"],
        "receiptUrl": row["receipt_url"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


FINISH_LABELS = {
    "matte": "Matte",
    "silk": "Silk",
    "texturizado": "Texturizado",
    "marmore": "Mármore",
    "madeira": "Madeira",
}


def default_filament_name(
    brand: Any, filament_type: Any, finish: Any, color_name: Any
) -> str | None:
    """Nome padrão do filamento: marca + tipo + acabamento + cor.

    Partes vazias ficam de fora, e o acabamento "comum" também (não diferencia
    nada). Devolve None se não sobrar nenhuma parte.
    """
    finish_key = (text(finish) or "").lower()
    parts = [
        text(brand),
        (text(filament_type) or "").upper() or None,
        None if finish_key in {"", "comum"} else FINISH_LABELS.get(finish_key, text(finish)),
        text(color_name),
    ]
    name = " ".join(part for part in parts if part)
    return name or None


def spool_cost_per_gram(spool_price: Any, spool_weight_g: Any) -> float | None:
    """Custo por grama de um filamento: preço do rolo ÷ peso do rolo em gramas.

    Devolve None quando falta preço ou peso válido; aí vale o custo informado.
    """
    price = num(spool_price)
    weight = num(spool_weight_g)
    if price is None or weight is None or price <= 0 or weight <= 0:
        return None
    return price / weight


NEGATIVE_MESSAGE = "Estoque, mínimo, máximo e custo não podem ser negativos."


def _has_negative(body: dict) -> bool:
    keys = ("current_stock", "minimum_stock", "maximum_stock", "cost_per_unit", "reorder_point")
    return any((num(body.get(key), 0.0) or 0.0) < 0 for key in keys)


def map_material(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "name": row["name"],
        "category": row["category"],
        "unit": row["unit"],
        "currentStock": row["current_stock"],
        "minimumStock": row["minimum_stock"],
        "maximumStock": row["maximum_stock"],
        "costPerUnit": row["cost_per_unit"],
        "brand": row["brand"],
        "filamentType": row["filament_type"],
        "finish": row["finish"],
        "colorName": row["color_name"],
        "colorHex": row["color_hex"],
        "spoolWeightG": row["spool_weight_g"],
        "spoolPrice": row["spool_price"],
        "supplier": row["supplier"],
        "reorderPoint": row["reorder_point"],
        "location": row["location"],
        "supplyGroup": row["supply_group"],
        "spec": row["spec"],
        # Saldo em lotes bloqueados (não dá para usar) e o que já foi comprado e não chegou.
        "blockedStock": row["blocked_stock"],
        "onOrder": row["on_order"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


def map_production_log(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "printJobId": row["print_job_id"],
        "materialId": row["material_id"],
        "materialLotId": row["material_lot_id"],
        "weightUsed": row["weight_used"],
        "durationMinutes": row["duration_minutes"],
        "success": row["success"],
        "notes": row["notes"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


# ------------------------------------------------------------- customers


@router.get("/api/customers")
def list_customers(conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)):
    rows = conn.execute(
        "SELECT id, company_id, contact_id, name, email, phone, address, created_at, updated_at "
        "FROM customers WHERE owner_sub = ? ORDER BY created_at DESC, id DESC",
        (user["sub"],),
    ).fetchall()
    return {"customers": [map_customer(row) for row in rows]}


@router.patch("/api/customers/{customer_id}")
async def update_customer(
    customer_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    owner = user["sub"]
    row = conn.execute(
        "SELECT company_id, contact_id, name, email, phone, address FROM customers "
        "WHERE id = ? AND owner_sub = ?",
        (customer_id, owner),
    ).fetchone()
    if row is None:
        return error("Cliente não encontrado.", 404)
    name, problem = required_text(body, "name", row["name"], "Informe o nome do cliente.")
    if problem:
        return error(problem)
    has_company, company_id = company_ref(body)
    conn.execute(
        "UPDATE customers SET company_id = ?, contact_id = ?, name = ?, email = ?, phone = ?, "
        "address = ?, updated_at = ? WHERE id = ? AND owner_sub = ?",
        (
            company_id if has_company else row["company_id"],
            kept_text(body, "contact_id", row["contact_id"]),
            name,
            *(kept_text(body, key, row[key]) for key in ("email", "phone", "address")),
            now_ms(),
            customer_id,
            owner,
        ),
    )
    return {"ok": True}


@router.delete("/api/customers/{customer_id}")
def delete_customer(
    customer_id: str,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    conn.execute("DELETE FROM customers WHERE id = ? AND owner_sub = ?", (customer_id, user["sub"]))
    return {"ok": True}


# --------------------------------------------------------------- despesas


@router.get("/api/expenses")
def list_expenses(conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)):
    rows = conn.execute(
        "SELECT id, description, amount, category, date, receipt_url, created_at, updated_at "
        "FROM expenses WHERE owner_sub = ? ORDER BY created_at DESC, id DESC",
        (user["sub"],),
    ).fetchall()
    return {"expenses": [map_expense(row) for row in rows]}


def _expense_fields(body: dict, row: sqlite3.Row | None) -> tuple[dict, str | None]:
    """Campos da despesa validados; no PATCH, o que não veio mantém o valor de `row`."""
    current = dict(row) if row is not None else {}
    description, problem = required_text(
        body, "description", current.get("description"), "Informe a descrição da despesa."
    )
    if problem:
        return {}, problem
    category, problem = required_text(
        body, "category", current.get("category"), "Informe a categoria da despesa."
    )
    if problem:
        return {}, problem
    amount = num(body.get("amount", current.get("amount")))
    if amount is None or amount <= 0:
        return {}, "O valor da despesa deve ser maior que zero."
    date = num(body.get("date", current.get("date")))
    if date is None:
        return {}, "Informe a data da despesa."
    return {
        "description": description,
        "amount": amount,
        "category": category,
        "date": int(date),
        "receipt_url": kept_text(body, "receipt_url", current.get("receipt_url")),
    }, None


@router.post("/api/expenses")
async def create_expense(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    expense, problem = _expense_fields(body, None)
    if problem:
        return error(problem)
    now = now_ms()
    expense_id = new_id()
    conn.execute(
        "INSERT INTO expenses (id, owner_sub, description, amount, category, date, receipt_url, "
        "created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            expense_id,
            user["sub"],
            expense["description"],
            expense["amount"],
            expense["category"],
            expense["date"],
            expense["receipt_url"],
            now,
            now,
        ),
    )
    return JSONResponse(
        {
            "expense": {
                "id": expense_id,
                "description": expense["description"],
                "amount": expense["amount"],
                "category": expense["category"],
                "date": expense["date"],
                "receiptUrl": expense["receipt_url"],
                "createdAt": now,
                "updatedAt": now,
            }
        },
        status_code=201,
    )


@router.patch("/api/expenses/{expense_id}")
async def update_expense(
    expense_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    row = conn.execute(
        "SELECT description, amount, category, date, receipt_url FROM expenses "
        "WHERE id = ? AND owner_sub = ?",
        (expense_id, user["sub"]),
    ).fetchone()
    if row is None:
        return error("Despesa não encontrada.", 404)
    expense, problem = _expense_fields(body, row)
    if problem:
        return error(problem)
    conn.execute(
        "UPDATE expenses SET description = ?, amount = ?, category = ?, date = ?, "
        "receipt_url = ?, updated_at = ? WHERE id = ? AND owner_sub = ?",
        (
            expense["description"],
            expense["amount"],
            expense["category"],
            expense["date"],
            expense["receipt_url"],
            now_ms(),
            expense_id,
            user["sub"],
        ),
    )
    return {"ok": True}


@router.delete("/api/expenses/{expense_id}")
def delete_expense(
    expense_id: str,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    conn.execute("DELETE FROM expenses WHERE id = ? AND owner_sub = ?", (expense_id, user["sub"]))
    return {"ok": True}


# -------------------------------------------------------------- materiais


@router.get("/api/materials")
def list_materials(
    filament_type: str | None = None,
    category: str | None = None,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    query = (
        "SELECT id, name, category, unit, current_stock, minimum_stock, maximum_stock, "
        "cost_per_unit, brand, filament_type, finish, color_name, color_hex, spool_weight_g, "
        "spool_price, supplier, reorder_point, location, supply_group, spec, created_at, "
        f"updated_at, {MATERIAL_STOCK_EXTRAS} FROM materials m WHERE owner_sub = ?"
    )
    params: list[Any] = [user["sub"]]
    if filament_type:
        query += " AND filament_type = ?"
        params.append(filament_type.upper())
    if category in {"filament", "aggregate"}:
        query += " AND category = ?"
        params.append(category)
    rows = conn.execute(query + " ORDER BY created_at DESC, id DESC", tuple(params)).fetchall()
    return {"materials": [map_material(row) for row in rows]}


@router.post("/api/materials")
async def create_material(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    name = text(body.get("name"))
    category = (text(body.get("category")) or "").lower()
    if category not in {"filament", "aggregate"}:
        # Compatibilidade: o cadastro antigo só criava filamentos; payloads sem
        # categoria continuam entrando como filamento quando têm tipo.
        category = "filament" if text(body.get("filament_type")) else "aggregate"
    is_filament = category == "filament"
    filament_type = (text(body.get("filament_type")) or "").upper() or None
    if not is_filament:
        filament_type = None
    if not name and is_filament:
        # Nome em branco: monta "marca tipo acabamento cor".
        name = default_filament_name(
            body.get("brand"), filament_type, body.get("finish"), body.get("color_name")
        )
    if not name:
        return error("Informe o nome do material.")
    color_hex = text(body.get("color_hex")) if is_filament else None
    if color_hex:
        color_hex = color_hex.upper()
        if not HEX_COLOR_RE.match(color_hex):
            return error("Informe a cor em hexadecimal, como #1C1C1C.")
    spool_weight_g = num(body.get("spool_weight_g")) if is_filament else None
    spool_price = num(body.get("spool_price")) if is_filament else None
    if spool_price is not None and spool_price < 0:
        return error("O preço do rolo não pode ser negativo.")
    if spool_weight_g is not None and spool_weight_g < 0:
        return error("O peso do rolo não pode ser negativo.")
    if _has_negative(body):
        return error(NEGATIVE_MESSAGE)
    derived_cost = spool_cost_per_gram(spool_price, spool_weight_g) if is_filament else None
    now = now_ms()
    material_id = new_id()
    material = {
        "name": name,
        "category": category,
        "unit": "g" if is_filament else (text(body.get("unit")) or "un"),
        "current_stock": num(body.get("current_stock"), 0.0),
        "minimum_stock": num(body.get("minimum_stock"), 0.0),
        "maximum_stock": num(body.get("maximum_stock")),
        "cost_per_unit": (
            derived_cost if derived_cost is not None else num(body.get("cost_per_unit"), 0.0)
        ),
        # Marca e cor também servem ao insumo (ex.: tinta spray Colorgin preta).
        "brand": text(body.get("brand")),
        "filament_type": filament_type,
        "finish": ((text(body.get("finish")) or "").lower() or None) if is_filament else None,
        "color_name": text(body.get("color_name")),
        "color_hex": color_hex,
        "spool_weight_g": spool_weight_g,
        "spool_price": spool_price,
        "supplier": text(body.get("supplier")),
        "reorder_point": num(body.get("reorder_point"), 0.0),
        "location": text(body.get("location")),
        "supply_group": None if is_filament else supply_group(body.get("supply_group")),
        "spec": None if is_filament else text(body.get("spec")),
    }
    conn.execute(
        "INSERT INTO materials (id, owner_sub, name, category, unit, current_stock, "
        "minimum_stock, maximum_stock, cost_per_unit, brand, filament_type, finish, color_name, "
        "color_hex, spool_weight_g, spool_price, supplier, reorder_point, location, supply_group, "
        "spec, created_at, updated_at) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            material_id,
            user["sub"],
            material["name"],
            material["category"],
            material["unit"],
            material["current_stock"],
            material["minimum_stock"],
            material["maximum_stock"],
            material["cost_per_unit"],
            material["brand"],
            material["filament_type"],
            material["finish"],
            material["color_name"],
            material["color_hex"],
            material["spool_weight_g"],
            material["spool_price"],
            material["supplier"],
            material["reorder_point"],
            material["location"],
            material["supply_group"],
            material["spec"],
            now,
            now,
        ),
    )
    return JSONResponse(
        {
            "material": {
                "id": material_id,
                "name": material["name"],
                "category": material["category"],
                "unit": material["unit"],
                "currentStock": material["current_stock"],
                "minimumStock": material["minimum_stock"],
                "maximumStock": material["maximum_stock"],
                "costPerUnit": material["cost_per_unit"],
                "brand": material["brand"],
                "filamentType": material["filament_type"],
                "finish": material["finish"],
                "colorName": material["color_name"],
                "colorHex": material["color_hex"],
                "spoolWeightG": material["spool_weight_g"],
                "spoolPrice": material["spool_price"],
                "supplier": material["supplier"],
                "reorderPoint": material["reorder_point"],
                "location": material["location"],
                "supplyGroup": material["supply_group"],
                "spec": material["spec"],
                "blockedStock": 0,
                "onOrder": 0,
                "createdAt": now,
                "updatedAt": now,
            }
        },
        status_code=201,
    )


@router.patch("/api/materials/{material_id}")
async def update_material(
    material_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    owner = user["sub"]
    existing = conn.execute(
        "SELECT name, category, unit, current_stock, minimum_stock, maximum_stock, cost_per_unit, "
        "brand, filament_type, finish, color_name, color_hex, spool_weight_g, spool_price, "
        "supplier, reorder_point, location, supply_group, spec FROM materials "
        "WHERE id = ? AND owner_sub = ?",
        (material_id, owner),
    ).fetchone()
    if existing is None:
        return error("Material não encontrado.", 404)

    category = (text(body.get("category")) or existing["category"] or "filament").lower()
    if category not in {"filament", "aggregate"}:
        category = existing["category"] or "filament"
    is_filament = category == "filament"

    # Campo ausente mantém o que já estava salvo; string vazia limpa.
    def kept(key: str, column: str) -> Any:
        return body[key] if key in body else existing[column]

    def number(key: str, column: str, default: float | None = None) -> Any:
        return num(body[key], default) if key in body else existing[column]

    color_hex = text(kept("color_hex", "color_hex")) if is_filament else None
    if color_hex:
        color_hex = color_hex.upper()
        if not HEX_COLOR_RE.match(color_hex):
            return error("Informe a cor em hexadecimal, como #1C1C1C.")
    filament_type = text(kept("filament_type", "filament_type")) if is_filament else None
    spool_weight_g = number("spool_weight_g", "spool_weight_g") if is_filament else None
    spool_price = number("spool_price", "spool_price") if is_filament else None
    if spool_price is not None and spool_price < 0:
        return error("O preço do rolo não pode ser negativo.")
    if spool_weight_g is not None and spool_weight_g < 0:
        return error("O peso do rolo não pode ser negativo.")
    if _has_negative(body):
        return error(NEGATIVE_MESSAGE)
    # Com preço e peso do rolo, o custo por grama é sempre recalculado.
    derived_cost = spool_cost_per_gram(spool_price, spool_weight_g) if is_filament else None
    if is_filament:
        unit = "g"
    elif "unit" in body:
        unit = text(body.get("unit")) or existing["unit"]
    else:
        # Ao converter filamento em agregado, a unidade antiga (g) não serve.
        unit = existing["unit"] if existing["category"] == "aggregate" else "un"
    conn.execute(
        "UPDATE materials SET name = ?, category = ?, unit = ?, current_stock = ?, "
        "minimum_stock = ?, maximum_stock = ?, cost_per_unit = ?, brand = ?, filament_type = ?, "
        "finish = ?, color_name = ?, color_hex = ?, spool_weight_g = ?, spool_price = ?, "
        "supplier = ?, reorder_point = ?, location = ?, supply_group = ?, spec = ?, "
        "updated_at = ? WHERE id = ? AND owner_sub = ?",
        (
            text(body.get("name")) or existing["name"],
            category,
            unit,
            # Saldo não muda pela edição do cadastro: só por compra, baixa
            # ou ajuste com motivo (POST /api/materials/{id}/adjust).
            existing["current_stock"],
            number("minimum_stock", "minimum_stock", 0.0),
            number("maximum_stock", "maximum_stock"),
            (
                derived_cost
                if derived_cost is not None
                else number("cost_per_unit", "cost_per_unit", 0.0)
            ),
            text(kept("brand", "brand")),
            filament_type.upper() if filament_type else None,
            ((text(kept("finish", "finish")) or "").lower() or None) if is_filament else None,
            text(kept("color_name", "color_name")),
            color_hex,
            spool_weight_g,
            spool_price,
            text(kept("supplier", "supplier")),
            number("reorder_point", "reorder_point", 0.0),
            text(kept("location", "location")),
            None if is_filament else supply_group(kept("supply_group", "supply_group")),
            None if is_filament else text(kept("spec", "spec")),
            now_ms(),
            material_id,
            owner,
        ),
    )
    return {"ok": True}


MATERIAL_LINKS = (
    ("material_lots", "compras/lotes"),
    ("products", "produtos"),
    ("print_jobs", "jobs"),
    ("production_logs", "consumo de produção"),
    ("production_lot_materials", "lotes de produção"),
    ("stock_adjustments", "ajustes de saldo"),
    ("nonconformances", "falhas de qualidade"),
)


@router.delete("/api/materials/{material_id}")
def delete_material(
    material_id: str,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    owner = user["sub"]
    material = conn.execute(
        "SELECT 1 FROM materials WHERE id = ? AND owner_sub = ?", (material_id, owner)
    ).fetchone()
    if material is None:
        return error("Material não encontrado.", 404)
    in_use = conn.execute(
        "SELECT 1 FROM product_components WHERE material_id = ? AND owner_sub = ? "
        "UNION ALL SELECT 1 FROM job_components WHERE material_id = ? AND owner_sub = ? LIMIT 1",
        (material_id, owner, material_id, owner),
    ).fetchone()
    if in_use:
        return error(
            "Este material está na ficha técnica de um produto ou job. "
            "Remova o vínculo antes de excluí-lo.",
            409,
        )
    # Apagar o cadastro com compras ou consumo deixaria o histórico (e o custo dos
    # produtos) apontando para um material que não existe mais.
    links = [
        label
        for table, label in MATERIAL_LINKS
        if conn.execute(
            f"SELECT 1 FROM {table} WHERE material_id = ? AND owner_sub = ? LIMIT 1",
            (material_id, owner),
        ).fetchone()
    ]
    if links:
        return error(
            f"Este material não pode ser excluído porque tem histórico em: {', '.join(links)}.", 409
        )
    conn.execute(
        "DELETE FROM material_usages WHERE material_id = ? AND owner_sub = ?", (material_id, owner)
    )
    conn.execute("DELETE FROM materials WHERE id = ? AND owner_sub = ?", (material_id, owner))
    return {"ok": True}


# ----------------------------------------------------- registros de produção


@router.get("/api/production-logs")
def list_production_logs(
    conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)
):
    rows = conn.execute(
        "SELECT id, print_job_id, material_id, material_lot_id, weight_used, duration_minutes, "
        "success, notes, created_at, updated_at FROM production_logs WHERE owner_sub = ? "
        "ORDER BY created_at DESC, id DESC",
        (user["sub"],),
    ).fetchall()
    return {"production_logs": [map_production_log(row) for row in rows]}


@router.delete("/api/production-logs/{log_id}")
def delete_production_log(
    log_id: str,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    linked = conn.execute(
        "SELECT nonconformance_id, print_job_id FROM production_logs WHERE id = ? AND owner_sub = ?",
        (log_id, user["sub"]),
    ).fetchone()
    if linked is not None and linked["nonconformance_id"]:
        return error(
            "Esta saída é refugo de uma não conformidade. Apague o registro da falha "
            "para devolver o filamento.",
            409,
        )
    if linked is not None and linked["print_job_id"]:
        return error(
            "Esta saída pertence a um job concluído. Volte o job de fase (ou edite as gramas "
            "dele) para devolver o filamento ao estoque.",
            409,
        )
    conn.execute(
        "DELETE FROM production_logs WHERE id = ? AND owner_sub = ?", (log_id, user["sub"])
    )
    return {"ok": True}
