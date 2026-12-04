"""Fotos de produto: upload binário, validação, capa, finalidade, exclusão e backup."""

from __future__ import annotations

import importlib.util
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app import db as db_module
from app.routers import photos as photos_router

PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 64
JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 64
HEIC = b"\x00\x00\x00\x18ftypheic" + b"\x00" * 64


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("APP_DB", str(tmp_path / "test.db"))
    db_module._initialized.clear()
    from app.main import app

    with TestClient(app) as test_client:
        yield test_client
    db_module._initialized.clear()


def product(client, name="Vaso"):
    response = client.post("/api/products", json={"name": name})
    assert response.status_code == 201, response.text
    return response.json()["product"]


def upload(client, product_id, data=PNG, mime="image/png", purpose="commercial", name="a.png"):
    return client.post(
        f"/api/products/{product_id}/photos",
        params={"purpose": purpose, "name": name},
        content=data,
        headers={"Content-Type": mime},
    )


def photos(client, product_id):
    response = client.get("/api/product-photos", params={"product_id": product_id})
    assert response.status_code == 200
    return response.json()["product_photos"]


def stored_files():
    folder = photos_router.photos_dir()
    return list(folder.iterdir()) if folder.exists() else []


def test_upload_lists_and_serves_file(client):
    item = product(client)
    response = upload(client, item["id"])
    assert response.status_code == 201, response.text
    photo = response.json()["product_photo"]
    assert photo["purpose"] == "commercial"
    assert photo["isCover"] is True  # primeira foto vira capa
    assert photo["originalName"] == "a.png"

    stored = stored_files()
    assert len(stored) == 1 and stored[0].suffix == ".png"
    assert stored[0].name != "a.png"  # nunca usa o nome enviado

    file = client.get(photo["url"])
    assert file.status_code == 200
    assert file.content == PNG
    assert file.headers["content-type"] == "image/png"
    assert "immutable" in file.headers["cache-control"]
    assert len(photos(client, item["id"])) == 1


def test_rejects_wrong_content_type(client):
    item = product(client)
    assert upload(client, item["id"], mime="text/plain").status_code == 415
    response = client.post(f"/api/products/{item['id']}/photos", json={"x": 1})
    assert response.status_code in (400, 415)
    assert photos(client, item["id"]) == []


def test_rejects_fake_image_and_heic(client):
    item = product(client)
    fake = upload(client, item["id"], data=b"<svg onload=alert(1)>", mime="image/png")
    assert fake.status_code == 415
    heic = upload(client, item["id"], data=HEIC, mime="image/jpeg")
    assert heic.status_code == 415
    assert "HEIC" in heic.json()["error"]
    assert stored_files() == []


def test_rejects_oversized_upload(client, monkeypatch):
    monkeypatch.setattr(photos_router, "MAX_BYTES", 100)
    item = product(client)
    response = upload(client, item["id"], data=PNG + b"\x00" * 200)
    assert response.status_code == 413
    assert photos(client, item["id"]) == []


def test_invalid_purpose_and_unknown_product(client):
    item = product(client)
    assert upload(client, item["id"], purpose="outro").status_code == 400
    assert upload(client, "nao-existe").status_code == 404


def test_single_cover_and_purpose_change(client):
    item = product(client)
    first = upload(client, item["id"]).json()["product_photo"]
    second = upload(client, item["id"], data=JPEG, mime="image/jpeg", purpose="production")
    second = second.json()["product_photo"]
    assert second["isCover"] is False
    assert second["purpose"] == "production"

    response = client.patch(f"/api/product-photos/{second['id']}", json={"is_cover": True})
    assert response.status_code == 200
    covers = [p for p in photos(client, item["id"]) if p["isCover"]]
    assert [p["id"] for p in covers] == [second["id"]]

    response = client.patch(
        f"/api/product-photos/{first['id']}",
        json={"purpose": "production", "caption": "  vista de cima  "},
    )
    updated = response.json()["product_photo"]
    assert updated["purpose"] == "production"
    assert updated["caption"] == "vista de cima"
    bad = client.patch(f"/api/product-photos/{first['id']}", json={"purpose": "x"})
    assert bad.status_code == 400

    only_covers = client.get("/api/product-photos", params={"covers": 1}).json()
    assert [p["id"] for p in only_covers["product_photos"]] == [second["id"]]


def test_move_swaps_order(client):
    item = product(client)
    a = upload(client, item["id"]).json()["product_photo"]
    b = upload(client, item["id"]).json()["product_photo"]
    moved = client.post(f"/api/product-photos/{b['id']}/move", json={"direction": -1})
    assert moved.status_code == 200
    assert [p["id"] for p in photos(client, item["id"])] == [b["id"], a["id"]]
    bad = client.post(f"/api/product-photos/{b['id']}/move", json={"direction": 5})
    assert bad.status_code == 400


def test_delete_photo_removes_file_and_promotes_cover(client):
    item = product(client)
    cover = upload(client, item["id"]).json()["product_photo"]
    other = upload(client, item["id"]).json()["product_photo"]
    assert len(stored_files()) == 2

    assert client.delete(f"/api/product-photos/{cover['id']}").status_code == 200
    remaining = photos(client, item["id"])
    assert [p["id"] for p in remaining] == [other["id"]]
    assert remaining[0]["isCover"] is True
    assert len(stored_files()) == 1
    assert client.get(cover["url"]).status_code == 404


def test_delete_product_removes_photos(client):
    item = product(client)
    upload(client, item["id"])
    upload(client, item["id"], purpose="production")
    keep = product(client, "Outro")
    upload(client, keep["id"])

    response = client.request(
        "DELETE", f"/api/products/{item['id']}", json={"confirmation": "apagar"}
    )
    assert response.status_code == 200, response.text
    assert photos(client, item["id"]) == []
    assert len(photos(client, keep["id"])) == 1
    assert len(stored_files()) == 1


def _load_backup_module():
    path = Path(__file__).resolve().parents[2] / "scripts" / "backup.py"
    spec = importlib.util.spec_from_file_location("backup_script", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_backup_mirrors_photos_without_deleting(tmp_path):
    backup = _load_backup_module()
    source = tmp_path / "product-photos"
    source.mkdir()
    (source / "a.png").write_bytes(PNG)
    (source / "b.jpg").write_bytes(JPEG)
    out = tmp_path / "backups"

    assert backup.mirror_photos(source, out) == 2
    assert backup.mirror_photos(source, out) == 0  # só copia o que é novo

    (source / "a.png").unlink()
    assert backup.mirror_photos(source, out) == 0
    mirrored = sorted(p.name for p in (out / "product-photos").iterdir())
    assert mirrored == ["a.png", "b.jpg"]  # o espelho não perde fotos apagadas

    assert backup.mirror_photos(tmp_path / "nao-existe", out) == 0
