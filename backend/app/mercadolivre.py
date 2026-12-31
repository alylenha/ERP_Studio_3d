"""Integração com o Mercado Livre e avisos pelo ntfy.

Como funciona (decidido com a Aly em 06/12/2026):

- O ERP roda no PC, então não recebe webhook. Ele CONSULTA a API do Mercado
  Livre a cada 4 horas (configurável), ao abrir e quando alguém aperta
  "Sincronizar agora". A consulta busca os pedidos alterados desde a última
  leitura (com 1 hora de folga), então nada se perde com o PC desligado.
- Pedido pago vira um job em "Pendentes" por item. Anúncio com vínculo leva o
  produto (filamento, gramas, horas, ficha); sem vínculo o job entra mesmo
  assim, sem ficha, e aparece em "Vincular produto". Envio Full não gera job.
- Pedido cancelado depois do job: o ERP só avisa. Quem cancela o job é a
  pessoa, pelo fluxo com motivo e trilha de auditoria.
- Avisos aos donos pelo ntfy (app no celular): urgentes na hora (cancelado,
  atrasado, despacho hoje/amanhã) e um resumo diário às 8h. Os avisos levam
  só pedido, produto, quantidade e prazo: nada de nome, endereço ou telefone
  do comprador.

Segredos (client secret, tokens, tópico do ntfy) ficam cifrados com
`secret_box`. O refresh token do Mercado Livre é de USO ÚNICO: toda renovação
passa pela mesma trava e o novo token é salvo antes de ser usado.

Fontes: developers.mercadolivre.com.br (autenticação, gerenciamento de vendas,
envios) e docs.ntfy.sh (publicar em JSON).
"""

from __future__ import annotations

import base64
import hashlib
import json
import logging
import secrets
import sqlite3
import threading
import time
from datetime import datetime, timedelta, timezone
from typing import Any, Callable
from urllib.parse import parse_qs, urlencode, urlsplit

import httpx

from .component_usage import copy_product_components
from .filament_usage import material_label
from .kits import job_product, production_parts
from .secret_box import decrypt, encrypt
from .routers._common import new_id, now_ms

logger = logging.getLogger("filamenta")

API_BASE = "https://api.mercadolibre.com"
AUTH_URL = "https://auth.mercadolivre.com.br/authorization"
DEFAULT_NTFY_SERVER = "https://ntfy.sh"
DEFAULT_INTERVAL_MIN = 240  # 4 horas (decisão da Aly)
MIN_INTERVAL_MIN = 15
MAX_INTERVAL_MIN = 24 * 60
DEFAULT_DIGEST_HOUR = 8
OVERLAP_MS = 60 * 60 * 1000  # relê a última hora: pedido alterado durante a consulta
FIRST_SYNC_DAYS = 3
PAGE_SIZE = 50
MAX_PAGES = 20
# Brasil sem horário de verão desde 2019: UTC-3 fixo evita depender do tzdata
# (que o Python do Windows não traz).
BR_TZ = timezone(timedelta(hours=-3))

# Trocado nos testes por httpx.MockTransport.
transport: httpx.BaseTransport | None = None
_sync_lock = threading.Lock()


class MLError(Exception):
    """Erro com mensagem pronta para a tela."""


# --------------------------------------------------------------- utilidades


def br_today(now: int | None = None) -> str:
    stamp = (now if now is not None else now_ms()) / 1000
    return datetime.fromtimestamp(stamp, BR_TZ).date().isoformat()


def br_hour(now: int | None = None) -> int:
    stamp = (now if now is not None else now_ms()) / 1000
    return datetime.fromtimestamp(stamp, BR_TZ).hour


def add_days(day: str, days: int) -> str:
    return (datetime.fromisoformat(day) + timedelta(days=days)).date().isoformat()


def day_label(day: str | None) -> str:
    if not day:
        return "sem prazo"
    try:
        parsed = datetime.fromisoformat(day)
    except ValueError:
        return day
    return parsed.strftime("%d/%m")


