"""Editar, cancelar e reativar jobs com trilha de auditoria.

Paridade com src/worker/job-changes.ts. Regras:
- editar produto, quantidade, filamento, gramas, tempo, custo, preço, prioridade,
  prazo, impressora e nome grava o antes/depois em `job_changes`;
- trocar o produto troca a ficha de agregados (× peças); mudar só a quantidade
  escala a ficha que o job já tinha;
- job em Finalizados já deu baixa: a edição desfaz e refaz a baixa;
- cancelar não apaga nada: o job vira "cancelled", sai do kanban e guarda motivo
  e data. Job finalizado não pode ser cancelado (o material já foi gasto);
- reativar volta o status da fase em que o job estava.
"""

from __future__ import annotations

import sqlite3
from typing import Any

from fastapi import APIRouter, Depends, Request

from ..auth import current_user
from ..component_usage import (
    copy_product_components,
    release_job_component_usage,
    sync_job_component_usage,
)
from ..db import db_dep
from ..kits import JOB_MESSAGE, is_kit
from ..filament_usage import material_label, sync_job_usage
from ..job_changes import (
    CANCEL_CONFIRMATION,
    CANCELLED_STATUS,
    PRIORITY_LABELS,
    actor_name,
    diff_job,
    due_from,
    is_cancelled,
    job_impact,
    map_change,
    printer_from,
    record_change,
)
from ..stages import stage_for_status, status_for_stage
from ._common import error, json_body, now_ms, num, text
from .jobs import copy_product_checklist

router = APIRouter()

JOB_SELECT = (
    "SELECT id, name, description, status, stage, priority, product_id, quantity, material_id, "
    "material, filament_used, print_time, cost_price, sell_price, quote_id, cancelled_at, "
    "cancel_reason, due_at, printer FROM print_jobs WHERE id = ? AND owner_sub = ?"
)


def _load(conn: sqlite3.Connection, owner: str, job_id: str) -> sqlite3.Row | None:
    return conn.execute(JOB_SELECT, (job_id, owner)).fetchone()


def _reason(body: dict) -> str | None:
    value = text(body.get("reason"))
    return value[:500] if value else None


def _components_summary(conn: sqlite3.Connection, owner: str, job_id: str) -> str | None:
    rows = conn.execute(
        "SELECT material_name, quantity, unit FROM job_components "
        "WHERE owner_sub = ? AND print_job_id = ? ORDER BY position ASC, created_at ASC",
        (owner, job_id),
    ).fetchall()
    if not rows:
        return None
    return "; ".join(
        f"{row['material_name']} {float(row['quantity'] or 0):g} {row['unit'] or 'un'}"
        for row in rows
    )


