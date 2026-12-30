"""Aplicação FastAPI: API + arquivos estáticos do frontend.

Um único processo serve tudo: `/api/*` para a API e o build do Vite em
`dist/client` para a interface. Rode com:

    python run.py   (host e porta vêm de app.config.json / .env)

Para acesso fora do loopback, proteja com APP_AUTH_PASSWORD (HTTP Basic).
"""

from __future__ import annotations

import base64
import binascii
import logging
import os
import secrets
import sys
import time
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import urlsplit

from fastapi import FastAPI, Request
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from .auth import current_user
from .cloud import on_railway
from .db import get_db
from . import mercadolivre as ml_core
from .secret_box import encrypt_legacy_ai_keys
from .routers import (
    ai,
    alerts,
    backup,
    bank_imports,
    campaigns,
    cash,
    crm,
    extras,
    inventory,
    invoices,
    job_changes,
    jobs,
    kits,
    mercadolivre,
    gmail,
    payables,
    photos,
    pricing,
    product_files,
    products,
    quality,
    quotes,
    recurring,
    supplies,
    finished_stock,
    whatsapp,
)

ROOT = Path(__file__).resolve().parents[2]
CLIENT_DIR = (ROOT / "dist" / "client").resolve()

logger = logging.getLogger("filamenta")

# Nomes de arquivo gerados pelo Vite: o hash muda quando o conteúdo muda, então
# podem ser cacheados para sempre. O index.html nunca é cacheado.
ASSET_CACHE = "public, max-age=31536000, immutable"


@asynccontextmanager
async def lifespan(_: FastAPI):
    if (CLIENT_DIR / "index.html").is_file():
        logger.info("Interface servida de %s", CLIENT_DIR)
    else:
        logger.warning(
            "Build do frontend ausente em %s; apenas a API está disponível. "
            "Rode `npm run build`.",
            CLIENT_DIR,
        )
    try:
        with get_db() as conn:
            conn.execute("SELECT 1").fetchone()
            if encrypt_legacy_ai_keys(conn):
                logger.info("Chave de API da IA cifrada no banco.")
        logger.info("Banco SQLite pronto.")
    except Exception:  # noqa: BLE001 - o erro real aparece no log, não derruba a API
        logger.exception("Falha ao inicializar o banco de dados.")
    # Consulta periódica do Mercado Livre e avisos do ntfy. Desligável com
    # ML_SCHEDULER=0 (os testes não ligam o agendador).
    scheduler = None
    if os.environ.get("ML_SCHEDULER", "1") != "0" and "pytest" not in sys.modules:
        scheduler = ml_core.Scheduler(get_db)
        scheduler.start()
    yield
    if scheduler is not None:
        scheduler.stop()


app = FastAPI(
    title="web-app",
    docs_url=None,
    redoc_url=None,
    openapi_url=None,
    lifespan=lifespan,
)

app.add_middleware(GZipMiddleware, minimum_size=1024)


# Senha errada: depois de AUTH_MAX_FAILURES tentativas em AUTH_WINDOW_S segundos, o
# endereço espera AUTH_WINDOW_S antes de tentar de novo. Fica em memória: reiniciar o
# servidor zera a contagem.
AUTH_MAX_FAILURES = 10
AUTH_WINDOW_S = 300.0
_auth_failures: dict[str, list[float]] = {}


def _auth_wait(address: str) -> int:
    """Segundos que o endereço ainda precisa esperar (0 = liberado)."""
    now = time.monotonic()
    recent = [stamp for stamp in _auth_failures.get(address, []) if now - stamp < AUTH_WINDOW_S]
    if not recent:
        _auth_failures.pop(address, None)
        return 0
    _auth_failures[address] = recent
    if len(recent) < AUTH_MAX_FAILURES:
        return 0
    return max(1, int(AUTH_WINDOW_S - (now - recent[-1])))


def _auth_failed(address: str) -> None:
    if len(_auth_failures) > 5000:  # teto de memória sob ataque de muitos endereços
        _auth_failures.clear()
    _auth_failures.setdefault(address, []).append(time.monotonic())


def _client_address(request: Request) -> str:
    """Endereço de quem acessa, para contar as senhas erradas.

    No Railway toda conexão chega pelo proxy deles, que sobrescreve X-Real-IP
    com o endereço verdadeiro. Fora de lá o header é ignorado: qualquer um
    poderia inventá-lo para escapar do bloqueio.
    """
    if on_railway():
        real = request.headers.get("x-real-ip", "").strip()
        if real:
            return real
    return request.client.host if request.client else "?"


