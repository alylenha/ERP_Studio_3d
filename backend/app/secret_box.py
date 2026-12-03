"""Criptografia de segredos guardados no banco (ex.: chave de API da IA).

Usa Fernet (AES-128-CBC + HMAC-SHA256) da biblioteca `cryptography`. A chave
vem de APP_SECRET_KEY ou de um arquivo `secret.key` criado ao lado do banco
(backend/data, fora do Git). Assim uma cópia do app.db sozinha não revela a
chave de API: é preciso também o secret.key.

Valores cifrados começam com "enc:v1:". Valores antigos em texto puro
continuam sendo lidos e são recifrados por `encrypt_legacy_ai_keys`.
Se a chave se perder, o segredo vira ilegível: basta cadastrá-lo de novo.
"""

from __future__ import annotations

import logging
import os
import sqlite3
import threading
from pathlib import Path

from .db import db_path

PREFIX = "enc:v1:"
logger = logging.getLogger("filamenta")
_lock = threading.Lock()
_cache: dict[str, object] = {}

try:  # Sem a dependência o app continua subindo, só não cifra.
    from cryptography.fernet import Fernet, InvalidToken
except ImportError:  # pragma: no cover - coberto pelo aviso no log
    Fernet = None  # type: ignore[assignment,misc]
    InvalidToken = Exception  # type: ignore[assignment,misc]


def key_path() -> Path:
    return db_path().parent / "secret.key"


def _load_key() -> bytes:
    env_key = (os.environ.get("APP_SECRET_KEY") or "").strip()
    if env_key:
        return env_key.encode("ascii")
    path = key_path()
    if path.is_file():
        return path.read_bytes().strip()
    path.parent.mkdir(parents=True, exist_ok=True)
    key = Fernet.generate_key()
    # O_EXCL: se outra thread/processo criou o arquivo primeiro, usa o dele.
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        return path.read_bytes().strip()
    with os.fdopen(fd, "wb") as handle:
        handle.write(key)
    logger.info("Chave de criptografia criada em %s (guarde junto com os backups).", path)
    return key


def _fernet():
    if Fernet is None:
        return None
    marker = f"{os.environ.get('APP_SECRET_KEY', '')}|{key_path()}"
    with _lock:
        cached = _cache.get(marker)
        if cached is None:
            cached = Fernet(_load_key())
            _cache.clear()
            _cache[marker] = cached
        return cached


def is_encrypted(value: str | None) -> bool:
    return isinstance(value, str) and value.startswith(PREFIX)


def encrypt(value: str | None) -> str | None:
    if not value:
        return None
    if is_encrypted(value):
        return value
    box = _fernet()
    if box is None:
        logger.warning("Pacote 'cryptography' ausente: segredo gravado sem criptografia.")
        return value
    return PREFIX + box.encrypt(value.encode("utf-8")).decode("ascii")


def decrypt(value: str | None) -> str | None:
    if not value:
        return None
    if not is_encrypted(value):
        return value  # formato antigo, em texto puro
    box = _fernet()
    if box is None:
        logger.warning("Pacote 'cryptography' ausente: não dá para ler o segredo cifrado.")
        return None
    try:
        return box.decrypt(value[len(PREFIX) :].encode("ascii")).decode("utf-8")
    except (InvalidToken, ValueError):
        logger.warning("Segredo cifrado com outra chave (secret.key trocado?); cadastre de novo.")
        return None


def encrypt_legacy_ai_keys(conn: sqlite3.Connection) -> int:
    """Cifra chaves de IA ainda em texto puro. Retorna quantas mudaram."""
    if Fernet is None:
        return 0
    rows = conn.execute(
        "SELECT owner_sub, api_key FROM ai_settings "
        "WHERE api_key IS NOT NULL AND api_key != '' AND api_key NOT LIKE ?",
        (PREFIX + "%",),
    ).fetchall()
    for row in rows:
        conn.execute(
            "UPDATE ai_settings SET api_key = ? WHERE owner_sub = ?",
            (encrypt(row["api_key"]), row["owner_sub"]),
        )
    return len(rows)
