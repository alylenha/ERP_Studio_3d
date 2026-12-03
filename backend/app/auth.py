"""Autenticação do servidor local.

O backend roda na máquina do próprio dono, então não existe login externo:
todas as requisições pertencem ao mesmo dono, definido por variáveis de
ambiente. Isso remove o OIDC, cookies de sessão e chaves de cliente que o
Worker precisava.
"""

from __future__ import annotations

import os


def current_user() -> dict:
    return {
        "sub": os.environ.get("APP_USER_ID") or "local",
        "name": os.environ.get("APP_USER_NAME") or "Dono local",
        "email": os.environ.get("APP_USER_EMAIL") or "",
    }
