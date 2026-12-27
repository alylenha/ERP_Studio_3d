"""CRM: clientes (companies), fornecedores, contatos e negócios."""

from __future__ import annotations

import sqlite3
import time
import uuid
from typing import Any

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse

from ..auth import current_user
from ..db import db_dep
from ._common import company_ref, json_body, kept_text, num, required_text

router = APIRouter()


def _now() -> int:
    return int(time.time() * 1000)


def _error(message: str, status: int = 400) -> JSONResponse:
    return JSONResponse({"error": message}, status_code=status)


def _text(value: Any) -> str | None:
    if value is None:
        return None
    text = str(value).strip()
    return text or None


def map_company(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "name": row["name"],
        "description": row["description"],
        "phone": row["phone"],
        "email": row["email"],
        "address": row["address"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


def _company_contact(body: Any) -> tuple[str | None, str | None, str | None]:
    """Telefone, e-mail e endereço do cliente (todos opcionais)."""
    return _text(body.get("phone")), _text(body.get("email")), _text(body.get("address"))


def map_supplier(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "name": row["name"],
        "contactPerson": row["contact_person"],
        "email": row["email"],
        "phone": row["phone"],
        "address": row["address"],
        "paymentTerms": row["payment_terms"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


def map_contact(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "firstName": row["first_name"],
        "lastName": row["last_name"],
        "email": row["email"],
        "phone": row["phone"],
        "role": row["role"],
        "companyId": row["company_id"],
        "partnerId": row["company_id"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


def map_deal(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "title": row["title"],
        "value": row["value"],
        "stage": row["stage"],
        "probability": row["probability"],
        "closingDate": row["closing_date"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


# --------------------------------------------------------------- clientes


@router.get("/api/companies")
def list_companies(conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)):
    rows = conn.execute(
        "SELECT id, name, description, phone, email, address, created_at, updated_at FROM companies "
        "WHERE owner_sub = ? ORDER BY created_at DESC, id DESC",
        (user["sub"],),
    ).fetchall()
    return {"companies": [map_company(row) for row in rows]}


@router.post("/api/companies")
async def create_company(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    name = body.get("name") if isinstance(body, dict) else None
    if not isinstance(name, str) or not name.strip():
        return _error("Informe o nome do cliente.")
    now = _now()
    company_id = str(uuid.uuid4())
    description = _text(body.get("description"))
    phone, email, address = _company_contact(body)
    conn.execute(
        "INSERT INTO companies (id, owner_sub, name, description, phone, email, address, "
        "created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (company_id, user["sub"], name.strip(), description, phone, email, address, now, now),
    )
    return JSONResponse(
        {
            "company": {
                "id": company_id,
                "name": name.strip(),
                "description": description,
                "phone": phone,
                "email": email,
                "address": address,
                "createdAt": now,
                "updatedAt": now,
            }
        },
        status_code=201,
    )


@router.patch("/api/companies/{company_id}")
async def update_company(
    company_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return _error("Dados inválidos.")
    owner = user["sub"]
    row = conn.execute(
        "SELECT name, description, phone, email, address FROM companies WHERE id = ? AND owner_sub = ?",
        (company_id, owner),
    ).fetchone()
    if row is None:
        return _error("Cliente não encontrado.", 404)
    name, problem = required_text(body, "name", row["name"], "Informe o nome do cliente.")
    if problem:
        return _error(problem)
    conn.execute(
        "UPDATE companies SET name = ?, description = ?, phone = ?, email = ?, address = ?, "
        "updated_at = ? WHERE id = ? AND owner_sub = ?",
        (
            name,
            *(kept_text(body, key, row[key]) for key in ("description", "phone", "email", "address")),
            _now(),
            company_id,
            owner,
        ),
    )
    return {"ok": True}


# Tabelas que guardam o cliente ou o fornecedor: apagar o cadastro com histórico
# deixava fatura, orçamento e caixa apontando para ninguém.
COMPANY_LINKS = (
    ("quotes", "company_id = ?", "orçamentos"),
    ("invoices", "company_id = ?", "faturas"),
    ("payables", "company_id = ?", "contas a pagar"),
    ("recurring_invoices", "company_id = ?", "faturas recorrentes"),
    ("print_jobs", "company_id = ?", "jobs"),
    ("cash_movements", "party_type = 'customer' AND party_id = ?", "lançamentos de caixa"),
    ("contacts", "company_id = ?", "contatos"),
)
SUPPLIER_LINKS = (
    ("material_lots", "supplier_id = ?", "compras"),
    ("payables", "supplier_id = ?", "contas a pagar"),
    ("invoices", "supplier_id = ?", "contas a receber"),
    ("cash_movements", "party_type = 'supplier' AND party_id = ?", "lançamentos de caixa"),
)


def _in_use(conn: sqlite3.Connection, owner: str, links: tuple, record_id: str) -> str:
    """Onde o cadastro é usado, em texto ("2 faturas, 1 jobs"); vazio = livre."""
    found = []
    for table, condition, label in links:
        total = conn.execute(
            f"SELECT COUNT(*) FROM {table} WHERE owner_sub = ? AND {condition}", (owner, record_id)
        ).fetchone()[0]
        if total:
            found.append(f"{label} ({total})")
    return ", ".join(found)


@router.delete("/api/companies/{company_id}")
def delete_company(
    company_id: str,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    used = _in_use(conn, user["sub"], COMPANY_LINKS, company_id)
    if used:
        return _error(f"Este cliente não pode ser excluído porque está em: {used}.", 409)
    removed = conn.execute(
        "DELETE FROM companies WHERE id = ? AND owner_sub = ?", (company_id, user["sub"])
    ).rowcount
    if not removed:
        return _error("Cliente não encontrado.", 404)
    return {"ok": True}


# ----------------------------------------------------------- fornecedores


@router.get("/api/suppliers")
def list_suppliers(conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)):
    rows = conn.execute(
        "SELECT id, name, contact_person, email, phone, address, payment_terms, "
        "created_at, updated_at FROM suppliers WHERE owner_sub = ? "
        "ORDER BY created_at DESC, id DESC",
        (user["sub"],),
    ).fetchall()
    return {"suppliers": [map_supplier(row) for row in rows]}


@router.post("/api/suppliers")
async def create_supplier(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    name = body.get("name") if isinstance(body, dict) else None
    if not isinstance(name, str) or not name.strip():
        return _error("Informe o nome do fornecedor.")
    now = _now()
    supplier = {
        "id": str(uuid.uuid4()),
        "name": name.strip(),
        "contact_person": _text(body.get("contact_person")),
        "email": _text(body.get("email")),
        "phone": _text(body.get("phone")),
        "address": _text(body.get("address")),
        "payment_terms": _text(body.get("payment_terms")),
    }
    conn.execute(
        "INSERT INTO suppliers (id, owner_sub, name, contact_person, email, phone, address, "
        "payment_terms, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            supplier["id"],
            user["sub"],
            supplier["name"],
            supplier["contact_person"],
            supplier["email"],
            supplier["phone"],
            supplier["address"],
            supplier["payment_terms"],
            now,
            now,
        ),
    )
    return JSONResponse(
        {
            "supplier": {
                "id": supplier["id"],
                "name": supplier["name"],
                "contactPerson": supplier["contact_person"],
                "email": supplier["email"],
                "phone": supplier["phone"],
                "address": supplier["address"],
                "paymentTerms": supplier["payment_terms"],
                "createdAt": now,
                "updatedAt": now,
            }
        },
        status_code=201,
    )


@router.patch("/api/suppliers/{supplier_id}")
async def update_supplier(
    supplier_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return _error("Dados inválidos.")
    owner = user["sub"]
    row = conn.execute(
        "SELECT name, contact_person, email, phone, address, payment_terms FROM suppliers "
        "WHERE id = ? AND owner_sub = ?",
        (supplier_id, owner),
    ).fetchone()
    if row is None:
        return _error("Fornecedor não encontrado.", 404)
    name, problem = required_text(body, "name", row["name"], "Informe o nome do fornecedor.")
    if problem:
        return _error(problem)
    optional = ("contact_person", "email", "phone", "address", "payment_terms")
    conn.execute(
        "UPDATE suppliers SET name = ?, contact_person = ?, email = ?, phone = ?, address = ?, "
        "payment_terms = ?, updated_at = ? WHERE id = ? AND owner_sub = ?",
        (name, *(kept_text(body, key, row[key]) for key in optional), _now(), supplier_id, owner),
    )
    return {"ok": True}


@router.delete("/api/suppliers/{supplier_id}")
def delete_supplier(
    supplier_id: str,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    used = _in_use(conn, user["sub"], SUPPLIER_LINKS, supplier_id)
    if used:
        return _error(f"Este fornecedor não pode ser excluído porque está em: {used}.", 409)
    removed = conn.execute(
        "DELETE FROM suppliers WHERE id = ? AND owner_sub = ?", (supplier_id, user["sub"])
    ).rowcount
    if not removed:
        return _error("Fornecedor não encontrado.", 404)
    return {"ok": True}


# --------------------------------------------------------------- contatos


@router.get("/api/contacts")
def list_contacts(conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)):
    rows = conn.execute(
        "SELECT id, company_id, first_name, last_name, email, phone, role, "
        "created_at, updated_at FROM contacts WHERE owner_sub = ? "
        "ORDER BY created_at DESC, id DESC",
        (user["sub"],),
    ).fetchall()
    return {"contacts": [map_contact(row) for row in rows]}


def _company_exists(conn: sqlite3.Connection, owner: str, company_id: str) -> bool:
    return (
        conn.execute(
            "SELECT 1 FROM companies WHERE id = ? AND owner_sub = ?", (company_id, owner)
        ).fetchone()
        is not None
    )


@router.post("/api/contacts")
async def create_contact(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    first_name = body.get("first_name") if isinstance(body, dict) else None
    if not isinstance(first_name, str) or not first_name.strip():
        return _error("Informe o nome do contato.")
    # A tela manda partner_id; company_id continua aceito.
    company_id = company_ref(body)[1]
    if company_id and not _company_exists(conn, user["sub"], company_id):
        return _error("Cliente não encontrado.")
    now = _now()
    contact_id = str(uuid.uuid4())
    contact = {
        "company_id": company_id,
        "first_name": first_name.strip(),
        "last_name": _text(body.get("last_name")),
        "email": _text(body.get("email")),
        "phone": _text(body.get("phone")),
        "role": _text(body.get("role")),
    }
    conn.execute(
        "INSERT INTO contacts (id, owner_sub, company_id, first_name, last_name, email, phone, "
        "role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            contact_id,
            user["sub"],
            contact["company_id"],
            contact["first_name"],
            contact["last_name"],
            contact["email"],
            contact["phone"],
            contact["role"],
            now,
            now,
        ),
    )
    return JSONResponse(
        {
            "contact": {
                "id": contact_id,
                "firstName": contact["first_name"],
                "lastName": contact["last_name"],
                "email": contact["email"],
                "phone": contact["phone"],
                "role": contact["role"],
                "companyId": contact["company_id"],
                "partnerId": contact["company_id"],
                "createdAt": now,
                "updatedAt": now,
            }
        },
        status_code=201,
    )


@router.patch("/api/contacts/{contact_id}")
async def update_contact(
    contact_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return _error("Dados inválidos.")
    owner = user["sub"]
    row = conn.execute(
        "SELECT company_id, first_name, last_name, email, phone, role FROM contacts "
        "WHERE id = ? AND owner_sub = ?",
        (contact_id, owner),
    ).fetchone()
    if row is None:
        return _error("Contato não encontrado.", 404)
    first_name, problem = required_text(
        body, "first_name", row["first_name"], "Informe o nome do contato."
    )
    if problem:
        return _error(problem)
    has_company, company_id = company_ref(body)
    if not has_company:
        company_id = row["company_id"]
    elif company_id and not _company_exists(conn, owner, company_id):
        return _error("Cliente não encontrado.")
    conn.execute(
        "UPDATE contacts SET first_name = ?, last_name = ?, email = ?, phone = ?, role = ?, "
        "company_id = ?, updated_at = ? WHERE id = ? AND owner_sub = ?",
        (
            first_name,
            *(kept_text(body, key, row[key]) for key in ("last_name", "email", "phone", "role")),
            company_id,
            _now(),
            contact_id,
            owner,
        ),
    )
    return {"ok": True}


@router.delete("/api/contacts/{contact_id}")
def delete_contact(
    contact_id: str,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    removed = conn.execute(
        "DELETE FROM contacts WHERE id = ? AND owner_sub = ?", (contact_id, user["sub"])
    ).rowcount
    if not removed:
        return _error("Contato não encontrado.", 404)
    # O orçamento continua; só perde a pessoa de contato.
    conn.execute(
        "UPDATE quotes SET contact_id = NULL WHERE contact_id = ? AND owner_sub = ?",
        (contact_id, user["sub"]),
    )
    return {"ok": True}


# --------------------------------------------------------------- negocios


@router.get("/api/deals")
def list_deals(conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)):
    rows = conn.execute(
        "SELECT id, title, value, stage, probability, closing_date, created_at, updated_at "
        "FROM deals WHERE owner_sub = ? ORDER BY created_at DESC, id DESC",
        (user["sub"],),
    ).fetchall()
    return {"deals": [map_deal(row) for row in rows]}


def _deal_fields(body: dict, row: sqlite3.Row | None) -> tuple[dict, str | None]:
    """Campos do negócio validados; no PATCH, o que não veio mantém o valor de `row`."""
    current = dict(row) if row is not None else {}
    title, problem = required_text(body, "title", current.get("title"), "Informe o título do negócio.")
    if problem:
        return {}, problem
    stage, problem = required_text(body, "stage", current.get("stage"), "Informe a fase do negócio.")
    if problem:
        return {}, problem
    value = num(body.get("value", current.get("value")))
    if value is None or value < 0:
        return {}, "Informe um valor válido para o negócio."
    probability = num(body.get("probability", current.get("probability") or 0), 0.0) or 0.0
    closing = num(body.get("closing_date", current.get("closing_date")))
    return {
        "title": title,
        "value": value,
        "stage": stage,
        "probability": int(min(max(probability, 0.0), 100.0)),
        "closing_date": int(closing) if closing is not None else None,
    }, None


@router.post("/api/deals")
async def create_deal(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return _error("Dados inválidos.")
    deal, problem = _deal_fields(body, None)
    if problem:
        return _error(problem)
    now = _now()
    deal_id = str(uuid.uuid4())
    conn.execute(
        "INSERT INTO deals (id, owner_sub, title, value, stage, probability, closing_date, "
        "created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            deal_id,
            user["sub"],
            deal["title"],
            deal["value"],
            deal["stage"],
            deal["probability"],
            deal["closing_date"],
            now,
            now,
        ),
    )
    return JSONResponse(
        {
            "deal": {
                "id": deal_id,
                "title": deal["title"],
                "value": deal["value"],
                "stage": deal["stage"],
                "probability": deal["probability"],
                "closingDate": deal["closing_date"],
                "createdAt": now,
                "updatedAt": now,
            }
        },
        status_code=201,
    )


@router.patch("/api/deals/{deal_id}")
async def update_deal(
    deal_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return _error("Dados inválidos.")
    row = conn.execute(
        "SELECT title, value, stage, probability, closing_date FROM deals "
        "WHERE id = ? AND owner_sub = ?",
        (deal_id, user["sub"]),
    ).fetchone()
    if row is None:
        return _error("Negócio não encontrado.", 404)
    deal, problem = _deal_fields(body, row)
    if problem:
        return _error(problem)
    conn.execute(
        "UPDATE deals SET title = ?, value = ?, stage = ?, probability = ?, closing_date = ?, "
        "updated_at = ? WHERE id = ? AND owner_sub = ?",
        (
            deal["title"],
            deal["value"],
            deal["stage"],
            deal["probability"],
            deal["closing_date"],
            _now(),
            deal_id,
            user["sub"],
        ),
    )
    return {"ok": True}


@router.delete("/api/deals/{deal_id}")
def delete_deal(
    deal_id: str,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    conn.execute("DELETE FROM deals WHERE id = ? AND owner_sub = ?", (deal_id, user["sub"]))
    return {"ok": True}
