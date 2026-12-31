"""Não conformidades (RNC) de impressão FDM e indicadores de qualidade.

Registrar uma falha baixa o filamento perdido do estoque (FIFO, no razão
`production_logs` com `success = 0` e `nonconformance_id`) e, se pedido,
devolve o job à fila. O refugo fica ligado à RNC, não ao job, então mover
ou apagar o job não devolve ao estoque o que foi para o lixo.
"""

from __future__ import annotations

import sqlite3
from typing import Any

from fastapi import APIRouter, Depends, Query, Request

from ..auth import current_user
from ..db import db_dep
from ..filament_usage import consume_fifo, release_nonconformance_usage
from ..job_changes import is_cancelled, printer_from
from ..quality import (
    DEFECTS,
    DISPOSITIONS,
    PHASES,
    REPEAT_THRESHOLD,
    REPEAT_WINDOW_DAYS,
    STALE_ACTION_DAYS,
    STATUSES,
)
from ..stages import stage_for_status
from ._common import confirmed, error, json_body, new_id, now_ms, num, text
from .jobs import apply_stage_move

router = APIRouter()

DAY_MS = 86_400_000

# Reclamação do cliente nem sempre tem perda de máquina; as outras fases têm.
PHASES_WITHOUT_LOSS = {"customer"}


def _missing_failure_data(
    phase: str, details: str | None, hours: float | None, grams: float | None = None
) -> str | None:
    """Falha de produção só entra com motivo, filamento perdido e tempo perdido.

    `grams=None` pula o filamento (na edição as gramas não mudam).
    """
    if phase in PHASES_WITHOUT_LOSS:
        return None
    if not (details or "").strip():
        return "Descreva o motivo da falha (o que aconteceu)."
    if grams is not None and grams <= 0:
        return "Informe quanto filamento foi perdido (g)."
    if not hours or hours <= 0:
        return "Informe quanto tempo de máquina foi perdido (h)."
    return None


NC_COLUMNS = (
    "n.id, n.print_job_id, n.material_id, n.printer, n.slicer_profile, n.defect, n.phase, "
    "n.disposition, n.quantity_affected, n.grams_lost, n.hours_lost, n.details, n.root_cause, "
    "n.corrective_action, n.action_owner, n.action_due, n.effectiveness_check, n.status, "
    "n.occurred_at, n.closed_at, n.created_at, n.updated_at, "
    "j.name AS job_name, j.quote_id AS quote_id, m.name AS material_name"
)
NC_SELECT = (
    f"SELECT {NC_COLUMNS} FROM nonconformances n "
    "LEFT JOIN print_jobs j ON j.id = n.print_job_id AND j.owner_sub = n.owner_sub "
    "LEFT JOIN materials m ON m.id = n.material_id AND m.owner_sub = n.owner_sub "
    "WHERE n.owner_sub = ?"
)

# Campos de texto que podem ser editados depois do registro.
TEXT_FIELDS = {
    "printer": 80,
    "slicer_profile": 80,
    "details": 2000,
    "root_cause": 2000,
    "corrective_action": 2000,
    "action_owner": 80,
    "effectiveness_check": 2000,
}


def _lots_by_nc(conn: sqlite3.Connection, owner: str, ids: list[str]) -> dict[str, list[dict]]:
    if not ids:
        return {}
    marks = ",".join("?" for _ in ids)
    rows = conn.execute(
        "SELECT p.nonconformance_id, p.material_lot_id, p.weight_used, l.code "
        "FROM production_logs p LEFT JOIN material_lots l "
        "ON l.id = p.material_lot_id AND l.owner_sub = p.owner_sub "
        f"WHERE p.owner_sub = ? AND p.nonconformance_id IN ({marks}) "
        "ORDER BY p.created_at ASC",
        (owner, *ids),
    ).fetchall()
    result: dict[str, list[dict]] = {}
    for row in rows:
        result.setdefault(row["nonconformance_id"], []).append(
            {
                "lotId": row["material_lot_id"],
                "code": row["code"] or ("sem estoque" if not row["material_lot_id"] else "lote"),
                "grams": row["weight_used"],
            }
        )
    return result


