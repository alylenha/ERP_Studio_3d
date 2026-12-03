"""Fases de produção compartilhadas (mesma lista do src/shared/stages.ts)."""

from __future__ import annotations

JOB_STAGES: list[dict[str, str]] = [
    {"key": "pending", "label": "Pendentes", "status": "pending", "hint": "Aguardando início"},
    {"key": "prep", "label": "Preparação", "status": "pending", "hint": "Arquivo, mesa e material"},
    {"key": "printing", "label": "Imprimindo", "status": "printing", "hint": "Máquina rodando"},
    {"key": "assembly", "label": "Montagem", "status": "printing", "hint": "Peças e componentes"},
    {"key": "finishing", "label": "Acabamento", "status": "printing", "hint": "Lixa, pintura e cola"},
    {"key": "packaging", "label": "Embalagem", "status": "printing", "hint": "Proteção e etiqueta"},
    {"key": "done", "label": "Finalizados", "status": "completed", "hint": "Pronto para entrega"},
]

JOB_STAGE_KEYS = [stage["key"] for stage in JOB_STAGES]

# CRM pipeline stages for the Kanban board
CRM_STAGES: list[dict[str, str]] = [
    {"key": "contact", "label": "Orçamentos", "color": "green"},
    {"key": "budget", "label": "Orçamentos enviados", "color": "orange"},
    {"key": "negotiation", "label": "Negociação", "color": "blue"},
    {"key": "closed", "label": "Fechado", "color": "red"},
    {"key": "producing", "label": "Produzindo", "color": "purple"},
    {"key": "billed", "label": "Finalizado", "color": "yellow"},
    # Orçamentos que não foram aprovados ou não tiveram mais retorno.
    {"key": "lost", "label": "Perdido", "color": "gray"},
]

CRM_STAGE_KEYS = [stage["key"] for stage in CRM_STAGES]

BACKWARD_STAGE_CONFIRMATION = "quero"


def is_job_stage(value: object) -> bool:
    return isinstance(value, str) and value in JOB_STAGE_KEYS


def stage_info(key: str | None) -> dict[str, str]:
    for stage in JOB_STAGES:
        if stage["key"] == key:
            return stage
    return JOB_STAGES[0]


def stage_label(key: str | None) -> str:
    return stage_info(key)["label"]


def stage_index(key: str | None) -> int:
    return JOB_STAGE_KEYS.index(key) if key in JOB_STAGE_KEYS else 0


def is_backward_move(source: str | None, target: str) -> bool:
    return stage_index(target) < stage_index(source)


def status_for_stage(key: str | None) -> str:
    return stage_info(key)["status"]


def stage_for_status(status: str | None) -> str:
    value = (status or "").strip().lower()
    if value in {"completed", "concluído", "concluido", "done"}:
        return "done"
    if value in {"printing", "imprimindo", "in_progress"}:
        return "printing"
    return "pending"