"""Lotes de compra, lotes de produção e consumo de material."""

from __future__ import annotations

import sqlite3
from typing import Any

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse

from ..auth import current_user
from ..db import db_dep
from ._common import confirmed, error, json_body, new_id, now_ms, num, text
from .payables import (
    cancel_payable,
    create_payable,
    get_payable,
    map_payable,
    pay_payable,
    set_payable_amount,
)

router = APIRouter()

MATERIAL_LOT_SELECT = (
    "SELECT l.id, l.material_id, l.supplier_id, l.code, l.quantity, l.remaining_quantity, "
    "l.unit, l.total_cost, l.purchased_at, l.notes, l.created_at, l.updated_at, "
    "l.status, l.expected_at, l.received_at, l.payable_id, "
    "m.name AS material_name, m.category AS material_category, s.name AS supplier_name, "
    "p.status AS payable_status, p.due_date AS payable_due_date "
    "FROM material_lots l "
    "LEFT JOIN materials m ON m.id = l.material_id AND m.owner_sub = l.owner_sub "
    "LEFT JOIN suppliers s ON s.id = l.supplier_id AND s.owner_sub = l.owner_sub "
    "LEFT JOIN payables p ON p.id = l.payable_id AND p.owner_sub = l.owner_sub "
    "WHERE l.owner_sub = ?"
)

PRODUCTION_LOT_COLUMNS = (
    "id, code, name, quantity_pieces, piece_weight_g, status, notes, created_at, updated_at"
)

PRODUCTION_LOT_MATERIAL_COLUMNS = (
    "id, production_lot_id, material_lot_id, material_id, quantity, unit_cost, created_at"
)


