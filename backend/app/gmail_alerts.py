"""Aviso de e-mail de venda do Mercado Livre (Gmail somente leitura → ntfy).

Decidido com a Aly em 07/12/2026: o ERP olha a caixa do Gmail a cada 4 horas
(configurável) e, quando chega um e-mail de venda do Mercado Livre novo, manda
um aviso pelo ntfy já configurado na aba Mercado Livre. O aviso NÃO mostra o
conteúdo do e-mail nem o nome do comprador: só "Chegou um e-mail de venda".

Privacidade e segurança:
- Escopo do Google: `gmail.metadata` (o mais estreito que lê remetente e
  assunto). Com ele o Google NÃO entrega corpo nem anexos, mesmo se pedido.
  Esse escopo não aceita o parâmetro de busca `q`, por isso o filtro é feito
  aqui, lendo só os cabeçalhos From, Subject e Authentication-Results.
- Só guarda o ID da mensagem do Gmail (identificador opaco, sem dado pessoal)
  e as datas. Assunto e remetente não são gravados. O e-mail da conta e os
  tokens ficam cifrados com `secret_box`.
- Anti-golpe: o e-mail só conta se o Gmail disser que passou no DMARC com
  domínio mercadolivre.com.br. E-mail falso de "você vendeu" é golpe comum
  contra vendedores.

Como acha mensagens novas: guarda o `historyId` do Gmail e pede só o que entrou
depois (users.history.list). Se o histórico expirou (PC desligado por muitos
dias), cai para listar as mensagens recentes e para na data da última
verificação.

Fontes: developers.google.com/workspace/gmail/api (escopos, users.history,
users.messages.get format=metadata) e developers.google.com/identity
(OAuth 2.0 para apps instalados, PKCE).
"""

from __future__ import annotations

import base64
import hashlib
import logging
import re
import secrets
import sqlite3
import threading
import unicodedata
from email.utils import parseaddr
from typing import Any
from urllib.parse import urlencode

import httpx

from . import mercadolivre as ml
from .routers._common import now_ms
from .secret_box import decrypt, encrypt

logger = logging.getLogger("filamenta")

AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth"
TOKEN_URL = "https://oauth2.googleapis.com/token"
REVOKE_URL = "https://oauth2.googleapis.com/revoke"
API_BASE = "https://gmail.googleapis.com/gmail/v1/users/me"
SCOPE = "https://www.googleapis.com/auth/gmail.metadata"

DEFAULT_INTERVAL_MIN = 240  # 4 horas (decisão da Aly)
MIN_INTERVAL_MIN = 15
MAX_INTERVAL_MIN = 24 * 60
OVERLAP_MS = 60 * 60 * 1000
MAX_MESSAGES = 400  # teto por verificação (cota do Gmail folgada)
LIST_PAGE = 100
MAX_LIST_PAGES = 5

SENDERS = {
    "no-reply@mercadolivre.com.br",
    "nao-responder@mercadolivre.com.br",
    "no-reply@info.mercadolivre.com.br",
}
# Assunto normalizado (minúsculo, sem acento). Palavras de venda...
SALE_WORDS = re.compile(r"\b(venda|vendas|vendeu|vendido|vendida|vendidos|vendidas|pedido|pedidos)\b")
# ...menos os e-mails de quem COMPROU (a mesma caixa recebe as compras da Aly).
BUYER_WORDS = re.compile(r"\b(voce comprou|sua compra|suas compras|seu pedido|finalize)\b")
SKIP_LABELS = {"SPAM", "TRASH", "DRAFT", "SENT"}

# Trocado nos testes por httpx.MockTransport.
transport: httpx.BaseTransport | None = None
_check_lock = threading.Lock()
_token_lock = threading.Lock()


class GmailError(Exception):
    """Erro com mensagem pronta para mostrar na tela."""


class MessageGone(GmailError):
    """A mensagem foi apagada entre a listagem e a leitura (HTTP 404)."""


class TokenRejected(GmailError):
    """O Gmail recusou o token de acesso antes da hora (HTTP 401)."""


class AuthExpired(GmailError):
    pass


# ------------------------------------------------------------------ filtro


def normalize(value: str) -> str:
    text = unicodedata.normalize("NFKD", value or "")
    return "".join(ch for ch in text if not unicodedata.combining(ch)).lower()


def sender_of(value: str | None) -> str:
    return parseaddr(value or "")[1].strip().lower()


def is_sale_subject(subject: str | None) -> bool:
    text = normalize(subject or "")
    return bool(SALE_WORDS.search(text)) and not BUYER_WORDS.search(text)