def _unauthorized() -> JSONResponse:
    return JSONResponse(
        {"error": "Autenticação necessária."},
        status_code=401,
        headers={
            "WWW-Authenticate": 'Basic realm="Filamenta", charset="UTF-8"',
            "Cache-Control": "no-store",
        },
    )


@app.middleware("http")
async def require_password(request: Request, call_next):
    """HTTP Basic opcional (APP_AUTH_PASSWORD).

    Vazio (padrão) = sem senha, comportamento original do app local. Definir a
    senha protege todo o sistema quando ele é exposto na rede. O healthcheck
    fica aberto para monitoramento e para o instalador.
    """
    expected = os.environ.get("APP_AUTH_PASSWORD") or ""
    if not expected or request.url.path == "/api/health":
        return await call_next(request)

    address = _client_address(request)
    wait = _auth_wait(address)
    if wait:
        return JSONResponse(
            {"error": "Muitas tentativas de senha. Espere alguns minutos e tente de novo."},
            status_code=429,
            headers={"Retry-After": str(wait), "Cache-Control": "no-store"},
        )
    header = request.headers.get("authorization", "")
    scheme, _, token = header.partition(" ")
    if scheme.lower() != "basic" or not token:
        return _unauthorized()
    try:
        decoded = base64.b64decode(token, validate=True).decode("utf-8")
    except (binascii.Error, UnicodeDecodeError):
        return _unauthorized()
    user, separator, password = decoded.partition(":")
    if not separator:
        return _unauthorized()

    expected_user = os.environ.get("APP_AUTH_USER") or "filamenta"
    if not (
        secrets.compare_digest(user.encode("utf-8"), expected_user.encode("utf-8"))
        and secrets.compare_digest(password.encode("utf-8"), expected.encode("utf-8"))
    ):
        _auth_failed(address)
        return _unauthorized()
    _auth_failures.pop(address, None)
    return await call_next(request)


UNSAFE_METHODS = {"POST", "PUT", "PATCH", "DELETE"}


def _is_cross_site(request: Request) -> bool:
    fetch_site = request.headers.get("sec-fetch-site")
    if fetch_site is not None:
        return fetch_site.strip().lower() == "cross-site"
    origin = request.headers.get("origin")
    if origin is None:
        return False
    if origin.strip().lower() == "null":
        return True
    origin_host = (urlsplit(origin).netloc or "").lower()
    allowed = {
        (request.headers.get("host") or "").lower(),
        (request.headers.get("x-forwarded-host") or "").split(",")[0].strip().lower(),
    }
    return origin_host not in allowed


@app.middleware("http")
async def block_cross_site_writes(request: Request, call_next):
    """Bloqueia gravações na API vindas de outro site (CSRF).

    O servidor escuta na rede local e, sem senha, aceita qualquer requisição;
    como o corpo é lido como JSON seja qual for o Content-Type, um site
    qualquer aberto no navegador poderia enviar um POST "text/plain" (que não
    passa por preflight) e criar ou apagar dados. Navegadores atuais mandam
    `Sec-Fetch-Site` (só "cross-site" é recusado), mas apenas para https e
    localhost: acessando por http://IP-da-rede o header não vem. Nesse caso
    vale o `Origin`, que precisa bater com o `Host`. Clientes sem nenhum dos
    dois (curl, scripts) seguem funcionando.
    """
    if (
        request.method in UNSAFE_METHODS
        and request.url.path.startswith("/api/")
        and _is_cross_site(request)
    ):
        return JSONResponse(
            {"error": "Requisição de outro site bloqueada."},
            status_code=403,
            headers={"Cache-Control": "no-store"},
        )
    return await call_next(request)


# Rotas que recebem arquivo (CSV) em vez de JSON.
UPLOAD_PREFIXES = ("/api/import/",)
UPLOAD_TYPES = ("text/csv", "text/plain", "application/vnd.ms-excel")


def _has_body(request: Request) -> bool:
    length = request.headers.get("content-length")
    if length is not None:
        return length.strip() not in ("", "0")
    return "transfer-encoding" in request.headers