def map_nc(row: sqlite3.Row, lots: list[dict] | None = None) -> dict:
    return {
        "id": row["id"],
        "printJobId": row["print_job_id"],
        "jobName": row["job_name"],
        "quoteId": row["quote_id"],
        "materialId": row["material_id"],
        "materialName": row["material_name"],
        "printer": row["printer"],
        "slicerProfile": row["slicer_profile"],
        "defect": row["defect"],
        "defectLabel": DEFECTS.get(row["defect"], row["defect"]),
        "phase": row["phase"],
        "phaseLabel": PHASES.get(row["phase"], row["phase"]),
        "disposition": row["disposition"],
        "dispositionLabel": DISPOSITIONS.get(row["disposition"], row["disposition"]),
        "quantityAffected": row["quantity_affected"],
        "gramsLost": row["grams_lost"],
        "hoursLost": row["hours_lost"],
        "details": row["details"],
        "rootCause": row["root_cause"],
        "correctiveAction": row["corrective_action"],
        "actionOwner": row["action_owner"],
        "actionDue": row["action_due"],
        "effectivenessCheck": row["effectiveness_check"],
        "status": row["status"],
        "occurredAt": row["occurred_at"],
        "closedAt": row["closed_at"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
        "lots": lots or [],
    }


def _fetch(conn: sqlite3.Connection, owner: str, nc_id: str) -> dict | None:
    row = conn.execute(f"{NC_SELECT} AND n.id = ?", (owner, nc_id)).fetchone()
    if row is None:
        return None
    return map_nc(row, _lots_by_nc(conn, owner, [nc_id]).get(nc_id))


def _clip(value: Any, limit: int) -> str | None:
    cleaned = text(value)
    return cleaned[:limit] if cleaned else None


def _due(value: Any) -> int | None:
    parsed = num(value)
    return int(parsed) if parsed and parsed > 0 else None


def _as_options(mapping: dict[str, str]) -> list[dict[str, str]]:
    return [{"value": key, "label": label} for key, label in mapping.items()]


@router.get("/api/nonconformances/options")
def options():
    return {
        "defects": _as_options(DEFECTS),
        "phases": _as_options(PHASES),
        "dispositions": _as_options(DISPOSITIONS),
    }


@router.get("/api/nonconformances")
def list_nonconformances(
    conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)
):
    owner = user["sub"]
    rows = conn.execute(f"{NC_SELECT} ORDER BY n.occurred_at DESC, n.id DESC", (owner,)).fetchall()
    lots = _lots_by_nc(conn, owner, [row["id"] for row in rows])
    return {"nonconformances": [map_nc(row, lots.get(row["id"])) for row in rows]}


