"""Rotas da integração com o Mercado Livre e dos avisos pelo ntfy.

A lógica fica em `app/mercadolivre.py`. Só existe no servidor local (Python):
a consulta periódica precisa do processo rodando no PC.
"""

from __future__ import annotations

import html
import sqlite3

from fastapi import APIRouter, Depends, Request
from fastapi.responses import HTMLResponse

from .. import mercadolivre as ml
from ..auth import current_user
from ..db import db_dep
from ..secret_box import encrypt
from ._common import error, json_body, now_ms, num, text

router = APIRouter()


def _ml_error(exc: ml.MLError):
    return error(str(exc), 400)


@router.get("/api/mercadolivre/settings")
def get_settings(conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)):
    return ml.public_settings(conn, user["sub"])


@router.put("/api/mercadolivre/settings")
async def put_settings(
    request: Request, conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)
):
    body = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    owner = user["sub"]
    values: dict = {}
    if "clientId" in body:
        client_id = text(body.get("clientId")) or ""
        if client_id and not client_id.isdigit():
            return error("O App ID do Mercado Livre tem só números.")
        values["client_id"] = client_id or None
    if text(body.get("clientSecret")):
        values["client_secret"] = encrypt(text(body.get("clientSecret")))
    if "redirectUri" in body:
        redirect = text(body.get("redirectUri")) or ""
        if redirect and not redirect.lower().startswith(("https://", "http://localhost", "http://127.0.0.1")):
            return error("A URL de retorno precisa começar com https:// (ou http://localhost).")
        values["redirect_uri"] = redirect or None
    if "intervalMinutes" in body:
        minutes = num(body.get("intervalMinutes"))
        if minutes is None or not ml.MIN_INTERVAL_MIN <= minutes <= ml.MAX_INTERVAL_MIN:
            return error("O intervalo vai de 15 minutos a 24 horas.")
        values["sync_interval_minutes"] = int(minutes)
    if "enabled" in body:
        values["enabled"] = 1 if body.get("enabled") else 0
    ml.update_settings(conn, owner, **values)
    return ml.public_settings(conn, owner)


@router.post("/api/mercadolivre/oauth/start")
def oauth_start(conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)):
    try:
        return {"url": ml.authorization_url(conn, user["sub"])}
    except ml.MLError as exc:
        return _ml_error(exc)


@router.post("/api/mercadolivre/oauth/exchange")
async def oauth_exchange(
    request: Request, conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)
):
    body = await json_body(request)
    raw = text(body.get("code")) if isinstance(body, dict) else None
    try:
        return ml.exchange_code(conn, user["sub"], raw or "")
    except ml.MLError as exc:
        return _ml_error(exc)


@router.get("/api/mercadolivre/callback")
def oauth_callback(
    code: str | None = None,
    state: str | None = None,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    """Retorno direto, para quando a URL de retorno aponta para este ERP."""
    try:
        if not state:
            raise ml.MLError("Retorno sem o código de segurança (state). Clique em Conectar de novo.")
        ml.exchange_code(conn, user["sub"], code or "", state)
        message, ok = "Conta do Mercado Livre conectada. Pode fechar esta aba.", True
    except ml.MLError as exc:
        message, ok = str(exc), False
    color = "#1f7a3a" if ok else "#a12a2a"
    return HTMLResponse(
        "<!doctype html><meta charset='utf-8'><title>Mercado Livre</title>"
        f"<body style='font-family:sans-serif;padding:40px'><p style='color:{color}'>"
        f"{html.escape(message)}</p><p><a href='/'>Voltar ao ERP</a></p></body>",
        status_code=200 if ok else 400,
    )


@router.post("/api/mercadolivre/disconnect")
def disconnect(conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)):
    ml.update_settings(
        conn,
        user["sub"],
        access_token=None,
        refresh_token=None,
        token_expires_at=None,
        enabled=0,
        oauth_state=None,
        code_verifier=None,
    )
    return ml.public_settings(conn, user["sub"])


@router.post("/api/mercadolivre/sync")
def sync_now(conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)):
    try:
        summary = ml.sync(conn, user["sub"], reason="manual")
    except ml.MLError as exc:
        return _ml_error(exc)
    return {"summary": summary, "settings": ml.public_settings(conn, user["sub"])}


@router.get("/api/mercadolivre/overview")
def overview(conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)):
    owner = user["sub"]
    orders = ml.open_orders(conn, owner)
    buckets = ml.deadline_buckets(orders, ml.br_today())
    settings = ml.public_settings(conn, owner)
    return {
        "connected": settings["connected"],
        "enabled": settings["enabled"],
        "lastSyncAt": settings["lastSyncAt"],
        "nextSyncAt": settings["nextSyncAt"],
        "lastSyncError": settings["lastSyncError"],
        "orders": orders,
        "counts": {key: len(value) for key, value in buckets.items()},
        "unlinked": ml.unlinked_items(conn, owner),
    }


