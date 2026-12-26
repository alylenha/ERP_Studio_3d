"""WhatsApp: configuração da API, modelos de mensagem e envio (paridade com src/worker/whatsapp.ts).

Dois modos:
- "web": nada é enviado pelo servidor. O ERP só monta o link gratuito do
  WhatsApp Web (https://web.whatsapp.com/send?phone=...&text=...) e a pessoa
  envia na própria conversa.
- "meta": WhatsApp Cloud API oficial (graph.facebook.com). Precisa do ID do
  número e de um token de acesso; o token fica cifrado no banco (secret_box)
  e nunca volta para o navegador.
- "openwa": gateway OpenWA rodando neste computador (github.com/rmyndharis/OpenWA).
  NÃO é oficial: automatiza o WhatsApp Web, o que vai contra os termos do
  WhatsApp e pode bloquear o número. Use só com um número dedicado. Só aceita
  endereço local (localhost/127.0.0.1); a chave da API fica cifrada.

Todo envio pela API exige `confirm: true` no corpo: a tela só manda isso depois
que a pessoa vê a prévia da mensagem e confirma.
"""

from __future__ import annotations

import re
import sqlite3
from typing import Any

import httpx
from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse

from ..auth import current_user
from ..db import db_dep
from ..secret_box import decrypt, encrypt
from ._common import error, json_body, new_id, now_ms, text

router = APIRouter()

GRAPH_URL = "https://graph.facebook.com"
DEFAULT_API_VERSION = "v23.0"
PROVIDERS = ("web", "meta", "openwa")
DEFAULT_OPENWA_URL = "http://localhost:2785"
OPENWA_URL_RE = re.compile(r"^http://(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$")
OPENWA_SESSION_RE = re.compile(r"^[A-Za-z0-9_-]{1,100}$")
API_VERSION_RE = re.compile(r"^v\d{1,3}\.\d{1,2}$")
DIGITS_RE = re.compile(r"\D")
LANGUAGE_RE = re.compile(r"^[a-z]{2,3}(_[A-Z]{2})?$")
META_NAME_RE = re.compile(r"^[a-z0-9_]{1,512}$")
MAX_BODY = 4096

DEFAULT_SETTINGS = {
    "provider": "web",
    "phoneNumberId": None,
    "businessAccountId": None,
    "apiVersion": DEFAULT_API_VERSION,
    "defaultCountryCode": "55",
    "accessToken": None,
    "openwaUrl": DEFAULT_OPENWA_URL,
    "openwaSessionId": None,
    "openwaApiKey": None,
}

SETTINGS_SQL = (
    "SELECT provider, phone_number_id, business_account_id, api_version, "
    "default_country_code, access_token, openwa_url, openwa_session_id, openwa_api_key "
    "FROM whatsapp_settings WHERE owner_sub = ?"
)


# ------------------------------------------------------------------ helpers


def normalize_phone(raw: Any, country_code: str = "55") -> str | None:
    """Mesma regra do front: 10 ou 11 dígitos ganham o DDI; "+"/"00" já trazem DDI."""
    value = str(raw or "").strip()
    has_country = value.startswith("+") or value.startswith("00")
    digits = DIGITS_RE.sub("", value)
    if digits.startswith("00"):
        digits = digits[2:]
    if has_country:
        # Formato internacional (E.164): 8 a 15 dígitos com o DDI.
        return digits if 8 <= len(digits) <= 15 else None
    if len(digits) in (10, 11):
        digits = f"{country_code}{digits}"
    if len(digits) < 12 or len(digits) > 15:
        return None
    return digits


def read_settings(conn: sqlite3.Connection, owner: str) -> dict | None:
    row = conn.execute(SETTINGS_SQL, (owner,)).fetchone()
    if row is None:
        return None
    return {
        "provider": row["provider"] if row["provider"] in PROVIDERS else "web",
        "phoneNumberId": row["phone_number_id"],
        "businessAccountId": row["business_account_id"],
        "apiVersion": row["api_version"] or DEFAULT_API_VERSION,
        "defaultCountryCode": row["default_country_code"] or "55",
        "accessToken": decrypt(str(row["access_token"])) if row["access_token"] else None,
        "openwaUrl": row["openwa_url"] or DEFAULT_OPENWA_URL,
        "openwaSessionId": row["openwa_session_id"],
        "openwaApiKey": decrypt(str(row["openwa_api_key"])) if row["openwa_api_key"] else None,
    }


