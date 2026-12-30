"""Nuvem (Railway): travas para subir, importação dos dados e backup."""

import io
import sqlite3
import zipfile

import pytest
from fastapi.testclient import TestClient

from app import cloud, main

PASSWORD = "senha-bem-comprida-123"


@pytest.fixture
def data(tmp_path, monkeypatch):
    monkeypatch.setenv("APP_DB", str(tmp_path / "app.db"))
    monkeypatch.setenv("RAILWAY_ENVIRONMENT_ID", "teste")
    monkeypatch.setenv("RAILWAY_VOLUME_MOUNT_PATH", str(tmp_path))
    monkeypatch.setenv("APP_AUTH_PASSWORD", PASSWORD)
    monkeypatch.delenv("APP_AUTH_USER", raising=False)
    monkeypatch.setenv("ML_SCHEDULER", "0")
    main._auth_failures.clear()
    yield tmp_path
    main._auth_failures.clear()


def make_db(path, name):
    conn = sqlite3.connect(path)
    conn.execute("CREATE TABLE print_jobs (id TEXT)")
    conn.execute("CREATE TABLE quotes (id TEXT)")
    conn.execute("INSERT INTO quotes VALUES (?)", (name,))
    conn.commit()
    conn.close()


def quote(path):
    conn = sqlite3.connect(path)
    try:
        return conn.execute("SELECT id FROM quotes").fetchone()[0]
    finally:
        conn.close()


def test_refuses_weak_password_and_missing_volume(data, monkeypatch):
    assert cloud.problems() == []
    monkeypatch.setenv("APP_AUTH_PASSWORD", "curta")
    assert len(cloud.problems()) == 1
    monkeypatch.delenv("RAILWAY_VOLUME_MOUNT_PATH")
    assert len(cloud.problems()) == 2
    monkeypatch.setenv("RAILWAY_VOLUME_MOUNT_PATH", str(data / "outro"))
    assert len(cloud.problems()) == 2


def test_import_replaces_and_keeps_previous(data):
    make_db(data / "app.db", "antigo")
    (data / "app.db-wal").write_bytes(b"velho")
    source = data / "importar"
    (source / "product-photos").mkdir(parents=True)
    (source / "product-photos" / "a.png").write_bytes(b"foto")
    make_db(source / "app.db", "novo")
    (source / "secret.key").write_text("chave")

    assert cloud.import_pending() is None  # sem PRONTO, envio incompleto
    assert quote(data / "app.db") == "antigo"

    (source / "PRONTO").write_text("ok")
    kept = cloud.import_pending()
    assert quote(data / "app.db") == "novo"
    assert not (data / "app.db-wal").exists()
    assert (data / "secret.key").read_text() == "chave"
    assert (data / "product-photos" / "a.png").read_bytes() == b"foto"
    assert (cloud.Path(kept) / "app.db").is_file()
    assert cloud.import_pending() is None


def test_import_refuses_broken_file(data):
    make_db(data / "app.db", "antigo")
    (data / "importar").mkdir()
    (data / "importar" / "app.db").write_bytes(b"")
    (data / "importar" / "PRONTO").write_text("ok")
    with pytest.raises(ValueError):
        cloud.import_pending()
    assert quote(data / "app.db") == "antigo"


def test_lockout_is_per_real_client(data, monkeypatch):
    client = TestClient(main.app)
    for _ in range(main.AUTH_MAX_FAILURES):
        client.get("/api/session", auth=("filamenta", "x"), headers={"X-Real-IP": "1.1.1.1"})
    good = ("filamenta", PASSWORD)
    assert client.get("/api/session", auth=good, headers={"X-Real-IP": "1.1.1.1"}).status_code == 429
    assert client.get("/api/session", auth=good, headers={"X-Real-IP": "2.2.2.2"}).status_code == 200


def test_x_real_ip_ignored_outside_cloud(data, monkeypatch):
    monkeypatch.delenv("RAILWAY_ENVIRONMENT_ID")
    monkeypatch.delenv("RAILWAY_ENVIRONMENT", raising=False)
    client = TestClient(main.app)
    for index in range(main.AUTH_MAX_FAILURES):
        client.get("/api/session", auth=("filamenta", "x"), headers={"X-Real-IP": f"1.1.1.{index}"})
    assert client.get("/api/session", auth=("filamenta", PASSWORD)).status_code == 429


def test_backup_needs_password_and_leaves_key_out(data, monkeypatch):
    client = TestClient(main.app)
    assert client.get("/api/backup/download").status_code == 401
    (data / "product-files").mkdir()
    (data / "product-files" / "a.pdf").write_bytes(b"pdf")
    (data / "secret.key").write_text("chave")
    response = client.get("/api/backup/download", auth=("filamenta", PASSWORD))
    assert response.status_code == 200
    names = zipfile.ZipFile(io.BytesIO(response.content)).namelist()
    assert "app.db" in names and "product-files/a.pdf" in names
    assert not any("secret" in name for name in names)
    monkeypatch.delenv("APP_AUTH_PASSWORD")
    assert client.get("/api/backup/download").status_code == 403
