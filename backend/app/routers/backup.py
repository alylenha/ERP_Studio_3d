"""Cópia dos dados em um .zip, para guardar fora do servidor."""

from __future__ import annotations

import os
import sqlite3
import tempfile
import zipfile
from datetime import datetime, timezone
from pathlib import Path

from fastapi import APIRouter
from fastapi.responses import FileResponse
from starlette.background import BackgroundTask

from ..cloud import DATA_FOLDERS
from ..db import db_path
from ._common import error

router = APIRouter()


@router.get("/api/backup/download")
def download_backup():
    """Banco, fotos e anexos. Só existe com senha de acesso configurada.

    O secret.key fica de fora de propósito: junto do banco ele abriria as
    chaves de API cifradas. A cópia dele está no PC, em backend/data.
    """
    if not (os.environ.get("APP_AUTH_PASSWORD") or ""):
        return error("Defina a senha de acesso para baixar o backup.", 403)

    base = db_path().parent
    handle, name = tempfile.mkstemp(suffix=".zip")
    os.close(handle)
    target = Path(name)
    try:
        with tempfile.TemporaryDirectory() as folder:
            copy_path = Path(folder) / "app.db"
            origin = sqlite3.connect(db_path(), timeout=30)
            copy = sqlite3.connect(copy_path)
            try:
                origin.backup(copy)
            finally:
                copy.close()
                origin.close()
            with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as package:
                package.write(copy_path, "app.db")
                for data_folder in DATA_FOLDERS:
                    for file in sorted((base / data_folder).rglob("*")):
                        if file.is_file():
                            package.write(file, file.relative_to(base).as_posix())
    except BaseException:
        target.unlink(missing_ok=True)
        raise
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    return FileResponse(
        target,
        media_type="application/zip",
        filename=f"erp-patoboia-{stamp}.zip",
        background=BackgroundTask(target.unlink, missing_ok=True),
    )
