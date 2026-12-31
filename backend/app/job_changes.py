"""Trilha de auditoria do job de produção (paridade com src/worker/job-changes.ts).

Toda edição, cancelamento, reativação ou remoção de um job grava uma linha em
`job_changes`: quem fez, quando, o motivo e o antes/depois de cada campo. A
linha guarda o nome do job da época, então continua legível mesmo se o job for
removido (por exemplo, quando o orçamento volta de "Produzindo").
"""

from __future__ import annotations

import json
import sqlite3
from datetime import datetime, timezone
from typing import Any

from .routers._common import new_id, num, start_of_today_br, text

CANCELLED_STATUS = "cancelled"
CANCEL_CONFIRMATION = "cancelar"

# Campos editáveis do job, na ordem em que aparecem no histórico.
TRACKED_FIELDS: list[tuple[str, str]] = [
    ("name", "Nome"),
    ("product_id", "Produto"),
    ("quantity", "Quantidade (peças)"),
    ("material_id", "Filamento"),
    ("filament_used", "Filamento (g)"),
    ("print_time", "Tempo de impressão (min)"),
    ("cost_price", "Custo de produção"),
    ("sell_price", "Preço de venda"),
    ("priority", "Prioridade"),
    ("due_at", "Prazo"),
    ("printer", "Impressora"),
    ("description", "Descrição"),
]

PRIORITY_LABELS = {"low": "Baixa", "normal": "Normal", "high": "Alta", "urgent": "Urgente"}

NUMERIC_FIELDS = {"quantity", "filament_used", "print_time", "cost_price", "sell_price"}


PRINTER_MAX = 80


def day_label(value: Any) -> str:
    """dd/mm/aaaa no horário de Brasília."""
    return datetime.fromtimestamp((float(value) - 3 * 3_600_000) / 1000, timezone.utc).strftime(
        "%d/%m/%Y"
    )


def due_from(value: Any) -> tuple[int | None, str | None]:
    """Prazo do job: dia em ms (guardado como meia-noite de Brasília) ou vazio."""
    if value is None or value == "":
        return None, None
    parsed = num(value)
    # 2000 a 2100: fora disso é digitação errada, e o ano 2 viraria "atrasado".
    if parsed is None or not 946_684_800_000 <= parsed <= 4_102_444_800_000:
        return None, "Prazo inválido. Confira a data."
    return start_of_today_br(parsed), None


def printer_from(conn: sqlite3.Connection, owner: str, value: Any) -> str | None:
    """Nome da impressora. "a1  mini" vira "A1 Mini" se já existir escrito assim.

    Sem isso a mesma máquina apareceria duas vezes na fila e nas causas de falha.
    """
    name = " ".join((text(value) or "").split())[:PRINTER_MAX].strip()
    if not name:
        return None
    for table in ("print_jobs", "nonconformances"):
        for row in conn.execute(
            f"SELECT DISTINCT printer FROM {table} WHERE owner_sub = ? AND printer IS NOT NULL",
            (owner,),
        ):
            if " ".join(str(row["printer"]).split()).casefold() == name.casefold():
                return row["printer"]
    return name


def is_cancelled(status: Any) -> bool:
    return str(status or "").strip().lower() in {"cancelled", "canceled", "cancelado"}


def actor_name(user: dict) -> str:
    return str(user.get("name") or user.get("email") or user.get("sub") or "Usuário")


def _same(field: str, before: Any, after: Any) -> bool:
    if field in NUMERIC_FIELDS:
        return abs(float(before or 0) - float(after or 0)) < 1e-9
    return (before or None) == (after or None)


def _display(conn: sqlite3.Connection, owner: str, field: str, value: Any) -> str | None:
    """Texto legível guardado no histórico (nome do produto, rótulo do filamento)."""
    if value is None or value == "":
        return None
    if field == "product_id":
        row = conn.execute(
            "SELECT name FROM products WHERE id = ? AND owner_sub = ?", (value, owner)
        ).fetchone()
        return row["name"] if row is not None else "Produto removido"
    if field == "material_id":
        from .filament_usage import material_label

        return material_label(conn, owner, value) or "Material removido"
    if field in {"cost_price", "sell_price"}:
        return f"R$ {float(value):.2f}".replace(".", ",")
    if field in NUMERIC_FIELDS:
        return f"{float(value):g}"
    if field == "due_at":
        return day_label(value)
    if field == "priority":
        return PRIORITY_LABELS.get(str(value), str(value))
    return str(value)


