"""Orçamentos (documento próprio, separado das faturas)."""

from __future__ import annotations

import sqlite3
from typing import Any

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse

from ..auth import current_user
from ..db import db_dep
from ..stages import CRM_STAGE_KEYS, stage_label
from ._common import confirmed, error, json_body, new_id, now_ms, num, text
from ..component_usage import copy_product_components
from ..filament_usage import material_label
from .jobs import copy_product_checklist, remove_job

router = APIRouter()

QUOTE_COLUMNS = (
    "id, number, company_id, contact_id, status, crm_stage, issue_date, valid_until, "
    "notes, subtotal, total, converted_invoice_id, created_at, updated_at"
)

QUOTE_ITEM_COLUMNS = (
    "id, quote_id, product_id, description, quantity, unit_price, total, created_at, updated_at"
)

QUOTE_STATUSES = ["draft", "sent", "rejected", "expired", "cancelled"]

# Fases do CRM em que o orçamento tem (ou já teve) job na produção.
PRODUCTION_CRM_STAGES = ("producing", "billed")
# Voltar para uma destas fases (ou perder o negócio) tira o job da produção.
PRE_PRODUCTION_CRM_STAGES = ("contact", "budget", "negotiation", "closed", "lost")
# Código do 409 que pede confirmação para tirar um job já iniciado.
JOB_REMOVAL_CODE = "production_job_started"


