"""Fotos dos produtos: conjunto de imagens por finalidade (comercial/produção).

O arquivo vai para `<pasta do banco>/product-photos/` com nome gerado aqui
(uuid + extensão do tipo validado), nunca com o nome enviado pelo navegador.
O banco guarda só os metadados. O upload chega como corpo binário com
`Content-Type: image/...` (ver `require_json_body` em main.py): assim não
depende de python-multipart e continua exigindo preflight de outro site.
"""

from __future__ import annotations

import re
import sqlite3
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, Request
from fastapi.responses import FileResponse, JSONResponse

from ..auth import current_user
from ..db import db_dep, db_path
from ._common import error, json_body, new_id, now_ms, text

router = APIRouter()

PURPOSES = ("commercial", "production")
MAX_BYTES = 15 * 1024 * 1024
MAX_PER_PRODUCT = 60
UPLOAD_PATH = re.compile(r"^/api/products/[^/]+/photos$")
FILE_PATH = re.compile(r"^/api/product-photos/[^/]+/file$")
UPLOAD_TYPES = ("image/jpeg", "image/png", "image/webp", "image/gif")
EXTENSIONS = {"image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif"}
STORED_NAME = re.compile(r"^[0-9a-f-]{36}\.(jpg|png|webp|gif)$")

PHOTO_COLUMNS = (
    "id, product_id, purpose, stored_name, original_name, mime, size_bytes, caption, "
    "is_cover, position, created_at, updated_at"
)


def photos_dir() -> Path:
    """Pasta das fotos, ao lado do banco (segue APP_DB, inclusive nos testes)."""
    return db_path().parent / "product-photos"