def dmarc_ok(results: list[str]) -> bool:
    """O Gmail (mx.google.com) aprovou o DMARC com domínio do Mercado Livre?"""
    for value in results:
        text = " ".join(value.split()).lower()
        if not text.startswith("mx.google.com"):
            continue
        match = re.search(r"dmarc=pass\b[^;]*?header\.from=([a-z0-9.-]+)", text)
        if match:
            domain = match.group(1).rstrip(".")
            if domain == "mercadolivre.com.br" or domain.endswith(".mercadolivre.com.br"):
                return True
    return False


def classify(message: dict) -> str:
    """'sale', 'suspicious' (parece venda mas falhou no DMARC) ou 'other'."""
    if SKIP_LABELS & set(message.get("labelIds") or []):
        return "other"
    headers = (message.get("payload") or {}).get("headers") or []
    by_name: dict[str, list[str]] = {}
    for header in headers:
        by_name.setdefault(str(header.get("name", "")).lower(), []).append(str(header.get("value", "")))
    sender = sender_of((by_name.get("from") or [""])[0])
    if sender not in SENDERS:
        return "other"
    if not is_sale_subject((by_name.get("subject") or [""])[0]):
        return "other"
    return "sale" if dmarc_ok(by_name.get("authentication-results") or []) else "suspicious"


# ------------------------------------------------------------- configurações


def read_settings(conn: sqlite3.Connection, owner: str) -> sqlite3.Row | None:
    return conn.execute("SELECT * FROM gmail_settings WHERE owner_sub = ?", (owner,)).fetchone()


def ensure_settings(conn: sqlite3.Connection, owner: str) -> sqlite3.Row:
    row = read_settings(conn, owner)
    if row is None:
        now = now_ms()
        conn.execute(
            "INSERT INTO gmail_settings (owner_sub, check_interval_minutes, created_at, updated_at) "
            "VALUES (?, ?, ?, ?)",
            (owner, DEFAULT_INTERVAL_MIN, now, now),
        )
        row = read_settings(conn, owner)
    assert row is not None
    return row


def update_settings(conn: sqlite3.Connection, owner: str, **values: Any) -> None:
    ensure_settings(conn, owner)
    if not values:
        return
    values["updated_at"] = now_ms()
    columns = ", ".join(f"{name} = ?" for name in values)
    conn.execute(f"UPDATE gmail_settings SET {columns} WHERE owner_sub = ?", (*values.values(), owner))


def public_settings(conn: sqlite3.Connection, owner: str) -> dict:
    row = ensure_settings(conn, owner)
    ml_row = ml.ensure_settings(conn, owner)
    interval = int(row["check_interval_minutes"] or DEFAULT_INTERVAL_MIN)
    last = row["last_check_at"]
    pending = conn.execute(
        "SELECT COUNT(*) FROM gmail_seen WHERE owner_sub = ? AND notified_at IS NULL", (owner,)
    ).fetchone()[0]
    connected = bool(row["refresh_token"])
    return {
        "clientId": row["client_id"] or "",
        "hasClientSecret": bool(row["client_secret"]),
        "redirectUri": row["redirect_uri"] or "",
        "connected": connected,
        "account": decrypt(row["account_email"]) if connected else None,
        "enabled": bool(row["enabled"]),
        "intervalMinutes": interval,
        "lastCheckAt": last,
        "lastCheckError": row["last_check_error"],
        "lastCheckFound": row["last_check_found"],
        "lastCheckSuspicious": row["last_check_suspicious"],
        "nextCheckAt": (int(last) + interval * 60_000) if last and row["enabled"] and connected else None,
        "pending": int(pending),
        "ntfyReady": bool(ml_row["ntfy_enabled"] and ml_row["ntfy_topic"]),
    }


# ------------------------------------------------------------------- OAuth


def _client() -> httpx.Client:
    return httpx.Client(timeout=20, transport=transport)


def authorization_url(conn: sqlite3.Connection, owner: str) -> str:
    row = ensure_settings(conn, owner)
    if not row["client_id"] or not row["client_secret"] or not row["redirect_uri"]:
        raise GmailError("Salve o ID do cliente, a chave secreta e a URL de retorno antes de conectar.")
    verifier = secrets.token_urlsafe(64)[:96]
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    state = secrets.token_urlsafe(24)
    update_settings(conn, owner, oauth_state=state, code_verifier=encrypt(verifier))
    params = {
        "client_id": row["client_id"],
        "redirect_uri": row["redirect_uri"],
        "response_type": "code",
        "scope": SCOPE,
        "access_type": "offline",
        "prompt": "consent",
        "state": state,
        "code_challenge": challenge,
        "code_challenge_method": "S256",
    }
    return AUTH_URL + "?" + urlencode(params)


