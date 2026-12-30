"""Copia os dados do ERP para uma pasta, pronta para enviar ao volume da nuvem.

Uso: python copiar_dados.py <pasta de destino>

O banco é copiado pela API de backup do SQLite: vale mesmo com o ERP aberto.
"""

import os
import shutil
import sqlite3
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "backend"))
from app.config import load_env  # noqa: E402

load_env()
from app.cloud import DATA_FOLDERS  # noqa: E402
from app.db import db_path  # noqa: E402

source = db_path()
if not source.is_file():
    raise SystemExit(f"banco não encontrado em {source}.")
target = Path(sys.argv[1])
target.mkdir(parents=True)

origin = sqlite3.connect(source, timeout=30)
copy = sqlite3.connect(target / "app.db")
try:
    origin.backup(copy)
    status = copy.execute("PRAGMA integrity_check").fetchone()[0]
    owners = {row[0] for row in copy.execute("SELECT DISTINCT owner_sub FROM quotes")}
finally:
    copy.close()
    origin.close()
if status != "ok":
    raise SystemExit(f"a cópia do banco saiu com defeito: {status}.")
# Os registros pertencem ao APP_USER_ID; outro valor na nuvem esconderia tudo.
user = os.environ.get("APP_USER_ID") or "local"
if owners and user not in owners:
    raise SystemExit("APP_USER_ID do .env não é o dono dos orçamentos do banco.")

if (source.parent / "secret.key").is_file():
    shutil.copy2(source.parent / "secret.key", target / "secret.key")
for folder in DATA_FOLDERS:
    if (source.parent / folder).is_dir():
        shutil.copytree(source.parent / folder, target / folder)
print("Cópia dos dados pronta e conferida.")