def api_ready(settings: dict) -> bool:
    if settings["provider"] == "meta":
        return bool(settings["phoneNumberId"]) and bool(settings["accessToken"])
    if settings["provider"] == "openwa":
        return (
            bool(settings.get("openwaUrl"))
            and bool(settings.get("openwaSessionId"))
            and bool(settings.get("openwaApiKey"))
        )
    return False


def clean_openwa_url(raw: Any) -> str | None:
    """Aceita só http://localhost, 127.0.0.1 ou [::1], com porta opcional e sem caminho."""
    value = str(raw or "").strip().rstrip("/")
    if not value:
        return DEFAULT_OPENWA_URL
    return value if OPENWA_URL_RE.match(value) else None


def public_settings(settings: dict, configured: bool) -> dict:
    return {
        "provider": settings["provider"],
        "phoneNumberId": settings["phoneNumberId"],
        "businessAccountId": settings["businessAccountId"],
        "apiVersion": settings["apiVersion"],
        "defaultCountryCode": settings["defaultCountryCode"],
        "hasToken": bool(settings["accessToken"]),
        "openwaUrl": settings.get("openwaUrl") or DEFAULT_OPENWA_URL,
        "openwaSessionId": settings.get("openwaSessionId"),
        "hasOpenwaKey": bool(settings.get("openwaApiKey")),
        "apiReady": api_ready(settings),
        "configured": configured,
    }


