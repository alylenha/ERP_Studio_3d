"""Edição do produto por versões e ficha técnica (links, texto livre e anexos)."""

from __future__ import annotations

import importlib.util
import sqlite3
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app import db as db_module
from app.routers import product_files as files_router


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("APP_DB", str(tmp_path / "test.db"))
    db_module._initialized.clear()
    from app.main import app

    with TestClient(app) as test_client:
        yield test_client
    db_module._initialized.clear()


def create(client, **extra):
    body = {"name": "Vaso", "sku": "VAS-1", "description": "Vaso liso", "sell_price": 10, **extra}
    response = client.post("/api/products", json=body)
    assert response.status_code == 201, response.text
    return response.json()["product"]


def get(client, product_id):
    rows = client.get("/api/products").json()["products"]
    return next(row for row in rows if row["id"] == product_id)


def versions(client, product_id):
    response = client.get("/api/product-versions", params={"product_id": product_id})
    return {row["version"]: row for row in response.json()["product_versions"]}


def edit(client, product_id, **body):
    response = client.post(f"/api/products/{product_id}/versions", json={"sell_price": 12, **body})
    return response


def sheet(client, product_id, **body):
    return client.patch(f"/api/products/{product_id}/sheet", json=body)


def attach(client, product_id, name="vaso.stl", data=b"solid vaso", mime="application/octet-stream"):
    return client.post(
        f"/api/products/{product_id}/files",
        params={"name": name},
        content=data,
        headers={"Content-Type": mime},
    )


def attachments(client, product_id):
    response = client.get("/api/product-files", params={"product_id": product_id})
    return response.json()["product_files"]


def stored():
    folder = files_router.files_dir()
    return sorted(folder.iterdir()) if folder.exists() else []


# ---------- edição gera versão ----------


def test_edit_changes_product_and_keeps_previous_identity(client):
    item = create(client)
    response = edit(client, item["id"], name="Vaso canelado", sku="VAS-2", description="Com frisos")
    assert response.status_code == 201, response.text
    assert response.json()["product_version"]["name"] == "Vaso canelado"
    product = get(client, item["id"])
    assert (product["name"], product["sku"], product["description"], product["currentVersion"]) == (
        "Vaso canelado", "VAS-2", "Com frisos", 2,
    )
    history = versions(client, item["id"])
    assert (history[1]["name"], history[1]["sku"], history[1]["description"]) == (
        "Vaso", "VAS-1", "Vaso liso",
    )
    assert history[2]["name"] == "Vaso canelado"


def test_edit_without_identity_keeps_it(client):
    item = create(client)
    assert edit(client, item["id"]).status_code == 201
    assert get(client, item["id"])["name"] == "Vaso"
    assert versions(client, item["id"])[2]["sku"] == "VAS-1"


def test_edit_rejects_empty_name_without_creating_version(client):
    item = create(client)
    assert edit(client, item["id"], name="  ").status_code == 400
    assert list(versions(client, item["id"])) == [1]


def test_activate_restores_identity(client):
    item = create(client)
    edit(client, item["id"], name="Outro", sku="", description="")
    first = versions(client, item["id"])[1]
    response = client.post(f"/api/products/{item['id']}/versions/{first['id']}/activate")
    assert response.status_code == 200
    product = get(client, item["id"])
    assert (product["name"], product["sku"], product["currentVersion"]) == ("Vaso", "VAS-1", 1)


def test_patch_product_updates_current_version_snapshot(client):
    item = create(client)
    assert client.patch(f"/api/products/{item['id']}", json={"name": "Vaso novo"}).status_code == 200
    assert versions(client, item["id"])[1]["name"] == "Vaso novo"


def test_old_database_gets_identity_from_product(client, tmp_path):
    item = create(client)
    conn = sqlite3.connect(tmp_path / "test.db")
    for column in ("name", "sku", "description", "tech_links", "tech_notes"):
        conn.execute(f"ALTER TABLE product_versions DROP COLUMN {column}")
    conn.commit()
    conn.close()
    db_module._initialized.clear()
    version = versions(client, item["id"])[1]
    assert (version["name"], version["sku"], version["description"]) == ("Vaso", "VAS-1", "Vaso liso")
    assert version["techLinks"] == [] and version["techNotes"] is None


# ---------- ficha: links e texto ----------


def test_sheet_saves_links_and_notes_on_current_version(client):
    item = create(client)
    response = sheet(
        client,
        item["id"],
        links=[
            {"label": " Modelo ", "url": "https://makerworld.com/m/1"},
            {"label": "", "url": "printables.com/model/2"},
            {"label": "", "url": "  "},
        ],
        notes="Bico 0,4\nMesa 60 °C",
    )
    assert response.status_code == 200, response.text
    version = versions(client, item["id"])[1]
    assert version["techLinks"] == [
        {"label": "Modelo", "url": "https://makerworld.com/m/1"},
        {"label": "", "url": "https://printables.com/model/2"},
    ]
    assert version["techNotes"] == "Bico 0,4\nMesa 60 °C"