def iso_utc(ms: int) -> str:
    return datetime.fromtimestamp(ms / 1000, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000-00:00")


def parse_ms(value: Any) -> int | None:
    if not value or not isinstance(value, str):
        return None
    try:
        return int(datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp() * 1000)
    except ValueError:
        return None


def due_ms(day: str | None) -> int | None:
    """Limite de despacho (aaaa-mm-dd) como prazo do job: meia-noite de Brasília, em ms."""
    if not day:
        return None
    try:
        return int(datetime.fromisoformat(day[:10]).replace(tzinfo=BR_TZ).timestamp() * 1000)
    except ValueError:
        return None


def find_key(data: Any, key: str) -> Any:
    """Primeiro valor de `key` em qualquer nível (a resposta de envios muda de formato)."""
    if isinstance(data, dict):
        if key in data:
            return data[key]
        for value in data.values():
            found = find_key(value, key)
            if found is not None:
                return found
    elif isinstance(data, list):
        for value in data:
            found = find_key(value, key)
            if found is not None:
                return found
    return None


def handling_limit_of(shipment: Any) -> str | None:
    """Data-limite de despacho (`estimated_handling_limit`), só o dia."""
    value = find_key(shipment, "estimated_handling_limit")
    if isinstance(value, dict):
        value = value.get("date")
    if isinstance(value, str) and len(value) >= 10:
        return value[:10]
    return None


SHIPMENT_HEADERS = {"x-format-new": "true"}  # obrigatório nas consultas de shipments desde 10/2025


def deadline_of(conn: sqlite3.Connection, owner: str, shipment_id: str, shipment: dict | None, order: dict) -> str | None:
    """Prazo de despacho (dia, horário de Brasília).

    Fonte oficial: GET /shipments/{id}/sla → expected_date (o campo
    estimated_handling_limit foi depreciado em 05/2025). Sem SLA (Full,
    cancelado, ainda em fabricação), usa o antigo estimated_handling_limit se
    vier e, por fim, o fim do prazo de fabricação do pedido.
    """
    logistic = logistic_type_of(shipment) or ""
    status = (shipment or {}).get("status") or ""
    if shipment_id and logistic != "fulfillment" and status != "cancelled":
        try:
            sla = api_get(conn, owner, f"/shipments/{shipment_id}/sla")
            expected = sla.get("expected_date") if isinstance(sla, dict) else None
            if isinstance(expected, str) and len(expected) >= 10:
                return expected[:10]
        except MLError:
            logger.info("Mercado Livre: envio %s ainda sem SLA.", shipment_id)
    legacy = handling_limit_of(shipment)
    if legacy:
        return legacy
    ending = order.get("manufacturing_ending_date")
    if isinstance(ending, str) and len(ending) >= 10:
        return ending[:10]
    return None


def logistic_type_of(shipment: Any) -> str | None:
    if not isinstance(shipment, dict):
        return None
    value = shipment.get("logistic_type")
    if not value and isinstance(shipment.get("logistic"), dict):
        value = shipment["logistic"].get("type")
    return str(value) if value else None


# ------------------------------------------------------------- configurações


def read_settings(conn: sqlite3.Connection, owner: str) -> sqlite3.Row | None:
    return conn.execute("SELECT * FROM ml_settings WHERE owner_sub = ?", (owner,)).fetchone()


def ensure_settings(conn: sqlite3.Connection, owner: str) -> sqlite3.Row:
    row = read_settings(conn, owner)
    if row is None:
        now = now_ms()
        conn.execute(
            "INSERT INTO ml_settings (owner_sub, sync_interval_minutes, digest_hour, created_at, "
            "updated_at) VALUES (?, ?, ?, ?, ?)",
            (owner, DEFAULT_INTERVAL_MIN, DEFAULT_DIGEST_HOUR, now, now),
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
    conn.execute(
        f"UPDATE ml_settings SET {columns} WHERE owner_sub = ?", (*values.values(), owner)
    )


def public_settings(conn: sqlite3.Connection, owner: str) -> dict:
    row = ensure_settings(conn, owner)
    interval = int(row["sync_interval_minutes"] or DEFAULT_INTERVAL_MIN)
    last = row["last_sync_at"]
    return {
        "clientId": row["client_id"] or "",
        "hasClientSecret": bool(row["client_secret"]),
        "redirectUri": row["redirect_uri"] or "",
        "connected": bool(row["refresh_token"]),
        "sellerId": row["seller_id"],
        "sellerNickname": row["seller_nickname"],
        "enabled": bool(row["enabled"]),
        "intervalMinutes": interval,
        "lastSyncAt": last,
        "lastSyncError": row["last_sync_error"],
        "lastSyncCount": row["last_sync_count"],
        "nextSyncAt": (int(last) + interval * 60_000) if last and row["enabled"] else None,
        "ntfy": {
            "enabled": bool(row["ntfy_enabled"]),
            "server": row["ntfy_server"] or DEFAULT_NTFY_SERVER,
            # O tópico aparece na tela local: é o que os donos assinam no app.
            "topic": decrypt(row["ntfy_topic"]) or "",
            "hasToken": bool(row["ntfy_token"]),
            "digestHour": int(row["digest_hour"] if row["digest_hour"] is not None else DEFAULT_DIGEST_HOUR),
            "lastDigestDay": row["last_digest_day"],
        },
    }


# ------------------------------------------------------------------- OAuth


def _client() -> httpx.Client:
    return httpx.Client(timeout=20, transport=transport)


def _pkce_pair() -> tuple[str, str]:
    verifier = secrets.token_urlsafe(64)[:96]
    challenge = (
        base64.urlsafe_b64encode(hashlib.sha256(verifier.encode("ascii")).digest())
        .rstrip(b"=")
        .decode("ascii")
    )
    return verifier, challenge


def authorization_url(conn: sqlite3.Connection, owner: str) -> str:
    row = ensure_settings(conn, owner)
    if not row["client_id"] or not row["client_secret"] or not row["redirect_uri"]:
        raise MLError("Preencha o App ID, a chave secreta e a URL de retorno antes de conectar.")
    state = secrets.token_urlsafe(24)
    verifier, challenge = _pkce_pair()
    update_settings(conn, owner, oauth_state=state, code_verifier=encrypt(verifier))
    query = urlencode(
        {
            "response_type": "code",
            "client_id": row["client_id"],
            "redirect_uri": row["redirect_uri"],
            "state": state,
            "code_challenge": challenge,
            "code_challenge_method": "S256",
        }
    )
    return f"{AUTH_URL}?{query}"


def parse_code(raw: str) -> tuple[str | None, str | None]:
    """Aceita o código puro ou o endereço inteiro para onde o navegador voltou."""
    value = (raw or "").strip()
    if not value:
        return None, None
    if "code=" in value:
        query = parse_qs(urlsplit(value).query or value.split("?", 1)[-1])
        code = (query.get("code") or [None])[0]
        state = (query.get("state") or [None])[0]
        return code, state
    return value, None


def _token_request(data: dict) -> dict:
    try:
        with _client() as client:
            response = client.post(
                f"{API_BASE}/oauth/token",
                data=data,
                headers={"Accept": "application/json"},
            )
    except httpx.HTTPError as exc:
        raise MLError("Sem conexão com o Mercado Livre agora. Tente de novo mais tarde.") from exc
    try:
        body = response.json()
    except ValueError:
        body = {}
    if response.status_code != 200 or not body.get("access_token"):
        detail = body.get("message") or body.get("error") or f"HTTP {response.status_code}"
        raise MLError(f"O Mercado Livre recusou a autorização: {detail}")
    return body


def _save_tokens(conn: sqlite3.Connection, owner: str, body: dict) -> None:
    expires = int(body.get("expires_in") or 10800)
    values: dict[str, Any] = {
        "access_token": encrypt(body["access_token"]),
        # Margem de 5 min para não usar um token que vence no meio da consulta.
        "token_expires_at": now_ms() + max(60, expires - 300) * 1000,
    }
    if body.get("refresh_token"):
        values["refresh_token"] = encrypt(body["refresh_token"])
    if body.get("user_id"):
        values["seller_id"] = str(body["user_id"])
    update_settings(conn, owner, **values)
    conn.commit()  # o refresh token antigo já não vale: grava antes de qualquer outra coisa


def exchange_code(conn: sqlite3.Connection, owner: str, raw: str, state: str | None = None) -> dict:
    row = ensure_settings(conn, owner)
    code, url_state = parse_code(raw)
    if not code:
        raise MLError("Cole o código ou o endereço completo da página de retorno.")
    state = state or url_state
    if state and row["oauth_state"] and not secrets.compare_digest(state, row["oauth_state"]):
        raise MLError("Esse retorno não é desta conexão. Clique em Conectar de novo.")
    data = {
        "grant_type": "authorization_code",
        "client_id": row["client_id"],
        "client_secret": decrypt(row["client_secret"]) or "",
        "code": code,
        "redirect_uri": row["redirect_uri"],
    }
    verifier = decrypt(row["code_verifier"])
    if verifier:
        data["code_verifier"] = verifier
    body = _token_request(data)
    _save_tokens(conn, owner, body)
    update_settings(conn, owner, oauth_state=None, code_verifier=None, enabled=1, last_sync_error=None)
    try:
        me = api_get(conn, owner, "/users/me")
        update_settings(conn, owner, seller_id=str(me.get("id") or ""), seller_nickname=me.get("nickname"))
    except MLError:
        logger.warning("Mercado Livre: não deu para ler o apelido da conta.")
    return public_settings(conn, owner)


def access_token(conn: sqlite3.Connection, owner: str) -> str:
    row = ensure_settings(conn, owner)
    if not row["refresh_token"]:
        raise MLError("Conta do Mercado Livre não conectada.")
    token = decrypt(row["access_token"])
    if token and row["token_expires_at"] and int(row["token_expires_at"]) > now_ms():
        return token
    body = _token_request(
        {
            "grant_type": "refresh_token",
            "client_id": row["client_id"],
            "client_secret": decrypt(row["client_secret"]) or "",
            "refresh_token": decrypt(row["refresh_token"]) or "",
        }
    )
    _save_tokens(conn, owner, body)
    return body["access_token"]


def api_get(
    conn: sqlite3.Connection,
    owner: str,
    path: str,
    params: dict | None = None,
    extra_headers: dict | None = None,
) -> Any:
    token = access_token(conn, owner)
    headers = {"Authorization": f"Bearer {token}", "Accept": "application/json", **(extra_headers or {})}
    for attempt in range(4):
        with _client() as client:
            try:
                response = client.get(f"{API_BASE}{path}", params=params, headers=headers)
            except httpx.HTTPError as exc:
                raise MLError("Sem conexão com o Mercado Livre agora. Tente de novo mais tarde.") from exc
        if response.status_code == 429 and attempt < 3:
            # Backoff exponencial com jitter (recomendação da FAQ de rate limit).
            if transport is None:
                time.sleep(2**attempt + secrets.randbelow(1000) / 1000)
            continue
        break
    if response.status_code == 401:
        update_settings(conn, owner, access_token=None, token_expires_at=None)
        raise MLError("O Mercado Livre pediu nova autorização. Conecte a conta de novo.")
    if response.status_code >= 400:
        raise MLError(f"O Mercado Livre respondeu com erro {response.status_code} em {path}.")
    return response.json()


# --------------------------------------------------------------------- ntfy


def ntfy_publish(
    conn: sqlite3.Connection,
    owner: str,
    title: str,
    message: str,
    priority: int = 3,
    tags: list[str] | None = None,
    force: bool = False,
) -> bool:
    """Publica no ntfy (JSON). Falha não derruba a sincronização: só vai para o log."""
    row = ensure_settings(conn, owner)
    topic = decrypt(row["ntfy_topic"])
    if not topic or (not row["ntfy_enabled"] and not force):
        return False
    server = (row["ntfy_server"] or DEFAULT_NTFY_SERVER).rstrip("/")
    headers = {"Content-Type": "application/json"}
    token = decrypt(row["ntfy_token"])
    if token:
        headers["Authorization"] = f"Bearer {token}"
    payload = {
        "topic": topic,
        "title": title[:200],
        "message": message[:3500],
        "priority": max(1, min(5, int(priority))),
        "tags": tags or [],
    }
    try:
        with _client() as client:
            response = client.post(server + "/", content=json.dumps(payload), headers=headers)
    except httpx.HTTPError:
        logger.warning("ntfy: falha de rede ao enviar aviso.")
        return False
    if response.status_code >= 400:
        logger.warning("ntfy: aviso recusado (HTTP %s).", response.status_code)
        return False
    return True


def new_topic() -> str:
    # Nome longo e aleatório: no ntfy.sh público o nome do tópico é a senha.
    return "patoboia-" + secrets.token_urlsafe(24).replace("_", "x").replace("-", "y")


# ------------------------------------------------------------------ jobs


def find_link(conn: sqlite3.Connection, owner: str, item_id: str, variation_id: str) -> sqlite3.Row | None:
    row = conn.execute(
        "SELECT * FROM ml_listing_links WHERE owner_sub = ? AND item_id = ? AND variation_id = ?",
        (owner, item_id, variation_id),
    ).fetchone()
    if row is None and variation_id:
        row = conn.execute(
            "SELECT * FROM ml_listing_links WHERE owner_sub = ? AND item_id = ? AND variation_id = ''",
            (owner, item_id),
        ).fetchone()
    return row


def save_link(
    conn: sqlite3.Connection,
    owner: str,
    item_id: str,
    variation_id: str,
    product_id: str,
    pieces_per_unit: float,
    title: str | None,
    source: str = "manual",
) -> None:
    now = now_ms()
    conn.execute(
        "INSERT INTO ml_listing_links (id, owner_sub, item_id, variation_id, product_id, "
        "pieces_per_unit, title, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) "
        "ON CONFLICT(owner_sub, item_id, variation_id) DO UPDATE SET product_id = excluded.product_id, "
        "pieces_per_unit = excluded.pieces_per_unit, title = COALESCE(excluded.title, title), "
        "source = excluded.source, updated_at = excluded.updated_at",
        (new_id(), owner, item_id, variation_id, product_id, pieces_per_unit, title, source, now, now),
    )


def _product(conn: sqlite3.Connection, owner: str, product_id: str | None) -> sqlite3.Row | None:
    if not product_id:
        return None
    return conn.execute(
        "SELECT id, sku, material_id, weight_g, print_hours, cost_price FROM products "
        "WHERE id = ? AND owner_sub = ?",
        (product_id, owner),
    ).fetchone()


def apply_product_to_job(
    conn: sqlite3.Connection, owner: str, job_id: str, product: sqlite3.Row | dict, pieces: float, now: int
) -> None:
    """Dá ao job a ficha do produto (mesma conta de quotes.open_production_card)."""
    from .routers.jobs import copy_product_checklist

    material_id = product["material_id"]
    conn.execute(
        "UPDATE print_jobs SET product_id = ?, material_id = ?, material = ?, filament_used = ?, "
        "print_time = ?, cost_price = ?, updated_at = ? WHERE id = ? AND owner_sub = ?",
        (
            product["id"],
            material_id,
            material_label(conn, owner, material_id) if material_id else None,
            float(product["weight_g"] or 0) * pieces,
            float(product["print_hours"] or 0) * 60 * pieces,
            float(product["cost_price"] or 0) * pieces,
            now,
            job_id,
            owner,
        ),
    )
    copy_product_checklist(conn, owner, product["id"], job_id, now)
    copy_product_components(conn, owner, product["id"], job_id, now, pieces)


def create_jobs_for_order(conn: sqlite3.Connection, owner: str, order: dict, ml_row: sqlite3.Row, now: int) -> int:
    nickname = (order.get("buyer") or {}).get("nickname") or "comprador"
    order_id = str(order["id"])
    items = order.get("order_items") or []
    handling = ml_row["handling_limit"]
    urgent = bool(handling and handling <= add_days(br_today(now), 1))
    created = 0
    for entry in items:
        item = entry.get("item") or {}
        item_id = str(item.get("id") or "")
        variation_id = str(item.get("variation_id") or "")
        title = str(item.get("title") or "Item do Mercado Livre")
        quantity = float(entry.get("quantity") or 1)
        link = find_link(conn, owner, item_id, variation_id) if item_id else None
        product = _product(conn, owner, link["product_id"]) if link is not None else None
        sku = item.get("seller_sku") or item.get("seller_custom_field")
        if product is None and sku:
            # SKU igual ao do catálogo: vincula sozinho (dá para trocar na tela de vínculos).
            product = conn.execute(
                "SELECT id, sku, material_id, weight_g, print_hours, cost_price FROM products "
                "WHERE owner_sub = ? AND sku = ? LIMIT 1",
                (owner, str(sku)),
            ).fetchone()
            if product is not None and item_id:
                save_link(conn, owner, item_id, variation_id, product["id"], 1.0, title, "sku")
                link = find_link(conn, owner, item_id, variation_id)
        per_unit = float(link["pieces_per_unit"] or 1) if link is not None and product is not None else 1.0
        pieces = quantity * per_unit
        base = f"ML #{order_id} · {nickname}"
        name = base if len(items) == 1 else f"{base} · {title}"
        sell_price = float(entry.get("unit_price") or 0) * quantity
        parts = (
            production_parts(conn, owner, product["id"], pieces, sell_price)
            if product is not None
            else None
        )
        # Kit: um job por produto filho.
        works = [
            (f"{name} · {part['name']}", f"{title} · {part['name']} ×{part['pieces']:g}", part["pieces"],
             part["sell_price"], job_product(conn, owner, part["product_id"]))
            for part in parts or []
        ] or [(name, f"{title} ×{pieces:g}", pieces, sell_price, product)]
        for name, description, pieces, sell_price, product in works:
            job_id = new_id()
            conn.execute(
                "INSERT INTO print_jobs (id, owner_sub, name, description, status, stage, priority, "
                "material, material_id, filament_used, print_time, volume_used, final_weight, "
                "sell_price, cost_price, customer_name, company_id, product_id, quote_id, "
                "started_at, completed_at, created_at, updated_at, quantity, ml_order_id, ml_item_id, "
                "ml_variation_id, due_at) VALUES (?, ?, ?, ?, 'pending', 'pending', ?, NULL, NULL, 0, 0, 0, 0, "
                "?, 0, ?, NULL, NULL, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, ?)",
                (
                    job_id,
                    owner,
                    name[:200],
                    description[:400],
                    "high" if urgent else "normal",
                    sell_price,
                    f"ML · {nickname}"[:120],
                    now,
                    now,
                    pieces,
                    order_id,
                    item_id or None,
                    variation_id,
                    due_ms(handling),
                ),
            )
            if product is not None:
                apply_product_to_job(conn, owner, job_id, product, pieces, now)
            conn.execute(
                "INSERT INTO job_stage_events (id, owner_sub, print_job_id, from_stage, to_stage, "
                "entered_at, created_at) VALUES (?, ?, ?, NULL, 'pending', ?, ?)",
                (new_id(), owner, job_id, now, now),
            )
            created += 1
    return created


def link_open_jobs(conn: sqlite3.Connection, owner: str, item_id: str, variation_id: str) -> int:
    """Depois de vincular, os jobs ainda sem produto daquele anúncio recebem a ficha."""
    link = find_link(conn, owner, item_id, variation_id)
    if link is None:
        return 0
    product = _product(conn, owner, link["product_id"])
    if product is None:
        return 0
    rows = conn.execute(
        "SELECT id, name, quantity, sell_price FROM print_jobs WHERE owner_sub = ? AND ml_item_id = ? "
        "AND (ml_variation_id = ? OR ? = '') AND product_id IS NULL AND cancelled_at IS NULL "
        "AND stage != 'done'",
        (owner, item_id, variation_id, variation_id),
    ).fetchall()
    now = now_ms()
    for row in rows:
        # quantity do job = peças; sem vínculo era 1 peça por unidade vendida.
        pieces = float(row["quantity"] or 1) * float(link["pieces_per_unit"] or 1)
        title = link["title"] or "Item do Mercado Livre"
        conn.execute(
            "UPDATE print_jobs SET quantity = ?, description = ? WHERE id = ?",
            (pieces, f"{title} ×{pieces:g}"[:400], row["id"]),
        )
        parts = production_parts(conn, owner, product["id"], pieces, float(row["sell_price"] or 0))
        if not parts:
            apply_product_to_job(conn, owner, row["id"], product, pieces, now)
            continue
        # Kit: o job existente fica com o primeiro produto e os demais ganham um job cada.
        for index, part in enumerate(parts):
            job_id = row["id"]
            if index:
                job_id = new_id()
                conn.execute(
                    "INSERT INTO print_jobs (id, owner_sub, name, status, stage, priority, "
                    "customer_name, company_id, created_at, updated_at, ml_order_id, ml_item_id, "
                    "ml_variation_id, due_at, printer) SELECT ?, owner_sub, name, 'pending', "
                    "'pending', priority, customer_name, company_id, ?, ?, ml_order_id, ml_item_id, "
                    "ml_variation_id, due_at, printer "
                    "FROM print_jobs WHERE id = ?",
                    (job_id, now, now, row["id"]),
                )
                conn.execute(
                    "INSERT INTO job_stage_events (id, owner_sub, print_job_id, from_stage, "
                    "to_stage, entered_at, created_at) VALUES (?, ?, ?, NULL, 'pending', ?, ?)",
                    (new_id(), owner, job_id, now, now),
                )
            conn.execute(
                "UPDATE print_jobs SET name = ?, description = ?, quantity = ?, sell_price = ? "
                "WHERE id = ?",
                (
                    f"{row['name']} · {part['name']}"[:200],
                    f"{title} · {part['name']} ×{part['pieces']:g}"[:400],
                    part["pieces"],
                    part["sell_price"],
                    job_id,
                ),
            )
            child = job_product(conn, owner, part["product_id"])
            if child is not None:
                apply_product_to_job(conn, owner, job_id, child, part["pieces"], now)
    return len(rows)


# ------------------------------------------------------------ sincronização


def _order_summary(order: dict) -> str:
    parts = []
    for entry in order.get("order_items") or []:
        item = entry.get("item") or {}
        parts.append(f"{float(entry.get('quantity') or 1):g}× {item.get('title') or 'item'}")
    return ", ".join(parts) or "sem itens"


def upsert_order(
    conn: sqlite3.Connection, owner: str, order: dict, shipment: dict | None, now: int, deadline: str | None = None
) -> sqlite3.Row:
    order_id = str(order["id"])
    tags = order.get("tags") or []
    values = {
        "pack_id": str(order["pack_id"]) if order.get("pack_id") else None,
        "shipment_id": str((order.get("shipping") or {}).get("id") or "") or None,
        "status": order.get("status"),
        "buyer_id": str((order.get("buyer") or {}).get("id") or "") or None,
        "buyer_nickname": (order.get("buyer") or {}).get("nickname"),
        "total_amount": float(order.get("total_amount") or 0),
        "date_created": parse_ms(order.get("date_created")),
        "summary": _order_summary(order)[:500],
        "tags": ",".join(str(t) for t in tags)[:500],
    }
    if shipment is not None:
        values["logistic_type"] = logistic_type_of(shipment)
        values["shipment_status"] = shipment.get("status")
    if deadline:
        values["handling_limit"] = deadline
    existing = conn.execute(
        "SELECT id, handling_limit FROM ml_orders WHERE owner_sub = ? AND order_id = ?",
        (owner, order_id),
    ).fetchone()
    if existing is not None and deadline and deadline != existing["handling_limit"]:
        # O prazo do pedido mudou: acompanha nos jobs abertos, menos nos que tiveram
        # o prazo trocado à mão.
        conn.execute(
            "UPDATE print_jobs SET due_at = ?, updated_at = ? WHERE owner_sub = ? "
            "AND ml_order_id = ? AND cancelled_at IS NULL AND stage != 'done' "
            "AND (due_at IS NULL OR due_at = ?)",
            (due_ms(deadline), now, owner, order_id, due_ms(existing["handling_limit"])),
        )
    if existing is None:
        columns = ["id", "owner_sub", "order_id", *values.keys(), "created_at", "updated_at"]
        conn.execute(
            f"INSERT INTO ml_orders ({', '.join(columns)}) VALUES ({', '.join('?' for _ in columns)})",
            (new_id(), owner, order_id, *values.values(), now, now),
        )
    else:
        sets = ", ".join(f"{name} = ?" for name in values)
        conn.execute(
            f"UPDATE ml_orders SET {sets}, updated_at = ? WHERE id = ?",
            (*values.values(), now, existing["id"]),
        )
    row = conn.execute(
        "SELECT * FROM ml_orders WHERE owner_sub = ? AND order_id = ?", (owner, order_id)
    ).fetchone()
    assert row is not None
    return row


def _open_jobs_of(conn: sqlite3.Connection, owner: str, order_id: str) -> list[sqlite3.Row]:
    return conn.execute(
        "SELECT id, name, stage FROM print_jobs WHERE owner_sub = ? AND ml_order_id = ? "
        "AND cancelled_at IS NULL",
        (owner, order_id),
    ).fetchall()


def process_order(
    conn: sqlite3.Connection, owner: str, order: dict, now: int, notify: Callable, refresh: bool = False
) -> dict:
    """Grava o pedido, cria jobs quando pago e dispara os avisos urgentes."""
    result = {"jobs": 0, "new": False, "cancelled": False}
    order_id = str(order["id"])
    tags = [str(t) for t in order.get("tags") or []]
    before = conn.execute(
        "SELECT jobs_created, notified_cancel FROM ml_orders WHERE owner_sub = ? AND order_id = ?",
        (owner, order_id),
    ).fetchone()
    shipment = None
    shipping_id = (order.get("shipping") or {}).get("id")
    needs_shipment = order.get("status") == "paid" and (before is None or not before["jobs_created"])
    deadline = None
    if shipping_id and (needs_shipment or before is None or refresh):
        try:
            shipment = api_get(conn, owner, f"/shipments/{shipping_id}", extra_headers=SHIPMENT_HEADERS)
        except MLError:
            logger.warning("Mercado Livre: envio %s sem detalhes agora.", shipping_id)
        if shipment is not None:
            deadline = deadline_of(conn, owner, str(shipping_id), shipment, order)
    elif needs_shipment:
        deadline = deadline_of(conn, owner, "", None, order)
    row = upsert_order(conn, owner, order, shipment, now, deadline)

    fraud = "fraud_risk_detected" in tags
    cancelled = order.get("status") in {"cancelled", "invalid"} or fraud
    if order.get("status") == "paid" and not row["jobs_created"] and not fraud:
        if (row["logistic_type"] or "") == "fulfillment":
            conn.execute(
                "UPDATE ml_orders SET jobs_created = 1, skipped_reason = 'full' WHERE id = ?", (row["id"],)
            )
        else:
            created = create_jobs_for_order(conn, owner, order, row, now)
            conn.execute("UPDATE ml_orders SET jobs_created = 1 WHERE id = ?", (row["id"],))
            result["jobs"] = created
            result["new"] = True
            handling = row["handling_limit"]
            if handling and handling <= add_days(br_today(now), 1):
                when = "HOJE" if handling <= br_today(now) else "amanhã"
                notify(
                    f"Pedido ML #{order_id}: despachar {when}",
                    f"{row['summary']}. Prazo de despacho {day_label(handling)}. "
                    f"{created} job(s) em Pendentes.",
                    4,
                    ["package", "warning"],
                )
                conn.execute("UPDATE ml_orders SET notified_new = 1 WHERE id = ?", (row["id"],))
    if cancelled and row["jobs_created"] and not row["notified_cancel"]:
        jobs = _open_jobs_of(conn, owner, order_id)
        if jobs:
            reason = "com risco de fraude" if fraud else "cancelado"
            notify(
                f"Pedido ML #{order_id} {reason}",
                f"{row['summary']}. {len(jobs)} job(s) ainda abertos: cancele pela Produção (com motivo).",
                5,
                ["rotating_light"],
            )
        conn.execute("UPDATE ml_orders SET notified_cancel = 1 WHERE id = ?", (row["id"],))
        result["cancelled"] = True
    return result


def open_order_ids(conn: sqlite3.Connection, owner: str, limit: int = 60) -> list[str]:
    rows = conn.execute(
        "SELECT o.order_id FROM ml_orders o WHERE o.owner_sub = ? AND o.jobs_created = 1 "
        "AND COALESCE(o.skipped_reason, '') = '' AND o.notified_cancel = 0 "
        "AND COALESCE(o.shipment_status, '') NOT IN ('shipped', 'delivered', 'cancelled') "
        "AND EXISTS (SELECT 1 FROM print_jobs j WHERE j.owner_sub = o.owner_sub "
        "AND j.ml_order_id = o.order_id AND j.cancelled_at IS NULL) "
        "ORDER BY COALESCE(o.handling_limit, '9999') LIMIT ?",
        (owner, limit),
    ).fetchall()
    return [r["order_id"] for r in rows]


def fetch_orders(conn: sqlite3.Connection, owner: str, seller_id: str, since_ms: int) -> list[dict]:
    orders: list[dict] = []
    for page in range(MAX_PAGES):
        body = api_get(
            conn,
            owner,
            "/orders/search",
            {
                "seller": seller_id,
                "order.date_last_updated.from": iso_utc(since_ms),
                "sort": "date_asc",
                "limit": PAGE_SIZE,
                "offset": page * PAGE_SIZE,
            },
        )
        results = body.get("results") or []
        orders.extend(results)
        total = int((body.get("paging") or {}).get("total") or 0)
        if len(results) < PAGE_SIZE or (page + 1) * PAGE_SIZE >= total:
            break
    return orders


def sync(conn: sqlite3.Connection, owner: str, now: int | None = None, reason: str = "manual") -> dict:
    """Uma consulta completa. Trava por processo: manual e agendada não se cruzam."""
    if not _sync_lock.acquire(timeout=60):
        raise MLError("Já existe uma sincronização em andamento. Aguarde um minuto.")
    try:
        stamp = now if now is not None else now_ms()
        row = ensure_settings(conn, owner)
        if not row["refresh_token"]:
            raise MLError("Conecte a conta do Mercado Livre antes de sincronizar.")
        seller_id = row["seller_id"]
        if not seller_id:
            me = api_get(conn, owner, "/users/me")
            seller_id = str(me.get("id"))
            update_settings(conn, owner, seller_id=seller_id, seller_nickname=me.get("nickname"))
        since = int(row["last_sync_from"] or 0) - OVERLAP_MS
        if since <= 0:
            since = stamp - FIRST_SYNC_DAYS * 86_400_000

        def notify(title: str, message: str, priority: int, tags: list[str]) -> None:
            ntfy_publish(conn, owner, title, message, priority, tags)

        summary = {"orders": 0, "newOrders": 0, "jobs": 0, "cancelled": 0}
        try:
            orders = fetch_orders(conn, owner, seller_id, since)
            seen: set[str] = set()
            for order in orders:
                if not order.get("id"):
                    continue
                seen.add(str(order["id"]))
                result = process_order(conn, owner, order, stamp, notify)
                summary["orders"] += 1
                summary["jobs"] += result["jobs"]
                summary["newOrders"] += 1 if result["new"] else 0
                summary["cancelled"] += 1 if result["cancelled"] else 0
                conn.commit()
            # A busca do vendedor esconde pedidos cancelados, e o SLA pode mudar
            # até a véspera: pedidos com job aberto são relidos um a um.
            for order_id in open_order_ids(conn, owner):
                if order_id in seen:
                    continue
                try:
                    order = api_get(conn, owner, f"/orders/{order_id}")
                except MLError:
                    continue
                result = process_order(conn, owner, order, stamp, notify, refresh=True)
                summary["cancelled"] += 1 if result["cancelled"] else 0
                conn.commit()
        except MLError as exc:
            update_settings(conn, owner, last_sync_at=stamp, last_sync_error=str(exc))
            conn.commit()
            raise
        update_settings(
            conn,
            owner,
            last_sync_at=stamp,
            last_sync_from=stamp,
            last_sync_error=None,
            last_sync_count=summary["newOrders"],
        )
        conn.commit()
        logger.info("Mercado Livre (%s): %s", reason, summary)
        return summary
    finally:
        _sync_lock.release()


# ---------------------------------------------------------- prazos e resumo


def open_orders(conn: sqlite3.Connection, owner: str) -> list[dict]:
    """Pedidos com job ainda aberto (fora de Finalizados), com o prazo de despacho."""
    rows = conn.execute(
        "SELECT o.*, "
        "(SELECT COUNT(*) FROM print_jobs j WHERE j.owner_sub = o.owner_sub AND j.ml_order_id = o.order_id "
        " AND j.cancelled_at IS NULL AND j.stage != 'done') AS open_jobs, "
        "(SELECT COUNT(*) FROM print_jobs j WHERE j.owner_sub = o.owner_sub AND j.ml_order_id = o.order_id "
        " AND j.cancelled_at IS NULL AND j.product_id IS NULL) AS unlinked_jobs "
        "FROM ml_orders o WHERE o.owner_sub = ? AND o.jobs_created = 1 "
        "AND COALESCE(o.skipped_reason, '') = '' ORDER BY COALESCE(o.handling_limit, '9999'), o.date_created",
        (owner,),
    ).fetchall()
    result = []
    for row in rows:
        if not row["open_jobs"]:
            continue
        result.append(
            {
                "orderId": row["order_id"],
                "packId": row["pack_id"],
                "status": row["status"],
                "buyer": row["buyer_nickname"],
                "summary": row["summary"],
                "handlingLimit": row["handling_limit"],
                "logisticType": row["logistic_type"],
                "shipmentStatus": row["shipment_status"],
                "openJobs": int(row["open_jobs"] or 0),
                "unlinkedJobs": int(row["unlinked_jobs"] or 0),
                "fraud": "fraud_risk_detected" in (row["tags"] or ""),
            }
        )
    return result


def deadline_buckets(orders: list[dict], today: str) -> dict[str, list[dict]]:
    tomorrow = add_days(today, 1)
    week = add_days(today, 7)
    buckets: dict[str, list[dict]] = {"late": [], "today": [], "tomorrow": [], "week": [], "cancelled": []}
    for order in orders:
        if order["status"] in {"cancelled", "invalid"} or order["fraud"]:
            buckets["cancelled"].append(order)
            continue
        if order["shipmentStatus"] in {"shipped", "delivered"}:
            continue
        limit = order["handlingLimit"]
        if not limit:
            continue
        if limit < today:
            buckets["late"].append(order)
        elif limit == today:
            buckets["today"].append(order)
        elif limit == tomorrow:
            buckets["tomorrow"].append(order)
        elif limit <= week:
            buckets["week"].append(order)
    return buckets


def unlinked_items(conn: sqlite3.Connection, owner: str) -> list[dict]:
    rows = conn.execute(
        "SELECT ml_item_id, COALESCE(ml_variation_id, '') AS variation_id, MIN(description) AS description, "
        "COUNT(*) AS jobs FROM print_jobs WHERE owner_sub = ? AND ml_item_id IS NOT NULL "
        "AND product_id IS NULL AND cancelled_at IS NULL GROUP BY ml_item_id, COALESCE(ml_variation_id, '') "
        "ORDER BY MIN(created_at)",
        (owner,),
    ).fetchall()
    result = []
    for row in rows:
        title = (row["description"] or "").rsplit(" ×", 1)[0]
        result.append(
            {"itemId": row["ml_item_id"], "variationId": row["variation_id"], "title": title, "jobs": row["jobs"]}
        )
    return result


def _line(order: dict) -> str:
    return f"#{order['orderId']} · {order['summary']} · despachar {day_label(order['handlingLimit'])}"


def send_late_alerts(conn: sqlite3.Connection, owner: str, now: int) -> int:
    """Atrasados: aviso urgente uma vez por dia."""
    today = br_today(now)
    buckets = deadline_buckets(open_orders(conn, owner), today)
    sent = 0
    for order in buckets["late"]:
        row = conn.execute(
            "SELECT id, notified_deadline FROM ml_orders WHERE owner_sub = ? AND order_id = ?",
            (owner, order["orderId"]),
        ).fetchone()
        if row is None or row["notified_deadline"] == today:
            continue
        ntfy_publish(
            conn,
            owner,
            f"Pedido ML #{order['orderId']} ATRASADO",
            f"{order['summary']}. O prazo de despacho era {day_label(order['handlingLimit'])}.",
            5,
            ["rotating_light"],
        )
        conn.execute("UPDATE ml_orders SET notified_deadline = ? WHERE id = ?", (today, row["id"]))
        sent += 1
    return sent


def digest_text(conn: sqlite3.Connection, owner: str, now: int) -> str:
    today = br_today(now)
    buckets = deadline_buckets(open_orders(conn, owner), today)
    since = now - 86_400_000
    new = conn.execute(
        "SELECT order_id, summary, handling_limit FROM ml_orders WHERE owner_sub = ? AND jobs_created = 1 "
        "AND COALESCE(skipped_reason, '') = '' AND created_at >= ? ORDER BY created_at",
        (owner, since),
    ).fetchall()
    lines: list[str] = []
    if new:
        lines.append(f"Novos nas últimas 24 h ({len(new)}):")
        lines += [f"• #{r['order_id']} · {r['summary']} · despachar {day_label(r['handling_limit'])}" for r in new]
    for key, label in (
        ("late", "ATRASADOS"),
        ("today", "Despachar hoje"),
        ("tomorrow", "Despachar amanhã"),
        ("week", "Próximos 7 dias"),
        ("cancelled", "Cancelados com job aberto"),
    ):
        if buckets[key]:
            lines.append(f"{label} ({len(buckets[key])}):")
            lines += [f"• {_line(order)}" for order in buckets[key]]
    unlinked = unlinked_items(conn, owner)
    if unlinked:
        lines.append(f"Anúncios sem produto vinculado ({len(unlinked)}): vincular em Configurações › Mercado Livre.")
    return "\n".join(lines) if lines else "Nenhum pedido do Mercado Livre pendente. Tudo em dia."


def send_digest(conn: sqlite3.Connection, owner: str, now: int, force: bool = False) -> bool:
    ok = ntfy_publish(
        conn, owner, "Resumo do dia · Mercado Livre", digest_text(conn, owner, now), 2, ["clipboard"], force
    )
    if ok:
        update_settings(conn, owner, last_digest_day=br_today(now))
    return ok


# --------------------------------------------------------------- agendador


def tick(conn: sqlite3.Connection, owner: str, now: int | None = None) -> dict:
    """Um passo do agendador: consulta se venceu o intervalo e manda o resumo das 8h."""
    stamp = now if now is not None else now_ms()
    row = ensure_settings(conn, owner)
    done = {"synced": False, "digest": False, "late": 0}
    if not row["enabled"] or not row["refresh_token"]:
        return done
    interval = int(row["sync_interval_minutes"] or DEFAULT_INTERVAL_MIN) * 60_000
    digest_hour = int(row["digest_hour"] if row["digest_hour"] is not None else DEFAULT_DIGEST_HOUR)
    digest_due = (
        bool(row["ntfy_enabled"])
        and row["last_digest_day"] != br_today(stamp)
        and br_hour(stamp) >= digest_hour
    )
    if digest_due or not row["last_sync_at"] or stamp - int(row["last_sync_at"]) >= interval:
        try:
            sync(conn, owner, stamp, "agendada")
            done["synced"] = True
        except MLError as exc:
            logger.warning("Mercado Livre: consulta agendada falhou: %s", exc)
    if digest_due:
        done["digest"] = send_digest(conn, owner, stamp)
    if row["ntfy_enabled"]:
        done["late"] = send_late_alerts(conn, owner, stamp)
    conn.commit()
    return done


class Scheduler:
    """Thread do servidor local: acorda a cada minuto e chama `tick`."""

    def __init__(self, get_db: Callable, period_s: int = 60):
        self._get_db = get_db
        self._period = period_s
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        if self._thread is not None:
            return
        self._thread = threading.Thread(target=self._run, name="mercadolivre", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()

    def _run(self) -> None:
        # Espera o servidor terminar de subir antes da primeira consulta.
        self._stop.wait(20)
        while not self._stop.is_set():
            try:
                with self._get_db() as conn:
                    owners = [
                        r["owner_sub"]
                        for r in conn.execute("SELECT owner_sub FROM ml_settings WHERE enabled = 1")
                    ]
                    for owner in owners:
                        tick(conn, owner)
            except Exception:  # noqa: BLE001 - o agendador não pode morrer
                logger.exception("Mercado Livre: erro no agendador.")
            # Aviso de e-mail de venda (Gmail): independe da API do ML estar ligada.
            try:
                from . import gmail_alerts

                with self._get_db() as conn:
                    gmail_alerts.tick_all(conn)
            except Exception:  # noqa: BLE001
                logger.exception("Gmail: erro no agendador.")
            self._stop.wait(self._period)
