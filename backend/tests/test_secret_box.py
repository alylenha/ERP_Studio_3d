"""Chave de API da IA cifrada no banco (secret_box)."""

from __future__ import annotations

import sqlite3

import pytest
from fastapi.testclient import TestClient

from app import db as db_module
from app import secret_box


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("APP_DB", str(tmp_path / "test.db"))
    monkeypatch.delenv("APP_SECRET_KEY", raising=False)
    db_module._initialized.clear()
    secret_box._cache.clear()
    from app.main import app

    with TestClient(app) as test_client:
        yield test_client
    db_module._initialized.clear()
    secret_box._cache.clear()


def raw_key(tmp_path) -> str | None:
    with sqlite3.connect(tmp_path / "test.db") as conn:
        row = conn.execute("SELECT api_key FROM ai_settings").fetchone()
    return row[0] if row else None


def save_settings(client, **extra):
    payload = {"baseUrl": "https://api.example.com/v1", "model": "modelo-x", **extra}
    response = client.put("/api/ai/settings", json=payload)
    assert response.status_code == 200, response.text
    return response.json()["settings"]


def stored_key() -> str | None:
    from app.routers.ai import read_settings

    with db_module.get_db() as conn:
        return read_settings(conn, "local")["apiKey"]


def test_chave_fica_cifrada_no_banco_e_nao_volta_para_a_tela(client, tmp_path):
    settings = save_settings(client, apiKey="sk-segredo-123")
    assert settings["hasKey"] is True
    assert "apiKey" not in settings

    stored = raw_key(tmp_path)
    assert stored.startswith("enc:v1:")
    assert "sk-segredo-123" not in stored
    assert (tmp_path / "secret.key").is_file()


def test_chave_cifrada_e_lida_de_volta(client):
    save_settings(client, apiKey="sk-segredo-123")
    assert stored_key() == "sk-segredo-123"


def test_salvar_sem_nova_chave_mantem_a_existente(client, tmp_path):
    save_settings(client, apiKey="sk-segredo-123")
    save_settings(client, model="outro-modelo")
    assert stored_key() == "sk-segredo-123"
    assert raw_key(tmp_path).startswith("enc:v1:")


def test_chave_antiga_em_texto_puro_e_cifrada(client, tmp_path):
    with db_module.get_db() as conn:
        conn.execute(
            "INSERT INTO ai_settings (owner_sub, preset, transport, base_url, model, api_key, "
            "updated_at) VALUES ('local', 'custom', 'server', 'https://x/v1', 'm', 'sk-antiga', 0)"
        )
    # Formato antigo continua legível.
    assert stored_key() == "sk-antiga"
    with db_module.get_db() as conn:
        assert secret_box.encrypt_legacy_ai_keys(conn) == 1
    assert stored_key() == "sk-antiga"
    assert raw_key(tmp_path).startswith("enc:v1:")


def test_chave_de_outra_maquina_nao_quebra(client, tmp_path):
    save_settings(client, apiKey="sk-segredo-123")
    (tmp_path / "secret.key").write_bytes(secret_box.Fernet.generate_key())
    secret_box._cache.clear()
    assert stored_key() is None
    assert client.get("/api/ai/settings").status_code == 200
