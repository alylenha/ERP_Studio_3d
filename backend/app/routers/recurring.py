"""Faturas recorrentes (modelos mensais) e geração por competência."""

from __future__ import annotations

import calendar
import re
import sqlite3
from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse

from ..auth import current_user
from ..db import db_dep
from ._common import company_ref, confirmed, error, json_body, new_id, now_ms, num

router = APIRouter()

MODEL_COLUMNS = (
    "id, company_id, name, code, amount, due_day, start_month, active, created_at, updated_at"
)

MONTH_PATTERN = re.compile(r"^\d{4}-(0[1-9]|1[0-2])$")


def map_model(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "companyId": row["company_id"],
        "partnerId": row["company_id"],
        "name": row["name"],
        "code": row["code"],
        "amount": row["amount"],
        "dueDay": row["due_day"],
        "startMonth": row["start_month"],
        "active": bool(row["active"]),
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


def map_occurrence(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "recurringInvoiceId": row["recurring_invoice_id"],
        "month": row["month"],
        "invoiceId": row["invoice_id"],
        "createdAt": row["created_at"],
    }


def month_start_ms(year: int, month: int) -> int:
    return int(datetime(year, month, 1, 12, tzinfo=timezone.utc).timestamp() * 1000)


def day_ms(year: int, month: int, day: int) -> int:
    return int(datetime(year, month, day, 12, tzinfo=timezone.utc).timestamp() * 1000)


@router.get("/api/recurring-invoices")
def list_models(conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)):
    rows = conn.execute(
        f"SELECT {MODEL_COLUMNS} FROM recurring_invoices WHERE owner_sub = ? "
        "ORDER BY active DESC, name COLLATE NOCASE",
        (user["sub"],),
    ).fetchall()
    return {"recurring_invoices": [map_model(row) for row in rows]}


