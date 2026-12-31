"""Alertas de pontos críticos (estoque, financeiro e operações).

As regras rodam aqui, no computador, sem IA e sem rede. A análise por IA é
opcional: só roda quando o usuário liga "Analisar alertas com IA" nas
configurações da IA e aperta o botão. Mesmo assim, só a lista de alertas
(título e resumo, sem nomes de clientes) vai para o provedor.

Mesmas regras em src/worker/alerts.ts (manter em paridade).
"""

from __future__ import annotations

import sqlite3
from typing import Any

from fastapi import APIRouter, Depends

from ..auth import current_user
from ..db import db_dep
from . import ai as ai_router
from ._common import MATERIAL_STOCK_EXTRAS, error, now_ms, start_of_today_br, stock_level

router = APIRouter()

DAY_MS = 86_400_000
DUE_SOON_DAYS = 7  # contas a pagar/receber que vencem nesta janela
JOB_STALE_DAYS = 7  # job pendente sem andar há mais que isso
FAILURE_WINDOW_DAYS = 30
FAILURE_MIN_LOGS = 5
FAILURE_RATE_WARN = 0.2
MAX_ITEMS = 5

PAID = {"paid", "paga", "pago"}
CLOSED_INVOICE = PAID | {"draft", "rascunho", "cancelled", "canceled", "cancelada", "cancelado"}
DONE_JOB = {"completed", "concluído", "concluido", "done", "cancelled", "canceled", "cancelado"}
FAILED_JOB = {"failed", "falhou", "error"}

SEVERITY_ORDER = {"critical": 0, "warning": 1}
AREA_ORDER = {"financeiro": 0, "estoque": 1, "operacoes": 2}


# --------------------------------------------------------------- formatação


def money(value: Any) -> str:
    return ai_router._money(value)


def qty(value: Any) -> str:
    return ai_router._num(value)


def day(value: Any) -> str:
    return ai_router._day(value)


def plural(count: int, one: str, many: str) -> str:
    return f"{count} {one if count == 1 else many}"