@app.middleware("http")
async def require_json_body(request: Request, call_next):
    """Gravações com corpo precisam declarar JSON (defesa extra contra CSRF).

    Formulários HTML de outro site só conseguem mandar text/plain,
    form-urlencoded ou multipart; exigir application/json fecha essa porta
    mesmo se o navegador não mandar Sec-Fetch-Site nem Origin. A importação
    de CSV aceita os tipos de texto que os navegadores usam para arquivos.
    """
    path = request.url.path
    if request.method in UNSAFE_METHODS and path.startswith("/api/") and _has_body(request):
        content_type = (request.headers.get("content-type") or "").split(";")[0].strip().lower()
        allowed = content_type == "application/json"
        if not allowed and path.startswith(UPLOAD_PREFIXES):
            allowed = content_type in UPLOAD_TYPES or content_type == ""
        # Fotos de produto chegam como corpo binário image/* (força preflight).
        if not allowed and photos.UPLOAD_PATH.match(path):
            allowed = content_type in photos.UPLOAD_TYPES
        # Anexos da ficha técnica: octet-stream também força preflight.
        if not allowed and product_files.UPLOAD_PATH.match(path):
            allowed = content_type in product_files.UPLOAD_TYPES
        if not allowed:
            return JSONResponse(
                {"error": "Envie os dados como JSON (Content-Type: application/json)."},
                status_code=415,
                headers={"Cache-Control": "no-store"},
            )
    return await call_next(request)


@app.middleware("http")
async def response_headers(request: Request, call_next):
    response = await call_next(request)
    path = request.url.path

    if path.startswith("/api/"):
        # O arquivo de uma foto é imutável e já vem com cache próprio.
        if not (photos.FILE_PATH.match(path) and response.status_code < 400):
            response.headers["Cache-Control"] = "private, no-store"
    elif path.startswith("/assets/") and response.status_code < 400:
        response.headers["Cache-Control"] = ASSET_CACHE
    elif not response.headers.get("Cache-Control"):
        response.headers["Cache-Control"] = "no-cache"

    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Frame-Options", "SAMEORIGIN")
    response.headers.setdefault("Referrer-Policy", "same-origin")
    response.headers.setdefault("Cross-Origin-Opener-Policy", "same-origin")
    return response


@app.exception_handler(Exception)
async def unhandled_error(request: Request, error: Exception):
    logger.exception("Erro não tratado em %s %s", request.method, request.url.path)
    return JSONResponse(
        {"error": "Algo deu errado. Tente de novo."}, status_code=500
    )


@app.get("/api/health")
def health():
    try:
        with get_db() as conn:
            conn.execute("SELECT 1").fetchone()
    except Exception:  # noqa: BLE001 - resposta de saúde, detalhe vai para o log
        logger.exception("Healthcheck falhou ao consultar o banco.")
        return JSONResponse({"ok": False}, status_code=503)
    return {"ok": True}


@app.get("/api/session")
def session():
    return {"user": current_user(), "mode": "local", "database": True}


app.include_router(crm.router)
app.include_router(backup.router)
app.include_router(cash.router)
app.include_router(bank_imports.router)
app.include_router(invoices.router)
app.include_router(extras.router)
app.include_router(jobs.router)
app.include_router(job_changes.router)
app.include_router(inventory.router)
app.include_router(supplies.router)
app.include_router(finished_stock.router)
app.include_router(payables.router)
app.include_router(products.router)
app.include_router(pricing.router)
app.include_router(quotes.router)
app.include_router(recurring.router)
app.include_router(quality.router)
app.include_router(photos.router)
app.include_router(product_files.router)
app.include_router(kits.router)
app.include_router(campaigns.router)
app.include_router(ai.router)
app.include_router(alerts.router)
app.include_router(whatsapp.router)
app.include_router(mercadolivre.router)
app.include_router(gmail.router)


@app.api_route(
    "/api/{path:path}", methods=["GET", "POST", "PATCH", "DELETE", "PUT"]
)
def api_not_found(path: str):
    return JSONResponse({"error": "Endereço não encontrado."}, status_code=404)


def _is_public_file(path: str) -> bool:
    """Evita servir dotfiles (ex.: .assetsignore) pelo fallback da SPA."""
    parts = Path(path).parts
    return bool(path) and not any(part.startswith(".") for part in parts)


if (CLIENT_DIR / "index.html").is_file():
    assets = CLIENT_DIR / "assets"
    if assets.is_dir():
        app.mount("/assets", StaticFiles(directory=assets), name="assets")

    @app.get("/{path:path}")
    def spa(path: str):
        candidate = (CLIENT_DIR / path).resolve()
        if (
            _is_public_file(path)
            and candidate.is_file()
            and candidate.is_relative_to(CLIENT_DIR)
        ):
            return FileResponse(candidate)
        return FileResponse(CLIENT_DIR / "index.html")