def diff_job(
    conn: sqlite3.Connection, owner: str, before: dict, after: dict
) -> list[dict]:
    changes: list[dict] = []
    for field, label in TRACKED_FIELDS:
        if field not in after:
            continue
        if _same(field, before.get(field), after.get(field)):
            continue
        changes.append(
            {
                "field": field,
                "label": label,
                "before": _display(conn, owner, field, before.get(field)),
                "after": _display(conn, owner, field, after.get(field)),
            }
        )
    return changes


def record_change(
    conn: sqlite3.Connection,
    owner: str,
    job_id: str,
    job_name: str | None,
    action: str,
    actor: str,
    reason: str | None,
    changes: list[dict],
    now: int,
) -> str:
    change_id = new_id()
    conn.execute(
        "INSERT INTO job_changes (id, owner_sub, print_job_id, job_name, action, actor, reason, "
        "changes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            change_id,
            owner,
            job_id,
            job_name,
            action,
            actor,
            reason,
            json.dumps(changes, ensure_ascii=False),
            now,
        ),
    )
    return change_id


def map_change(row: sqlite3.Row) -> dict:
    try:
        changes = json.loads(row["changes"] or "[]")
    except (TypeError, ValueError):
        changes = []
    return {
        "id": row["id"],
        "printJobId": row["print_job_id"],
        "jobName": row["job_name"],
        "action": row["action"],
        "actor": row["actor"],
        "reason": row["reason"],
        "changes": changes if isinstance(changes, list) else [],
        "createdAt": row["created_at"],
    }


def job_impact(conn: sqlite3.Connection, owner: str, job: sqlite3.Row) -> dict:
    """O que a edição/cancelamento mexe: baixa de estoque, falhas, orçamento."""
    job_id = job["id"]
    grams = conn.execute(
        "SELECT COALESCE(SUM(weight_used), 0) FROM production_logs "
        "WHERE owner_sub = ? AND print_job_id = ? AND COALESCE(source, 'lot') != 'shortfall'",
        (owner, job_id),
    ).fetchone()[0]
    components = conn.execute(
        "SELECT COUNT(*) FROM job_component_consumptions "
        "WHERE owner_sub = ? AND print_job_id = ? AND source != 'shortfall'",
        (owner, job_id),
    ).fetchone()[0]
    failures = conn.execute(
        "SELECT COUNT(*) FROM nonconformances WHERE owner_sub = ? AND print_job_id = ?",
        (owner, job_id),
    ).fetchone()[0]
    quote_number = None
    if job["quote_id"]:
        quote = conn.execute(
            "SELECT number FROM quotes WHERE id = ? AND owner_sub = ?", (job["quote_id"], owner)
        ).fetchone()
        quote_number = quote["number"] if quote is not None else None
    stage = job["stage"] or "pending"
    done = stage == "done"
    edit_warnings: list[str] = []
    cancel_warnings: list[str] = []
    if done:
        edit_warnings.append(
            "Este job já está em Finalizados e deu baixa no estoque"
            + (f" ({float(grams):g} g de filamento" if grams else " (")
            + (f", {components} item(ns) agregado(s))." if components else ").")
            + " Ao salvar, a baixa é desfeita e refeita com os novos valores."
        )
    else:
        edit_warnings.append(
            "Este job ainda não deu baixa no estoque: a baixa acontece ao chegar em Finalizados."
        )
    if quote_number:
        edit_warnings.append(
            f"O job veio do orçamento {quote_number}. O orçamento e a fatura não mudam: "
            "ajuste-os à parte se o cliente também mudou o pedido."
        )
    if failures:
        cancel_warnings.append(
            f"{failures} falha(s) registrada(s) continuam na Qualidade, com o refugo já lançado."
        )
    if quote_number:
        cancel_warnings.append(
            f"O orçamento {quote_number} continua em Produzindo: mova-o no CRM se o pedido caiu."
        )
    cancel_warnings.append(
        "Nada é apagado: o job sai do kanban, fica como Cancelado na lista e pode ser reativado."
    )
    return {
        "stage": stage,
        "done": done,
        "cancelled": is_cancelled(job["status"]),
        "canCancel": not done and not is_cancelled(job["status"]),
        "consumedGrams": float(grams or 0),
        "consumedComponents": int(components or 0),
        "failures": int(failures or 0),
        "quoteNumber": quote_number,
        "editWarnings": edit_warnings,
        "cancelWarnings": cancel_warnings,
    }