def map_template(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "name": row["name"],
        "body": row["body"],
        "metaTemplateName": row["meta_template_name"],
        "language": row["language"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


def _template_fields(body: Any) -> tuple[dict | None, str | None]:
    if not isinstance(body, dict):
        return None, "Dados inválidos."
    name = text(body.get("name"))
    content = text(body.get("body"))
    if not name:
        return None, "Dê um nome ao modelo."
    if not content:
        return None, "Escreva o texto da mensagem."
    if len(name) > 80:
        return None, "O nome do modelo é longo demais."
    if len(content) > MAX_BODY:
        return None, "A mensagem passa de 4096 caracteres."
    meta_name = text(body.get("metaTemplateName"))
    if meta_name and not META_NAME_RE.match(meta_name):
        return None, "O nome do modelo na Meta usa só letras minúsculas, números e _."
    language = text(body.get("language")) or "pt_BR"
    if not LANGUAGE_RE.match(language):
        return None, "Idioma inválido. Use, por exemplo, pt_BR."
    return {"name": name, "body": content, "meta_template_name": meta_name, "language": language}, None


async def graph_request(method: str, url: str, token: str, payload: dict | None = None) -> tuple[int, Any]:
    """Chamada à Graph API. Separada para os testes poderem substituir."""
    async with httpx.AsyncClient(timeout=20) as client:
        response = await client.request(
            method,
            url,
            json=payload,
            headers={"Authorization": f"Bearer {token}"},
        )
    try:
        data = response.json()
    except ValueError:
        data = {"raw": response.text[:500]}
    return response.status_code, data


async def openwa_request(method: str, url: str, api_key: str, payload: dict | None = None) -> tuple[int, Any]:
    """Chamada ao OpenWA local (header X-API-Key). Separada para os testes poderem substituir."""
    async with httpx.AsyncClient(timeout=60) as client:
        response = await client.request(method, url, json=payload, headers={"X-API-Key": api_key})
    try:
        data = response.json()
    except ValueError:
        data = {"raw": response.text[:500]}
    return response.status_code, data


def _openwa_error(status: int, data: Any) -> str:
    if status in (401, 403):
        return "O OpenWA recusou a chave da API. Confira a chave em Configurações, aba WhatsApp."
    if status == 404:
        return "O OpenWA não achou essa sessão. Confira o ID da sessão."
    message = data.get("message") if isinstance(data, dict) else None
    if isinstance(message, list):
        message = "; ".join(str(item) for item in message)
    return f"OpenWA recusou: {message}" if message else "O OpenWA recusou a chamada."


OPENWA_OFFLINE = "Não consegui falar com o OpenWA. Ele está aberto neste computador?"


def _graph_error(data: Any) -> str:
    if isinstance(data, dict) and isinstance(data.get("error"), dict):
        message = data["error"].get("message") or "erro desconhecido"
        code = data["error"].get("code")
        return f"WhatsApp recusou: {message}" + (f" (código {code})" if code else "")
    return "WhatsApp recusou a chamada."


# ------------------------------------------------------------------- rotas


@router.get("/api/whatsapp/settings")
def get_settings(conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)):
    settings = read_settings(conn, user["sub"])
    return {"settings": public_settings(settings or DEFAULT_SETTINGS, settings is not None)}


@router.put("/api/whatsapp/settings")
async def put_settings(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    provider = body.get("provider") if body.get("provider") in PROVIDERS else "web"
    phone_number_id = DIGITS_RE.sub("", str(body.get("phoneNumberId") or "")) or None
    business_account_id = DIGITS_RE.sub("", str(body.get("businessAccountId") or "")) or None
    api_version = text(body.get("apiVersion")) or DEFAULT_API_VERSION
    if not API_VERSION_RE.match(api_version):
        return error("Versão da API inválida. Use o formato v23.0.")
    country = DIGITS_RE.sub("", str(body.get("defaultCountryCode") or "55")) or "55"
    if len(country) > 3:
        return error("O DDI tem até 3 dígitos (Brasil = 55). O DDD vai no telefone do cliente.")
    owner = user["sub"]
    existing = read_settings(conn, owner)
    token = existing["accessToken"] if existing else None
    if isinstance(body.get("accessToken"), str) and body["accessToken"].strip():
        token = body["accessToken"].strip()[:1000]
    elif body.get("clearToken") is True:
        token = None
    if provider == "meta" and not phone_number_id:
        return error("Informe o ID do número de telefone (Phone number ID) da Meta.")
    openwa_url = clean_openwa_url(body.get("openwaUrl"))
    if openwa_url is None:
        return error("O endereço do OpenWA precisa ser local, por exemplo http://localhost:2785.")
    openwa_session = text(body.get("openwaSessionId")) or None
    if openwa_session and not OPENWA_SESSION_RE.match(openwa_session):
        return error("ID da sessão do OpenWA inválido.")
    openwa_key = existing["openwaApiKey"] if existing else None
    if isinstance(body.get("openwaApiKey"), str) and body["openwaApiKey"].strip():
        openwa_key = body["openwaApiKey"].strip()[:500]
    elif body.get("clearOpenwaKey") is True:
        openwa_key = None
    if provider == "openwa" and not openwa_session:
        return error("Informe o ID da sessão do OpenWA.")
    conn.execute(
        "INSERT INTO whatsapp_settings (owner_sub, provider, phone_number_id, business_account_id, "
        "api_version, default_country_code, access_token, openwa_url, openwa_session_id, openwa_api_key, "
        "updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) "
        "ON CONFLICT(owner_sub) DO UPDATE SET provider = excluded.provider, "
        "phone_number_id = excluded.phone_number_id, business_account_id = excluded.business_account_id, "
        "api_version = excluded.api_version, default_country_code = excluded.default_country_code, "
        "access_token = excluded.access_token, openwa_url = excluded.openwa_url, "
        "openwa_session_id = excluded.openwa_session_id, openwa_api_key = excluded.openwa_api_key, "
        "updated_at = excluded.updated_at",
        (owner, provider, phone_number_id, business_account_id, api_version, country, encrypt(token),
         openwa_url, openwa_session, encrypt(openwa_key), now_ms()),
    )
    settings = read_settings(conn, owner)
    return {"settings": public_settings(settings or DEFAULT_SETTINGS, True)}


@router.post("/api/whatsapp/test")
async def test_connection(conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)):
    settings = read_settings(conn, user["sub"])
    if settings and settings["provider"] == "openwa":
        if not api_ready(settings):
            return error("Salve o ID da sessão e a chave da API do OpenWA antes de testar.")
        url = f"{settings['openwaUrl']}/api/sessions/{settings['openwaSessionId']}"
        try:
            status, data = await openwa_request("GET", url, settings["openwaApiKey"])
        except httpx.HTTPError:
            return error(OPENWA_OFFLINE, 502)
        if status >= 400:
            return error(_openwa_error(status, data), 502)
        data = data if isinstance(data, dict) else {}
        restriction = data.get("restriction") if isinstance(data.get("restriction"), dict) else None
        return {
            "ok": True,
            "provider": "openwa",
            "sessionStatus": data.get("status"),
            "ready": data.get("status") == "ready",
            "phone": data.get("phone"),
            "pushName": data.get("pushName"),
            "restriction": restriction.get("kind") if restriction else None,
        }
    if not settings or not api_ready(settings):
        return error("Escolha a API oficial da Meta e salve o ID do número e o token antes de testar.")
    url = (
        f"{GRAPH_URL}/{settings['apiVersion']}/{settings['phoneNumberId']}"
        "?fields=display_phone_number,verified_name,quality_rating"
    )
    try:
        status, data = await graph_request("GET", url, settings["accessToken"])
    except httpx.HTTPError:
        return error("Não consegui falar com a Meta. Confira a internet e tente de novo.", 502)
    if status >= 400:
        return error(_graph_error(data), 502)
    return {
        "ok": True,
        "displayPhoneNumber": data.get("display_phone_number"),
        "verifiedName": data.get("verified_name"),
        "qualityRating": data.get("quality_rating"),
    }


@router.get("/api/whatsapp/templates")
def list_templates(conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)):
    rows = conn.execute(
        "SELECT id, name, body, meta_template_name, language, created_at, updated_at "
        "FROM whatsapp_templates WHERE owner_sub = ? ORDER BY name COLLATE NOCASE, id",
        (user["sub"],),
    ).fetchall()
    return {"templates": [map_template(row) for row in rows]}