@router.get("/api/mercadolivre/links")
def list_links(conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)):
    rows = conn.execute(
        "SELECT l.*, p.name AS product_name FROM ml_listing_links l "
        "LEFT JOIN products p ON p.id = l.product_id AND p.owner_sub = l.owner_sub "
        "WHERE l.owner_sub = ? ORDER BY l.updated_at DESC",
        (user["sub"],),
    ).fetchall()
    return {
        "links": [
            {
                "itemId": r["item_id"],
                "variationId": r["variation_id"],
                "productId": r["product_id"],
                "productName": r["product_name"],
                "piecesPerUnit": r["pieces_per_unit"],
                "title": r["title"],
                "source": r["source"],
            }
            for r in rows
        ],
        "unlinked": ml.unlinked_items(conn, user["sub"]),
    }


@router.put("/api/mercadolivre/links")
async def put_link(
    request: Request, conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)
):
    body = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    owner = user["sub"]
    item_id = (text(body.get("itemId")) or "").upper()
    variation_id = text(body.get("variationId")) or ""
    product_id = text(body.get("productId"))
    pieces = num(body.get("piecesPerUnit"), 1.0) or 1.0
    if not item_id.startswith("MLB") or not item_id[3:].isdigit():
        return error("Informe o código do anúncio (ex.: MLB1234567890).")
    if pieces <= 0 or pieces > 1000:
        return error("Peças por unidade vendida deve ser maior que zero.")
    product = conn.execute(
        "SELECT id FROM products WHERE id = ? AND owner_sub = ?", (product_id, owner)
    ).fetchone()
    if product is None:
        return error("Escolha um produto do catálogo.")
    ml.save_link(conn, owner, item_id, variation_id, product_id, pieces, text(body.get("title")))
    updated = ml.link_open_jobs(conn, owner, item_id, variation_id)
    return {"ok": True, "jobsUpdated": updated}


@router.delete("/api/mercadolivre/links")
async def delete_link(
    request: Request, conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)
):
    body = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    conn.execute(
        "DELETE FROM ml_listing_links WHERE owner_sub = ? AND item_id = ? AND variation_id = ?",
        (user["sub"], text(body.get("itemId")) or "", text(body.get("variationId")) or ""),
    )
    return {"ok": True}


# -------------------------------------------------------------------- ntfy


@router.put("/api/notifications/ntfy")
async def put_ntfy(
    request: Request, conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)
):
    body = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    owner = user["sub"]
    row = ml.ensure_settings(conn, owner)
    values: dict = {}
    if body.get("newTopic") or not row["ntfy_topic"]:
        values["ntfy_topic"] = encrypt(ml.new_topic())
    if "server" in body:
        server = (text(body.get("server")) or ml.DEFAULT_NTFY_SERVER).rstrip("/")
        if not server.startswith("https://"):
            return error("O servidor do ntfy precisa usar https://.")
        values["ntfy_server"] = server
    if "token" in body:
        token = text(body.get("token"))
        values["ntfy_token"] = encrypt(token) if token else None
    if "digestHour" in body:
        hour = num(body.get("digestHour"))
        if hour is None or not 0 <= hour <= 23:
            return error("Hora do resumo inválida.")
        values["digest_hour"] = int(hour)
    if "enabled" in body:
        values["ntfy_enabled"] = 1 if body.get("enabled") else 0
    ml.update_settings(conn, owner, **values)
    return ml.public_settings(conn, owner)


@router.post("/api/notifications/ntfy/test")
def test_ntfy(conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)):
    ok = ml.ntfy_publish(
        conn,
        user["sub"],
        "Teste · ERP PatoBoia",
        "Se você recebeu isto, os avisos do Mercado Livre vão chegar neste celular.",
        3,
        ["white_check_mark"],
        force=True,
    )
    if not ok:
        return error("O ntfy não aceitou o aviso. Confira o servidor e a internet do PC.", 502)
    return {"ok": True}


@router.post("/api/notifications/ntfy/digest")
def digest_now(conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)):
    owner = user["sub"]
    ok = ml.send_digest(conn, owner, now_ms(), force=True)
    if not ok:
        return error("O ntfy não aceitou o resumo. Confira o tópico e a internet do PC.", 502)
    return {"ok": True, "text": ml.digest_text(conn, owner, now_ms())}
