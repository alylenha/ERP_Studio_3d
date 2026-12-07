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
from ._common import json_body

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
def list_companies(conn: sqlite3.Connection = Depends(db_dep), user: dict = Depends(current_user)):
    rows = conn.execute(
        "SELECT id, name, description, phone, email, address, created_at, updated_at FROM companies "
        "WHERE owner_sub = ? ORDER BY created_at DESC, id DESC",
        (user["sub"],),
    ).fetchall()
    return {"companies": [map_company(row) for row in rows]}


@router.post("/api/companies")
async def create_company(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    name = body.get("name") if isinstance(body, dict) else None
    if not isinstance(name, str) or not name.strip():
        return _error("Company name is required.")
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
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    name = body.get("name") if isinstance(body, dict) else None
    if not isinstance(name, str) or not name.strip():
        return _error("Company name is required.")
    phone, email, address = _company_contact(body)
    conn.execute(
        "UPDATE companies SET name = ?, description = ?, phone = ?, email = ?, address = ?, "
        "updated_at = ? WHERE id = ? AND owner_sub = ?",
        (
            name.strip(),
            _text(body.get("description")),
            phone,
            email,
            address,
            _now(),
            company_id,
            user["sub"],
        ),
    )
    return {"ok": True}


@router.delete("/api/companies/{company_id}")
def delete_company(
    company_id: str,
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    conn.execute("DELETE FROM companies WHERE id = ? AND owner_sub = ?", (company_id, user["sub"]))
    return {"ok": True}


# ----------------------------------------------------------- fornecedores


@router.get("/api/suppliers")
def list_suppliers(conn: sqlite3.Connection = Depends(db_dep), user: dict = Depends(current_user)):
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
    conn: sqlite3.Connection = Depends(db_dep),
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
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return _error("Invalid data.")
    conn.execute(
        "UPDATE suppliers SET name = ?, contact_person = ?, email = ?, phone = ?, address = ?, "
        "payment_terms = ?, updated_at = ? WHERE id = ? AND owner_sub = ?",
        (
            body.get("name"),
            _text(body.get("contact_person")),
            _text(body.get("email")),
            _text(body.get("phone")),
            _text(body.get("address")),
            _text(body.get("payment_terms")),
            _now(),
            supplier_id,
            user["sub"],
        ),
    )
    return {"ok": True}


@router.delete("/api/suppliers/{supplier_id}")
def delete_supplier(
    supplier_id: str,
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    conn.execute("DELETE FROM suppliers WHERE id = ? AND owner_sub = ?", (supplier_id, user["sub"]))
    return {"ok": True}


# --------------------------------------------------------------- contatos


@router.get("/api/contacts")
def list_contacts(conn: sqlite3.Connection = Depends(db_dep), user: dict = Depends(current_user)):
    rows = conn.execute(
        "SELECT id, company_id, first_name, last_name, email, phone, role, "
        "created_at, updated_at FROM contacts WHERE owner_sub = ? "
        "ORDER BY created_at DESC, id DESC",
        (user["sub"],),
    ).fetchall()
    return {"contacts": [map_contact(row) for row in rows]}


@router.post("/api/contacts")
async def create_contact(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    first_name = body.get("first_name") if isinstance(body, dict) else None
    if not isinstance(first_name, str) or not first_name.strip():
        return _error("First name is required.")
    now = _now()
    contact_id = str(uuid.uuid4())
    contact = {
        "company_id": body.get("company_id") or None,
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
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return _error("Invalid data.")
    conn.execute(
        "UPDATE contacts SET first_name = ?, last_name = ?, email = ?, phone = ?, role = ?, "
        "company_id = ?, updated_at = ? WHERE id = ? AND owner_sub = ?",
        (
            body.get("first_name"),
            _text(body.get("last_name")),
            _text(body.get("email")),
            _text(body.get("phone")),
            _text(body.get("role")),
            body.get("company_id") or None,
            _now(),
            contact_id,
            user["sub"],
        ),
    )
    return {"ok": True}


@router.delete("/api/contacts/{contact_id}")
def delete_contact(
    contact_id: str,
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    conn.execute("DELETE FROM contacts WHERE id = ? AND owner_sub = ?", (contact_id, user["sub"]))
    return {"ok": True}


# --------------------------------------------------------------- negocios


@router.get("/api/deals")
def list_deals(conn: sqlite3.Connection = Depends(db_dep), user: dict = Depends(current_user)):
    rows = conn.execute(
        "SELECT id, title, value, stage, probability, closing_date, created_at, updated_at "
        "FROM deals WHERE owner_sub = ? ORDER BY created_at DESC, id DESC",
        (user["sub"],),
    ).fetchall()
    return {"deals": [map_deal(row) for row in rows]}


@router.post("/api/deals")
async def create_deal(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict) or "title" not in body or "value" not in body or "stage" not in body:
        return _error("Title, value and stage are required.")
    now = _now()
    deal_id = str(uuid.uuid4())
    conn.execute(
        "INSERT INTO deals (id, owner_sub, title, value, stage, probability, closing_date, "
        "created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            deal_id,
            user["sub"],
            body.get("title"),
            body.get("value"),
            body.get("stage"),
            body.get("probability", 0),
            body.get("closing_date"),
            now,
            now,
        ),
    )
    return JSONResponse(
        {
            "deal": {
                "id": deal_id,
                "title": body.get("title"),
                "value": body.get("value"),
                "stage": body.get("stage"),
                "probability": body.get("probability", 0),
                "closingDate": body.get("closing_date"),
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
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return _error("Invalid data.")
    conn.execute(
        "UPDATE deals SET title = ?, value = ?, stage = ?, probability = ?, closing_date = ?, "
        "updated_at = ? WHERE id = ? AND owner_sub = ?",
        (
            body.get("title"),
            body.get("value"),
            body.get("stage"),
            body.get("probability", 0),
            body.get("closing_date"),
            _now(),
            deal_id,
            user["sub"],
        ),
    )
    return {"ok": True}


@router.delete("/api/deals/{deal_id}")
def delete_deal(
    deal_id: str,
    conn: sqlite3.Connection = Depends(db_dep),
    user: dict = Depends(current_user),
):
    conn.execute("DELETE FROM deals WHERE id = ? AND owner_sub = ?", (deal_id, user["sub"]))
    return {"ok": True}