@router.post("/api/whatsapp/templates")
async def create_template(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    fields, problem = _template_fields(await json_body(request))
    if problem:
        return error(problem)
    now = now_ms()
    template_id = new_id()
    conn.execute(
        "INSERT INTO whatsapp_templates (id, owner_sub, name, body, meta_template_name, language, "
        "created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        (template_id, user["sub"], fields["name"], fields["body"], fields["meta_template_name"],
         fields["language"], now, now),
    )
    row = conn.execute(
        "SELECT id, name, body, meta_template_name, language, created_at, updated_at "
        "FROM whatsapp_templates WHERE id = ?",
        (template_id,),
    ).fetchone()
    return JSONResponse({"template": map_template(row)}, status_code=201)


@router.patch("/api/whatsapp/templates/{template_id}")
async def update_template(
    template_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    fields, problem = _template_fields(await json_body(request))
    if problem:
        return error(problem)
    cursor = conn.execute(
        "UPDATE whatsapp_templates SET name = ?, body = ?, meta_template_name = ?, language = ?, "
        "updated_at = ? WHERE id = ? AND owner_sub = ?",
        (fields["name"], fields["body"], fields["meta_template_name"], fields["language"], now_ms(),
         template_id, user["sub"]),
    )
    if cursor.rowcount == 0:
        return error("Modelo não encontrado.", 404)
    return {"ok": True}


@router.delete("/api/whatsapp/templates/{template_id}")
def delete_template(
    template_id: str,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    conn.execute(
        "DELETE FROM whatsapp_templates WHERE id = ? AND owner_sub = ?", (template_id, user["sub"])
    )
    return {"ok": True}


@router.post("/api/whatsapp/send")
async def send_message(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    if body.get("confirm") is not True:
        return error("Confirme o envio na tela antes de mandar a mensagem.")
    owner = user["sub"]
    settings = read_settings(conn, owner)
    if not settings or not api_ready(settings):
        return error("A API do WhatsApp não está configurada. Use o WhatsApp Web ou configure em Configurações.")
    to = normalize_phone(body.get("to"), settings["defaultCountryCode"])
    if not to:
        return error("Telefone inválido. Use DDD + número.")
    template = None
    if text(body.get("templateId")):
        template = conn.execute(
            "SELECT id, name, body, meta_template_name, language FROM whatsapp_templates "
            "WHERE id = ? AND owner_sub = ?",
            (body["templateId"], owner),
        ).fetchone()
        if template is None:
            return error("Modelo não encontrado.", 404)
    message = text(body.get("body"))
    if settings["provider"] == "openwa":
        return await _send_openwa(conn, owner, settings, to, message, template, body)
    variables = body.get("variables") if isinstance(body.get("variables"), list) else []
    variables = [str(value)[:1000] for value in variables][:20]
    if template is not None and template["meta_template_name"]:
        payload: dict = {
            "messaging_product": "whatsapp",
            "to": to,
            "type": "template",
            "template": {"name": template["meta_template_name"], "language": {"code": template["language"]}},
        }
        if variables:
            payload["template"]["components"] = [
                {"type": "body", "parameters": [{"type": "text", "text": value} for value in variables]}
            ]
    else:
        if not message:
            return error("Escreva a mensagem.")
        if len(message) > MAX_BODY:
            return error("A mensagem passa de 4096 caracteres.")
        payload = {
            "messaging_product": "whatsapp",
            "to": to,
            "type": "text",
            "text": {"body": message, "preview_url": False},
        }
    url = f"{GRAPH_URL}/{settings['apiVersion']}/{settings['phoneNumberId']}/messages"
    log_id = new_id()
    status_text, provider_id, failure = "sent", None, None
    try:
        status, data = await graph_request("POST", url, settings["accessToken"], payload)
        if status >= 400:
            status_text, failure = "failed", _graph_error(data)
        else:
            messages = data.get("messages") if isinstance(data, dict) else None
            if isinstance(messages, list) and messages and isinstance(messages[0], dict):
                provider_id = messages[0].get("id")
    except httpx.HTTPError:
        status_text, failure = "failed", "Não consegui falar com a Meta. Confira a internet e tente de novo."
    conn.execute(
        "INSERT INTO whatsapp_messages (id, owner_sub, to_phone, body, template_id, quote_id, company_id, "
        "status, provider_message_id, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (log_id, owner, to, message, template["id"] if template is not None else None,
         text(body.get("quoteId")), text(body.get("companyId")), status_text, provider_id, failure, now_ms()),
    )
    if failure:
        return error(failure, 502)
    return {"ok": True, "messageId": provider_id}


async def _send_openwa(
    conn: sqlite3.Connection, owner: str, settings: dict, to: str, message: str | None, template: Any, body: dict
):
    """Envia texto pelo OpenWA local. Modelos da Meta não valem aqui: vai o texto da prévia."""
    if not message:
        return error("Escreva a mensagem.")
    if len(message) > MAX_BODY:
        return error("A mensagem passa de 4096 caracteres.")
    url = f"{settings['openwaUrl']}/api/sessions/{settings['openwaSessionId']}/messages/send-text"
    payload = {"chatId": f"{to}@c.us", "text": message}
    status_text, provider_id, failure = "sent", None, None
    try:
        status, data = await openwa_request("POST", url, settings["openwaApiKey"], payload)
        if status >= 400:
            status_text, failure = "failed", _openwa_error(status, data)
        elif isinstance(data, dict):
            provider_id = data.get("messageId")
    except httpx.HTTPError:
        status_text, failure = "failed", OPENWA_OFFLINE
    conn.execute(
        "INSERT INTO whatsapp_messages (id, owner_sub, to_phone, body, template_id, quote_id, company_id, "
        "status, provider_message_id, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (new_id(), owner, to, message, template["id"] if template is not None else None,
         text(body.get("quoteId")), text(body.get("companyId")), status_text, provider_id, failure, now_ms()),
    )
    if failure:
        return error(failure, 502)
    return {"ok": True, "messageId": provider_id}
