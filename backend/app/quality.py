"""Listas fixas da qualidade FDM (mesma lista de src/shared/quality.ts).

Defeito, fase e decisão são enums para dar para agrupar e cruzar
(defeito × impressora × filamento × perfil); o detalhe vai em campo livre.
"""

from __future__ import annotations

DEFECTS: dict[str, str] = {
    "warping": "Descolou da mesa / warping",
    "spaghetti": "Spaghetti / falha no meio",
    "under_extrusion": "Subextrusão / camadas faltando",
    "stringing": "Stringing / bolhas",
    "layer_shift": "Layer shift",
    "layer_crack": "Rachadura entre camadas",
    "dimensional": "Dimensional fora da tolerância",
    "cosmetic": "Defeito estético",
    "other": "Outro",
}

PHASES: dict[str, str] = {
    "printing": "Durante a impressão",
    "inspection": "Inspeção",
    "post_processing": "Pós-processo",
    "customer": "Reclamação do cliente",
}

DISPOSITIONS: dict[str, str] = {
    "scrap": "Descartar e reimprimir",
    "accept": "Aceitar como está",
    "rework": "Retrabalho",
    "ask_customer": "Consultar o cliente",
}

STATUSES = ("open", "closed")

# Mesmo defeito 3+ vezes no mesmo recurso em 14 dias pede causa raiz.
REPEAT_THRESHOLD = 3
REPEAT_WINDOW_DAYS = 14
# Ação corretiva aberta há mais de 30 dias é alerta.
STALE_ACTION_DAYS = 30