def _token_request(data: dict) -> dict:
    try:
        with _client() as client:
            response = client.post(TOKEN_URL, data=data)
    except httpx.HTTPError as exc:
        raise GmailError("Sem conexão com o Google. Confira a internet do PC.") from exc
    try:
        body = response.json()
    except ValueError:
        body = {}
    if response.status_code >= 400:
        if body.get("error") == "invalid_grant":
            raise AuthExpired("A autorização do Gmail expirou ou foi revogada. Clique em Conectar de novo.")
        detail = body.get("error_description") or body.get("error") or f"HTTP {response.status_code}"
        raise GmailError(f"O Google recusou a autorização: {detail}")
    return body


def _save_tokens(conn: sqlite3.Connection, owner: str, body: dict) -> str:
    access = body.get("access_token")
    if not access:
        raise GmailError("O Google não devolveu o token de acesso.")
    values: dict[str, Any] = {
        "access_token": encrypt(access),
        "token_expires_at": now_ms() + int(body.get("expires_in") or 3600) * 1000,
    }
    if body.get("refresh_token"):
        values["refresh_token"] = encrypt(body["refresh_token"])
    update_settings(conn, owner, **values)
    return access


def exchange_code(conn: sqlite3.Connection, owner: str, raw: str, state: str | None = None) -> dict:
    code, found_state = ml.parse_code(raw)
    state = state or found_state
    row = ensure_settings(conn, owner)
    if not code:
        raise GmailError("Não achei o código na URL colada. Copie o endereço inteiro da barra do navegador.")
    if not row["oauth_state"] or state != row["oauth_state"]:
        raise GmailError("O código de segurança não confere. Clique em Conectar de novo.")
    body = _token_request(
        {
            "grant_type": "authorization_code",
            "code": code,
            "client_id": row["client_id"],
            "client_secret": decrypt(row["client_secret"]) or "",
            "redirect_uri": row["redirect_uri"],
            "code_verifier": decrypt(row["code_verifier"]) or "",
        }
    )
    granted = set(str(body.get("scope") or SCOPE).split())
    if SCOPE not in granted:
        raise GmailError("A permissão de ler os cabeçalhos do Gmail não foi concedida. Marque a caixa na tela do Google.")
    if not body.get("refresh_token"):
        raise GmailError(
            "O Google não mandou o token de longa duração. Remova o acesso do app em "
            "myaccount.google.com/permissions e conecte de novo."
        )
    access = _save_tokens(conn, owner, body)
    profile = _get(access, "/profile")
    now = now_ms()
    update_settings(
        conn,
        owner,
        account_email=encrypt(str(profile.get("emailAddress") or "")),
        history_id=str(profile.get("historyId") or "") or None,
        connected_at=now,
        last_check_at=now,
        last_check_error=None,
        auth_alerted=0,
        enabled=1,
        oauth_state=None,
        code_verifier=None,
    )
    conn.commit()
    return public_settings(conn, owner)


def access_token(conn: sqlite3.Connection, owner: str) -> str:
    with _token_lock:
        row = ensure_settings(conn, owner)
        if not row["refresh_token"]:
            raise GmailError("Gmail não conectado.")
        token = decrypt(row["access_token"])
        if token and int(row["token_expires_at"] or 0) - now_ms() > 120_000:
            return token
        body = _token_request(
            {
                "grant_type": "refresh_token",
                "refresh_token": decrypt(row["refresh_token"]) or "",
                "client_id": row["client_id"],
                "client_secret": decrypt(row["client_secret"]) or "",
            }
        )
        token = _save_tokens(conn, owner, body)
        conn.commit()
        return token


def revoke(conn: sqlite3.Connection, owner: str) -> None:
    row = ensure_settings(conn, owner)
    token = decrypt(row["refresh_token"]) or decrypt(row["access_token"])
    if token:
        try:
            with _client() as client:
                client.post(REVOKE_URL, data={"token": token})
        except httpx.HTTPError:
            logger.warning("Gmail: não consegui revogar o token no Google (sem internet?).")
    update_settings(
        conn,
        owner,
        access_token=None,
        refresh_token=None,
        token_expires_at=None,
        account_email=None,
        history_id=None,
        enabled=0,
        oauth_state=None,
        code_verifier=None,
    )


