"""Rotas do aviso de e-mail de venda do Mercado Livre (Gmail somente leitura).

A lógica fica em `app/gmail_alerts.py`. Só existe no servidor local (Python).
"""

from __future__ import annotations

import html
import sqlite3

from fastapi import APIRouter, Depends, Query, Request
from fastapi.responses import HTMLResponse

from .. import gmail_alerts as gm
from ..auth import current_user
from ..db import db_dep
from ..secret_box import encrypt
from ._common import error, json_body, num, text

router = APIRouter()


def _default_redirect(request: Request) -> str:
    # O Google só aceita http:// para localhost: o navegador precisa estar no PC do ERP.
    port = request.url.port or 5001
    return f"http://localhost:{port}/api/gmail/callback"


@router.get("/api/gmail/settings")
def get_settings(
    request: Request, conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)
):
    data = gm.public_settings(conn, user["sub"])
    data["defaultRedirectUri"] = _default_redirect(request)
    return data


@router.put("/api/gmail/settings")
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
        if client_id and not client_id.endswith(".apps.googleusercontent.com"):
            return error("O ID do cliente do Google termina com .apps.googleusercontent.com.")
        values["client_id"] = client_id or None
    if text(body.get("clientSecret")):
        values["client_secret"] = encrypt(text(body.get("clientSecret")))
    if "redirectUri" in body:
        redirect = text(body.get("redirectUri")) or ""
        if redirect and not redirect.lower().startswith(("https://", "http://localhost", "http://127.0.0.1")):
            return error("A URL de retorno precisa começar com http://localhost (ou https://).")
        values["redirect_uri"] = redirect or None
    if "intervalMinutes" in body:
        minutes = num(body.get("intervalMinutes"))
        if minutes is None or not gm.MIN_INTERVAL_MIN <= minutes <= gm.MAX_INTERVAL_MIN:
            return error("O intervalo vai de 15 minutos a 24 horas.")
        values["check_interval_minutes"] = int(minutes)
    if "enabled" in body:
        values["enabled"] = 1 if body.get("enabled") else 0
    gm.update_settings(conn, owner, **values)
    return get_settings(request, conn, user)


@router.post("/api/gmail/oauth/start")
def oauth_start(conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)):
    try:
        return {"url": gm.authorization_url(conn, user["sub"])}
    except gm.GmailError as exc:
        return error(str(exc))


@router.post("/api/gmail/oauth/exchange")
async def oauth_exchange(
    request: Request, conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)
):
    body = await json_body(request)
    raw = text(body.get("code")) if isinstance(body, dict) else None
    try:
        return gm.exchange_code(conn, user["sub"], raw or "")
    except gm.GmailError as exc:
        return error(str(exc))


@router.get("/api/gmail/callback")
def oauth_callback(
    code: str | None = None,
    state: str | None = None,
    denied: str | None = Query(None, alias="error"),
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    try:
        if denied:
            raise gm.GmailError("A autorização foi cancelada na tela do Google. Clique em Conectar de novo.")
        if not state:
            raise gm.GmailError("Retorno sem o código de segurança (state). Clique em Conectar de novo.")
        gm.exchange_code(conn, user["sub"], code or "", state)
        message, ok = "Gmail conectado. Pode fechar esta aba e voltar ao ERP.", True
    except gm.GmailError as exc:
        message, ok = str(exc), False
    color = "#1f7a3a" if ok else "#a12a2a"
    return HTMLResponse(
        "<!doctype html><meta charset='utf-8'><title>Gmail</title>"
        f"<body style='font-family:sans-serif;padding:40px'><p style='color:{color}'>"
        f"{html.escape(message)}</p><p><a href='/'>Voltar ao ERP</a></p></body>",
        status_code=200 if ok else 400,
    )


@router.post("/api/gmail/disconnect")
def disconnect(
    request: Request, conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)
):
    gm.revoke(conn, user["sub"])
    return get_settings(request, conn, user)


@router.post("/api/gmail/check")
def check_now(
    request: Request, conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)
):
    try:
        summary = gm.check(conn, user["sub"])
    except gm.GmailError as exc:
        return error(str(exc))
    return {"summary": summary, "settings": get_settings(request, conn, user)}
