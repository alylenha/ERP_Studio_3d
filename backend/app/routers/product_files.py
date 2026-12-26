"""Anexos da ficha técnica do produto (modelo 3D, projeto do fatiador, PDF...).

O arquivo vai para `<pasta do banco>/product-files/` com nome gerado aqui
(uuid + extensão permitida), nunca com o nome enviado pelo navegador; o nome
original fica só no banco. O upload chega como corpo binário
`application/octet-stream` (ver `require_json_body` em main.py), que exige
preflight de outro site. O download é sempre "salvar como": nada do que foi
enviado é aberto como página do ERP.
"""

from __future__ import annotations

import re
import sqlite3
from pathlib import Path

from fastapi import APIRouter, Depends, Request
from fastapi.responses import FileResponse, JSONResponse

from ..auth import current_user
from ..db import db_dep, db_path
from ._common import error, new_id, now_ms

router = APIRouter()

MAX_BYTES = 200 * 1024 * 1024
MAX_PER_PRODUCT = 40
UPLOAD_PATH = re.compile(r"^/api/products/[^/]+/files$")
UPLOAD_TYPES = ("application/octet-stream",)
# Só tipos de arquivo de trabalho: nada executável nem HTML/SVG com script.
EXTENSIONS = frozenset(
    "stl 3mf step stp obj amf iges igs ply gcode bgcode f3d f3z fcstd blend scad skp dxf dwg "
    "pdf jpg jpeg png webp gif heic txt md csv doc docx xls xlsx odt ods ppt pptx "
    "zip rar 7z mp4 mov".split()
)
STORED_NAME = re.compile(r"^[0-9a-f-]{36}\.[a-z0-9]{2,6}$")

FILE_COLUMNS = "id, product_id, version, stored_name, original_name, size_bytes, created_at"


def files_dir() -> Path:
    """Pasta dos anexos, ao lado do banco (segue APP_DB, inclusive nos testes)."""
    return db_path().parent / "product-files"


def map_file(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "productId": row["product_id"],
        "version": row["version"],
        "name": row["original_name"],
        "sizeBytes": row["size_bytes"],
        "url": f"/api/product-files/{row['id']}/file",
        "createdAt": row["created_at"],
    }


def _clean_name(raw: str | None) -> str:
    """Último pedaço do caminho, sem caracteres de controle, preservando a extensão."""
    name = re.split(r"[\\/]", raw or "")[-1]
    name = "".join(char for char in name if char.isprintable()).strip()
    if len(name) > 160:
        stem, dot, extension = name.rpartition(".")
        name = f"{stem[:150]}{dot}{extension[:9]}" if dot else name[:160]
    return name


def _remove_file(stored_name: str) -> None:
    if STORED_NAME.match(stored_name or ""):
        (files_dir() / stored_name).unlink(missing_ok=True)


def delete_product_files(conn: sqlite3.Connection, owner: str, product_id: str) -> None:
    """Usado ao excluir o produto: some com os registros e com os arquivos."""
    rows = conn.execute(
        "SELECT stored_name FROM product_files WHERE owner_sub = ? AND product_id = ?",
        (owner, product_id),
    ).fetchall()
    conn.execute(
        "DELETE FROM product_files WHERE owner_sub = ? AND product_id = ?", (owner, product_id)
    )
    for row in rows:
        _remove_file(row["stored_name"])


def _get_file(conn: sqlite3.Connection, owner: str, file_id: str) -> sqlite3.Row | None:
    return conn.execute(
        f"SELECT {FILE_COLUMNS} FROM product_files WHERE id = ? AND owner_sub = ?",
        (file_id, owner),
    ).fetchone()


@router.get("/api/product-files")
def list_files(
    product_id: str,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    rows = conn.execute(
        f"SELECT {FILE_COLUMNS} FROM product_files WHERE owner_sub = ? AND product_id = ? "
        "ORDER BY created_at DESC, id",
        (user["sub"], product_id),
    ).fetchall()
    return {"product_files": [map_file(row) for row in rows]}


@router.post("/api/products/{product_id}/files")
async def upload_file(
    product_id: str,
    request: Request,
    name: str | None = None,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    owner = user["sub"]
    product = conn.execute(
        "SELECT current_version FROM products WHERE id = ? AND owner_sub = ?", (product_id, owner)
    ).fetchone()
    if product is None:
        return error("Produto não encontrado.", 404)
    original = _clean_name(name)
    extension = original.rpartition(".")[2].lower() if "." in original else ""
    if extension not in EXTENSIONS:
        return error(
            "Tipo de arquivo não aceito. Use STL, 3MF, STEP, G-code, PDF, imagem, planilha, "
            "documento ou ZIP.",
            415,
        )
    count = conn.execute(
        "SELECT COUNT(*) AS total FROM product_files WHERE owner_sub = ? AND product_id = ?",
        (owner, product_id),
    ).fetchone()["total"]
    if count >= MAX_PER_PRODUCT:
        return error(f"Limite de {MAX_PER_PRODUCT} anexos por produto atingido.", 409)

    too_big = f"O arquivo passa de {MAX_BYTES // (1024 * 1024)} MB."
    declared = (request.headers.get("content-length") or "").strip()
    if declared.isdigit() and int(declared) > MAX_BYTES:
        return error(too_big, 413)

    file_id = new_id()
    stored_name = f"{file_id}.{extension}"
    folder = files_dir()
    folder.mkdir(parents=True, exist_ok=True)
    target = folder / stored_name
    size = 0
    saved = False
    try:
        # Direto para o disco: um projeto grande não ocupa a memória do servidor.
        with target.open("wb") as output:
            async for chunk in request.stream():
                size += len(chunk)
                if size > MAX_BYTES:
                    return error(too_big, 413)
                output.write(chunk)
        if not size:
            return error("Nenhum arquivo recebido.")
        conn.execute(
            "INSERT INTO product_files (id, owner_sub, product_id, version, stored_name, "
            "original_name, size_bytes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (
                file_id,
                owner,
                product_id,
                product["current_version"],
                stored_name,
                original,
                size,
                now_ms(),
            ),
        )
        saved = True
    finally:
        # Recusa, erro ou envio interrompido não deixam arquivo órfão.
        if not saved:
            target.unlink(missing_ok=True)
    return JSONResponse(
        {"product_file": map_file(_get_file(conn, owner, file_id))}, status_code=201
    )


@router.get("/api/product-files/{file_id}/file")
def download_file(
    file_id: str,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    row = _get_file(conn, user["sub"], file_id)
    if row is None or not STORED_NAME.match(row["stored_name"] or ""):
        return error("Anexo não encontrado.", 404)
    path = files_dir() / row["stored_name"]
    if not path.is_file():
        return error("O arquivo do anexo não foi encontrado no disco.", 404)
    return FileResponse(
        path, media_type="application/octet-stream", filename=row["original_name"]
    )


@router.delete("/api/product-files/{file_id}")
def delete_file(
    file_id: str,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    owner = user["sub"]
    row = _get_file(conn, owner, file_id)
    if row is None:
        return error("Anexo não encontrado.", 404)
    conn.execute("DELETE FROM product_files WHERE id = ? AND owner_sub = ?", (file_id, owner))
    # O arquivo sai do disco; o backup espelhado guarda uma cópia.
    _remove_file(row["stored_name"])
    return {"ok": True}
