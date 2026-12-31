"""Lotes de compra, bloqueio por defeito e ajuste de saldo do estoque."""

from __future__ import annotations

import sqlite3
from typing import Any

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse

from ..auth import current_user
from ..db import db_dep
from ..job_changes import actor_name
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
    "l.status, l.expected_at, l.received_at, l.payable_id, l.depleted_at, "
    "m.name AS material_name, m.category AS material_category, s.name AS supplier_name, "
    "p.status AS payable_status, p.due_date AS payable_due_date, "
    "b.reason AS block_reason, b.notes AS block_notes, b.blocked_at, b.blocked_by "
    "FROM material_lots l "
    "LEFT JOIN materials m ON m.id = l.material_id AND m.owner_sub = l.owner_sub "
    "LEFT JOIN suppliers s ON s.id = l.supplier_id AND s.owner_sub = l.owner_sub "
    "LEFT JOIN payables p ON p.id = l.payable_id AND p.owner_sub = l.owner_sub "
    "LEFT JOIN material_lot_blocks b ON b.material_lot_id = l.id AND b.released_at IS NULL "
    "WHERE l.owner_sub = ?"
)


BLOCK_REASONS = {
    "humidity": "Úmido (bolhas, stringing)",
    "diameter": "Diâmetro irregular",
    "contamination": "Contaminado / entope o bico",
    "brittle": "Quebradiço",
    "color": "Cor fora do padrão",
    "damaged": "Avariado",
    "testing": "Suspeito, em teste",
    "other": "Outro",
}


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
        # ordered = aguardando chegada; received = no estoque (ativo);
        # depleted = esgotado (inativo, só histórico); cancelled.
        "status": row["status"] or "received",
        "depletedAt": row["depleted_at"],
        "expectedAt": row["expected_at"],
        "receivedAt": row["received_at"],
        "payableId": row["payable_id"],
        "payableStatus": row["payable_status"],
        "payableDueDate": row["payable_due_date"],
        # Lote com defeito: o saldo fica no estoque, mas não é consumido.
        "blockedAt": row["blocked_at"],
        "blockedBy": row["blocked_by"],
        "blockReason": row["block_reason"],
        "blockReasonLabel": BLOCK_REASONS.get(row["block_reason"], row["block_reason"]),
        "blockNotes": row["block_notes"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


def _lot(conn: sqlite3.Connection, owner: str, lot_id: str) -> sqlite3.Row | None:
    return conn.execute(f"{MATERIAL_LOT_SELECT} AND l.id = ?", (owner, lot_id)).fetchone()


def _purchase_description(material_name: str, category: str | None, code: str) -> str:
    kind = "filamento" if (category or "filament") == "filament" else "material"
    label = material_name if code == material_name else f"{material_name} ({code})"
    return f"Compra de {kind}: {label}"[:200]


# ------------------------------------------------------- lotes de compra


@router.get("/api/material-lots")
def list_material_lots(
    conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)
):
    rows = conn.execute(
        f"{MATERIAL_LOT_SELECT} ORDER BY l.purchased_at DESC, l.created_at DESC, l.id DESC",
        (user["sub"],),
    ).fetchall()
    return {"material_lots": [map_material_lot(row) for row in rows]}