# --------------------------------------------------------------- Gmail API


class HistoryGone(Exception):
    pass


def _get(token: str, path: str, params: list[tuple[str, str]] | None = None) -> dict:
    try:
        with _client() as client:
            response = client.get(API_BASE + path, params=params, headers={"Authorization": f"Bearer {token}"})
    except httpx.HTTPError as exc:
        raise GmailError("Sem conexão com o Gmail. Confira a internet do PC.") from exc
    if response.status_code == 404 and path == "/history":
        raise HistoryGone()
    if response.status_code == 401:
        raise TokenRejected("O Gmail recusou o acesso (token inválido). Tente de novo em instantes.")
    if response.status_code == 404 and path.startswith("/messages/"):
        raise MessageGone("Mensagem apagada.")
    if response.status_code >= 400:
        raise GmailError(f"O Gmail respondeu com erro (HTTP {response.status_code}).")
    return response.json()


def _metadata(token: str, message_id: str) -> dict | None:
    params = [("format", "metadata")] + [
        ("metadataHeaders", name) for name in ("From", "Subject", "Authentication-Results")
    ]
    try:
        return _get(token, f"/messages/{message_id}", params)
    except MessageGone:
        # Só a mensagem apagada é ignorada. Queda de internet, limite de uso ou erro do
        # Google sobem: a verificação falha inteira e a próxima recomeça do mesmo ponto
        # (engolir o erro aqui fazia um aviso de venda se perder).
        return None


def _ids_from_history(token: str, history_id: str) -> tuple[list[str], str | None]:
    ids: list[str] = []
    latest: str | None = None
    page: str | None = None
    while True:
        params = [("startHistoryId", history_id), ("historyTypes", "messageAdded"), ("maxResults", "500")]
        if page:
            params.append(("pageToken", page))
        body = _get(token, "/history", params)
        for entry in body.get("history") or []:
            for added in entry.get("messagesAdded") or []:
                message_id = (added.get("message") or {}).get("id")
                if message_id and message_id not in ids:
                    ids.append(message_id)
            latest = str(entry.get("id") or "") or latest
            if len(ids) >= MAX_MESSAGES:
                # Muita mensagem de uma vez: para neste ponto do histórico e a próxima
                # verificação continua daqui, sem pular o resto.
                return ids, latest
        page = body.get("nextPageToken")
        if not page:
            return ids, str(body.get("historyId") or "") or latest


# ------------------------------------------------------------- verificação


def _notify(conn: sqlite3.Connection, owner: str, now: int) -> int:
    pending = [
        r["message_id"]
        for r in conn.execute(
            "SELECT message_id FROM gmail_seen WHERE owner_sub = ? AND notified_at IS NULL", (owner,)
        )
    ]
    if not pending:
        return 0
    count = len(pending)
    message = (
        "Chegou um e-mail de venda do Mercado Livre."
        if count == 1
        else f"Chegaram {count} e-mails de venda do Mercado Livre."
    )
    if not ml.ntfy_publish(conn, owner, "Venda no Mercado Livre", message, 4, ["package"]):
        return 0
    conn.executemany(
        "UPDATE gmail_seen SET notified_at = ? WHERE owner_sub = ? AND message_id = ?",
        [(now, owner, mid) for mid in pending],
    )
    return count


def check(conn: sqlite3.Connection, owner: str, now: int | None = None) -> dict:
    """Uma verificação: acha e-mails de venda novos e avisa pelo ntfy."""
    stamp = now if now is not None else now_ms()
    with _check_lock:
        row = ensure_settings(conn, owner)
        if not row["refresh_token"]:
            raise GmailError("Gmail não conectado.")
        try:
            summary = _check(conn, owner, row, stamp)
        except AuthExpired as exc:
            update_settings(
                conn, owner, access_token=None, refresh_token=None, last_check_at=stamp, last_check_error=str(exc)
            )
            if not row["auth_alerted"]:
                ml.ntfy_publish(
                    conn, owner, "Gmail desconectado", "Reconecte o Gmail no ERP (aba Mercado Livre).", 3, ["warning"]
                )
                update_settings(conn, owner, auth_alerted=1)
            conn.commit()
            raise
        except TokenRejected as exc:
            # Descarta o token guardado: a próxima verificação pede um novo ao Google.
            update_settings(
                conn, owner, access_token=None, token_expires_at=None, last_check_at=stamp, last_check_error=str(exc)
            )
            conn.commit()
            raise
        except GmailError as exc:
            update_settings(conn, owner, last_check_at=stamp, last_check_error=str(exc))
            conn.commit()
            raise
        conn.commit()
        return summary


