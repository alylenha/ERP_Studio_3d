"""Jobs de impressão, histórico de fases e checklists."""

from __future__ import annotations

import sqlite3
from typing import Any

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse

from ..auth import current_user
from ..component_usage import (
    copy_product_components,
    release_job_component_usage,
    replace_job_components,
    sync_job_component_usage,
)
from ..db import db_dep
from ..kits import JOB_MESSAGE, is_kit
from ..filament_usage import material_label, release_job_usage, sync_job_usage
from ..job_changes import (
    actor_name,
    diff_job,
    due_from,
    is_cancelled,
    printer_from,
    record_change,
)
from ..stages import (
    BACKWARD_STAGE_CONFIRMATION,
    is_backward_move,
    is_job_stage,
    stage_for_status,
    stage_label,
    status_for_stage,
)
from ._common import (
    company_ref,
    confirmed,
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

JOB_FIELDS = (
    "name, description, status, stage, priority, material, material_id, filament_used, print_time, "
    "volume_used, final_weight, sell_price, cost_price, customer_name, product_id, company_id, "
    "started_at, completed_at, created_at, updated_at, due_at, printer"
)

JOB_COLUMNS = f"id, {JOB_FIELDS}, quantity, quote_id, cancelled_at, cancel_reason"

JOB_COMPONENT_COLUMNS = (
    "id, print_job_id, material_id, material_name, unit, quantity, unit_cost, position, "
    "created_at, updated_at"
)

JOB_COMPONENT_CONSUMPTION_COLUMNS = (
    "id, print_job_id, job_component_id, material_id, material_lot_id, quantity, unit_cost, "
    "source, created_at"
)


def map_job(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "name": row["name"],
        "description": row["description"],
        "status": row["status"],
        "stage": row["stage"] if row["stage"] is not None else "pending",
        "priority": row["priority"],
        "material": row["material"],
        "materialId": row["material_id"],
        "filamentUsed": row["filament_used"],
        "printTime": row["print_time"],
        "volumeUsed": row["volume_used"],
        "finalWeight": row["final_weight"],
        "sellPrice": row["sell_price"],
        "costPrice": row["cost_price"],
        "customerName": row["customer_name"],
        "productId": row["product_id"],
        "companyId": row["company_id"],
        "partnerId": row["company_id"],
        "startedAt": row["started_at"],
        "completedAt": row["completed_at"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
        "quantity": row["quantity"] if row["quantity"] else 1,
        "quoteId": row["quote_id"],
        "cancelledAt": row["cancelled_at"],
        "cancelReason": row["cancel_reason"],
        "dueAt": row["due_at"],
        "printer": row["printer"],
    }


def map_job_component(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "printJobId": row["print_job_id"],
        "materialId": row["material_id"],
        "materialName": row["material_name"],
        "unit": row["unit"],
        "quantity": row["quantity"],
        "unitCost": row["unit_cost"],
        "total": (row["quantity"] or 0) * (row["unit_cost"] or 0),
        "position": row["position"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


def map_job_component_consumption(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "printJobId": row["print_job_id"],
        "jobComponentId": row["job_component_id"],
        "materialId": row["material_id"],
        "materialLotId": row["material_lot_id"],
        "quantity": row["quantity"],
        "unitCost": row["unit_cost"],
        "total": (row["quantity"] or 0) * (row["unit_cost"] or 0),
        "source": row["source"],
        "createdAt": row["created_at"],
    }


def map_stage_event(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "printJobId": row["print_job_id"],
        "fromStage": row["from_stage"],
        "toStage": row["to_stage"],
        "enteredAt": row["entered_at"],
        "createdAt": row["created_at"],
    }


def map_product_checklist(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "productId": row["product_id"],
        "stage": row["stage"],
        "label": row["label"],
        "position": row["position"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


def map_job_checklist(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "printJobId": row["print_job_id"],
        "stage": row["stage"],
        "label": row["label"],
        "done": bool(row["done"]),
        "position": row["position"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


def copy_product_checklist(
    conn: sqlite3.Connection, owner: str, product_id: str, job_id: str, now: int
) -> int:
    """O job guarda uma cópia: editar o produto depois não reescreve o histórico."""
    items = conn.execute(
        "SELECT stage, label, position FROM product_checklist_items "
        "WHERE owner_sub = ? AND product_id = ? ORDER BY position ASC, created_at ASC",
        (owner, product_id),
    ).fetchall()
    for item in items:
        conn.execute(
            "INSERT INTO job_checklist_items (id, owner_sub, print_job_id, stage, label, done, "
            "position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)",
            (new_id(), owner, job_id, item["stage"], item["label"], item["position"], now, now),
        )
    return len(items)


@router.get("/api/print-jobs")
def list_jobs(conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)):
    rows = conn.execute(
        f"SELECT {JOB_COLUMNS} FROM print_jobs WHERE owner_sub = ? "
        "ORDER BY created_at DESC, id DESC",
        (user["sub"],),
    ).fetchall()
    return {"print_jobs": [map_job(row) for row in rows]}


NON_NEGATIVE = (
    "filament_used", "print_time", "volume_used", "final_weight", "sell_price", "cost_price",
)
NEGATIVE_MESSAGE = "Gramas, tempo, custo e preço não podem ser negativos."


@router.post("/api/print-jobs")
async def create_job(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    name = text(body.get("name"))
    if not name:
        return error("Informe o nome do job.")
    owner = user["sub"]
    now = now_ms()
    job_id = new_id()
    status = body.get("status") or "pending"
    stage = body.get("stage") if is_job_stage(body.get("stage")) else stage_for_status(status)
    if not body.get("status"):
        # Criado direto em uma fase: sem isso um job em Finalizados ficava "pendente"
        # e continuava contando como fila nos alertas.
        status = status_for_stage(stage)
    product_id = text(body.get("product_id"))
    material_id = text(body.get("material_id"))
    filament_used = num(body.get("filament_used"), 0.0) or 0.0
    quantity = num(body.get("quantity"), 1.0) or 1.0
    quantity = quantity if quantity > 0 else 1.0
    if any((num(body.get(key), 0.0) or 0.0) < 0 for key in NON_NEGATIVE):
        return error(NEGATIVE_MESSAGE)
    if is_kit(conn, owner, product_id):
        return error(JOB_MESSAGE)
    due_at, problem = due_from(body.get("due_at"))
    if problem:
        return error(problem)
    printer = printer_from(conn, owner, body.get("printer"))
    # O produto já traz o filamento e o peso da peça; o job guarda a foto de ambos.
    if product_id:
        product = conn.execute(
            "SELECT material_id, weight_g FROM products WHERE id = ? AND owner_sub = ?",
            (product_id, owner),
        ).fetchone()
        if product is not None:
            material_id = material_id or product["material_id"]
            if not filament_used:
                # O peso do produto é por peça; o job pode fazer várias.
                filament_used = float(product["weight_g"] or 0) * quantity
    material = text(body.get("material"))
    if material_id:
        material = material_label(conn, owner, material_id) or material
    completed_at = now if stage == "done" else None
    job = {
        "name": name,
        "description": text(body.get("description")),
        "status": status,
        "stage": stage,
        "priority": body.get("priority") or "normal",
        "material": material,
        "material_id": material_id,
        "filament_used": filament_used,
        "print_time": num(body.get("print_time"), 0.0),
        "volume_used": num(body.get("volume_used"), 0.0),
        "final_weight": num(body.get("final_weight"), 0.0),
        "sell_price": num(body.get("sell_price"), 0.0),
        "cost_price": num(body.get("cost_price"), 0.0),
        "customer_name": text(body.get("customer_name")),
        "product_id": product_id,
        "company_id": company_ref(body)[1],
    }
    conn.execute(
        f"INSERT INTO print_jobs (id, owner_sub, {JOB_FIELDS}) "
        f"VALUES (?, ?, {', '.join('?' for _ in JOB_FIELDS.split(','))})",
        (
            job_id,
            owner,
            job["name"],
            job["description"],
            job["status"],
            job["stage"],
            job["priority"],
            job["material"],
            job["material_id"],
            job["filament_used"],
            job["print_time"],
            job["volume_used"],
            job["final_weight"],
            job["sell_price"],
            job["cost_price"],
            job["customer_name"],
            job["product_id"],
            job["company_id"],
            None,
            completed_at,
            now,
            now,
            due_at,
            printer,
        ),
    )
    conn.execute(
        "UPDATE print_jobs SET quantity = ? WHERE id = ? AND owner_sub = ?",
        (quantity, job_id, owner),
    )
    if job["product_id"]:
        copy_product_checklist(conn, owner, job["product_id"], job_id, now)
        copy_product_components(conn, owner, job["product_id"], job_id, now, quantity)
    conn.execute(
        "INSERT INTO job_stage_events (id, owner_sub, print_job_id, from_stage, to_stage, "
        "entered_at, created_at) VALUES (?, ?, ?, NULL, ?, ?, ?)",
        (new_id(), owner, job_id, job["stage"], now, now),
    )
    if job["stage"] == "done":
        # Criar o job já concluído também baixa filamento e agregados.
        sync_job_usage(conn, owner, job_id, now)
        sync_job_component_usage(conn, owner, job_id, now)
    return JSONResponse(
        {
            "print_job": {
                "id": job_id,
                "name": job["name"],
                "description": job["description"],
                "status": job["status"],
                "stage": job["stage"],
                "priority": job["priority"],
                "material": job["material"],
                "materialId": job["material_id"],
                "filamentUsed": job["filament_used"],
                "printTime": job["print_time"],
                "volumeUsed": job["volume_used"],
                "finalWeight": job["final_weight"],
                "sellPrice": job["sell_price"],
                "costPrice": job["cost_price"],
                "customerName": job["customer_name"],
                "productId": job["product_id"],
                "companyId": job["company_id"],
                "partnerId": job["company_id"],
                "startedAt": None,
                "completedAt": completed_at,
                "createdAt": now,
                "updatedAt": now,
                "quantity": quantity,
                "quoteId": None,
                "cancelledAt": None,
                "cancelReason": None,
                "dueAt": due_at,
                "printer": printer,
            }
        },
        status_code=201,
    )


@router.patch("/api/print-jobs/{job_id}")
async def update_job(
    job_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    owner = user["sub"]
    now = now_ms()
    # A fase acompanha o status, a menos que o payload diga outra coisa.
    if is_job_stage(body.get("stage")):
        next_stage = body["stage"]
    elif body.get("status"):
        next_stage = stage_for_status(body.get("status"))
    else:
        next_stage = None
    current = conn.execute(
        f"SELECT {JOB_COLUMNS} FROM print_jobs WHERE id = ? AND owner_sub = ?", (job_id, owner)
    ).fetchone()
    if current is None:
        return error("Job não encontrado.", 404)
    if is_cancelled(current["status"]):
        return error("Job cancelado. Reative o job antes de editar.", 409)
    if any((num(body.get(key), 0.0) or 0.0) < 0 for key in NON_NEGATIVE):
        return error(NEGATIVE_MESSAGE)
    current_stage = current["stage"] or stage_for_status(current["status"])
    current_product_id = current["product_id"]
    new_product_id = (
        text(body.get("product_id")) if "product_id" in body else current_product_id
    )
    if new_product_id != current_product_id and is_kit(conn, owner, new_product_id):
        return error(JOB_MESSAGE)
    # Campo ausente mantém o que já estava: um PATCH parcial não apaga o resto.
    name, problem = required_text(body, "name", current["name"], "Informe o nome do job.")
    if problem:
        return error(problem)

    due_at, problem = due_from(body.get("due_at", current["due_at"]))
    if problem:
        return error(problem)
    printer = (
        printer_from(conn, owner, body["printer"]) if "printer" in body else current["printer"]
    )

    def number(key: str) -> float:
        value = num(body[key], 0.0) if key in body else current[key]
        return float(value or 0)

    # Cliente: a tela manda partner_id; payload sem cliente mantém o que já estava.
    has_company, company_id = company_ref(body)
    if not has_company:
        company_id = current["company_id"]
    # Fase e status andam juntos; a data de conclusão acompanha a fase.
    if body.get("status"):
        status = body["status"]
    elif next_stage:
        status = status_for_stage(next_stage)
    else:
        status = current["status"]
    if (next_stage or current_stage) == "done":
        completed_at = body.get("completed_at") or current["completed_at"] or now
    else:
        completed_at = None
    conn.execute(
        "UPDATE print_jobs SET name = ?, description = ?, status = ?, "
        "stage = COALESCE(?, stage), priority = ?, material = ?, material_id = ?, "
        "filament_used = ?, "
        "print_time = ?, volume_used = ?, final_weight = ?, sell_price = ?, cost_price = ?, "
        "customer_name = ?, product_id = ?, company_id = ?, started_at = ?, completed_at = ?, "
        "due_at = ?, printer = ?, updated_at = ? WHERE id = ? AND owner_sub = ?",
        (
            name,
            kept_text(body, "description", current["description"]),
            status,
            next_stage,
            body.get("priority") or current["priority"] or "normal",
            kept_text(body, "material", current["material"]),
            kept_text(body, "material_id", current["material_id"]),
            number("filament_used"),
            number("print_time"),
            number("volume_used"),
            number("final_weight"),
            number("sell_price"),
            number("cost_price"),
            kept_text(body, "customer_name", current["customer_name"]),
            new_product_id,
            company_id,
            body.get("started_at", current["started_at"]),
            completed_at,
            due_at,
            printer,
            now,
            job_id,
            owner,
        ),
    )
    if next_stage and current_stage != next_stage:
        conn.execute(
            "INSERT INTO job_stage_events (id, owner_sub, print_job_id, from_stage, to_stage, "
            "entered_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (new_id(), owner, job_id, current_stage, next_stage, now, now),
        )
    # Edição pelo caminho antigo também entra na trilha de auditoria.
    updated = conn.execute(
        "SELECT name, description, priority, material_id, product_id, filament_used, "
        "print_time, cost_price, sell_price, due_at, printer FROM print_jobs WHERE id = ? AND owner_sub = ?",
        (job_id, owner),
    ).fetchone()
    changes = diff_job(conn, owner, dict(current), dict(updated))
    if changes:
        record_change(
            conn, owner, job_id, updated["name"], "edit", actor_name(user),
            text(body.get("reason")), changes, now,
        )
    if body.get("product_id"):
        existing = conn.execute(
            "SELECT COUNT(*) AS total FROM job_checklist_items "
            "WHERE owner_sub = ? AND print_job_id = ?",
            (owner, job_id),
        ).fetchone()
        if not existing["total"]:
            copy_product_checklist(conn, owner, str(body["product_id"]), job_id, now)
    # Trocar o produto troca a foto dos agregados; jobs antigos ganham a ficha
    # na primeira edição em que o produto aparece.
    pieces = float(current["quantity"] or 1)
    if new_product_id != current_product_id:
        if new_product_id:
            replace_job_components(conn, owner, job_id, new_product_id, now, pieces)
        else:
            release_job_component_usage(conn, owner, job_id, now)
            conn.execute(
                "DELETE FROM job_components WHERE owner_sub = ? AND print_job_id = ?",
                (owner, job_id),
            )
    elif new_product_id:
        has_components = conn.execute(
            "SELECT 1 FROM job_components WHERE owner_sub = ? AND print_job_id = ? LIMIT 1",
            (owner, job_id),
        ).fetchone()
        if not has_components:
            copy_product_components(conn, owner, new_product_id, job_id, now, pieces)
    # Concluir (ou editar um job concluído) recalcula a saída de filamento e
    # dos itens agregados.
    if next_stage == "done" or current_stage == "done":
        sync_job_usage(conn, owner, job_id, now)
        sync_job_component_usage(conn, owner, job_id, now)
    return {"ok": True}


def apply_stage_move(
    conn: sqlite3.Connection, owner: str, job: sqlite3.Row, stage: str, now: int
) -> tuple[str, int | None]:
    """Move o job de fase: grava o histórico e baixa/devolve o material.

    `job` precisa ter id, stage, status e completed_at. Usado pelo kanban e pelo
    registro de falha (que devolve o job à fila).
    """
    job_id = job["id"]
    current = job["stage"] or stage_for_status(job["status"])
    status = status_for_stage(stage)
    completed_at = (job["completed_at"] or now) if stage == "done" else None
    conn.execute(
        "UPDATE print_jobs SET stage = ?, status = ?, completed_at = ?, updated_at = ? "
        "WHERE id = ? AND owner_sub = ?",
        (stage, status, completed_at, now, job_id, owner),
    )
    conn.execute(
        "INSERT INTO job_stage_events (id, owner_sub, print_job_id, from_stage, to_stage, "
        "entered_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        (new_id(), owner, job_id, current, stage, now, now),
    )
    if stage == "done":
        sync_job_usage(conn, owner, job_id, now)
        sync_job_component_usage(conn, owner, job_id, now)
    elif current == "done":
        release_job_usage(conn, owner, job_id, now)
        release_job_component_usage(conn, owner, job_id, now)
    return status, completed_at


@router.patch("/api/print-jobs/{job_id}/stage")
async def move_job_stage(
    job_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    stage = body.get("stage")
    if not is_job_stage(stage):
        return error("Fase inválida.")
    owner = user["sub"]
    job = conn.execute(
        "SELECT id, stage, status, completed_at FROM print_jobs WHERE id = ? AND owner_sub = ?",
        (job_id, owner),
    ).fetchone()
    if job is None:
        return error("Job não encontrado.", 404)
    if is_cancelled(job["status"]):
        return error("Job cancelado. Reative o job antes de mudar a fase.", 409)
    current = job["stage"] or stage_for_status(job["status"])
    if current == stage:
        return {"ok": True, "stage": stage, "moved": False}
    if is_backward_move(current, stage):
        confirmation = body.get("confirmation")
        confirmation = (
            confirmation.strip().lower() if isinstance(confirmation, str) else ""
        )
        if confirmation != BACKWARD_STAGE_CONFIRMATION:
            return error(
                f'Voltar para {stage_label(stage)} exige digitar '
                f'"{BACKWARD_STAGE_CONFIRMATION}".'
            )
    status, completed_at = apply_stage_move(conn, owner, job, stage, now_ms())
    return {"ok": True, "stage": stage, "status": status, "completedAt": completed_at, "moved": True}


def remove_job(
    conn: sqlite3.Connection,
    owner: str,
    job_id: str,
    now: int,
    actor: str = "Sistema",
    reason: str | None = None,
) -> None:
    """Apaga o job: devolve filamento e agregados e mantém as falhas registradas.

    O job é dono da ficha de agregados, do checklist e do histórico de fases.
    As não conformidades (RNC) são histórico de qualidade e o refugo delas fica
    ligado à própria RNC; por isso continuam, só sem o vínculo com o job (o nome
    do job vai para o detalhe, para não perder a rastreabilidade).
    """
    job = conn.execute(
        "SELECT name FROM print_jobs WHERE id = ? AND owner_sub = ?", (job_id, owner)
    ).fetchone()
    if job is not None:
        # A trilha do job fica: a remoção é o último registro dela.
        record_change(conn, owner, job_id, job["name"], "delete", actor, reason, [], now)
    release_job_usage(conn, owner, job_id, now)
    release_job_component_usage(conn, owner, job_id, now)
    conn.execute(
        "DELETE FROM job_components WHERE print_job_id = ? AND owner_sub = ?", (job_id, owner)
    )
    conn.execute(
        "DELETE FROM job_checklist_items WHERE print_job_id = ? AND owner_sub = ?", (job_id, owner)
    )
    conn.execute(
        "DELETE FROM job_stage_events WHERE print_job_id = ? AND owner_sub = ?", (job_id, owner)
    )
    note = f"Job removido: {job['name']}" if job is not None else "Job removido"
    conn.execute(
        "UPDATE nonconformances SET print_job_id = NULL, "
        "details = SUBSTR(CASE WHEN details IS NULL OR details = '' THEN ? "
        "ELSE details || char(10) || ? END, 1, 2000), updated_at = ? "
        "WHERE print_job_id = ? AND owner_sub = ?",
        (note, note, now, job_id, owner),
    )
    conn.execute("DELETE FROM print_jobs WHERE id = ? AND owner_sub = ?", (job_id, owner))


@router.delete("/api/print-jobs/{job_id}")
async def delete_job(
    job_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    if not confirmed(await json_body(request)):
        return error('Digite "apagar" para confirmar a exclusão.')
    owner = user["sub"]
    if conn.execute(
        "SELECT 1 FROM print_jobs WHERE id = ? AND owner_sub = ?", (job_id, owner)
    ).fetchone() is None:
        return error("Job não encontrado.", 404)
    remove_job(conn, owner, job_id, now_ms(), actor_name(user), "Job excluído")
    return {"ok": True}


@router.get("/api/job-stage-events")
def list_stage_events(
    print_job_id: str | None = None,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    owner = user["sub"]
    columns = "id, print_job_id, from_stage, to_stage, entered_at, created_at"
    if print_job_id:
        rows = conn.execute(
            f"SELECT {columns} FROM job_stage_events WHERE owner_sub = ? AND print_job_id = ? "
            "ORDER BY entered_at ASC, created_at ASC",
            (owner, print_job_id),
        ).fetchall()
    else:
        rows = conn.execute(
            f"SELECT {columns} FROM job_stage_events WHERE owner_sub = ? "
            "ORDER BY entered_at ASC, created_at ASC",
            (owner,),
        ).fetchall()
    return {"job_stage_events": [map_stage_event(row) for row in rows]}


@router.get("/api/job-components")
def list_job_components(
    print_job_id: str | None = None,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    owner = user["sub"]
    if print_job_id:
        rows = conn.execute(
            f"SELECT {JOB_COMPONENT_COLUMNS} FROM job_components "
            "WHERE owner_sub = ? AND print_job_id = ? ORDER BY position ASC, created_at ASC",
            (owner, print_job_id),
        ).fetchall()
    else:
        rows = conn.execute(
            f"SELECT {JOB_COMPONENT_COLUMNS} FROM job_components "
            "WHERE owner_sub = ? ORDER BY print_job_id, position ASC, created_at ASC",
            (owner,),
        ).fetchall()
    return {"job_components": [map_job_component(row) for row in rows]}


@router.get("/api/job-component-consumptions")
def list_job_component_consumptions(
    print_job_id: str | None = None,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    owner = user["sub"]
    if print_job_id:
        rows = conn.execute(
            f"SELECT {JOB_COMPONENT_CONSUMPTION_COLUMNS} FROM job_component_consumptions "
            "WHERE owner_sub = ? AND print_job_id = ? ORDER BY created_at ASC, id ASC",
            (owner, print_job_id),
        ).fetchall()
    else:
        rows = conn.execute(
            f"SELECT {JOB_COMPONENT_CONSUMPTION_COLUMNS} FROM job_component_consumptions "
            "WHERE owner_sub = ? ORDER BY created_at ASC, id ASC",
            (owner,),
        ).fetchall()
    return {"job_component_consumptions": [map_job_component_consumption(row) for row in rows]}


# ------------------------------------------------------- checklist do produto

PRODUCT_CHECKLIST_COLUMNS = (
    "id, product_id, stage, label, position, created_at, updated_at"
)
JOB_CHECKLIST_COLUMNS = (
    "id, print_job_id, stage, label, done, position, created_at, updated_at"
)


@router.get("/api/product-checklist")
def list_product_checklist(
    product_id: str | None = None,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    owner = user["sub"]
    if product_id:
        rows = conn.execute(
            f"SELECT {PRODUCT_CHECKLIST_COLUMNS} FROM product_checklist_items "
            "WHERE owner_sub = ? AND product_id = ? ORDER BY position ASC, created_at ASC",
            (owner, product_id),
        ).fetchall()
    else:
        rows = conn.execute(
            f"SELECT {PRODUCT_CHECKLIST_COLUMNS} FROM product_checklist_items "
            "WHERE owner_sub = ? ORDER BY position ASC, created_at ASC",
            (owner,),
        ).fetchall()
    return {"product_checklist_items": [map_product_checklist(row) for row in rows]}


@router.post("/api/product-checklist")
async def create_product_checklist_item(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    product_id = body.get("product_id") if isinstance(body.get("product_id"), str) else ""
    label = str(body.get("label") or "").strip()[:120]
    if not product_id:
        return error("Informe o produto.")
    if not label:
        return error("Descreva a tarefa do checklist.")
    owner = user["sub"]
    product = conn.execute(
        "SELECT id FROM products WHERE id = ? AND owner_sub = ?", (product_id, owner)
    ).fetchone()
    if product is None:
        return error("Produto não encontrado.", 404)
    stage = body.get("stage") if is_job_stage(body.get("stage")) else "pending"
    position = num(body.get("position"), 0.0) or 0.0
    now = now_ms()
    item_id = new_id()
    conn.execute(
        "INSERT INTO product_checklist_items (id, owner_sub, product_id, stage, label, position, "
        "created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        (item_id, owner, product_id, stage, label, int(position), now, now),
    )
    return JSONResponse(
        {
            "product_checklist_item": {
                "id": item_id,
                "productId": product_id,
                "stage": stage,
                "label": label,
                "position": int(position),
                "createdAt": now,
                "updatedAt": now,
            }
        },
        status_code=201,
    )


@router.patch("/api/product-checklist/{item_id}")
async def update_product_checklist_item(
    item_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    owner = user["sub"]
    row = conn.execute(
        f"SELECT {PRODUCT_CHECKLIST_COLUMNS} FROM product_checklist_items "
        "WHERE id = ? AND owner_sub = ?",
        (item_id, owner),
    ).fetchone()
    if row is None:
        return error("Item de checklist não encontrado.", 404)
    label = (
        str(body.get("label")).strip()[:120] if body.get("label") is not None else row["label"]
    )
    if not label:
        return error("Descreva a tarefa do checklist.")
    stage = body.get("stage") if is_job_stage(body.get("stage")) else row["stage"]
    if body.get("position") is not None:
        position = num(body.get("position"), 0.0) or 0.0
    else:
        position = row["position"]
    now = now_ms()
    conn.execute(
        "UPDATE product_checklist_items SET stage = ?, label = ?, position = ?, updated_at = ? "
        "WHERE id = ? AND owner_sub = ?",
        (stage, label, int(position), now, item_id, owner),
    )
    return {
        "product_checklist_item": {
            "id": row["id"],
            "productId": row["product_id"],
            "stage": stage,
            "label": label,
            "position": int(position),
            "createdAt": row["created_at"],
            "updatedAt": now,
        }
    }


@router.delete("/api/product-checklist/{item_id}")
async def delete_product_checklist_item(
    item_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not confirmed(body):
        return error('Digite "apagar" para confirmar a exclusão.')
    conn.execute(
        "DELETE FROM product_checklist_items WHERE id = ? AND owner_sub = ?",
        (item_id, user["sub"]),
    )
    return {"ok": True}


# ----------------------------------------------------------- checklist do job


@router.get("/api/job-checklist")
def list_job_checklist(
    print_job_id: str | None = None,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    owner = user["sub"]
    if print_job_id:
        rows = conn.execute(
            f"SELECT {JOB_CHECKLIST_COLUMNS} FROM job_checklist_items "
            "WHERE owner_sub = ? AND print_job_id = ? ORDER BY position ASC, created_at ASC",
            (owner, print_job_id),
        ).fetchall()
    else:
        rows = conn.execute(
            f"SELECT {JOB_CHECKLIST_COLUMNS} FROM job_checklist_items "
            "WHERE owner_sub = ? ORDER BY position ASC, created_at ASC",
            (owner,),
        ).fetchall()
    return {"job_checklist_items": [map_job_checklist(row) for row in rows]}


@router.patch("/api/job-checklist/{item_id}")
async def update_job_checklist_item(
    item_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    owner = user["sub"]
    row = conn.execute(
        f"SELECT {JOB_CHECKLIST_COLUMNS} FROM job_checklist_items WHERE id = ? AND owner_sub = ?",
        (item_id, owner),
    ).fetchone()
    if row is None:
        return error("Item de checklist não encontrado.", 404)
    done = bool(body.get("done")) if body.get("done") is not None else bool(row["done"])
    if body.get("label") is not None:
        label = str(body.get("label")).strip()[:120] or row["label"]
    else:
        label = row["label"]
    stage = body.get("stage") if is_job_stage(body.get("stage")) else row["stage"]
    conn.execute(
        "UPDATE job_checklist_items SET done = ?, label = ?, stage = ?, updated_at = ? "
        "WHERE id = ? AND owner_sub = ?",
        (1 if done else 0, label, stage, now_ms(), item_id, owner),
    )
    return {"ok": True, "done": done}


@router.delete("/api/job-checklist/{item_id}")
async def delete_job_checklist_item(
    item_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not confirmed(body):
        return error('Digite "apagar" para confirmar a exclusão.')
    conn.execute(
        "DELETE FROM job_checklist_items WHERE id = ? AND owner_sub = ?", (item_id, user["sub"])
    )
    return {"ok": True}