def days_between(earlier: float, later: float) -> int:
    return max(0, int((start_of_today_br(later) - start_of_today_br(earlier)) // DAY_MS))


def _alert(
    alert_id: str,
    area: str,
    severity: str,
    title: str,
    detail: str,
    items: list[str] | None = None,
    module: str | None = None,
) -> dict:
    return {
        "id": alert_id,
        "area": area,
        "severity": severity,
        "title": title,
        "detail": detail,
        "items": (items or [])[:MAX_ITEMS],
        "more": max(0, len(items or []) - MAX_ITEMS),
        "module": module,
    }


def _table_exists(conn: sqlite3.Connection, name: str) -> bool:
    row = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", (name,)
    ).fetchone()
    return row is not None


def _material_label(row: sqlite3.Row) -> str:
    color = row["color_name"]
    name = str(row["name"])
    return f"{name} {color}" if color and str(color).lower() not in name.lower() else name


def _available(row: sqlite3.Row) -> float:
    """Saldo que dá para usar: o do estoque menos os lotes bloqueados."""
    return max(0.0, float(row["current_stock"] or 0) - float(row["blocked_stock"] or 0))


def _held(row: sqlite3.Row) -> str:
    blocked = float(row["blocked_stock"] or 0)
    return f", fora {qty(blocked)} em lote bloqueado" if blocked > 0 else ""


# -------------------------------------------------------------------- regras


def stock_alerts(conn: sqlite3.Connection, owner: str, now: int) -> list[dict]:
    alerts: list[dict] = []
    materials = conn.execute(
        "SELECT id, name, color_name, category, unit, current_stock, minimum_stock, "
        f"reorder_point, {MATERIAL_STOCK_EXTRAS} FROM materials m WHERE owner_sub = ? ORDER BY name",
        (owner,),
    ).fetchall()

    # Um item aparece em um alerta só, no mais grave.
    level = {m["id"]: stock_level(m) for m in materials}
    empty = [m for m in materials if level[m["id"]] == "empty"]
    low = [m for m in materials if level[m["id"]] == "low"]
    reorder = [m for m in materials if level[m["id"]] == "reorder"]
    if empty:
        alerts.append(
            _alert(
                "stock-empty",
                "estoque",
                "critical",
                f"{plural(len(empty), 'item zerado', 'itens zerados')} no estoque",
                "Itens acompanhados sem saldo para usar. Jobs que dependem deles param.",
                [f"{_material_label(m)}: 0 {m['unit']}{_held(m)}" for m in empty],
                "inventory",
            )
        )
    if low:
        alerts.append(
            _alert(
                "stock-low",
                "estoque",
                "warning",
                f"{plural(len(low), 'item', 'itens')} no mínimo ou abaixo",
                "Hora de repor antes que zere.",
                [
                    f"{_material_label(m)}: {qty(_available(m))} {m['unit']} "
                    f"(mínimo {qty(m['minimum_stock'])}){_held(m)}"
                    for m in low
                ],
                "inventory",
            )
        )
    if reorder:
        alerts.append(
            _alert(
                "stock-reorder",
                "estoque",
                "warning",
                f"{plural(len(reorder), 'item', 'itens')} no ponto de pedido",
                "Compre agora para chegar antes do mínimo. Já conta o que está a caminho.",
                [
                    f"{_material_label(m)}: {qty(_available(m))} {m['unit']} "
                    f"(ponto de pedido {qty(m['reorder_point'])})"
                    + (f", {qty(m['on_order'])} a caminho" if float(m["on_order"] or 0) > 0 else "")
                    + _held(m)
                    for m in reorder
                ],
                "inventory",
            )
        )

    # Fila de produção que pede mais filamento do que há no estoque.
    demand = conn.execute(
        "SELECT material_id, SUM(filament_used) AS grams, COUNT(*) AS jobs FROM print_jobs "
        "WHERE owner_sub = ? AND material_id IS NOT NULL AND filament_used > 0 "
        "AND LOWER(status) NOT IN ('completed', 'concluído', 'concluido', 'done', "
        "'cancelled', 'canceled', 'cancelado', 'failed', 'falhou', 'error') "
        "GROUP BY material_id",
        (owner,),
    ).fetchall()
    by_id = {str(m["id"]): m for m in materials}
    short = []
    for row in demand:
        material = by_id.get(str(row["material_id"]))
        if material is None:
            continue
        need = float(row["grams"] or 0)
        have = _available(material)
        if need > have:
            short.append(
                f"{_material_label(material)}: fila pede {qty(need)} g, há {qty(have)} g "
                f"({plural(int(row['jobs']), 'job', 'jobs')}){_held(material)}"
            )
    if short:
        alerts.append(
            _alert(
                "stock-queue-short",
                "estoque",
                "critical",
                f"Fila de produção sem filamento suficiente ({len(short)})",
                "A soma dos jobs na fila passa do que há no estoque desse filamento.",
                short,
                "inventory",
            )
        )

    late_orders = conn.execute(
        "SELECT l.code, l.expected_at, m.name, m.color_name FROM material_lots l "
        "LEFT JOIN materials m ON m.id = l.material_id AND m.owner_sub = l.owner_sub "
        "WHERE l.owner_sub = ? AND l.status = 'ordered' AND l.expected_at IS NOT NULL "
        "AND l.expected_at < ? ORDER BY l.expected_at",
        (owner, start_of_today_br(now)),
    ).fetchall()
    if late_orders:
        alerts.append(
            _alert(
                "stock-orders-late",
                "estoque",
                "warning",
                f"{plural(len(late_orders), 'compra atrasada', 'compras atrasadas')}",
                "Pedidos de compra que passaram da data prevista de chegada.",
                [
                    f"{row['code']}"
                    + (f" ({_material_label(row)})" if row["name"] else "")
                    + f": previsto {day(row['expected_at'])}, "
                    f"{plural(days_between(row['expected_at'], now), 'dia', 'dias')} de atraso"
                    for row in late_orders
                ],
                "inventory",
            )
        )
    return alerts


def _receivables(conn: sqlite3.Connection, owner: str) -> list[dict]:
    """Valores em aberto a receber: parcela por parcela quando há parcelamento."""
    invoices = conn.execute(
        "SELECT i.id, i.number, i.total, i.status, i.due_date, "
        "COALESCE(c.name, s.name) AS customer FROM invoices i "
        "LEFT JOIN companies c ON c.id = i.company_id AND c.owner_sub = i.owner_sub "
        "LEFT JOIN suppliers s ON s.id = i.supplier_id AND s.owner_sub = i.owner_sub "
        "WHERE i.owner_sub = ?",
        (owner,),
    ).fetchall()
    has_installments = _table_exists(conn, "invoice_installments")
    open_rows: list[dict] = []
    for invoice in invoices:
        if str(invoice["status"] or "").lower() in CLOSED_INVOICE:
            continue
        installments = (
            conn.execute(
                "SELECT seq, amount, due_date, status, is_down_payment FROM invoice_installments "
                "WHERE owner_sub = ? AND invoice_id = ? ORDER BY seq",
                (owner, invoice["id"]),
            ).fetchall()
            if has_installments
            else []
        )
        if installments:
            for part in installments:
                if str(part["status"] or "").lower() in PAID or part["due_date"] is None:
                    continue
                label = "entrada" if part["is_down_payment"] else f"parcela {part['seq']}"
                open_rows.append(
                    {
                        "label": f"Fatura {invoice['number']} ({label})",
                        "customer": invoice["customer"],
                        "amount": float(part["amount"] or 0),
                        "due": float(part["due_date"]),
                    }
                )
            continue
        if invoice["due_date"] is None:
            continue
        settled = conn.execute(
            "SELECT COALESCE(SUM(amount), 0) FROM invoice_settlements "
            "WHERE owner_sub = ? AND invoice_id = ?",
            (owner, invoice["id"]),
        ).fetchone()[0]
        remaining = float(invoice["total"] or 0) - float(settled or 0)
        if remaining <= 0.004:
            continue
        open_rows.append(
            {
                "label": f"Fatura {invoice['number']}",
                "customer": invoice["customer"],
                "amount": remaining,
                "due": float(invoice["due_date"]),
            }
        )
    return open_rows


def finance_alerts(conn: sqlite3.Connection, owner: str, now: int) -> list[dict]:
    alerts: list[dict] = []
    soon = now + DUE_SOON_DAYS * DAY_MS
    # Vencimento é por dia: o que vence hoje ainda não está vencido.
    today = start_of_today_br(now)

    receivables = _receivables(conn, owner)
    overdue_in = sorted((r for r in receivables if r["due"] < today), key=lambda r: r["due"])
    if overdue_in:
        total = sum(r["amount"] for r in overdue_in)
        oldest = days_between(overdue_in[0]["due"], now)
        alerts.append(
            _alert(
                "fin-receivables-overdue",
                "financeiro",
                "critical",
                f"{plural(len(overdue_in), 'recebimento vencido', 'recebimentos vencidos')} "
                f"({money(total)})",
                f"O mais antigo venceu há {plural(oldest, 'dia', 'dias')}. Cobrar antes que vire perda.",
                [
                    f"{r['label']}"
                    + (f" · {r['customer']}" if r["customer"] else "")
                    + f": {money(r['amount'])}, venceu {day(r['due'])}"
                    for r in overdue_in
                ],
                "financeiro",
            )
        )

    payables = conn.execute(
        "SELECT p.description, p.amount, p.due_date, COALESCE(s.name, c.name) AS supplier FROM payables p "
        "LEFT JOIN companies c ON c.id = p.company_id AND c.owner_sub = p.owner_sub "
        "LEFT JOIN suppliers s ON s.id = p.supplier_id AND s.owner_sub = p.owner_sub "
        "WHERE p.owner_sub = ? AND p.status = 'open' AND p.due_date IS NOT NULL "
        "ORDER BY p.due_date",
        (owner,),
    ).fetchall()
    overdue_out = [p for p in payables if float(p["due_date"]) < today]
    due_out = [p for p in payables if today <= float(p["due_date"]) <= soon]

    def payable_line(row: sqlite3.Row, verb: str) -> str:
        who = f" · {row['supplier']}" if row["supplier"] else ""
        return f"{row['description']}{who}: {money(row['amount'])}, {verb} {day(row['due_date'])}"

    if overdue_out:
        total = sum(float(p["amount"] or 0) for p in overdue_out)
        alerts.append(
            _alert(
                "fin-payables-overdue",
                "financeiro",
                "critical",
                f"{plural(len(overdue_out), 'conta a pagar vencida', 'contas a pagar vencidas')} "
                f"({money(total)})",
                "Contas em atraso podem gerar juros e travar fornecedores.",
                [payable_line(p, "venceu") for p in overdue_out],
                "financeiro",
            )
        )
    if due_out:
        total = sum(float(p["amount"] or 0) for p in due_out)
        alerts.append(
            _alert(
                "fin-payables-due",
                "financeiro",
                "warning",
                f"{plural(len(due_out), 'conta vence', 'contas vencem')} em {DUE_SOON_DAYS} dias "
                f"({money(total)})",
                "Separe o dinheiro para não atrasar.",
                [payable_line(p, "vence") for p in due_out],
                "financeiro",
            )
        )

    accounts = conn.execute(
        "SELECT a.name, a.opening_balance + COALESCE(SUM(CASE WHEN m.type = 'in' THEN m.amount "
        "WHEN m.type = 'out' THEN -m.amount ELSE 0 END), 0) AS balance "
        "FROM cash_accounts a LEFT JOIN cash_movements m "
        "ON m.cash_account_id = a.id AND m.owner_sub = a.owner_sub "
        "WHERE a.owner_sub = ? AND a.active = 1 GROUP BY a.id ORDER BY a.name",
        (owner,),
    ).fetchall()
    if accounts:
        balance = sum(float(a["balance"] or 0) for a in accounts)
        negative = [a for a in accounts if float(a["balance"] or 0) < 0]
        if balance < 0 or negative:
            alerts.append(
                _alert(
                    "fin-cash-negative",
                    "financeiro",
                    "critical",
                    f"Caixa negativo ({money(balance)} no total)"
                    if balance < 0
                    else f"{plural(len(negative), 'conta de caixa negativa', 'contas de caixa negativas')}",
                    "Saldo abaixo de zero. Confira lançamentos ou cubra a conta.",
                    [f"{a['name']}: {money(a['balance'])}" for a in negative],
                    "financeiro",
                )
            )
        else:
            incoming = sum(r["amount"] for r in receivables if now <= r["due"] <= soon)
            outgoing = sum(float(p["amount"] or 0) for p in overdue_out + due_out)
            projected = balance + incoming - outgoing
            if projected < 0:
                alerts.append(
                    _alert(
                        "fin-cash-projection",
                        "financeiro",
                        "warning",
                        f"Caixa pode ficar negativo em {DUE_SOON_DAYS} dias ({money(projected)})",
                        f"Saldo de hoje {money(balance)} + a receber {money(incoming)} "
                        f"− a pagar {money(outgoing)} (inclui vencidas).",
                        [],
                        "financeiro",
                    )
                )
    return alerts


def operations_alerts(conn: sqlite3.Connection, owner: str, now: int) -> list[dict]:
    alerts: list[dict] = []
    jobs = conn.execute(
        "SELECT name, status, priority, customer_name, created_at, updated_at, due_at, printer, "
        "ml_order_id, stage FROM print_jobs WHERE owner_sub = ? ORDER BY created_at",
        (owner,),
    ).fetchall()
    # Pedido do Mercado Livre já tem o próprio alerta de despacho.
    today = start_of_today_br(now)
    dated = sorted(
        (
            j
            for j in jobs
            if j["due_at"] is not None
            and not j["ml_order_id"]
            and j["stage"] != "done"
            and str(j["status"] or "").lower() not in DONE_JOB
            and j["due_at"] <= today + DAY_MS
        ),
        key=lambda j: j["due_at"],
    )
    late = [j for j in dated if j["due_at"] < today]
    due = [j for j in dated if j["due_at"] >= today]

    def due_line(job: sqlite3.Row) -> str:
        return f"{job['name']}: prazo {day(job['due_at'])}" + (
            f", {job['printer']}" if job["printer"] else ""
        )

    if late:
        alerts.append(
            _alert(
                "ops-jobs-late",
                "operacoes",
                "critical",
                plural(len(late), "job atrasado", "jobs atrasados"),
                "O prazo passou e o job ainda não terminou.",
                [due_line(j) for j in late],
                "production",
            )
        )
    if due:
        alerts.append(
            _alert(
                "ops-jobs-due",
                "operacoes",
                "warning",
                plural(len(due), "job vence até amanhã", "jobs vencem até amanhã"),
                "Confira se a impressora dá conta do prazo.",
                [due_line(j) for j in due],
                "production",
            )
        )
    failed = [j for j in jobs if str(j["status"] or "").lower() in FAILED_JOB]
    if failed:
        alerts.append(
            _alert(
                "ops-jobs-failed",
                "operacoes",
                "critical",
                f"{plural(len(failed), 'job com falha', 'jobs com falha')}",
                "Jobs marcados como falha esperando decisão (reimprimir ou cancelar).",
                [str(j["name"]) for j in failed],
                "production",
            )
        )
    stale_limit = now - JOB_STALE_DAYS * DAY_MS
    stale = [
        j
        for j in jobs
        if str(j["status"] or "").lower() not in DONE_JOB | FAILED_JOB
        and float(j["updated_at"] or j["created_at"] or now) < stale_limit
    ]
    if stale:
        urgent = any(str(j["priority"] or "").lower() in {"high", "urgent", "alta", "urgente"} for j in stale)
        alerts.append(
            _alert(
                "ops-jobs-stale",
                "operacoes",
                "critical" if urgent else "warning",
                f"{plural(len(stale), 'job parado', 'jobs parados')} há mais de {JOB_STALE_DAYS} dias",
                "Jobs abertos sem nenhuma mudança na semana. Confira se travaram."
                + (" Há job de prioridade alta entre eles." if urgent else ""),
                [
                    f"{j['name']}: parado há "
                    f"{plural(days_between(float(j['updated_at'] or j['created_at']), now), 'dia', 'dias')}"
                    for j in stale
                ],
                "production",
            )
        )

    if _table_exists(conn, "nonconformances"):
        open_nc = conn.execute(
            "SELECT defect, action_due, occurred_at FROM nonconformances "
            "WHERE owner_sub = ? AND status = 'open' ORDER BY occurred_at",
            (owner,),
        ).fetchall()
        late_nc = [n for n in open_nc if n["action_due"] is not None and float(n["action_due"]) < start_of_today_br(now)]
        if late_nc:
            alerts.append(
                _alert(
                    "ops-nc-action-late",
                    "operacoes",
                    "critical",
                    f"{plural(len(late_nc), 'ação corretiva atrasada', 'ações corretivas atrasadas')}",
                    "Não conformidades com prazo de ação vencido: a falha pode se repetir.",
                    [f"{n['defect']}: prazo {day(n['action_due'])}" for n in late_nc],
                    "production",
                )
            )
        rest = [n for n in open_nc if n not in late_nc]
        if rest:
            alerts.append(
                _alert(
                    "ops-nc-open",
                    "operacoes",
                    "warning",
                    f"{plural(len(rest), 'não conformidade aberta', 'não conformidades abertas')}",
                    "Falhas registradas que ainda não foram tratadas e fechadas.",
                    [f"{n['defect']}: aberta em {day(n['occurred_at'])}" for n in rest],
                    "production",
                )
            )

    since = now - FAILURE_WINDOW_DAYS * DAY_MS
    row = conn.execute(
        "SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN success = 0 THEN 1 ELSE 0 END), 0) AS bad "
        "FROM production_logs WHERE owner_sub = ? AND created_at >= ?",
        (owner, since),
    ).fetchone()
    total, bad = int(row["total"] or 0), int(row["bad"] or 0)
    if total >= FAILURE_MIN_LOGS and bad / total >= FAILURE_RATE_WARN:
        alerts.append(
            _alert(
                "ops-failure-rate",
                "operacoes",
                "critical" if bad / total >= 2 * FAILURE_RATE_WARN else "warning",
                f"Taxa de falha de {round(100 * bad / total)}% em {FAILURE_WINDOW_DAYS} dias",
                f"{bad} de {total} registros de produção falharam. Revise perfil, mesa e filamento.",
                [],
                "production",
            )
        )
    return alerts


def mercadolivre_alerts(conn: sqlite3.Connection, owner: str, now: int) -> list[dict]:
    """Prazos de despacho e pendências dos pedidos do Mercado Livre (só no servidor local)."""
    if not _table_exists(conn, "ml_orders"):
        return []
    from .. import mercadolivre as ml

    alerts: list[dict] = []
    today = ml.br_today(now)
    buckets = ml.deadline_buckets(ml.open_orders(conn, owner), today)

    def lines(orders: list[dict]) -> list[str]:
        return [f"#{o['orderId']} · {o['summary']} · despachar {ml.day_label(o['handlingLimit'])}" for o in orders]

    for key, severity, title, detail in (
        ("late", "critical", "pedido do Mercado Livre atrasado|pedidos do Mercado Livre atrasados",
         "O prazo de despacho passou e o job ainda não terminou."),
        ("cancelled", "critical", "pedido cancelado com job aberto|pedidos cancelados com job aberto",
         "O Mercado Livre cancelou (ou marcou risco de fraude). Cancele o job pela Produção, com motivo."),
        ("today", "critical", "pedido do Mercado Livre para despachar hoje|pedidos do Mercado Livre para despachar hoje",
         "Priorize estes jobs na fila da impressora."),
        ("tomorrow", "warning", "pedido do Mercado Livre para despachar amanhã|pedidos do Mercado Livre para despachar amanhã",
         "Confira se a fila de impressão comporta o prazo."),
    ):
        orders = buckets[key]
        if orders:
            one, many = title.split("|")
            alerts.append(
                _alert(f"ml-{key}", "operacoes", severity, plural(len(orders), one, many), detail, lines(orders), "production")
            )
    unlinked = ml.unlinked_items(conn, owner)
    if unlinked:
        alerts.append(
            _alert(
                "ml-unlinked",
                "operacoes",
                "warning",
                plural(len(unlinked), "anúncio sem produto vinculado", "anúncios sem produto vinculado"),
                "Jobs do Mercado Livre sem ficha (filamento, gramas e horas). Vincule em Configurações › Mercado Livre.",
                [f"{u['itemId']} · {u['title']}" for u in unlinked],
                "production",
            )
        )
    row = conn.execute(
        "SELECT enabled, last_sync_error FROM ml_settings WHERE owner_sub = ?", (owner,)
    ).fetchone()
    if row is not None and row["enabled"] and row["last_sync_error"]:
        alerts.append(
            _alert(
                "ml-sync-error",
                "operacoes",
                "warning",
                "A consulta ao Mercado Livre falhou",
                str(row["last_sync_error"]),
                [],
                "production",
            )
        )
    return alerts


def compute_alerts(conn: sqlite3.Connection, owner: str, now: int | None = None) -> list[dict]:
    stamp = now if now is not None else now_ms()
    alerts = (
        finance_alerts(conn, owner, stamp)
        + stock_alerts(conn, owner, stamp)
        + operations_alerts(conn, owner, stamp)
        + mercadolivre_alerts(conn, owner, stamp)
    )
    alerts.sort(key=lambda a: (SEVERITY_ORDER[a["severity"]], AREA_ORDER[a["area"]]))
    return alerts


# --------------------------------------------------------------- análise IA

AREA_LABEL = {"financeiro": "Financeiro", "estoque": "Estoque", "operacoes": "Operações"}

ANALYSIS_PROMPT = """Você é o analista de operações de um pequeno estúdio de impressão 3D FDM (ERP PatoBoia).
Recebe a lista de alertas que o sistema calculou hoje. Responda em português do Brasil, em Markdown curto:
1. **Prioridade de hoje**: no máximo 3 ações, na ordem em que devem ser feitas, cada uma com o motivo em uma frase.
2. **Riscos ligados**: quando um alerta agrava outro (ex.: caixa curto + compra atrasada), diga em uma frase.
3. **Pode esperar**: o que não é urgente.
Use só o que está nos alertas; não invente números, clientes nem prazos. Se não houver alertas, diga que está tudo em ordem."""


def analysis_payload(alerts: list[dict]) -> str:
    """Texto enviado ao provedor: só área, gravidade, título e resumo de cada alerta."""
    if not alerts:
        return "Nenhum alerta hoje."
    lines = []
    for alert in alerts:
        severity = "CRÍTICO" if alert["severity"] == "critical" else "atenção"
        lines.append(
            f"- [{AREA_LABEL[alert['area']]} · {severity}] {alert['title']}. {alert['detail']}"
        )
    return "\n".join(lines)


def _counts(alerts: list[dict]) -> dict:
    return {
        "critical": sum(1 for a in alerts if a["severity"] == "critical"),
        "warning": sum(1 for a in alerts if a["severity"] == "warning"),
    }


# ------------------------------------------------------------------- rotas


@router.get("/api/ai/alerts")
def list_alerts(conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)):
    alerts = compute_alerts(conn, user["sub"])
    settings = ai_router.read_settings(conn, user["sub"])
    return {
        "alerts": alerts,
        "counts": _counts(alerts),
        "generatedAt": now_ms(),
        "aiEnabled": bool(settings and settings.get("alertsAi")),
    }


@router.post("/api/ai/alerts/analyze")
async def analyze_alerts(
    conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)
):
    settings = ai_router.read_settings(conn, user["sub"])
    if not settings:
        return error("Conecte uma IA em Configurações › IA e alertas antes de analisar.", 409)
    if not settings.get("alertsAi"):
        return error(
            "A análise por IA está desligada. Ligue em Configurações › IA e alertas.", 409
        )
    alerts = compute_alerts(conn, user["sub"])
    messages = [
        {"role": "system", "content": ANALYSIS_PROMPT},
        {"role": "user", "content": f"ALERTAS DE HOJE\n{analysis_payload(alerts)}"},
    ]
    try:
        answer = await ai_router.complete(settings, messages)
    except ai_router.AiError as exc:
        return error(str(exc), 502)
    return {
        "analysis": answer["reply"],
        "model": answer["model"],
        "sent": messages[1]["content"],
        "generatedAt": now_ms(),
    }