def _check(conn: sqlite3.Connection, owner: str, row: sqlite3.Row, stamp: int) -> dict:
    token = access_token(conn, owner)
    connected_at = int(row["connected_at"] or stamp)
    floor = connected_at - 10 * 60_000  # nada de mensagens de antes da conexão
    history_id = row["history_id"]
    ids: list[str] = []
    fallback = False
    latest: str | None = None
    if history_id:
        try:
            ids, latest = _ids_from_history(token, history_id)
        except HistoryGone:
            fallback = True
    else:
        fallback = True
    if fallback:
        # Histórico expirado: lista as recentes até passar da última verificação.
        latest = str(_get(token, "/profile").get("historyId") or "") or None
        cutoff = max(floor, int(row["last_check_at"] or connected_at) - OVERLAP_MS)
        ids = _ids_from_listing(conn, owner, token, cutoff)
        floor = cutoff
    found = suspicious = 0
    for message_id in ids:
        seen = conn.execute(
            "SELECT 1 FROM gmail_seen WHERE owner_sub = ? AND message_id = ?", (owner, message_id)
        ).fetchone()
        if seen:
            continue
        message = _metadata(token, message_id)
        if not message:
            continue
        received = int(message.get("internalDate") or 0)
        if received and received < floor:
            continue
        kind = classify(message)
        if kind == "suspicious":
            suspicious += 1
            logger.warning("Gmail: e-mail com cara de venda do Mercado Livre falhou no DMARC; ignorado.")
        if kind != "sale":
            continue
        conn.execute(
            "INSERT OR IGNORE INTO gmail_seen (owner_sub, message_id, received_at, created_at) VALUES (?, ?, ?, ?)",
            (owner, message_id, received or stamp, stamp),
        )
        found += 1
    notified = _notify(conn, owner, stamp)
    pending = conn.execute(
        "SELECT COUNT(*) FROM gmail_seen WHERE owner_sub = ? AND notified_at IS NULL", (owner,)
    ).fetchone()[0]
    error_text = None
    if pending:
        error_text = "Há aviso de venda esperando: ligue os avisos do ntfy (logo acima) ou confira a internet."
    update_settings(
        conn,
        owner,
        history_id=latest or history_id,
        last_check_at=stamp,
        last_check_error=error_text,
        last_check_found=found,
        last_check_suspicious=suspicious,
        auth_alerted=0,
    )
    return {"checked": len(ids), "found": found, "notified": notified, "suspicious": suspicious, "pending": int(pending)}


def _ids_from_listing(conn: sqlite3.Connection, owner: str, token: str, cutoff: int) -> list[str]:
    """Sem `q` (o escopo de metadados não aceita): lista as recentes, mais novas primeiro."""
    ids: list[str] = []
    page: str | None = None
    for _ in range(MAX_LIST_PAGES):
        params = [("maxResults", str(LIST_PAGE))]
        if page:
            params.append(("pageToken", page))
        body = _get(token, "/messages", params)
        batch = [m["id"] for m in body.get("messages") or [] if m.get("id")]
        ids.extend(batch)
        page = body.get("nextPageToken")
        if not batch or not page or len(ids) >= MAX_MESSAGES:
            break
        # Para quando a última da página já é mais antiga que o corte.
        last = _metadata(token, batch[-1])
        if last and int(last.get("internalDate") or 0) < cutoff:
            break
    return ids[:MAX_MESSAGES]


# --------------------------------------------------------------- agendador


def tick(conn: sqlite3.Connection, owner: str, now: int | None = None) -> bool:
    stamp = now if now is not None else now_ms()
    row = ensure_settings(conn, owner)
    if not row["enabled"] or not row["refresh_token"]:
        return False
    interval = int(row["check_interval_minutes"] or DEFAULT_INTERVAL_MIN) * 60_000
    last = int(row["last_check_at"] or 0)
    if last and stamp - last < interval:
        return False
    try:
        check(conn, owner, stamp)
    except GmailError as exc:
        logger.warning("Gmail: verificação agendada falhou: %s", exc)
    return True


def tick_all(conn: sqlite3.Connection, now: int | None = None) -> None:
    owners = [r["owner_sub"] for r in conn.execute("SELECT owner_sub FROM gmail_settings WHERE enabled = 1")]
    for owner in owners:
        tick(conn, owner, now)
        conn.commit()