def map_quote(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "number": row["number"],
        # partnerId é o nome que o frontend usa (igual ao Worker); companyId
        # fica como alias do nome da coluna no SQLite.
        "partnerId": row["company_id"],
        "companyId": row["company_id"],
        "contactId": row["contact_id"],
        "status": row["status"],
        "crmStage": row["crm_stage"],
        "issueDate": row["issue_date"],
        "validUntil": row["valid_until"],
        "notes": row["notes"],
        "subtotal": row["subtotal"],
        "total": row["total"],
        "convertedInvoiceId": row["converted_invoice_id"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


def map_quote_item(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "quoteId": row["quote_id"],
        "productId": row["product_id"],
        "description": row["description"],
        "quantity": row["quantity"],
        "unitPrice": row["unit_price"],
        "total": row["total"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


def map_quote_note(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "quoteId": row["quote_id"],
        "kind": row["kind"],
        "content": row["content"],
        "createdAt": row["created_at"],
    }


def normalize_items(raw: Any) -> list[dict]:
    """Descarta linhas sem descrição; quantidade/custo inválidos caem no padrão."""
    items: list[dict] = []
    for item in raw if isinstance(raw, list) else []:
        if not isinstance(item, dict):
            continue
        description = str(item.get("description") or "").strip()
        if not description:
            continue
        quantity = num(item.get("quantity", 1), 1.0)
        unit_price = num(item.get("unit_price", 0), 0.0)
        product_id = item.get("product_id") if isinstance(item.get("product_id"), str) else None
        items.append(
            {
                "product_id": product_id or None,
                "description": description,
                "quantity": quantity if quantity and quantity > 0 else 1.0,
                "unit_price": unit_price if unit_price is not None else 0.0,
            }
        )
    return items


def insert_items(conn: sqlite3.Connection, owner: str, quote_id: str, items: list[dict], now: int):
    for item in items:
        conn.execute(
            "INSERT INTO quote_items (id, owner_sub, quote_id, product_id, description, quantity, "
            "unit_price, total, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                new_id(),
                owner,
                quote_id,
                item["product_id"],
                item["description"],
                item["quantity"],
                item["unit_price"],
                item["quantity"] * item["unit_price"],
                now,
                now,
            ),
        )


def open_production_card(
    conn: sqlite3.Connection, owner: str, quote: sqlite3.Row, now: int
) -> None:
    """Orçamento que entra em produção abre um job por item na primeira fase.

    Cada item vira um card em "Pendentes" com o próprio produto, filamento,
    gramas (peso × peças), tempo (horas × peças, em minutos), ficha de
    agregados (× peças) e checklist. Assim cada peça tem máquina, tempo e falha
    próprios e concluir baixa exatamente o que foi vendido. Se o negócio voltar
    para uma fase anterior, os cards saem da produção (veja
    `production_jobs_to_remove`); ao voltar para "Produzindo", nascem de novo.
    """
    existing = conn.execute(
        "SELECT id FROM print_jobs WHERE owner_sub = ? AND quote_id = ? LIMIT 1",
        (owner, quote["id"]),
    ).fetchone()
    if existing is not None:
        return
    items = conn.execute(
        "SELECT description, quantity, unit_price, total, product_id FROM quote_items "
        "WHERE owner_sub = ? AND quote_id = ? ORDER BY created_at ASC",
        (owner, quote["id"]),
    ).fetchall()
    company = None
    if quote["company_id"]:
        company = conn.execute(
            "SELECT name FROM companies WHERE id = ? AND owner_sub = ?",
            (quote["company_id"], owner),
        ).fetchone()
    customer_name = company["name"] if company is not None else None
    base_name = f"{quote['number']} · {customer_name}" if customer_name else quote["number"]
    if not items:
        # Orçamento sem itens (rascunho): um card vazio, como antes.
        items = [None]
    for item in items:
        pieces = float(item["quantity"] or 0) if item is not None else 0.0
        pieces = pieces if pieces > 0 else 1.0
        description = (
            f"{item['description']} ×{pieces:g}"[:400] if item is not None else None
        )
        name = base_name if len(items) == 1 or item is None else f"{base_name} · {item['description']}"
        sell_price = (
            float(item["total"] or 0) if item is not None else float(quote["total"] or 0)
        )
        product_id = item["product_id"] if item is not None else None
        product = None
        if product_id:
            product = conn.execute(
                "SELECT id, material_id, weight_g, print_hours, cost_price FROM products "
                "WHERE id = ? AND owner_sub = ?",
                (product_id, owner),
            ).fetchone()
            if product is None:
                product_id = None
        material_id = product["material_id"] if product is not None else None
        material = material_label(conn, owner, material_id) if material_id else None
        grams = float(product["weight_g"] or 0) * pieces if product is not None else 0.0
        minutes = float(product["print_hours"] or 0) * 60 * pieces if product is not None else 0.0
        cost_price = float(product["cost_price"] or 0) * pieces if product is not None else 0.0
        job_id = new_id()
        conn.execute(
            "INSERT INTO print_jobs (id, owner_sub, name, description, status, stage, priority, "
            "material, material_id, filament_used, print_time, volume_used, final_weight, "
            "sell_price, cost_price, customer_name, company_id, product_id, quote_id, "
            "started_at, completed_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', "
            "'pending', 'normal', ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)",
            (
                job_id,
                owner,
                name[:200],
                description,
                material,
                material_id,
                grams,
                minutes,
                sell_price,
                cost_price,
                customer_name,
                quote["company_id"],
                product_id,
                quote["id"],
                now,
                now,
            ),
        )
        if product_id:
            copy_product_checklist(conn, owner, product_id, job_id, now)
            copy_product_components(conn, owner, product_id, job_id, now, pieces)
        conn.execute(
            "INSERT INTO job_stage_events (id, owner_sub, print_job_id, from_stage, to_stage, "
            "entered_at, created_at) VALUES (?, ?, ?, NULL, 'pending', ?, ?)",
            (new_id(), owner, job_id, now, now),
        )


def production_jobs_to_remove(
    conn: sqlite3.Connection, owner: str, quote_id: str
) -> list[sqlite3.Row]:
    return conn.execute(
        "SELECT id, name, stage, status FROM print_jobs WHERE owner_sub = ? AND quote_id = ? "
        "ORDER BY created_at ASC",
        (owner, quote_id),
    ).fetchall()


def job_removal_warning(
    conn: sqlite3.Connection, owner: str, quote: sqlite3.Row, jobs: list[sqlite3.Row]
) -> str:
    """Texto da confirmação: o que se perde ao tirar jobs já iniciados."""
    lines: list[str] = []
    for job in jobs:
        stage = job["stage"] or "pending"
        lines.append(f'O job "{job["name"]}" já está em {stage_label(stage)}.')
    ids = [job["id"] for job in jobs]
    marks = ", ".join("?" for _ in ids)
    grams = conn.execute(
        f"SELECT COALESCE(SUM(weight_used), 0) FROM production_logs "
        f"WHERE owner_sub = ? AND material_lot_id IS NOT NULL AND print_job_id IN ({marks})",
        (owner, *ids),
    ).fetchone()[0]
    components = conn.execute(
        f"SELECT COUNT(*) FROM job_component_consumptions "
        f"WHERE owner_sub = ? AND material_lot_id IS NOT NULL AND print_job_id IN ({marks})",
        (owner, *ids),
    ).fetchone()[0]
    failures = conn.execute(
        f"SELECT COUNT(*) FROM nonconformances WHERE owner_sub = ? AND print_job_id IN ({marks})",
        (owner, *ids),
    ).fetchone()[0]
    lines.append("")
    lines.append(
        f"Voltar o orçamento {quote['number']} tira o job da produção e apaga o checklist "
        "e o histórico de fases dele."
    )
    if grams > 0 or components > 0:
        returned = []
        if grams > 0:
            returned.append(f"{float(grams):g} g de filamento")
        if components > 0:
            returned.append("os agregados baixados")
        lines.append(
            f"A baixa de estoque é desfeita: {' e '.join(returned)} voltam ao estoque. "
            "Se o material foi mesmo gasto, registre uma falha na Qualidade."
        )
    if failures:
        lines.append(
            f"{failures} registro(s) de falha continuam na Qualidade, sem o vínculo com o job."
        )
    lines.append("")
    lines.append("Deseja continuar?")
    return "\n".join(lines)


@router.get("/api/quotes")
def list_quotes(conn: sqlite3.Connection = Depends(db_dep), user: dict = Depends(current_user)):
    rows = conn.execute(
        f"SELECT {QUOTE_COLUMNS} FROM quotes WHERE owner_sub = ? "
        "ORDER BY created_at DESC, id DESC",
        (user["sub"],),
    ).fetchall()
    return {"quotes": [map_quote(row) for row in rows]}


@router.get("/api/quote-items")
def list_quote_items(
    quote_id: str | None = None,
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    owner = user["sub"]
    if quote_id:
        rows = conn.execute(
            f"SELECT {QUOTE_ITEM_COLUMNS} FROM quote_items "
            "WHERE owner_sub = ? AND quote_id = ? ORDER BY created_at ASC",
            (owner, quote_id),
        ).fetchall()
    else:
        rows = conn.execute(
            f"SELECT {QUOTE_ITEM_COLUMNS} FROM quote_items WHERE owner_sub = ? "
            "ORDER BY created_at ASC",
            (owner,),
        ).fetchall()
    return {"quote_items": [map_quote_item(row) for row in rows]}


@router.post("/api/quotes")
async def create_quote(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    owner = user["sub"]
    company_id = body.get("partner_id") if isinstance(body.get("partner_id"), str) else None
    if not company_id and isinstance(body.get("company_id"), str):
        company_id = body.get("company_id")
    company_id = company_id or None
    if company_id:
        company = conn.execute(
            "SELECT id FROM companies WHERE id = ? AND owner_sub = ?", (company_id, owner)
        ).fetchone()
        if company is None:
            return error("Cliente não encontrado.")
    items = normalize_items(body.get("items"))
    status = body.get("status") if body.get("status") in QUOTE_STATUSES else "draft"
    # Rascunho pode nascer vazio: a proposta começa na prospecção e os itens
    # entram depois. Qualquer outro status exige pelo menos um item.
    if not items and status != "draft":
        return error("Adicione pelo menos um item ao orçamento.")
    subtotal = sum(item["quantity"] * item["unit_price"] for item in items)
    now = now_ms()
    number = str(body.get("number") or "").strip().upper()[:40]
    if not number:
        count_row = conn.execute(
            "SELECT COUNT(*) AS total FROM quotes WHERE owner_sub = ?", (owner,)
        ).fetchone()
        seed = (count_row["total"] or 0) + 1
        number = f"ORC-{seed:04d}"
        while conn.execute(
            "SELECT id FROM quotes WHERE owner_sub = ? AND number = ? LIMIT 1", (owner, number)
        ).fetchone():
            seed += 1
            number = f"ORC-{seed:04d}"
    valid_until = num(body.get("valid_until"))
    # Orçamento novo nasce na primeira coluna do pipeline ("Orçamentos").
    crm_stage = body.get("crm_stage") if body.get("crm_stage") in CRM_STAGE_KEYS else "contact"
    contact_id = body.get("contact_id") if isinstance(body.get("contact_id"), str) else None
    contact_id = contact_id or None
    notes = text(body.get("notes"))
    quote_id = new_id()
    conn.execute(
        "INSERT INTO quotes (id, owner_sub, number, company_id, contact_id, status, "
        "crm_stage, issue_date, valid_until, notes, subtotal, total, converted_invoice_id, "
        "created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)",
        (
            quote_id,
            owner,
            number,
            company_id,
            contact_id,
            status,
            crm_stage,
            now,
            int(valid_until) if valid_until is not None else None,
            notes,
            subtotal,
            subtotal,
            now,
            now,
        ),
    )
    insert_items(conn, owner, quote_id, items, now)
    return JSONResponse(
        {
            "quote": {
                "id": quote_id,
                "number": number,
                "partnerId": company_id,
                "companyId": company_id,
                "contactId": contact_id,
                "status": status,
                "crmStage": crm_stage,
                "issueDate": now,
                "validUntil": int(valid_until) if valid_until is not None else None,
                "notes": notes,
                "subtotal": subtotal,
                "total": subtotal,
                "convertedInvoiceId": None,
                "createdAt": now,
                "updatedAt": now,
            }
        },
        status_code=201,
    )


@router.patch("/api/quotes/{quote_id}")
async def update_quote(
    quote_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    owner = user["sub"]
    quote = conn.execute(
        "SELECT id, number, status, crm_stage, company_id FROM quotes WHERE id = ? AND owner_sub = ?",
        (quote_id, owner),
    ).fetchone()
    if quote is None:
        return error("Orçamento não encontrado.", 404)
    now = now_ms()
    updates: list[str] = []
    values: list[Any] = []
    if "status" in body:
        if body.get("status") not in QUOTE_STATUSES:
            return error("Status inválido.")
        updates.append("status = ?")
        values.append(body.get("status"))
    if "crm_stage" in body:
        # Movimentação livre entre colunas: sem confirmação e sem restrições.
        if body.get("crm_stage") not in CRM_STAGE_KEYS:
            return error("Fase do CRM inválida.")
        updates.append("crm_stage = ?")
        values.append(body.get("crm_stage"))
    elif body.get("status") == "sent" and quote["crm_stage"] not in PRODUCTION_CRM_STAGES:
        # Enviar a proposta coloca o negocio na fase de orcamento (reenviar a
        # proposta de um orçamento em produção não tira o job da fila).
        updates.append("crm_stage = ?")
        values.append("budget")
    elif body.get("status") in ("rejected", "expired", "cancelled"):
        # Recusar/cancelar manda o negócio para "Perdido".
        updates.append("crm_stage = ?")
        values.append("lost")
    if "partner_id" in body or "company_id" in body:
        raw_company = body.get("partner_id") or body.get("company_id")
        company_id = str(raw_company) if raw_company else None
        if company_id:
            company = conn.execute(
                "SELECT id FROM companies WHERE id = ? AND owner_sub = ?", (company_id, owner)
            ).fetchone()
            if company is None:
                return error("Cliente não encontrado.")
        updates.append("company_id = ?")
        values.append(company_id)
    if "contact_id" in body:
        contact_id = str(body["contact_id"]) if body.get("contact_id") else None
        if contact_id:
            contact = conn.execute(
                "SELECT id FROM contacts WHERE id = ? AND owner_sub = ?", (contact_id, owner)
            ).fetchone()
            if contact is None:
                return error("Contato não encontrado.")
        updates.append("contact_id = ?")
        values.append(contact_id)
    if "number" in body:
        number = str(body.get("number") or "").strip().upper()[:40]
        if not number:
            return error("Informe o número do orçamento.")
        updates.append("number = ?")
        values.append(number)
    if "valid_until" in body:
        valid_until = num(body.get("valid_until"))
        updates.append("valid_until = ?")
        values.append(int(valid_until) if valid_until is not None else None)
    if "notes" in body:
        updates.append("notes = ?")
        values.append(str(body["notes"]).strip() if body.get("notes") else None)
    if isinstance(body.get("items"), list):
        items = normalize_items(body.get("items"))
        next_status = body.get("status") or quote["status"]
        if not items and next_status != "draft":
            return error("Adicione pelo menos um item ao orçamento.")
        subtotal = sum(item["quantity"] * item["unit_price"] for item in items)
        conn.execute("DELETE FROM quote_items WHERE quote_id = ? AND owner_sub = ?", (quote_id, owner))
        insert_items(conn, owner, quote_id, items, now)
        updates.extend(["subtotal = ?", "total = ?"])
        values.extend([subtotal, subtotal])
    if not updates:
        return error("Nenhuma alteração informada.")
    # Orçamento que volta de "Produzindo"/"Finalizado" para uma fase anterior
    # (ou é perdido) tira o job da produção. Job ainda em "Pendentes" sai sem
    # perguntar; job já iniciado exige confirmação explícita do usuário.
    next_stage = values[updates.index("crm_stage = ?")] if "crm_stage = ?" in updates else None
    jobs_to_remove: list[sqlite3.Row] = []
    if (
        next_stage in PRE_PRODUCTION_CRM_STAGES
        and quote["crm_stage"] in PRODUCTION_CRM_STAGES
    ):
        jobs_to_remove = production_jobs_to_remove(conn, owner, quote_id)
        started = [job for job in jobs_to_remove if (job["stage"] or "pending") != "pending"]
        if started and body.get("remove_production_job") is not True:
            warning = job_removal_warning(conn, owner, quote, started)
            # Nada é gravado sem a confirmação (nem os itens editados acima).
            conn.rollback()
            return JSONResponse(
                {
                    "error": "O job deste orçamento já começou a produção. "
                    "Confirme para tirá-lo da fila.",
                    "code": JOB_REMOVAL_CODE,
                    "confirm": warning,
                },
                status_code=409,
            )
    updates.append("updated_at = ?")
    values.extend([now, quote_id, owner])
    conn.execute(
        f"UPDATE quotes SET {', '.join(updates)} WHERE id = ? AND owner_sub = ?", tuple(values)
    )
    row = conn.execute(
        f"SELECT {QUOTE_COLUMNS} FROM quotes WHERE id = ? AND owner_sub = ?", (quote_id, owner)
    ).fetchone()
    # Entrar em produção coloca o trabalho na primeira coluna da linha de produção.
    if row["crm_stage"] == "producing" and quote["crm_stage"] != "producing":
        open_production_card(conn, owner, row, now)
    for job in jobs_to_remove:
        remove_job(conn, owner, job["id"], now)
    return {"quote": map_quote(row), "removedJobs": [job["id"] for job in jobs_to_remove]}


# ------------------------------------------------------ anotações de contato


@router.get("/api/quote-notes")
def list_quote_notes(
    quote_id: str | None = None,
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    owner = user["sub"]
    columns = "id, quote_id, kind, content, created_at"
    if quote_id:
        rows = conn.execute(
            f"SELECT {columns} FROM quote_notes "
            "WHERE owner_sub = ? AND quote_id = ? ORDER BY created_at DESC",
            (owner, quote_id),
        ).fetchall()
    else:
        rows = conn.execute(
            f"SELECT {columns} FROM quote_notes WHERE owner_sub = ? ORDER BY created_at DESC",
            (owner,),
        ).fetchall()
    return {"quote_notes": [map_quote_note(row) for row in rows]}


@router.post("/api/quote-notes")
async def create_quote_note(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    owner = user["sub"]
    quote_id = body.get("quote_id") if isinstance(body.get("quote_id"), str) else ""
    content = text(body.get("content"))
    if not content:
        return error("Escreva a anotação.")
    quote = conn.execute(
        "SELECT id FROM quotes WHERE id = ? AND owner_sub = ?",
        (quote_id, owner),
    ).fetchone()
    if quote is None:
        return error("Orçamento não encontrado.", 404)
    now = now_ms()
    note_id = new_id()
    # Anotação livre: registra o texto sem mexer na coluna do card.
    conn.execute(
        "INSERT INTO quote_notes (id, owner_sub, quote_id, kind, content, created_at) "
        "VALUES (?, ?, ?, ?, ?, ?)",
        (note_id, owner, quote_id, "note", content, now),
    )
    return JSONResponse(
        {
            "quote_note": {
                "id": note_id,
                "quoteId": quote_id,
                "kind": "note",
                "content": content,
                "createdAt": now,
            },
        },
        status_code=201,
    )


@router.delete("/api/quotes/{quote_id}")
async def delete_quote(
    quote_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not confirmed(body):
        return error('Digite "apagar" para confirmar a exclusão.')
    owner = user["sub"]
    existing = conn.execute(
        "SELECT id FROM quotes WHERE id = ? AND owner_sub = ?", (quote_id, owner)
    ).fetchone()
    if existing is None:
        return error("Orçamento não encontrado.", 404)
    conn.execute("DELETE FROM quote_items WHERE quote_id = ? AND owner_sub = ?", (quote_id, owner))
    conn.execute("DELETE FROM quotes WHERE id = ? AND owner_sub = ?", (quote_id, owner))
    return {"ok": True}


@router.post("/api/quotes/{quote_id}/convert")
def convert_quote(
    quote_id: str,
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    owner = user["sub"]
    quote = conn.execute(
        "SELECT id, number, company_id, status, subtotal, total, converted_invoice_id "
        "FROM quotes WHERE id = ? AND owner_sub = ?",
        (quote_id, owner),
    ).fetchone()
    if quote is None:
        return error("Orçamento não encontrado.", 404)
    if quote["converted_invoice_id"]:
        return error("Este orçamento já gerou uma fatura.", 409)
    if not quote["company_id"]:
        return error(
            "Vincule o orçamento a um cliente cadastrado antes de gerar a fatura."
        )
    items = conn.execute(
        f"SELECT {QUOTE_ITEM_COLUMNS} FROM quote_items WHERE quote_id = ? AND owner_sub = ? "
        "ORDER BY created_at ASC",
        (quote_id, owner),
    ).fetchall()
    if not items:
        return error("O orçamento não tem itens para faturar.")
    now = now_ms()
    number = f"FAT-{quote['number']}"
    suffix = 2
    while conn.execute(
        "SELECT id FROM invoices WHERE owner_sub = ? AND number = ? LIMIT 1", (owner, number)
    ).fetchone():
        number = f"FAT-{quote['number']}-{suffix}"
        suffix += 1
        if suffix > 99:
            break
    invoice_id = new_id()
    subtotal = sum(float(item["total"] or 0) for item in items)
    conn.execute(
        "INSERT INTO invoices (id, number, company_id, subtotal, tax_rate, total, status, "
        "issue_date, due_date, paid_date, owner_sub, created_at, updated_at) "
        "VALUES (?, ?, ?, ?, 0, ?, 'draft', ?, NULL, NULL, ?, ?, ?)",
        (
            invoice_id,
            number,
            quote["company_id"],
            subtotal,
            subtotal,
            now,
            owner,
            now,
            now,
        ),
    )
    for item in items:
        conn.execute(
            "INSERT INTO invoice_items (id, invoice_id, description, quantity, unit_price, total, "
            "owner_sub, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                new_id(),
                invoice_id,
                item["description"],
                item["quantity"],
                item["unit_price"],
                item["total"],
                owner,
                now,
                now,
            ),
        )
    conn.execute(
        "UPDATE quotes SET converted_invoice_id = ?, crm_stage = 'billed', updated_at = ? "
        "WHERE id = ? AND owner_sub = ?",
        (invoice_id, now, quote_id, owner),
    )
    return JSONResponse({"ok": True, "invoice_id": invoice_id, "number": number}, status_code=201)