@router.post("/api/material-lots")
async def create_material_lot(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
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
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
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
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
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
        "WHERE material_lot_id = ? AND owner_sub = ? "
        "UNION ALL SELECT 1 FROM material_usages "
        "WHERE material_lot_id = ? AND owner_sub = ? "
        # Ajuste de saldo também é histórico do lote.
        "UNION ALL SELECT 1 FROM stock_adjustments "
        "WHERE material_lot_id = ? AND owner_sub = ? "
        # Bloqueio por defeito é prova contra o fornecedor.
        "UNION ALL SELECT 1 FROM material_lot_blocks "
        "WHERE material_lot_id = ? AND owner_sub = ? LIMIT 1",
        (lot_id, owner) * 6,
    ).fetchone()
    if consumed:
        return error(
            "Este lote já foi consumido, ajustado ou bloqueado (produção, job, uso de insumo, "
            "ajuste de saldo ou defeito) e não pode ser excluído: ele fica no histórico e, "
            "quando acaba, fica esgotado.",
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
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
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
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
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


# ------------------------------------------------- bloqueio por defeito


def map_lot_block(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "materialLotId": row["material_lot_id"],
        "reason": row["reason"],
        "reasonLabel": BLOCK_REASONS.get(row["reason"], row["reason"]),
        "notes": row["notes"],
        "blockedBy": row["blocked_by"],
        "blockedAt": row["blocked_at"],
        "releasedBy": row["released_by"],
        "releasedAt": row["released_at"],
        "releaseNotes": row["release_notes"],
    }


@router.get("/api/material-lots/{lot_id}/blocks")
def list_lot_blocks(
    lot_id: str,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    rows = conn.execute(
        "SELECT * FROM material_lot_blocks WHERE owner_sub = ? AND material_lot_id = ? "
        "ORDER BY blocked_at DESC, rowid DESC",
        (user["sub"], lot_id),
    ).fetchall()
    return {"material_lot_blocks": [map_lot_block(row) for row in rows]}


@router.post("/api/material-lots/{lot_id}/block")
async def block_material_lot(
    lot_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    """Tira o lote do consumo sem mexer no saldo, até alguém liberar."""
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    reason = text(body.get("reason"))
    if reason not in BLOCK_REASONS:
        return error("Escolha o defeito do lote.")
    notes = text(body.get("notes"))
    if reason == "other" and not notes:
        return error("Descreva o defeito do lote.")
    owner = user["sub"]
    lot = _lot(conn, owner, lot_id)
    if lot is None:
        return error("Lote não encontrado.", 404)
    if lot["status"] != "received":
        return error("Só um lote recebido e com saldo pode ser bloqueado.", 409)
    if lot["blocked_at"] is not None:
        return error("Este lote já está bloqueado.", 409)
    now = now_ms()
    conn.execute(
        "INSERT INTO material_lot_blocks (id, owner_sub, material_lot_id, reason, notes, "
        "blocked_by, blocked_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        (new_id(), owner, lot_id, reason, notes[:300] if notes else None, actor_name(user), now),
    )
    return {"material_lot": map_material_lot(_lot(conn, owner, lot_id))}


@router.post("/api/material-lots/{lot_id}/unblock")
async def unblock_material_lot(
    lot_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    notes = text(body.get("notes")) if isinstance(body, dict) else None
    if not notes:
        return error("Explique por que o lote pode voltar a ser usado.")
    owner = user["sub"]
    lot = _lot(conn, owner, lot_id)
    if lot is None:
        return error("Lote não encontrado.", 404)
    if lot["blocked_at"] is None:
        return error("Este lote não está bloqueado.", 409)
    conn.execute(
        "UPDATE material_lot_blocks SET released_at = ?, released_by = ?, release_notes = ? "
        "WHERE owner_sub = ? AND material_lot_id = ? AND released_at IS NULL",
        (now_ms(), actor_name(user), notes[:300], owner, lot_id),
    )
    return {"material_lot": map_material_lot(_lot(conn, owner, lot_id))}


# ------------------------------------------------------ ajuste de saldo

ADJUST_REASONS = {
    "count": "Contagem / pesagem",
    "spool_end": "Fim do rolo / lote encerrado",
    "loss": "Perda ou dano",
    "found": "Encontrado / sobra",
    "correction": "Correção de lançamento",
    "other": "Outro",
}

EPS = 1e-6


def map_stock_adjustment(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "materialId": row["material_id"],
        "materialName": row["material_name"],
        "materialLotId": row["material_lot_id"],
        "lotCode": row["lot_code"],
        "unit": row["unit"],
        "quantityBefore": row["quantity_before"],
        "quantityAfter": row["quantity_after"],
        "delta": row["delta"],
        "reason": row["reason"],
        "reasonLabel": ADJUST_REASONS.get(row["reason"], row["reason"]),
        "notes": row["notes"],
        "unitCost": row["unit_cost"],
        "createdAt": row["created_at"],
    }


ADJUSTMENT_SELECT = (
    "SELECT a.*, m.name AS material_name, COALESCE(l.unit, m.unit) AS unit, "
    "l.code AS lot_code FROM stock_adjustments a "
    "LEFT JOIN materials m ON m.id = a.material_id AND m.owner_sub = a.owner_sub "
    "LEFT JOIN material_lots l ON l.id = a.material_lot_id AND l.owner_sub = a.owner_sub "
    "WHERE a.owner_sub = ?"
)


def _adjust_input(body: Any) -> tuple[float | None, str | None, str | None, str | None]:
    """Valida saldo novo, motivo e observação. Retorna (novo, motivo, obs, erro)."""
    if not isinstance(body, dict):
        return None, None, None, "Dados inválidos."
    new_quantity = num(body.get("new_quantity"))
    if new_quantity is None or new_quantity < 0:
        return None, None, None, "Informe o saldo correto (zero ou mais)."
    reason = text(body.get("reason"))
    if reason not in ADJUST_REASONS:
        return None, None, None, "Escolha o motivo do ajuste."
    notes = text(body.get("notes"))
    if reason == "other" and not notes:
        return None, None, None, "Descreva o motivo do ajuste."
    return new_quantity, reason, (notes[:300] if notes else None), None


def _record_adjustment(
    conn: sqlite3.Connection,
    owner: str,
    *,
    material_id: str | None,
    lot_id: str | None,
    before: float,
    after: float,
    reason: str,
    notes: str | None,
    unit_cost: float,
    now: int,
) -> str:
    adjustment_id = new_id()
    conn.execute(
        "INSERT INTO stock_adjustments (id, owner_sub, material_id, material_lot_id, "
        "quantity_before, quantity_after, delta, reason, notes, unit_cost, created_at) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            adjustment_id,
            owner,
            material_id,
            lot_id,
            before,
            after,
            after - before,
            reason,
            notes,
            unit_cost,
            now,
        ),
    )
    return adjustment_id


def _adjustment(conn: sqlite3.Connection, owner: str, adjustment_id: str) -> dict:
    row = conn.execute(f"{ADJUSTMENT_SELECT} AND a.id = ?", (owner, adjustment_id)).fetchone()
    return map_stock_adjustment(row)


@router.get("/api/stock-adjustments")
def list_stock_adjustments(
    material_id: str | None = None,
    material_lot_id: str | None = None,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    query = ADJUSTMENT_SELECT
    params: list[Any] = [user["sub"]]
    if material_id:
        query += " AND a.material_id = ?"
        params.append(material_id)
    if material_lot_id:
        query += " AND a.material_lot_id = ?"
        params.append(material_lot_id)
    rows = conn.execute(
        query + " ORDER BY a.created_at DESC, a.id DESC LIMIT 200", tuple(params)
    ).fetchall()
    return {
        "stock_adjustments": [map_stock_adjustment(row) for row in rows],
        "reasons": [{"value": key, "label": label} for key, label in ADJUST_REASONS.items()],
    }


@router.post("/api/material-lots/{lot_id}/adjust")
async def adjust_material_lot(
    lot_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    """Corrige o saldo de um lote ativo (pesagem do rolo, perda, fim do rolo).

    O lote nunca passa do que foi comprado: entrada nova é uma compra nova.
    Ajustar para zero encerra o lote (esgotado), que não volta a ser usado.
    """
    new_quantity, reason, notes, problem = _adjust_input(await json_body(request))
    if problem:
        return error(problem)
    owner = user["sub"]
    lot = conn.execute(
        "SELECT id, material_id, quantity, remaining_quantity, total_cost, status "
        "FROM material_lots WHERE id = ? AND owner_sub = ?",
        (lot_id, owner),
    ).fetchone()
    if lot is None:
        return error("Lote não encontrado.", 404)
    status = lot["status"] or "received"
    if status == "depleted":
        return error(
            "Este lote está esgotado: ele não é reaberto nem reutilizado. "
            "Para repor o estoque, lance uma compra nova.",
            409,
        )
    if status != "received":
        return error("Só um lote recebido (no estoque) pode ter o saldo ajustado.", 409)
    bought = float(lot["quantity"] or 0)
    before = float(lot["remaining_quantity"] or 0)
    if new_quantity > bought + EPS:
        return error(
            f"O lote só tem {bought:g} comprados. Entrada a mais é uma compra nova.", 400
        )
    if abs(new_quantity - before) <= EPS:
        return error("O saldo informado é igual ao atual.")
    now = now_ms()
    delta = new_quantity - before
    unit_cost = (float(lot["total_cost"] or 0) / bought) if bought > 0 else 0.0
    conn.execute(
        "UPDATE material_lots SET remaining_quantity = ?, updated_at = ? "
        "WHERE id = ? AND owner_sub = ?",
        (new_quantity, now, lot_id, owner),
    )
    if lot["material_id"]:
        conn.execute(
            "UPDATE materials SET current_stock = MAX(0, current_stock + ?), updated_at = ? "
            "WHERE id = ? AND owner_sub = ?",
            (delta, now, lot["material_id"], owner),
        )
    adjustment_id = _record_adjustment(
        conn,
        owner,
        material_id=lot["material_id"],
        lot_id=lot_id,
        before=before,
        after=new_quantity,
        reason=reason,
        notes=notes,
        unit_cost=unit_cost,
        now=now,
    )
    return {
        "material_lot": map_material_lot(_lot(conn, owner, lot_id)),
        "stock_adjustment": _adjustment(conn, owner, adjustment_id),
    }


@router.post("/api/materials/{material_id}/adjust")
async def adjust_material_stock(
    material_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    """Corrige o estoque SEM lote do material (o que não veio de uma compra).

    O saldo dos lotes ativos é intocável aqui: para mexer nele, ajuste o lote.
    Filamento só pode baixar o estoque sem lote (cada rolo é um lote único;
    entrada de filamento é sempre uma compra).
    """
    new_quantity, reason, notes, problem = _adjust_input(await json_body(request))
    if problem:
        return error(problem)
    owner = user["sub"]
    material = conn.execute(
        "SELECT id, category, current_stock, cost_per_unit, unit FROM materials "
        "WHERE id = ? AND owner_sub = ?",
        (material_id, owner),
    ).fetchone()
    if material is None:
        return error("Material não encontrado.", 404)
    in_lots = float(
        conn.execute(
            "SELECT COALESCE(SUM(remaining_quantity), 0) FROM material_lots "
            "WHERE owner_sub = ? AND material_id = ? AND status = 'received'",
            (owner, material_id),
        ).fetchone()[0]
        or 0
    )
    before = float(material["current_stock"] or 0)
    unit = material["unit"] or ""
    if new_quantity < in_lots - EPS:
        return error(
            f"{in_lots:g} {unit} estão em lotes ativos. Para baixar abaixo disso, "
            "ajuste o lote correspondente na aba Lotes.",
            409,
        )
    is_filament = (material["category"] or "filament") == "filament"
    if is_filament and new_quantity > before + EPS:
        return error(
            "Filamento só entra no estoque por uma compra (cada rolo é um lote único). "
            "Lance a compra em vez de ajustar para cima.",
            409,
        )
    if abs(new_quantity - before) <= EPS:
        return error("O saldo informado é igual ao atual.")
    now = now_ms()
    conn.execute(
        "UPDATE materials SET current_stock = ?, updated_at = ? WHERE id = ? AND owner_sub = ?",
        (new_quantity, now, material_id, owner),
    )
    adjustment_id = _record_adjustment(
        conn,
        owner,
        material_id=material_id,
        lot_id=None,
        before=before,
        after=new_quantity,
        reason=reason,
        notes=notes,
        unit_cost=float(material["cost_per_unit"] or 0),
        now=now,
    )
    return {"ok": True, "stock_adjustment": _adjustment(conn, owner, adjustment_id)}
