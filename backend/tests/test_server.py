"""Testes da infraestrutura local: autenticação opcional, headers e .env."""

from __future__ import annotations

import base64
import os

import pytest
from fastapi.testclient import TestClient

from app import db as db_module
from app.config import ROOT, load_env


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("APP_DB", str(tmp_path / "test.db"))
    monkeypatch.delenv("APP_AUTH_PASSWORD", raising=False)
    db_module._initialized.clear()
    from app.main import app

    with TestClient(app) as test_client:
        yield test_client
    db_module._initialized.clear()


def basic(user: str, password: str) -> dict[str, str]:
    token = base64.b64encode(f"{user}:{password}".encode("utf-8")).decode("ascii")
    return {"Authorization": f"Basic {token}"}


def test_sem_senha_por_padrao(client):
    assert client.get("/api/session").status_code == 200


def test_senha_protege_api_e_libera_health(client, monkeypatch):
    monkeypatch.setenv("APP_AUTH_PASSWORD", "s3nha")
    monkeypatch.setenv("APP_AUTH_USER", "dono")

    assert client.get("/api/session").status_code == 401
    assert client.get("/api/session", headers=basic("dono", "errada")).status_code == 401

    response = client.get("/api/session", headers=basic("dono", "s3nha"))
    assert response.status_code == 200
    assert response.json()["mode"] == "local"

    # Healthcheck fica aberto para monitoramento e para o instalador.
    assert client.get("/api/health").status_code == 200


def test_resposta_401_pede_credenciais(client, monkeypatch):
    monkeypatch.setenv("APP_AUTH_PASSWORD", "s3nha")
    response = client.get("/api/session")
    assert response.headers["www-authenticate"].startswith("Basic")


def test_api_nao_e_cacheada_e_tem_headers_de_seguranca(client):
    response = client.get("/api/health")
    assert response.headers["cache-control"] == "private, no-store"
    assert response.headers["x-content-type-options"] == "nosniff"
    assert response.headers["x-frame-options"] == "SAMEORIGIN"


def test_spa_nao_serve_dotfiles(client):
    response = client.get("/.assetsignore")
    assert response.status_code in (200, 404)
    if response.status_code == 200:
        assert "text/html" in response.headers["content-type"]


def test_load_env_nao_sobrescreve_ambiente(tmp_path, monkeypatch):
    env_file = tmp_path / ".env"
    env_file.write_text(
        'APP_X_TEST=novo\nAPP_Y_TEST="com espaco"\nexport APP_Z_TEST=3\n',
        encoding="utf-8",
    )
    monkeypatch.setenv("APP_X_TEST", "existente")
    monkeypatch.delenv("APP_Y_TEST", raising=False)
    monkeypatch.delenv("APP_Z_TEST", raising=False)

    load_env(env_file)

    assert os.environ["APP_X_TEST"] == "existente"
    assert os.environ["APP_Y_TEST"] == "com espaco"
    assert os.environ["APP_Z_TEST"] == "3"


def test_app_db_relativo_parte_da_raiz(monkeypatch):
    monkeypatch.setenv("APP_DB", "backend/data/teste.db")
    assert db_module.db_path() == ROOT / "backend" / "data" / "teste.db"