@pytest.mark.parametrize(
    "url",
    ["javascript:alert(1)", "data:text/html,x", "file:///c:/x", "https://", "http://a b", "http://[x"],
)
def test_sheet_rejects_unsafe_links(client, url):
    item = create(client)
    response = sheet(client, item["id"], links=[{"label": "x", "url": url}])
    assert response.status_code == 400
    assert versions(client, item["id"])[1]["techLinks"] == []


def test_sheet_accepts_local_address_with_port(client):
    item = create(client)
    assert sheet(client, item["id"], links=[{"url": "localhost:8080/a"}]).status_code == 200
    assert versions(client, item["id"])[1]["techLinks"][0]["url"] == "https://localhost:8080/a"


def test_sheet_partial_update_and_unknown_product(client):
    item = create(client)
    sheet(client, item["id"], links=[{"url": "https://a.com"}], notes="texto")
    sheet(client, item["id"], notes="")
    version = versions(client, item["id"])[1]
    assert version["techNotes"] is None and len(version["techLinks"]) == 1
    assert sheet(client, item["id"]).status_code == 400
    assert sheet(client, item["id"], notes="x" * 20001).status_code == 400
    assert sheet(client, "nao-existe", notes="x").status_code == 404


def test_new_version_inherits_sheet_and_history_keeps_the_old_one(client):
    item = create(client)
    sheet(client, item["id"], links=[{"url": "https://a.com"}], notes="v1")
    edit(client, item["id"])
    assert versions(client, item["id"])[2]["techNotes"] == "v1"
    sheet(client, item["id"], notes="v2")
    history = versions(client, item["id"])
    assert history[1]["techNotes"] == "v1"
    assert history[2]["techNotes"] == "v2"
    assert history[2]["techLinks"] == [{"label": "", "url": "https://a.com"}]


# ---------- anexos ----------


def test_attachment_upload_list_and_download(client):
    item = create(client)
    response = attach(client, item["id"], name="C:\\pecas\\vaso açaí.STL")
    assert response.status_code == 201, response.text
    saved = response.json()["product_file"]
    assert saved["name"] == "vaso açaí.STL"
    assert saved["sizeBytes"] == 10 and saved["version"] == 1
    assert [f.suffix for f in stored()] == [".stl"]
    assert stored()[0].name != "vaso açaí.STL"
    assert [f["id"] for f in attachments(client, item["id"])] == [saved["id"]]

    file = client.get(saved["url"])
    assert file.content == b"solid vaso"
    # Sempre baixa: nada enviado pelo usuário é aberto como página do ERP.
    assert file.headers["content-disposition"].startswith("attachment")
    assert file.headers["content-type"] == "application/octet-stream"
    assert file.headers["x-content-type-options"] == "nosniff"


def test_attachment_rejections_leave_nothing_behind(client, monkeypatch):
    item = create(client)
    assert attach(client, item["id"], name="virus.exe").status_code == 415
    assert attach(client, item["id"], name="sem-extensao").status_code == 415
    assert attach(client, item["id"], data=b"").status_code == 400
    assert attach(client, item["id"], mime="text/plain").status_code == 415
    assert attach(client, "nao-existe").status_code == 404
    monkeypatch.setattr(files_router, "MAX_BYTES", 5)
    assert attach(client, item["id"]).status_code == 413
    response = client.post(
        f"/api/products/{item['id']}/files",
        params={"name": "a.stl"},
        content=iter([b"abc", b"defg"]),  # sem Content-Length
        headers={"Content-Type": "application/octet-stream"},
    )
    assert response.status_code == 413
    assert attachments(client, item["id"]) == [] and stored() == []


def test_attachment_limit_per_product(client, monkeypatch):
    monkeypatch.setattr(files_router, "MAX_PER_PRODUCT", 1)
    item = create(client)
    assert attach(client, item["id"]).status_code == 201
    assert attach(client, item["id"]).status_code == 409


def test_delete_attachment_and_product_remove_files(client):
    item = create(client)
    other = create(client, name="Outro")
    first = attach(client, item["id"]).json()["product_file"]
    attach(client, item["id"])
    attach(client, other["id"])
    assert client.delete(f"/api/product-files/{first['id']}").status_code == 200
    assert client.get(first["url"]).status_code == 404
    assert len(stored()) == 2
    response = client.request(
        "DELETE", f"/api/products/{item['id']}", json={"confirmation": "apagar"}
    )
    assert response.status_code == 200
    assert len(stored()) == 1 and len(attachments(client, other["id"])) == 1


def test_backup_mirrors_attachments_in_their_own_folder(tmp_path):
    path = Path(__file__).resolve().parents[2] / "scripts" / "backup.py"
    spec = importlib.util.spec_from_file_location("backup_script", path)
    backup = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(backup)
    source = tmp_path / "product-files"
    source.mkdir()
    (source / "a.stl").write_bytes(b"solid")
    out = tmp_path / "backups"
    assert backup.mirror_photos(source, out) == 1
    assert (out / "product-files" / "a.stl").is_file()
