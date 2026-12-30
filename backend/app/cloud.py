"""Execução na nuvem (Railway): travas de segurança e entrada dos dados do PC.

Nada aqui muda o uso local: tudo depende das variáveis que o próprio Railway
define no contêiner (RAILWAY_ENVIRONMENT_ID e RAILWAY_VOLUME_MOUNT_PATH).
"""

from __future__ import annotations

import os
import shutil
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

from .db import db_path

MIN_PASSWORD = 14
DATA_FOLDERS = ("product-photos", "product-files")


def on_railway() -> bool:
    return bool(os.environ.get("RAILWAY_ENVIRONMENT_ID") or os.environ.get("RAILWAY_ENVIRONMENT"))


def problems() -> list[str]:
    """O que impede o ERP de subir na nuvem (lista vazia = pode subir)."""
    found = []
    if len(os.environ.get("APP_AUTH_PASSWORD") or "") < MIN_PASSWORD:
        found.append(f"defina APP_AUTH_PASSWORD com pelo menos {MIN_PASSWORD} caracteres.")
    volume = os.environ.get("RAILWAY_VOLUME_MOUNT_PATH") or ""
    if not volume:
        found.append("crie um volume para o serviço; sem ele os dados somem a cada publicação.")
    elif not db_path().resolve().is_relative_to(Path(volume).resolve()):
        found.append(f"APP_DB precisa ficar dentro do volume ({volume}).")
    return found


def _check(path: Path) -> None:
    conn = sqlite3.connect(path)
    try:
        status = conn.execute("PRAGMA integrity_check").fetchone()[0]
        tables = {row[0] for row in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    finally:
        conn.close()
    if status != "ok" or not {"print_jobs", "quotes"} <= tables:
        raise ValueError(f"o arquivo {path} não é um banco íntegro do ERP.")


def import_pending() -> str | None:
    """Troca os dados pelos que estiverem em `<pasta do banco>/importar`.

    Roda antes de o servidor abrir o banco. A pasta só vale com o arquivo
    `PRONTO`, enviado por último, para nunca importar um envio pela metade.
    O que existia vai para `backups/pre-importacao-<data>`; nada é apagado.
    """
    base = db_path().parent
    source = base / "importar"
    if not (source / "PRONTO").is_file():
        return None
    _check(source / "app.db")

    stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    kept = base / "backups" / f"pre-importacao-{stamp}"
    kept.mkdir(parents=True)
    # -wal e -shm acompanham o banco antigo: ao lado do novo, corromperiam os dados.
    current = db_path().name
    for incoming, name in (
        (None, f"{current}-wal"),
        (None, f"{current}-shm"),
        ("app.db", current),
        ("secret.key", "secret.key"),
        *((folder, folder) for folder in DATA_FOLDERS),
    ):
        new = source / incoming if incoming else None
        if new is not None and not new.exists():
            continue
        if (base / name).exists():
            shutil.move(base / name, kept / name)
        if new is not None:
            shutil.move(new, base / name)
    shutil.move(source, kept / "importar")
    return str(kept)