@router.get("/api/recurring-invoices/occurrences")
def list_occurrences(
    month: str | None = None,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    owner = user["sub"]
    columns = "id, recurring_invoice_id, month, invoice_id, created_at"
    if month:
        rows = conn.execute(
            f"SELECT {columns} FROM recurring_invoice_occurrences "
            "WHERE owner_sub = ? AND month = ? ORDER BY created_at DESC",
            (owner, month),
        ).fetchall()
    else:
        rows = conn.execute(
            f"SELECT {columns} FROM recurring_invoice_occurrences WHERE owner_sub = ? "
            "ORDER BY month DESC, created_at DESC",
            (owner,),
        ).fetchall()
    return {"recurring_invoice_occurrences": [map_occurrence(row) for row in rows]}


@router.post("/api/recurring-invoices")
async def create_model(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    owner = user["sub"]
    name = str(body.get("name") or "").strip()
    company_id = company_ref(body)[1] or ""
    amount = num(body.get("amount"))
    due_day = num(body.get("due_day", 10))
    start_month = str(body.get("start_month") or "").strip()
    code_raw = str(body.get("code") or "").strip().upper()
    code = (code_raw or "REC")[:12]
    if not name:
        return error("Informe a identificação da recorrência.")
    if amount is None or amount <= 0:
        return error("O valor mensal deve ser maior que zero.")
    if due_day is None or due_day != int(due_day) or due_day < 1 or due_day > 28:
        return error("O dia de vencimento deve ficar entre 1 e 28.")
    if not MONTH_PATTERN.match(start_month):
        return error("Informe o mês inicial no formato AAAA-MM.")
    company = conn.execute(
        "SELECT id FROM companies WHERE id = ? AND owner_sub = ?", (company_id, owner)
    ).fetchone()
    if company is None:
        return error("Selecione um cliente cadastrado.")
    now = now_ms()
    model_id = new_id()
    due_day = int(due_day)
    conn.execute(
        "INSERT INTO recurring_invoices (id, owner_sub, company_id, name, code, amount, due_day, "
        "start_month, active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)",
        (model_id, owner, company_id, name, code, amount, due_day, start_month, now, now),
    )
    return JSONResponse(
        {
            "recurring_invoice": {
                "id": model_id,
                "companyId": company_id,
                "partnerId": company_id,
                "name": name,
                "code": code,
                "amount": amount,
                "dueDay": due_day,
                "startMonth": start_month,
                "active": True,
                "createdAt": now,
                "updatedAt": now,
            }
        },
        status_code=201,
    )


@router.post("/api/recurring-invoices/generate")
async def generate_month(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    month = body.get("month") if isinstance(body, dict) else None
    if not isinstance(month, str) or not MONTH_PATTERN.match(month):
        return error("Informe o mês no formato AAAA-MM.")
    owner = user["sub"]
    year, month_number = (int(part) for part in month.split("-"))
    last_day = calendar.monthrange(year, month_number)[1]
    models = conn.execute(
        f"SELECT {MODEL_COLUMNS} FROM recurring_invoices WHERE owner_sub = ? AND active = 1 "
        "ORDER BY name COLLATE NOCASE",
        (owner,),
    ).fetchall()
    existing = conn.execute(
        "SELECT recurring_invoice_id FROM recurring_invoice_occurrences "
        "WHERE owner_sub = ? AND month = ?",
        (owner, month),
    ).fetchall()
    already_generated = {row["recurring_invoice_id"] for row in existing}
    now = now_ms()
    issue_date = month_start_ms(year, month_number)
    created_ids: list[str] = []
    skipped = 0
    for model in models:
        if model["start_month"] > month or model["id"] in already_generated:
            skipped += 1
            continue
        due_day = min(max(model["due_day"] or 1, 1), last_day)
        base_number = f"{model['code']}-{month.replace('-', '')}"
        number = base_number
        suffix = 2
        while conn.execute(
            "SELECT id FROM invoices WHERE owner_sub = ? AND number = ? LIMIT 1", (owner, number)
        ).fetchone():
            number = f"{base_number}-{suffix}"
            suffix += 1
            if suffix > 99:
                break
        invoice_id = new_id()
        occurrence_id = new_id()
        due_date = day_ms(year, month_number, due_day)
        conn.execute(
            "INSERT INTO invoices (id, number, company_id, subtotal, tax_rate, total, status, "
            "issue_date, due_date, paid_date, owner_sub, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, 0, ?, 'unpaid', ?, ?, NULL, ?, ?, ?)",
            (
                invoice_id,
                number,
                model["company_id"],
                model["amount"],
                model["amount"],
                issue_date,
                due_date,
                owner,
                now,
                now,
            ),
        )
        conn.execute(
            "INSERT INTO recurring_invoice_occurrences (id, owner_sub, recurring_invoice_id, "
            "month, invoice_id, created_at) VALUES (?, ?, ?, ?, ?, ?)",
            (occurrence_id, owner, model["id"], month, invoice_id, now),
        )
        created_ids.append(invoice_id)
    return {
        "ok": True,
        "month": month,
        "created": len(created_ids),
        "skipped": skipped,
        "invoice_ids": created_ids,
    }


@router.patch("/api/recurring-invoices/{model_id}")
async def update_model(
    model_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    owner = user["sub"]
    existing = conn.execute(
        "SELECT id FROM recurring_invoices WHERE id = ? AND owner_sub = ?", (model_id, owner)
    ).fetchone()
    if existing is None:
        return error("Recorrência não encontrada.", 404)
    updates: list[str] = []
    values: list[Any] = []
    if "name" in body:
        name = str(body.get("name") or "").strip()
        if not name:
            return error("Informe a identificação da recorrência.")
        updates.append("name = ?")
        values.append(name)
    has_company, company_ref_id = company_ref(body)
    if has_company:
        company_id = company_ref_id or ""
        company = conn.execute(
            "SELECT id FROM companies WHERE id = ? AND owner_sub = ?", (company_id, owner)
        ).fetchone()
        if company is None:
            return error("Selecione um cliente cadastrado.")
        updates.append("company_id = ?")
        values.append(company_id)
    if "amount" in body:
        amount = num(body.get("amount"))
        if amount is None or amount <= 0:
            return error("O valor mensal deve ser maior que zero.")
        updates.append("amount = ?")
        values.append(amount)
    if "due_day" in body:
        due_day = num(body.get("due_day"))
        if due_day is None or due_day != int(due_day) or due_day < 1 or due_day > 28:
            return error("O dia de vencimento deve ficar entre 1 e 28.")
        updates.append("due_day = ?")
        values.append(int(due_day))
    if "start_month" in body:
        start_month = str(body.get("start_month"))
        if not MONTH_PATTERN.match(start_month):
            return error("Informe o mês inicial no formato AAAA-MM.")
        updates.append("start_month = ?")
        values.append(start_month)
    if "code" in body:
        raw = str(body.get("code") or "").strip().upper()
        updates.append("code = ?")
        values.append((raw or "REC")[:12])
    if "active" in body:
        updates.append("active = ?")
        values.append(1 if body.get("active") else 0)
    if not updates:
        return error("Nenhuma alteração informada.")
    updates.append("updated_at = ?")
    values.extend([now_ms(), model_id, owner])
    conn.execute(
        f"UPDATE recurring_invoices SET {', '.join(updates)} WHERE id = ? AND owner_sub = ?",
        tuple(values),
    )
    row = conn.execute(
        f"SELECT {MODEL_COLUMNS} FROM recurring_invoices WHERE id = ? AND owner_sub = ?",
        (model_id, owner),
    ).fetchone()
    return {"recurring_invoice": map_model(row)}


@router.delete("/api/recurring-invoices/{model_id}")
async def delete_model(
    model_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not confirmed(body):
        return error('Digite "apagar" para confirmar a exclusão.')
    owner = user["sub"]
    existing = conn.execute(
        "SELECT id FROM recurring_invoices WHERE id = ? AND owner_sub = ?", (model_id, owner)
    ).fetchone()
    if existing is None:
        return error("Recorrência não encontrada.", 404)
    # O modelo e os vínculos de mês somem; faturas já geradas continuam em Faturas.
    conn.execute(
        "DELETE FROM recurring_invoice_occurrences WHERE recurring_invoice_id = ? "
        "AND owner_sub = ?",
        (model_id, owner),
    )
    conn.execute(
        "DELETE FROM recurring_invoices WHERE id = ? AND owner_sub = ?", (model_id, owner)
    )
    return {"ok": True}