@router.get("/api/print-jobs/{job_id}/changes")
def list_job_changes(
    job_id: str,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    rows = conn.execute(
        "SELECT id, print_job_id, job_name, action, actor, reason, changes, created_at "
        "FROM job_changes WHERE owner_sub = ? AND print_job_id = ? "
        "ORDER BY created_at DESC, rowid DESC",
        (user["sub"], job_id),
    ).fetchall()
    return {"job_changes": [map_change(row) for row in rows]}


@router.get("/api/print-jobs/{job_id}/impact")
def get_job_impact(
    job_id: str,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    job = _load(conn, user["sub"], job_id)
    if job is None:
        return error("Job não encontrado.", 404)
    return job_impact(conn, user["sub"], job)


@router.post("/api/print-jobs/{job_id}/revise")
async def revise_job(
    job_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    owner = user["sub"]
    job = _load(conn, owner, job_id)
    if job is None:
        return error("Job não encontrado.", 404)
    if is_cancelled(job["status"]):
        return error("Job cancelado. Reative o job antes de editar.", 409)

    before = dict(job)
    before["quantity"] = float(job["quantity"] or 1)
    after: dict[str, Any] = {}

    if "name" in body:
        name = text(body.get("name"))
        if not name:
            return error("Informe o nome do job.")
        after["name"] = name[:200]
    if "description" in body:
        description = text(body.get("description"))
        after["description"] = description[:400] if description else None
    if "priority" in body:
        priority = body.get("priority")
        if priority not in PRIORITY_LABELS:
            return error("Prioridade inválida.")
        after["priority"] = priority
    if "due_at" in body:
        after["due_at"], problem = due_from(body.get("due_at"))
        if problem:
            return error(problem)
    if "printer" in body:
        after["printer"] = printer_from(conn, owner, body.get("printer"))
    if "product_id" in body:
        product_id = text(body.get("product_id"))
        if product_id:
            found = conn.execute(
                "SELECT 1 FROM products WHERE id = ? AND owner_sub = ?", (product_id, owner)
            ).fetchone()
            if found is None:
                return error("Produto não encontrado.", 404)
            # O job de montagem do kit pode continuar com o kit dele.
            if product_id != before["product_id"] and is_kit(conn, owner, product_id):
                return error(JOB_MESSAGE)
        after["product_id"] = product_id
    if "quantity" in body:
        quantity = num(body.get("quantity"))
        if quantity is None or quantity <= 0:
            return error("A quantidade precisa ser maior que zero.")
        after["quantity"] = quantity
    if "material_id" in body:
        material_id = text(body.get("material_id"))
        if material_id:
            found = conn.execute(
                "SELECT 1 FROM materials WHERE id = ? AND owner_sub = ?", (material_id, owner)
            ).fetchone()
            if found is None:
                return error("Filamento não encontrado.", 404)
        after["material_id"] = material_id
    for field, label in (
        ("filament_used", "As gramas de filamento"),
        ("print_time", "O tempo de impressão"),
        ("cost_price", "O custo"),
        ("sell_price", "O preço de venda"),
    ):
        if field in body:
            value = num(body.get(field))
            if value is None or value < 0:
                return error(f"{label} precisa ser um número maior ou igual a zero.")
            after[field] = value

    changes = diff_job(conn, owner, before, after)
    if not changes:
        return {"ok": True, "changed": False, "changes": []}

    merged = {**before, **after}
    now = now_ms()
    material = (
        material_label(conn, owner, merged["material_id"]) if merged["material_id"] else None
    ) or (merged["material"] if merged["material_id"] == before["material_id"] else None)
    components_before = _components_summary(conn, owner, job_id)
    conn.execute(
        "UPDATE print_jobs SET name = ?, description = ?, priority = ?, product_id = ?, "
        "quantity = ?, material_id = ?, material = ?, filament_used = ?, print_time = ?, "
        "cost_price = ?, sell_price = ?, due_at = ?, printer = ?, updated_at = ? WHERE id = ? AND owner_sub = ?",
        (
            merged["name"],
            merged["description"],
            merged["priority"],
            merged["product_id"],
            merged["quantity"],
            merged["material_id"],
            material,
            merged["filament_used"],
            merged["print_time"],
            merged["cost_price"],
            merged["sell_price"],
            merged["due_at"],
            merged["printer"],
            now,
            job_id,
            owner,
        ),
    )

    product_changed = (merged["product_id"] or None) != (before["product_id"] or None)
    quantity_changed = abs(merged["quantity"] - before["quantity"]) > 1e-9
    if product_changed:
        release_job_component_usage(conn, owner, job_id, now)
        conn.execute(
            "DELETE FROM job_components WHERE owner_sub = ? AND print_job_id = ?",
            (owner, job_id),
        )
        if merged["product_id"]:
            copy_product_components(
                conn, owner, merged["product_id"], job_id, now, merged["quantity"]
            )
            has_checklist = conn.execute(
                "SELECT 1 FROM job_checklist_items WHERE owner_sub = ? AND print_job_id = ? "
                "LIMIT 1",
                (owner, job_id),
            ).fetchone()
            if has_checklist is None:
                copy_product_checklist(conn, owner, merged["product_id"], job_id, now)
    elif quantity_changed and before["quantity"] > 0:
        # A ficha do job é foto da época: só escala, sem trocar custos.
        conn.execute(
            "UPDATE job_components SET quantity = quantity * ?, updated_at = ? "
            "WHERE owner_sub = ? AND print_job_id = ?",
            (merged["quantity"] / before["quantity"], now, owner, job_id),
        )
    components_after = _components_summary(conn, owner, job_id)
    if components_before != components_after:
        changes.append(
            {
                "field": "components",
                "label": "Agregados da ficha",
                "before": components_before,
                "after": components_after,
            }
        )

    stage = job["stage"] or stage_for_status(job["status"])
    restocked = stage == "done"
    if restocked:
        # Job finalizado: desfaz a baixa antiga e baixa de novo com os valores novos.
        sync_job_usage(conn, owner, job_id, now)
        sync_job_component_usage(conn, owner, job_id, now)

    record_change(
        conn,
        owner,
        job_id,
        merged["name"],
        "edit",
        actor_name(user),
        _reason(body),
        changes,
        now,
    )
    return {"ok": True, "changed": True, "changes": changes, "restocked": restocked}


@router.post("/api/print-jobs/{job_id}/cancel")
async def cancel_job(
    job_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    owner = user["sub"]
    job = _load(conn, owner, job_id)
    if job is None:
        return error("Job não encontrado.", 404)
    if is_cancelled(job["status"]):
        return error("Este job já está cancelado.", 409)
    stage = job["stage"] or stage_for_status(job["status"])
    if stage == "done":
        return error(
            "Job em Finalizados não pode ser cancelado: o material já saiu do estoque. "
            "Para peça perdida, registre Refugo / falha; para refazer, volte a fase.",
            409,
        )
    reason = _reason(body)
    if not reason or len(reason) < 3:
        return error("Explique o motivo do cancelamento.")
    confirmation = body.get("confirmation")
    if not isinstance(confirmation, str) or confirmation.strip().lower() != CANCEL_CONFIRMATION:
        return error(f'Digite "{CANCEL_CONFIRMATION}" para confirmar.')
    now = now_ms()
    # Fora de Finalizados não há baixa; a chamada garante que nada fique preso.
    release_job_component_usage(conn, owner, job_id, now)
    conn.execute(
        "UPDATE print_jobs SET status = ?, cancelled_at = ?, cancel_reason = ?, updated_at = ? "
        "WHERE id = ? AND owner_sub = ?",
        (CANCELLED_STATUS, now, reason, now, job_id, owner),
    )
    record_change(
        conn,
        owner,
        job_id,
        job["name"],
        "cancel",
        actor_name(user),
        reason,
        [{"field": "status", "label": "Situação", "before": "Ativo", "after": "Cancelado"}],
        now,
    )
    return {"ok": True, "status": CANCELLED_STATUS, "cancelledAt": now}


@router.post("/api/print-jobs/{job_id}/reactivate")
async def reactivate_job(
    job_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    body = body if isinstance(body, dict) else {}
    owner = user["sub"]
    job = _load(conn, owner, job_id)
    if job is None:
        return error("Job não encontrado.", 404)
    if not is_cancelled(job["status"]):
        return error("Este job não está cancelado.", 409)
    now = now_ms()
    status = status_for_stage(job["stage"] or "pending")
    conn.execute(
        "UPDATE print_jobs SET status = ?, cancelled_at = NULL, cancel_reason = NULL, "
        "updated_at = ? WHERE id = ? AND owner_sub = ?",
        (status, now, job_id, owner),
    )
    record_change(
        conn,
        owner,
        job_id,
        job["name"],
        "reactivate",
        actor_name(user),
        _reason(body),
        [{"field": "status", "label": "Situação", "before": "Cancelado", "after": "Ativo"}],
        now,
    )
    return {"ok": True, "status": status}
