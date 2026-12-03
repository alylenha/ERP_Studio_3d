#!/usr/bin/env python3
"""Backup consistente do banco SQLite.

Usa a API de backup do SQLite, que é segura mesmo com o servidor rodando
(inclui o conteúdo do WAL). Os arquivos ficam em backend/data/backups e as
gerações mais antigas são removidas.

Uso:
    python scripts/backup.py                # mantém as 14 últimas cópias
    python scripts/backup.py --keep 30
    python scripts/backup.py --out D:\\backups
"""

from __future__ import annotations

import argparse
import shutil
import sqlite3
import sys
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))

from app.db import db_path  # noqa: E402


def fail(message: str) -> None:
    print(f"erro: {message}", file=sys.stderr)
    raise SystemExit(1)


def main() -> None:
    parser = argparse.ArgumentParser(description="Backup do banco SQLite do sistema.")
    parser.add_argument("--keep", type=int, default=14, help="quantas cópias manter (padrão 14)")
    parser.add_argument("--out", default=None, help="diretório de destino")
    args = parser.parse_args()

    if args.keep < 1:
        fail("--keep deve ser maior que zero.")

    source = db_path()
    if not source.is_file():
        fail(f"banco não encontrado em {source}. O servidor já rodou alguma vez?")

    destination_dir = Path(args.out).expanduser() if args.out else source.parent / "backups"
    destination_dir.mkdir(parents=True, exist_ok=True)

    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    destination = destination_dir / f"{source.stem}-{stamp}.db"

    with sqlite3.connect(source, timeout=30) as origin, sqlite3.connect(destination) as copy:
        origin.backup(copy)

    with sqlite3.connect(destination) as check:
        status = check.execute("PRAGMA quick_check").fetchone()[0]
    if status != "ok":
        destination.unlink(missing_ok=True)
        fail(f"backup corrompido (quick_check: {status}).")

    copies = sorted(
        destination_dir.glob(f"{source.stem}-*.db"),
        key=lambda path: path.stat().st_mtime,
        reverse=True,
    )
    for old in copies[args.keep :]:
        old.unlink(missing_ok=True)

    # A chave que cifra segredos do banco (ex.: chave de API da IA) precisa
    # acompanhar o backup; sem ela esses campos ficam ilegíveis na restauração.
    secret_key = source.parent / "secret.key"
    if secret_key.is_file():
        shutil.copy2(secret_key, destination_dir / "secret.key")

    size = destination.stat().st_size
    print(f"backup: {destination} ({size} bytes, {len(copies[:args.keep])} cópias mantidas)")


if __name__ == "__main__":
    main()