def map_material_lot(row: sqlite3.Row) -> dict:
    quantity = row["quantity"] or 0
    return {
        "id": row["id"],
        "materialId": row["material_id"],
        "materialName": row["material_name"],
        "supplierId": row["supplier_id"],
        "supplierName": row["supplier_name"],
        "code": row["code"],
        "quantity": row["quantity"],
        "remainingQuantity": row["remaining_quantity"],
        "unit": row["unit"],
        "totalCost": row["total_cost"],
        # Custo real do que foi pago, não o preço nominal do material.
        "unitCost": (row["total_cost"] / quantity) if quantity > 0 else 0,
        "purchasedAt": row["purchased_at"],
        "notes": row["notes"],
        # ordered = aguardando chegada; received = no estoque; cancelled.
        "status": row["status"] or "received",
        "expectedAt": row["expected_at"],
        "receivedAt": row["received_at"],
        "payableId": row["payable_id"],
        "payableStatus": row["payable_status"],
        "payableDueDate": row["payable_due_date"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


def _lot(conn: sqlite3.Connection, owner: str, lot_id: str) -> sqlite3.Row | None:
    return conn.execute(f"{MATERIAL_LOT_SELECT} AND l.id = ?", (owner, lot_id)).fetchone()


def _purchase_description(material_name: str, category: str | None, code: str) -> str:
    kind = "filamento" if (category or "filament") == "filament" else "material"
    label = material_name if code == material_name else f"{material_name} ({code})"
    return f"Compra de {kind}: {label}"[:200]


def map_production_lot(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "code": row["code"],
        "name": row["name"],
        "quantityPieces": row["quantity_pieces"],
        "pieceWeightG": row["piece_weight_g"],
        "status": row["status"],
        "notes": row["notes"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


def map_production_lot_material(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "productionLotId": row["production_lot_id"],
        "materialLotId": row["material_lot_id"],
        "materialId": row["material_id"],
        "quantity": row["quantity"],
        "unitCost": row["unit_cost"],
        "total": (row["quantity"] or 0) * (row["unit_cost"] or 0),
        "createdAt": row["created_at"],
    }


# ------------------------------------------------------- lotes de compra


@router.get("/api/material-lots")
def list_material_lots(
    conn: sqlite3.Connection = Depends(db_dep), user: dict = Depends(current_user)
):
    rows = conn.execute(
        f"{MATERIAL_LOT_SELECT} ORDER BY l.purchased_at DESC, l.created_at DESC, l.id DESC",
        (user["sub"],),
    ).fetchall()
    return {"material_lots": [map_material_lot(row) for row in rows]}


@router.post("/api/material-lots")
async def create_material_lot(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    owner = user["sub"]
    material_id = body.get("material_id") if isinstance(body.get("material_id"), str) else ""
    material = conn.execute(
        "SELECT id, name, category, unit FROM materials WHERE id = ? AND owner_sub = ?",
        (material_id, owner),
    ).fetchone()
    if material is None:
        return error("Selecione um material cadastrado.")
    quantity = num(body.get("quantity"))
    if quantity is None or quantity <= 0:
        return error("Informe a quantidade comprada.")
    total_cost = num(body.get("total_cost"), 0.0)
    if total_cost is None or total_cost < 0:
        return error("O custo total não pode ser negativo.")
    supplier_id = body.get("supplier_id") if isinstance(body.get("supplier_id"), str) else None
    supplier_id = supplier_id or None
    if supplier_id:
        supplier = conn.execute(
            "SELECT id FROM suppliers WHERE id = ? AND owner_sub = ?", (supplier_id, owner)
        ).fetchone()
        if supplier is None:
            return error("Fornecedor não encontrado.")
    status = body.get("status") or "received"
    if status not in ("ordered", "received"):
        return error("Status da compra inválido.")
    payment = body.get("payment") if isinstance(body.get("payment"), dict) else {}
    payment_mode = payment.get("mode") or "none"
    if payment_mode not in ("none", "paid", "pending"):
        return error("Forma de lançamento no financeiro inválida.")
    if payment_mode != "none":
        if not supplier_id:
            return error("Selecione o fornecedor para lançar a compra no financeiro.")
        if total_cost <= 0:
            return error("Informe o valor da compra para lançar no financeiro.")
    if payment_mode == "paid":
        account_id = payment.get("cash_account_id")
        if not isinstance(account_id, str) or conn.execute(
            "SELECT 1 FROM cash_accounts WHERE id = ? AND owner_sub = ?", (account_id, owner)
        ).fetchone() is None:
            return error("Selecione o caixa de onde saiu o pagamento.")
    due_date = num(payment.get("due_date"))
    if payment_mode == "pending" and due_date is None:
        return error("Informe o vencimento da conta a pagar.")
    expected_at = num(body.get("expected_at"))
    code = (text(body.get("code")) or material["name"])[:40]
    # O lote sempre usa a unidade do cadastro: filamento em gramas, agregado em
    # unidades (ou kg, m...). Assim estoque e compra falam a mesma língua.
    unit = material["unit"] or ("g" if material["category"] == "filament" else "un")
    purchased_at = num(body.get("purchased_at"))
    now = now_ms()
    lot_id = new_id()
    received = status == "received"
    row = {
        "material_id": material["id"],
        "material_name": material["name"],
        "supplier_id": supplier_id,
        "supplier_name": None,
        "code": code,
        "quantity": quantity,
        # Pedido ainda não chegou: nada disponível para consumo.
        "remaining_quantity": quantity if received else 0,
        "unit": unit,
        "total_cost": total_cost,
        "purchased_at": int(purchased_at) if purchased_at is not None else now,
        "notes": text(body.get("notes")),
        "status": status,
        "expected_at": int(expected_at) if expected_at is not None and not received else None,
        "received_at": now if received else None,
        "created_at": now,
        "updated_at": now,
        "id": lot_id,
    }
    conn.execute(
        "INSERT INTO material_lots (id, owner_sub, material_id, supplier_id, code, quantity, "
        "remaining_quantity, unit, total_cost, purchased_at, notes, status, expected_at, "
        "received_at, created_at, updated_at) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            lot_id,
            owner,
            row["material_id"],
            row["supplier_id"],
            row["code"],
            row["quantity"],
            row["remaining_quantity"],
            row["unit"],
            row["total_cost"],
            row["purchased_at"],
            row["notes"],
            row["status"],
            row["expected_at"],
            row["received_at"],
            now,
            now,
        ),
    )
    if received:
        # Comprar um lote que já chegou aumenta o estoque do material.
        conn.execute(
            "UPDATE materials SET current_stock = current_stock + ?, updated_at = ? "
            "WHERE id = ? AND owner_sub = ?",
            (quantity, now, material["id"], owner),
        )
    if payment_mode != "none":
        payable_id = create_payable(
            conn,
            owner,
            description=_purchase_description(material["name"], material["category"], code),
            amount=total_cost,
            supplier_id=supplier_id,
            due_date=int(due_date) if due_date is not None else row["purchased_at"],
            category="Filamento" if material["category"] == "filament" else "Materiais",
            material_lot_id=lot_id,
        )
        conn.execute(
            "UPDATE material_lots SET payable_id = ? WHERE id = ? AND owner_sub = ?",
            (payable_id, lot_id, owner),
        )
        if payment_mode == "paid":
            problem = pay_payable(
                conn, owner, payable_id, payment["cash_account_id"], row["purchased_at"]
            )
            if problem:
                conn.rollback()
                return problem
    return JSONResponse({"material_lot": map_material_lot(_lot(conn, owner, lot_id))}, status_code=201)


@router.patch("/api/material-lots/{lot_id}")
async def update_material_lot(
    lot_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    owner = user["sub"]
    existing = conn.execute(
        "SELECT id, payable_id, status FROM material_lots WHERE id = ? AND owner_sub = ?",
        (lot_id, owner),
    ).fetchone()
    if existing is None:
        return error("Lote não encontrado.", 404)
    updates: list[str] = []
    values: list[Any] = []
    if "expected_at" in body:
        expected = num(body.get("expected_at"))
        updates.append("expected_at = ?")
        values.append(int(expected) if expected is not None else None)
    if "code" in body:
        updates.append("code = ?")
        values.append(str(body.get("code") or "").strip()[:40] or "Lote")
    if "total_cost" in body:
        total_cost = num(body.get("total_cost"))
        if total_cost is None or total_cost < 0:
            return error("O custo total não pode ser negativo.")
        updates.append("total_cost = ?")
        values.append(total_cost)
    if "supplier_id" in body:
        supplier_id = str(body["supplier_id"]) if body.get("supplier_id") else None
        if supplier_id:
            supplier = conn.execute(
                "SELECT id FROM suppliers WHERE id = ? AND owner_sub = ?", (supplier_id, owner)
            ).fetchone()
            if supplier is None:
                return error("Fornecedor não encontrado.")
        updates.append("supplier_id = ?")
        values.append(supplier_id)
    if "notes" in body:
        updates.append("notes = ?")
        values.append(str(body["notes"]) if body.get("notes") else None)
    if "purchased_at" in body:
        purchased_at = num(body.get("purchased_at"))
        if purchased_at is None:
            return error("Data inválida.")
        updates.append("purchased_at = ?")
        values.append(int(purchased_at))
    if not updates:
        return error("Nenhuma alteração informada.")
    updates.append("updated_at = ?")
    values.extend([now_ms(), lot_id, owner])
    conn.execute(
        f"UPDATE material_lots SET {', '.join(updates)} WHERE id = ? AND owner_sub = ?",
        tuple(values),
    )
    if "total_cost" in body and existing["payable_id"]:
        # O financeiro acompanha o valor da compra.
        set_payable_amount(conn, owner, existing["payable_id"], float(body["total_cost"]))
    return {"material_lot": map_material_lot(_lot(conn, owner, lot_id))}


@router.delete("/api/material-lots/{lot_id}")
async def delete_material_lot(
    lot_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not confirmed(body):
        return error('Digite "apagar" para confirmar a exclusão.')
    owner = user["sub"]
    lot = conn.execute(
        "SELECT id, material_id, remaining_quantity, status, payable_id FROM material_lots "
        "WHERE id = ? AND owner_sub = ?",
        (lot_id, owner),
    ).fetchone()
    if lot is None:
        return error("Lote não encontrado.", 404)
    payable = get_payable(conn, owner, lot["payable_id"]) if lot["payable_id"] else None
    if payable is not None and payable["status"] == "paid" and lot["status"] == "ordered":
        return error(
            "Este pedido já foi pago. Cancele o pedido (gera o estorno) antes de excluí-lo.", 409
        )
    consumed = conn.execute(
        "SELECT 1 FROM production_lot_materials WHERE material_lot_id = ? AND owner_sub = ? "
        "UNION ALL SELECT 1 FROM job_component_consumptions "
        "WHERE material_lot_id = ? AND owner_sub = ? "
        # Filamento baixado por job concluído: apagar o lote deixaria o razão
        # sem origem e, ao reabrir o job, as gramas voltariam ao estoque sem lote.
        "UNION ALL SELECT 1 FROM production_logs "
        "WHERE material_lot_id = ? AND owner_sub = ? LIMIT 1",
        (lot_id, owner, lot_id, owner, lot_id, owner),
    ).fetchone()
    if consumed:
        return error(
            "Este lote já foi consumido por uma produção ou job. "
            "Remova o consumo antes de excluí-lo.",
            409,
        )
    remaining = lot["remaining_quantity"] or 0
    conn.execute("DELETE FROM material_lots WHERE id = ? AND owner_sub = ?", (lot_id, owner))
    if payable is not None:
        if payable["status"] == "open":
            # Compromisso de uma compra que deixou de existir.
            conn.execute(
                "DELETE FROM payables WHERE id = ? AND owner_sub = ?", (payable["id"], owner)
            )
        else:
            # Pagamento real: fica no financeiro, só perde o vínculo com o lote.
            conn.execute(
                "UPDATE payables SET material_lot_id = NULL WHERE id = ? AND owner_sub = ?",
                (payable["id"], owner),
            )
    if lot["material_id"]:
        conn.execute(
            "UPDATE materials SET current_stock = CASE WHEN current_stock - ? < 0 "
            "THEN 0 ELSE current_stock - ? END, updated_at = ? WHERE id = ? AND owner_sub = ?",
            (remaining, remaining, now_ms(), lot["material_id"], owner),
        )
    return {"ok": True}


@router.post("/api/material-lots/{lot_id}/receive")
async def receive_material_lot(
    lot_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    """Pedido chegou: confirma quantidade e valor e só então soma no estoque."""
    body: Any = await json_body(request)
    if body is None:
        body = {}
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    owner = user["sub"]
    lot = conn.execute(
        "SELECT id, material_id, quantity, total_cost, status, payable_id FROM material_lots "
        "WHERE id = ? AND owner_sub = ?",
        (lot_id, owner),
    ).fetchone()
    if lot is None:
        return error("Lote não encontrado.", 404)
    if lot["status"] != "ordered":
        return error("Só um pedido aguardando chegada pode ser recebido.", 409)
    quantity = num(body.get("quantity"), float(lot["quantity"] or 0))
    if quantity is None or quantity <= 0:
        return error("Informe a quantidade que chegou.")
    total_cost = num(body.get("total_cost"), float(lot["total_cost"] or 0))
    if total_cost is None or total_cost < 0:
        return error("O custo total não pode ser negativo.")
    received_at = num(body.get("received_at"))
    now = now_ms()
    conn.execute(
        "UPDATE material_lots SET status = 'received', quantity = ?, remaining_quantity = ?, "
        "total_cost = ?, received_at = ?, updated_at = ? WHERE id = ? AND owner_sub = ?",
        (
            quantity,
            quantity,
            total_cost,
            int(received_at) if received_at is not None else now,
            now,
            lot_id,
            owner,
        ),
    )
    if lot["material_id"]:
        conn.execute(
            "UPDATE materials SET current_stock = current_stock + ?, updated_at = ? "
            "WHERE id = ? AND owner_sub = ?",
            (quantity, now, lot["material_id"], owner),
        )
    if lot["payable_id"] and abs(total_cost - float(lot["total_cost"] or 0)) > 1e-9:
        set_payable_amount(conn, owner, lot["payable_id"], total_cost)
    return {"material_lot": map_material_lot(_lot(conn, owner, lot_id))}


@router.post("/api/material-lots/{lot_id}/cancel")
def cancel_material_lot(
    lot_id: str,
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    """Pedido cancelado: nunca entra no estoque; o financeiro é cancelado ou estornado."""
    owner = user["sub"]
    lot = conn.execute(
        "SELECT id, status, payable_id FROM material_lots WHERE id = ? AND owner_sub = ?",
        (lot_id, owner),
    ).fetchone()
    if lot is None:
        return error("Lote não encontrado.", 404)
    if lot["status"] != "ordered":
        return error("Só um pedido aguardando chegada pode ser cancelado.", 409)
    conn.execute(
        "UPDATE material_lots SET status = 'cancelled', remaining_quantity = 0, updated_at = ? "
        "WHERE id = ? AND owner_sub = ?",
        (now_ms(), lot_id, owner),
    )
    payable = None
    if lot["payable_id"]:
        cancel_payable(conn, owner, lot["payable_id"])
        row = get_payable(conn, owner, lot["payable_id"])
        payable = map_payable(row) if row else None
    return {"material_lot": map_material_lot(_lot(conn, owner, lot_id)), "payable": payable}


# ----------------------------------------------------- lotes de produção

PRODUCTION_STATUSES = {"planned", "printing", "done"}


@router.get("/api/production-lots")
def list_production_lots(
    conn: sqlite3.Connection = Depends(db_dep), user: dict = Depends(current_user)
):
    rows = conn.execute(
        f"SELECT {PRODUCTION_LOT_COLUMNS} FROM production_lots WHERE owner_sub = ? "
        "ORDER BY created_at DESC, id DESC",
        (user["sub"],),
    ).fetchall()
    return {"production_lots": [map_production_lot(row) for row in rows]}


@router.post("/api/production-lots")
async def create_production_lot(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    name = str(body.get("name") or "").strip()
    if not name:
        return error("Informe o nome do lote de produção.")
    pieces = num(body.get("quantity_pieces"), 1.0)
    if pieces is None or pieces <= 0:
        return error("A quantidade de peças deve ser maior que zero.")
    piece_weight = num(body.get("piece_weight_g"), 0.0)
    if piece_weight is None or piece_weight < 0:
        return error("Peso por peça inválido.")
    status = body.get("status") if body.get("status") in PRODUCTION_STATUSES else "planned"
    code = (text(body.get("code")) or name)[:40]
    owner = user["sub"]
    now = now_ms()
    lot_id = new_id()
    notes = text(body.get("notes"))
    conn.execute(
        "INSERT INTO production_lots (id, owner_sub, code, name, quantity_pieces, "
        "piece_weight_g, status, notes, created_at, updated_at) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (lot_id, owner, code, name, pieces, piece_weight, status, notes, now, now),
    )
    return JSONResponse(
        {
            "production_lot": {
                "id": lot_id,
                "code": code,
                "name": name,
                "quantityPieces": pieces,
                "pieceWeightG": piece_weight,
                "status": status,
                "notes": notes,
                "createdAt": now,
                "updatedAt": now,
            }
        },
        status_code=201,
    )


@router.patch("/api/production-lots/{lot_id}")
async def update_production_lot(
    lot_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    owner = user["sub"]
    existing = conn.execute(
        "SELECT id FROM production_lots WHERE id = ? AND owner_sub = ?", (lot_id, owner)
    ).fetchone()
    if existing is None:
        return error("Lote de produção não encontrado.", 404)
    updates: list[str] = []
    values: list[Any] = []
    if "name" in body:
        name = str(body.get("name") or "").strip()
        if not name:
            return error("Informe o nome do lote de produção.")
        updates.append("name = ?")
        values.append(name)
    if "code" in body:
        updates.append("code = ?")
        values.append(str(body.get("code") or "").strip()[:40] or "Lote")
    if "quantity_pieces" in body:
        pieces = num(body.get("quantity_pieces"))
        if pieces is None or pieces <= 0:
            return error("A quantidade de peças deve ser maior que zero.")
        updates.append("quantity_pieces = ?")
        values.append(pieces)
    if "piece_weight_g" in body:
        weight = num(body.get("piece_weight_g"))
        if weight is None or weight < 0:
            return error("Peso por peça inválido.")
        updates.append("piece_weight_g = ?")
        values.append(weight)
    if "status" in body:
        if body.get("status") not in PRODUCTION_STATUSES:
            return error("Status inválido.")
        updates.append("status = ?")
        values.append(body.get("status"))
    if "notes" in body:
        updates.append("notes = ?")
        values.append(str(body["notes"]) if body.get("notes") else None)
    if not updates:
        return error("Nenhuma alteração informada.")
    updates.append("updated_at = ?")
    values.extend([now_ms(), lot_id, owner])
    conn.execute(
        f"UPDATE production_lots SET {', '.join(updates)} WHERE id = ? AND owner_sub = ?",
        tuple(values),
    )
    row = conn.execute(
        f"SELECT {PRODUCTION_LOT_COLUMNS} FROM production_lots WHERE id = ? AND owner_sub = ?",
        (lot_id, owner),
    ).fetchone()
    return {"production_lot": map_production_lot(row)}


@router.delete("/api/production-lots/{lot_id}")
async def delete_production_lot(
    lot_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not confirmed(body):
        return error('Digite "apagar" para confirmar a exclusão.')
    owner = user["sub"]
    existing = conn.execute(
        "SELECT id FROM production_lots WHERE id = ? AND owner_sub = ?", (lot_id, owner)
    ).fetchone()
    if existing is None:
        return error("Lote de produção não encontrado.", 404)
    consumed = conn.execute(
        "SELECT id FROM production_lot_materials WHERE production_lot_id = ? AND owner_sub = ? "
        "LIMIT 1",
        (lot_id, owner),
    ).fetchone()
    if consumed:
        return error("Remova os consumos de material deste lote antes de excluí-lo.", 409)
    conn.execute("DELETE FROM production_lots WHERE id = ? AND owner_sub = ?", (lot_id, owner))
    return {"ok": True}


@router.get("/api/production-lot-materials")
def list_production_lot_materials(
    conn: sqlite3.Connection = Depends(db_dep), user: dict = Depends(current_user)
):
    rows = conn.execute(
        f"SELECT {PRODUCTION_LOT_MATERIAL_COLUMNS} FROM production_lot_materials "
        "WHERE owner_sub = ? ORDER BY created_at DESC, id DESC",
        (user["sub"],),
    ).fetchall()
    return {"production_lot_materials": [map_production_lot_material(row) for row in rows]}


@router.post("/api/production-lots/{lot_id}/materials")
async def consume_material(
    lot_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    owner = user["sub"]
    production_lot = conn.execute(
        "SELECT id FROM production_lots WHERE id = ? AND owner_sub = ?", (lot_id, owner)
    ).fetchone()
    if production_lot is None:
        return error("Lote de produção não encontrado.", 404)
    material_lot = conn.execute(
        "SELECT id, material_id, quantity, remaining_quantity, total_cost, status "
        "FROM material_lots WHERE id = ? AND owner_sub = ?",
        (body.get("material_lot_id"), owner),
    ).fetchone()
    if material_lot is None:
        return error("Selecione um lote de compra.")
    if (material_lot["status"] or "received") != "received":
        return error("Este lote ainda não chegou (ou foi cancelado): não pode ser consumido.", 409)
    quantity = num(body.get("quantity"))
    if quantity is None or quantity <= 0:
        return error("Informe a quantidade consumida.")
    remaining = float(material_lot["remaining_quantity"] or 0)
    if quantity > remaining + 1e-6:
        return error(f"O lote tem apenas {remaining:g} disponível.", 409)
    # Foto do custo: mudar o preço da compra depois não reescreve o histórico.
    bought = float(material_lot["quantity"] or 0)
    unit_cost = (float(material_lot["total_cost"] or 0) / bought) if bought > 0 else 0
    now = now_ms()
    consumption_id = new_id()
    conn.execute(
        "INSERT INTO production_lot_materials (id, owner_sub, production_lot_id, material_lot_id, "
        "material_id, quantity, unit_cost, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        (
            consumption_id,
            owner,
            lot_id,
            material_lot["id"],
            material_lot["material_id"],
            quantity,
            unit_cost,
            now,
        ),
    )
    conn.execute(
        "UPDATE material_lots SET remaining_quantity = remaining_quantity - ?, updated_at = ? "
        "WHERE id = ? AND owner_sub = ?",
        (quantity, now, material_lot["id"], owner),
    )
    if material_lot["material_id"]:
        conn.execute(
            "UPDATE materials SET current_stock = CASE WHEN current_stock - ? < 0 "
            "THEN 0 ELSE current_stock - ? END, updated_at = ? WHERE id = ? AND owner_sub = ?",
            (quantity, quantity, now, material_lot["material_id"], owner),
        )
    return JSONResponse(
        {
            "production_lot_material": {
                "id": consumption_id,
                "productionLotId": lot_id,
                "materialLotId": material_lot["id"],
                "materialId": material_lot["material_id"],
                "quantity": quantity,
                "unitCost": unit_cost,
                "total": quantity * unit_cost,
                "createdAt": now,
            }
        },
        status_code=201,
    )


@router.delete("/api/production-lot-materials/{consumption_id}")
async def delete_consumption(
    consumption_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not confirmed(body):
        return error('Digite "apagar" para confirmar a exclusão.')
    owner = user["sub"]
    row = conn.execute(
        f"SELECT {PRODUCTION_LOT_MATERIAL_COLUMNS} FROM production_lot_materials "
        "WHERE id = ? AND owner_sub = ?",
        (consumption_id, owner),
    ).fetchone()
    if row is None:
        return error("Consumo não encontrado.", 404)
    now = now_ms()
    conn.execute(
        "DELETE FROM production_lot_materials WHERE id = ? AND owner_sub = ?",
        (consumption_id, owner),
    )
    conn.execute(
        "UPDATE material_lots SET remaining_quantity = remaining_quantity + ?, updated_at = ? "
        "WHERE id = ? AND owner_sub = ?",
        (row["quantity"], now, row["material_lot_id"], owner),
    )
    if row["material_id"]:
        conn.execute(
            "UPDATE materials SET current_stock = current_stock + ?, updated_at = ? "
            "WHERE id = ? AND owner_sub = ?",
            (row["quantity"], now, row["material_id"], owner),
        )
    return {"ok": True}