@router.post("/api/nonconformances", status_code=201)
async def create_nonconformance(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    owner = user["sub"]

    defect = body.get("defect")
    if defect not in DEFECTS:
        return error("Escolha o defeito.")
    phase = body.get("phase")
    if phase not in PHASES:
        return error("Escolha a fase em que o problema apareceu.")
    disposition = body.get("disposition")
    if disposition not in DISPOSITIONS:
        return error("Escolha a decisão sobre a peça.")

    job = None
    job_id = body.get("print_job_id") if isinstance(body.get("print_job_id"), str) else None
    if job_id:
        job = conn.execute(
            "SELECT id, stage, status, completed_at, material_id, printer FROM print_jobs "
            "WHERE id = ? AND owner_sub = ?",
            (job_id, owner),
        ).fetchone()
        if job is None:
            return error("Job não encontrado.", 404)

    material_id = body.get("material_id") if isinstance(body.get("material_id"), str) else None
    material_id = material_id or (job["material_id"] if job else None)
    if material_id:
        material = conn.execute(
            "SELECT id FROM materials WHERE id = ? AND owner_sub = ?", (material_id, owner)
        ).fetchone()
        if material is None:
            return error("Material não encontrado.")

    quantity = num(body.get("quantity_affected"), 1.0)
    grams = num(body.get("grams_lost"), 0.0)
    hours = num(body.get("hours_lost"), 0.0)
    if quantity is None or quantity < 0 or grams is None or grams < 0 or hours is None or hours < 0:
        return error("Quantidade, gramas e horas não podem ser negativas.")
    values = {field: _clip(body.get(field), limit) for field, limit in TEXT_FIELDS.items()}
    # Impressora em branco: vale a do job, para cruzar defeito × impressora.
    values["printer"] = printer_from(conn, owner, values["printer"]) or (
        job["printer"] if job else None
    )
    missing = _missing_failure_data(phase, values["details"], hours, grams)
    if missing:
        return error(missing)
    if grams > 0 and not material_id:
        return error("Informe o filamento para baixar as gramas perdidas.")

    now = now_ms()
    occurred = num(body.get("occurred_at"))
    occurred_at = int(occurred) if occurred and occurred > 0 else now

    nc_id = new_id()
    conn.execute(
        "INSERT INTO nonconformances (id, owner_sub, print_job_id, material_id, printer, "
        "slicer_profile, defect, phase, disposition, quantity_affected, grams_lost, hours_lost, "
        "details, root_cause, corrective_action, action_owner, action_due, effectiveness_check, "
        "status, occurred_at, closed_at, created_at, updated_at) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, NULL, ?, ?)",
        (
            nc_id,
            owner,
            job["id"] if job else None,
            material_id,
            values["printer"],
            values["slicer_profile"],
            defect,
            phase,
            disposition,
            quantity,
            grams,
            hours,
            values["details"],
            values["root_cause"],
            values["corrective_action"],
            values["action_owner"],
            _due(body.get("action_due")),
            values["effectiveness_check"],
            occurred_at,
            now,
            now,
        ),
    )
    if grams > 0 and material_id:
        consume_fifo(conn, owner, material_id, grams, now, nonconformance_id=nc_id, success=False)

    requeued = False
    # Job cancelado não volta à fila por aqui: a falha é registrada e a reativação
    # é uma decisão à parte, na Produção.
    if job is not None and body.get("requeue") is True and not is_cancelled(job["status"]):
        current = job["stage"] or stage_for_status(job["status"])
        if current != "pending":
            apply_stage_move(conn, owner, job, "pending", now)
            requeued = True

    return {"nonconformance": _fetch(conn, owner, nc_id), "requeued": requeued}


@router.patch("/api/nonconformances/{nc_id}")
async def update_nonconformance(
    nc_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    owner = user["sub"]
    existing = conn.execute(
        "SELECT corrective_action, effectiveness_check, phase, details, grams_lost, hours_lost "
        "FROM nonconformances "
        "WHERE id = ? AND owner_sub = ?",
        (nc_id, owner),
    ).fetchone()
    if existing is None:
        return error("Registro não encontrado.", 404)

    # Gramas, material e job são fixos: mudar o refugo exige apagar e registrar de novo.
    if {"grams_lost", "material_id", "print_job_id"} & body.keys():
        return error("Gramas, filamento e job não mudam depois do registro.")

    updates: list[str] = []
    values: list[Any] = []
    merged = {
        "corrective_action": existing["corrective_action"],
        "effectiveness_check": existing["effectiveness_check"],
        "details": existing["details"],
        "phase": existing["phase"],
        "hours_lost": existing["hours_lost"],
    }
    for field, limit in TEXT_FIELDS.items():
        if field in body:
            value = _clip(body.get(field), limit)
            updates.append(f"{field} = ?")
            values.append(value)
            merged[field] = value
    for field, allowed, message in (
        ("defect", DEFECTS, "Defeito inválido."),
        ("phase", PHASES, "Fase inválida."),
        ("disposition", DISPOSITIONS, "Decisão inválida."),
    ):
        if field in body:
            if body[field] not in allowed:
                return error(message)
            updates.append(f"{field} = ?")
            values.append(body[field])
            merged[field] = body[field]
    for field in ("quantity_affected", "hours_lost"):
        if field in body:
            parsed = num(body.get(field))
            if parsed is None or parsed < 0:
                return error("Quantidade e horas não podem ser negativas.")
            updates.append(f"{field} = ?")
            values.append(parsed)
            merged[field] = parsed
    # Editar não pode apagar motivo ou tempo de uma falha (registros antigos
    # sem esses dados continuam editáveis até alguém mexer nesses campos).
    if {"details", "hours_lost", "phase"} & body.keys():
        missing = _missing_failure_data(
            merged["phase"],
            merged["details"],
            merged["hours_lost"],
        )
        if missing:
            return error(missing)
    if "action_due" in body:
        updates.append("action_due = ?")
        values.append(_due(body.get("action_due")))

    now = now_ms()
    if "status" in body:
        status = body.get("status")
        if status not in STATUSES:
            return error("Situação inválida.")
        if status == "closed" and merged["corrective_action"] and not merged["effectiveness_check"]:
            return error(
                "Para fechar, registre a verificação de eficácia da ação corretiva "
                "(ex.: próximas 10 impressões sem o defeito)."
            )
        updates.append("status = ?")
        values.append(status)
        updates.append("closed_at = ?")
        values.append(now if status == "closed" else None)

    if not updates:
        return error("Nenhuma alteração informada.")
    updates.append("updated_at = ?")
    values.extend([now, nc_id, owner])
    conn.execute(
        f"UPDATE nonconformances SET {', '.join(updates)} WHERE id = ? AND owner_sub = ?",
        tuple(values),
    )
    return {"nonconformance": _fetch(conn, owner, nc_id)}


@router.delete("/api/nonconformances/{nc_id}")
async def delete_nonconformance(
    nc_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not confirmed(body):
        return error('Digite "apagar" para confirmar a exclusão.')
    owner = user["sub"]
    found = conn.execute(
        "SELECT id FROM nonconformances WHERE id = ? AND owner_sub = ?", (nc_id, owner)
    ).fetchone()
    if found is None:
        return error("Registro não encontrado.", 404)
    # Apagar o registro devolve o filamento do refugo (foi lançado por engano).
    release_nonconformance_usage(conn, owner, nc_id, now_ms())
    conn.execute("DELETE FROM nonconformances WHERE id = ? AND owner_sub = ?", (nc_id, owner))
    return {"ok": True}


# ------------------------------------------------------------- indicadores


def _ratio(part: float, whole: float) -> float | None:
    return (part / whole) if whole > 0 else None


@router.get("/api/quality/summary")
def quality_summary(
    days: int = Query(30, ge=1, le=365),
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    owner = user["sub"]
    now = now_ms()
    since = now - days * DAY_MS

    def scalar(sql: str, *params: Any) -> Any:
        return conn.execute(sql, (owner, *params)).fetchone()[0]

    done = scalar(
        "SELECT COUNT(*) FROM print_jobs WHERE owner_sub = ? AND stage = 'done' "
        "AND completed_at >= ?",
        since,
    )
    failures = scalar(
        "SELECT COUNT(*) FROM nonconformances WHERE owner_sub = ? AND occurred_at >= ? "
        "AND disposition = 'scrap'",
        since,
    )
    complaints = scalar(
        "SELECT COUNT(*) FROM nonconformances WHERE owner_sub = ? AND occurred_at >= ? "
        "AND phase = 'customer'",
        since,
    )
    grams_lost = float(
        scalar(
            "SELECT COALESCE(SUM(grams_lost), 0) FROM nonconformances "
            "WHERE owner_sub = ? AND occurred_at >= ?",
            since,
        )
    )
    grams_used = float(
        scalar(
            "SELECT COALESCE(SUM(weight_used), 0) FROM production_logs "
            "WHERE owner_sub = ? AND success = 1 AND created_at >= ?",
            since,
        )
    )
    stale = scalar(
        "SELECT COUNT(*) FROM nonconformances WHERE owner_sub = ? AND status = 'open' "
        "AND corrective_action IS NOT NULL AND created_at < ?",
        now - STALE_ACTION_DAYS * DAY_MS,
    )
    open_count = scalar(
        "SELECT COUNT(*) FROM nonconformances WHERE owner_sub = ? AND status = 'open'"
    )

    return {
        "days": days,
        "jobsDone": done,
        "failures": failures,
        "openCount": open_count,
        "staleActions": stale,
        "gramsLost": grams_lost,
        "gramsUsed": grams_used,
        "successRate": _ratio(done, done + failures),
        "scrapRate": _ratio(grams_lost, grams_used + grams_lost),
        "complaintsPer100": (complaints * 100 / done) if done > 0 else None,
        "repeats": _repeats(conn, owner, now),
    }


# Para onde o padrão aponta (skill de qualidade FDM).
REPEAT_DIMENSIONS = (
    ("printer", "n.printer", "impressora", "manutenção da impressora"),
    ("material", "COALESCE(m.name, n.material_id)", "filamento", "lote/fornecedor do filamento"),
    ("slicer_profile", "n.slicer_profile", "perfil do fatiador", "ajuste do perfil do fatiador"),
)


def _repeats(conn: sqlite3.Connection, owner: str, now: int) -> list[dict]:
    since = now - REPEAT_WINDOW_DAYS * DAY_MS
    alerts: list[dict] = []
    for key, expression, label, hint in REPEAT_DIMENSIONS:
        rows = conn.execute(
            f"SELECT n.defect, {expression} AS target, COUNT(*) AS total "
            "FROM nonconformances n LEFT JOIN materials m "
            "ON m.id = n.material_id AND m.owner_sub = n.owner_sub "
            f"WHERE n.owner_sub = ? AND n.occurred_at >= ? AND {expression} IS NOT NULL "
            f"GROUP BY n.defect, {expression} HAVING COUNT(*) >= ? ORDER BY total DESC",
            (owner, since, REPEAT_THRESHOLD),
        ).fetchall()
        for row in rows:
            alerts.append(
                {
                    "dimension": key,
                    "dimensionLabel": label,
                    "target": row["target"],
                    "defect": row["defect"],
                    "defectLabel": DEFECTS.get(row["defect"], row["defect"]),
                    "count": row["total"],
                    "hint": f"Faça os 5 porquês e abra ação corretiva: provável {hint}.",
                }
            )
    return alerts
