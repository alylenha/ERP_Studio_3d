"""Configuração do servidor local.

O sistema é servido por um único processo (FastAPI + SQLite) na máquina do
dono. As variáveis de ambiente abaixo ajustam a execução; um arquivo `.env`
na raiz do projeto é carregado automaticamente (sem sobrescrever variáveis
que já existam no ambiente).

Variáveis reconhecidas:

    APP_HOST, APP_PORT          endereço/porta de escuta (run.py)
    APP_DB                      caminho do banco SQLite
    APP_AUTH_USER               usuário do HTTP Basic (opcional)
    APP_AUTH_PASSWORD           senha do HTTP Basic (vazio = sem senha)
    APP_USER_ID/NAME/EMAIL      identidade mostrada dentro do app
    APP_LOG_LEVEL               nível de log do uvicorn (padrão: info)
    APP_FORWARDED_ALLOW_IPS     proxies confiáveis quando há reverse proxy
    APP_SECRET_KEY              chave Fernet para cifrar segredos (padrão: backend/data/secret.key)
"""

from __future__ import annotations

import os
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def load_env(path: Path | None = None) -> None:
    """Carrega `pares CHAVE=VALOR` de um arquivo .env, sem sobrescrever o ambiente.

    Formato simples, sem dependências: ignora linhas vazias e comentários,
    aceita `export CHAVE=valor` e remove aspas em volta do valor.
    """
    file = path or ROOT / ".env"
    try:
        raw = file.read_text(encoding="utf-8")
    except OSError:
        return

    for line in raw.splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[len("export ") :].lstrip()
        if "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        if not key or not key.replace("_", "").isalnum():
            continue
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        os.environ.setdefault(key, value)


def env_flag(name: str, default: bool = False) -> bool:
    raw = os.environ.get(name)
    if raw is None:
        return default
    return raw.strip().lower() not in {"", "0", "false", "no", "off"}