def sniff_mime(data: bytes) -> str | None:
    """Tipo real pelos primeiros bytes; o Content-Type do navegador não basta."""
    if data[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    return None


def _is_heic(data: bytes) -> bool:
    return data[4:8] == b"ftyp" and data[8:12] in (b"heic", b"heix", b"mif1", b"msf1", b"hevc")


def map_photo(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "productId": row["product_id"],
        "purpose": row["purpose"],
        "originalName": row["original_name"],
        "mime": row["mime"],
        "sizeBytes": row["size_bytes"],
        "caption": row["caption"],
        "isCover": bool(row["is_cover"]),
        "position": row["position"],
        "url": f"/api/product-photos/{row['id']}/file",
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


def _remove_file(stored_name: str) -> None:
    if STORED_NAME.match(stored_name or ""):
        (photos_dir() / stored_name).unlink(missing_ok=True)


def _next_position(conn: sqlite3.Connection, owner: str, product_id: str, purpose: str) -> int:
    row = conn.execute(
        "SELECT MAX(position) AS position FROM product_photos "
        "WHERE owner_sub = ? AND product_id = ? AND purpose = ?",
        (owner, product_id, purpose),
    ).fetchone()
    return (row["position"] if row["position"] is not None else -1) + 1


def _ensure_cover(conn: sqlite3.Connection, owner: str, product_id: str) -> None:
    """Garante uma capa quando há fotos: prefere a primeira comercial."""
    has_cover = conn.execute(
        "SELECT 1 FROM product_photos WHERE owner_sub = ? AND product_id = ? AND is_cover = 1",
        (owner, product_id),
    ).fetchone()
    if has_cover:
        return
    first = conn.execute(
        "SELECT id FROM product_photos WHERE owner_sub = ? AND product_id = ? "
        "ORDER BY CASE purpose WHEN 'commercial' THEN 0 ELSE 1 END, position, created_at LIMIT 1",
        (owner, product_id),
    ).fetchone()
    if first:
        conn.execute(
            "UPDATE product_photos SET is_cover = 1 WHERE id = ? AND owner_sub = ?",
            (first["id"], owner),
        )


def delete_product_photos(conn: sqlite3.Connection, owner: str, product_id: str) -> None:
    """Usado ao excluir o produto: some com os registros e com os arquivos."""
    rows = conn.execute(
        "SELECT stored_name FROM product_photos WHERE owner_sub = ? AND product_id = ?",
        (owner, product_id),
    ).fetchall()
    conn.execute(
        "DELETE FROM product_photos WHERE owner_sub = ? AND product_id = ?", (owner, product_id)
    )
    for row in rows:
        _remove_file(row["stored_name"])


def _get_photo(conn: sqlite3.Connection, owner: str, photo_id: str) -> sqlite3.Row | None:
    return conn.execute(
        f"SELECT {PHOTO_COLUMNS} FROM product_photos WHERE id = ? AND owner_sub = ?",
        (photo_id, owner),
    ).fetchone()


@router.get("/api/product-photos")
def list_photos(
    product_id: str | None = None,
    covers: int = 0,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    sql = f"SELECT {PHOTO_COLUMNS} FROM product_photos WHERE owner_sub = ?"
    params: list[Any] = [user["sub"]]
    if product_id:
        sql += " AND product_id = ?"
        params.append(product_id)
    if covers:
        sql += " AND is_cover = 1"
    sql += " ORDER BY product_id, purpose, position, created_at"
    rows = conn.execute(sql, tuple(params)).fetchall()
    return {"product_photos": [map_photo(row) for row in rows]}


@router.post("/api/products/{product_id}/photos")
async def upload_photo(
    product_id: str,
    request: Request,
    purpose: str = "commercial",
    name: str | None = None,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    owner = user["sub"]
    if purpose not in PURPOSES:
        return error("Finalidade inválida: use comercial ou produção.")
    product = conn.execute(
        "SELECT id FROM products WHERE id = ? AND owner_sub = ?", (product_id, owner)
    ).fetchone()
    if product is None:
        return error("Produto não encontrado.", 404)
    count = conn.execute(
        "SELECT COUNT(*) AS total FROM product_photos WHERE owner_sub = ? AND product_id = ?",
        (owner, product_id),
    ).fetchone()["total"]
    if count >= MAX_PER_PRODUCT:
        return error(f"Limite de {MAX_PER_PRODUCT} fotos por produto atingido.", 409)

    too_big = f"A foto passa de {MAX_BYTES // (1024 * 1024)} MB. Reduza e envie de novo."
    declared = (request.headers.get("content-length") or "").strip()
    if declared.isdigit() and int(declared) > MAX_BYTES:
        return error(too_big, 413)
    chunks: list[bytes] = []
    size = 0
    async for chunk in request.stream():
        size += len(chunk)
        if size > MAX_BYTES:
            return error(too_big, 413)
        chunks.append(chunk)
    data = b"".join(chunks)
    if not data:
        return error("Nenhuma imagem recebida.")
    mime = sniff_mime(data)
    if mime is None:
        if _is_heic(data):
            return error(
                "Fotos HEIC (iPhone) não são aceitas. Envie em JPG ou PNG "
                "(no iPhone: Ajustes > Câmera > Formatos > Mais Compatível).",
                415,
            )
        return error("O arquivo não é uma imagem JPG, PNG, WebP ou GIF.", 415)

    photo_id = new_id()
    stored_name = f"{photo_id}.{EXTENSIONS[mime]}"
    folder = photos_dir()
    folder.mkdir(parents=True, exist_ok=True)
    target = folder / stored_name
    target.write_bytes(data)

    original = text(name)
    original = original[:120] if original else None
    now = now_ms()
    try:
        conn.execute(
            "INSERT INTO product_photos (id, owner_sub, product_id, purpose, stored_name, "
            "original_name, mime, size_bytes, caption, is_cover, position, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?, ?)",
            (
                photo_id,
                owner,
                product_id,
                purpose,
                stored_name,
                original,
                mime,
                len(data),
                _next_position(conn, owner, product_id, purpose),
                now,
                now,
            ),
        )
        _ensure_cover(conn, owner, product_id)
    except Exception:
        target.unlink(missing_ok=True)
        raise
    return JSONResponse(
        {"product_photo": map_photo(_get_photo(conn, owner, photo_id))}, status_code=201
    )


@router.get("/api/product-photos/{photo_id}/file")
def photo_file(
    photo_id: str,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    row = _get_photo(conn, user["sub"], photo_id)
    if row is None or not STORED_NAME.match(row["stored_name"] or ""):
        return error("Foto não encontrada.", 404)
    path = photos_dir() / row["stored_name"]
    if not path.is_file():
        return error("O arquivo da foto não foi encontrado no disco.", 404)
    # O arquivo de uma foto nunca muda (id novo a cada envio): pode ficar em cache.
    return FileResponse(
        path,
        media_type=row["mime"],
        headers={"Cache-Control": "private, max-age=31536000, immutable"},
    )


@router.patch("/api/product-photos/{photo_id}")
async def update_photo(
    photo_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    owner = user["sub"]
    row = _get_photo(conn, owner, photo_id)
    if row is None:
        return error("Foto não encontrada.", 404)
    if "purpose" in body and body.get("purpose") not in PURPOSES:
        return error("Finalidade inválida: use comercial ou produção.")
    now = now_ms()
    purpose = body.get("purpose")
    if purpose and purpose != row["purpose"]:
        conn.execute(
            "UPDATE product_photos SET purpose = ?, position = ?, updated_at = ? "
            "WHERE id = ? AND owner_sub = ?",
            (
                purpose,
                _next_position(conn, owner, row["product_id"], purpose),
                now,
                photo_id,
                owner,
            ),
        )
    if "caption" in body:
        caption = text(body.get("caption"))
        conn.execute(
            "UPDATE product_photos SET caption = ?, updated_at = ? WHERE id = ? AND owner_sub = ?",
            (caption[:200] if caption else None, now, photo_id, owner),
        )
    if body.get("is_cover") is True:
        conn.execute(
            "UPDATE product_photos SET is_cover = 0 WHERE owner_sub = ? AND product_id = ?",
            (owner, row["product_id"]),
        )
        conn.execute(
            "UPDATE product_photos SET is_cover = 1, updated_at = ? WHERE id = ? AND owner_sub = ?",
            (now, photo_id, owner),
        )
    return {"product_photo": map_photo(_get_photo(conn, owner, photo_id))}


@router.post("/api/product-photos/{photo_id}/move")
async def move_photo(
    photo_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    """Troca a foto de lugar com a vizinha (direction -1 ou 1) na mesma finalidade."""
    body: Any = await json_body(request)
    direction = body.get("direction") if isinstance(body, dict) else None
    if direction not in (-1, 1) or isinstance(direction, bool):
        return error("Informe direction -1 ou 1.")
    owner = user["sub"]
    row = _get_photo(conn, owner, photo_id)
    if row is None:
        return error("Foto não encontrada.", 404)
    siblings = conn.execute(
        "SELECT id FROM product_photos WHERE owner_sub = ? AND product_id = ? AND purpose = ? "
        "ORDER BY position, created_at",
        (owner, row["product_id"], row["purpose"]),
    ).fetchall()
    ids = [item["id"] for item in siblings]
    index = ids.index(photo_id)
    other = index + direction
    if 0 <= other < len(ids):
        ids[index], ids[other] = ids[other], ids[index]
        for position, item_id in enumerate(ids):
            conn.execute(
                "UPDATE product_photos SET position = ? WHERE id = ? AND owner_sub = ?",
                (position, item_id, owner),
            )
    return {"ok": True}


@router.delete("/api/product-photos/{photo_id}")
def delete_photo(
    photo_id: str,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    owner = user["sub"]
    row = _get_photo(conn, owner, photo_id)
    if row is None:
        return error("Foto não encontrada.", 404)
    conn.execute("DELETE FROM product_photos WHERE id = ? AND owner_sub = ?", (photo_id, owner))
    _ensure_cover(conn, owner, row["product_id"])
    # O arquivo sai do disco; o backup espelhado guarda uma cópia.
    _remove_file(row["stored_name"])
    return {"ok": True}
