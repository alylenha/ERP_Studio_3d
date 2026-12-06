"""Helpers compartilhados pelos routers."""

from __future__ import annotations

import math
import time
import uuid
from typing import Any

from fastapi import Request
from fastapi.responses import JSONResponse


def now_ms() -> int:
    return int(time.time() * 1000)


def new_id() -> str:
    return str(uuid.uuid4())


def error(message: str, status: int = 400) -> JSONResponse:
    return JSONResponse({"error": message}, status_code=status)


async def json_body(request: Request) -> Any:
    try:
        return await request.json()
    except Exception:
        return None


def text(value: Any) -> str | None:
    if value is None:
        return None
    stripped = str(value).strip()
    return stripped or None


def finite_float(value: Any) -> float:
    """float() que recusa NaN e infinito (ValueError).

    O json do Python aceita os literais NaN/Infinity e float() aceita "inf" e
    "nan"; no SQLite um NaN vira NULL e um infinito salvo quebra o JSON de toda
    listagem que o inclua.
    """
    parsed = float(value)
    if not math.isfinite(parsed):
        raise ValueError("número não finito")
    return parsed


def num(value: Any, default: float | None = None) -> float | None:
    try:
        return finite_float(value)
    except (TypeError, ValueError):
        return default


def whole(value: Any, default: int = 0) -> int:
    parsed = num(value)
    return default if parsed is None else int(parsed)


def flag(value: Any) -> int:
    """Booleans viram 0/1 como no D1."""
    if isinstance(value, str):
        return 0 if value.strip().lower() in {"", "0", "false", "no"} else 1
    return 1 if value else 0


def confirmed(body: Any) -> bool:
    if isinstance(body, dict):
        value = body.get("confirmation")
        if isinstance(value, str):
            return value.strip().lower() == "apagar"
    return False


def json_or(value: Any, fallback: Any) -> str:
    import json

    if isinstance(value, str):
        return value
    return json.dumps(fallback if value is None else value)


def company_ref(body: dict) -> tuple[bool, str | None]:
    """Cliente vindo da tela: aceita `company_id` (coluna) ou `partner_id` (nome da tela/Worker).

    Retorna (informado?, id ou None). Ausente nos dois = não informado.
    """
    for key in ("company_id", "partner_id"):
        if key in body:
            value = body.get(key)
            return True, (str(value).strip() or None) if value else None
    return False, None
