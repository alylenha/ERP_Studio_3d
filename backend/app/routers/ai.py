"""Assistente de IA: snapshot do sistema, configuração e conversa (LLM OpenAI-compatible)."""

from __future__ import annotations

import json
import re
import sqlite3
from datetime import datetime, timezone
from typing import Any, AsyncIterator
from urllib.parse import urlparse

import httpx
from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse, StreamingResponse

from ..auth import current_user
from ..db import db_dep
from ..secret_box import decrypt, encrypt
from ._common import MATERIAL_STOCK_EXTRAS, error, now_ms, start_of_today_br, stock_level

router = APIRouter()

PRESETS = ["ollama", "lmstudio", "openai", "groq", "openrouter", "google", "custom"]

# Google Gemini pela API compatível com OpenAI.
GOOGLE_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai"

DEFAULT_SETTINGS = {
    "preset": "ollama",
    "transport": "server",
    "baseUrl": "http://localhost:11434/v1",
    "model": "llama3.1",
    "apiKey": None,
    "alertsAi": False,
}

PAID_STATUS = ["paid", "paga", "pago"]
DRAFT_STATUS = ["draft", "rascunho"]
LOCAL_HOSTS = {"localhost", "127.0.0.1", "0.0.0.0", "[::1]", "::1", "host.docker.internal"}
MONTH_PATTERN = re.compile(r"^\d{4}-(0[1-9]|1[0-2])$")
SETTINGS_SQL = (
    "SELECT preset, transport, base_url, model, api_key, alerts_ai FROM ai_settings "
    "WHERE owner_sub = ?"
)


class AiError(Exception):
    pass


# --------------------------------------------------------------- formatação


STOCK_FLAG = {
    "empty": " · ZERADO",
    "low": " · ABAIXO DO MÍNIMO",
    "reorder": " · NO PONTO DE PEDIDO",
}


def _day(value: Any) -> str:
    try:
        stamp = float(value)
    except (TypeError, ValueError):
        return "—"
    if stamp <= 0:
        return "—"
    date = datetime.fromtimestamp(stamp / 1000, tz=timezone.utc)
    return f"{date.day:02d}/{date.month:02d}/{date.year}"


def _money(value: Any) -> str:
    try:
        amount = float(value or 0)
    except (TypeError, ValueError):
        amount = 0.0
    whole, cents = f"{abs(amount):.2f}".split(".")
    grouped = ""
    for index, char in enumerate(reversed(whole)):
        if index and index % 3 == 0:
            grouped = "." + grouped
        grouped = char + grouped
    return f"R$ {'-' if amount < 0 else ''}{grouped},{cents}"


def _num(value: Any) -> str:
    try:
        amount = float(value or 0)
    except (TypeError, ValueError):
        amount = 0.0
    rounded = round(amount * 100) / 100
    return str(int(rounded)) if rounded == int(rounded) else str(rounded)


def _total(rows: list[sqlite3.Row], key: str) -> float:
    result = 0.0
    for row in rows:
        try:
            result += float(row[key] or 0)
        except (TypeError, ValueError):
            continue
    return result


def _is_paid(status: Any) -> bool:
    return str(status).lower() in PAID_STATUS


def _is_draft(status: Any) -> bool:
    return str(status).lower() in DRAFT_STATUS


def _is_overdue(invoice: sqlite3.Row, now: int) -> bool:
    return (
        not _is_paid(invoice["status"])
        and not _is_draft(invoice["status"])
        and bool(invoice["due_date"])
        and float(invoice["due_date"]) < start_of_today_br(now)
    )


def _job_tone(status: Any) -> str:
    value = str(status).lower()
    if value in {"completed", "concluído", "concluido", "done"}:
        return "done"
    if value in {"printing", "imprimindo", "in_progress"}:
        return "printing"
    if value in {"failed", "falhou", "error"}:
        return "failed"
    return "queued"


# ------------------------------------------------------- snapshot do sistema


def build_snapshot(conn: sqlite3.Connection, owner: str) -> str:
    now = now_ms()

    def query(sql: str, *params: Any) -> list[sqlite3.Row]:
        return conn.execute(sql, params).fetchall()

    companies = query(
        "SELECT id, name, description FROM companies WHERE owner_sub = ? ORDER BY name LIMIT 80",
        owner,
    )
    contacts = query(
        "SELECT first_name, last_name, email, role, company_id FROM contacts "
        "WHERE owner_sub = ? ORDER BY created_at DESC LIMIT 80",
        owner,
    )
    deals = query(
        "SELECT title, value, stage, probability, closing_date FROM deals "
        "WHERE owner_sub = ? ORDER BY value DESC LIMIT 80",
        owner,
    )
    invoices = query(
        "SELECT number, company_id, total, status, issue_date, due_date, paid_date FROM invoices "
        "WHERE owner_sub = ? ORDER BY issue_date DESC LIMIT 300",
        owner,
    )
    expenses = query(
        "SELECT description, amount, category, date FROM expenses "
        "WHERE owner_sub = ? ORDER BY date DESC LIMIT 120",
        owner,
    )
    materials = query(
        "SELECT name, unit, current_stock, minimum_stock, maximum_stock, cost_per_unit, supplier, "
        f"reorder_point, location, {MATERIAL_STOCK_EXTRAS} FROM materials m WHERE owner_sub = ? "
        "ORDER BY current_stock ASC LIMIT 100",
        owner,
    )
    jobs = query(
        "SELECT name, status, priority, material, filament_used, print_time, final_weight, "
        "sell_price, cost_price, customer_name, created_at, completed_at, due_at, printer "
        "FROM print_jobs "
        "WHERE owner_sub = ? ORDER BY created_at DESC LIMIT 120",
        owner,
    )
    logs = query(
        "SELECT weight_used, duration_minutes, success, notes, created_at FROM production_logs "
        "WHERE owner_sub = ? ORDER BY created_at DESC LIMIT 60",
        owner,
    )
    suppliers = query(
        "SELECT id, name, contact_person, payment_terms FROM suppliers "
        "WHERE owner_sub = ? ORDER BY name LIMIT 60",
        owner,
    )
    accounts = query(
        "SELECT a.id, a.name, a.opening_balance, "
        "COALESCE(SUM(CASE WHEN m.type = 'in' THEN m.amount "
        "WHEN m.type = 'out' THEN -m.amount ELSE 0 END), 0) AS movement_total "
        "FROM cash_accounts a "
        "LEFT JOIN cash_movements m ON m.cash_account_id = a.id AND m.owner_sub = a.owner_sub "
        "WHERE a.owner_sub = ? GROUP BY a.id ORDER BY a.name",
        owner,
    )
    movements = query(
        "SELECT type, amount, description, category, party_type, party_id, cash_account_id, date "
        "FROM cash_movements WHERE owner_sub = ? ORDER BY date DESC, created_at DESC LIMIT 40",
        owner,
    )
    recurring = query(
        "SELECT name, company_id, amount, due_day, start_month, active FROM recurring_invoices "
        "WHERE owner_sub = ? ORDER BY name LIMIT 40",
        owner,
    )

    company_name = {str(row["id"]): str(row["name"]) for row in companies}
    supplier_name = {str(row["id"]): str(row["name"]) for row in suppliers}
    account_name = {str(row["id"]): str(row["name"]) for row in accounts}

    def name_of(value: Any) -> str:
        if not value:
            return "sem cliente"
        return company_name.get(str(value), "cliente removido")

    lines: list[str] = []
    stamp = datetime.fromtimestamp(now / 1000, tz=timezone.utc)
    lines.append(f"AGORA: {_day(now)} {stamp.hour:02d}:{stamp.minute:02d} UTC")

    def section(title: str) -> None:
        lines.extend(["", f"### {title}"])

    def item(text_line: str) -> None:
        lines.append(f"- {text_line}")

    paid = [row for row in invoices if _is_paid(row["status"])]
    drafts = [row for row in invoices if _is_draft(row["status"])]
    overdue = [row for row in invoices if _is_overdue(row, now)]
    opened = [row for row in invoices if not _is_paid(row["status"]) and not _is_draft(row["status"])]
    upcoming = sorted(
        [row for row in opened if not _is_overdue(row, now)],
        key=lambda row: float(row["due_date"] or 0),
    )

    section("FINANCEIRO · FATURAS")
    if not invoices:
        item("Nenhuma fatura cadastrada.")
    else:
        item(
            f"Total: {len(invoices)} faturas · {_money(_total(invoices, 'total'))} · "
            f"pagas {len(paid)} ({_money(_total(paid, 'total'))}) · "
            f"em aberto {len(opened)} ({_money(_total(opened, 'total'))}) · "
            f"vencidas {len(overdue)} ({_money(_total(overdue, 'total'))}) · "
            f"rascunhos {len(drafts)}"
        )
        if paid:
            item(f"Ticket médio pago: {_money(_total(paid, 'total') / len(paid))}")
        if overdue:
            lines.append("Vencidas:")
            for invoice in sorted(overdue, key=lambda row: float(row["due_date"] or 0))[:15]:
                days = int((now - float(invoice["due_date"] or 0)) // 86_400_000)
                item(
                    f"#{invoice['number']} · {name_of(invoice['company_id'])} · "
                    f"{_money(invoice['total'])} · venceu {_day(invoice['due_date'])} "
                    f"({days} dias de atraso)"
                )
        if upcoming:
            lines.append("A vencer:")
            for invoice in upcoming[:15]:
                item(
                    f"#{invoice['number']} · {name_of(invoice['company_id'])} · "
                    f"{_money(invoice['total'])} · vence {_day(invoice['due_date'])}"
                )
        by_client: dict[str, dict[str, float]] = {}
        for invoice in opened:
            key = name_of(invoice["company_id"])
            entry = by_client.setdefault(key, {"total": 0.0, "count": 0})
            entry["total"] += float(invoice["total"] or 0)
            entry["count"] += 1
        top_clients = sorted(by_client.items(), key=lambda pair: -pair[1]["total"])[:6]
        if top_clients:
            lines.append("Maiores saldos a receber:")
            for name, value in top_clients:
                item(f"{name}: {_money(value['total'])} em {int(value['count'])} fatura(s)")

    section("FINANCEIRO · DESPESAS")
    since90 = now - 90 * 86_400_000
    recent = [row for row in expenses if float(row["date"] or 0) >= since90]
    if not expenses:
        item("Nenhuma despesa cadastrada.")
    else:
        item(f"Últimos 90 dias: {_money(_total(recent, 'amount'))} em {len(recent)} lançamentos")
        by_category: dict[str, float] = {}
        for expense in recent:
            key = str(expense["category"] or "sem categoria")
            by_category[key] = by_category.get(key, 0.0) + float(expense["amount"] or 0)
        for category, value in sorted(by_category.items(), key=lambda pair: -pair[1])[:10]:
            item(f"{category}: {_money(value)}")
        lines.append("Despesas recentes:")
        for expense in expenses[:10]:
            item(
                f"{_day(expense['date'])} · {expense['description']} · "
                f"{_money(expense['amount'])} · {expense['category'] or 'sem categoria'}"
            )

    section("FINANCEIRO · CAIXAS E MOVIMENTAÇÕES")
    if not accounts:
        item("Nenhum caixa cadastrado.")
    else:
        balance = 0.0
        for account in accounts:
            value = float(account["opening_balance"] or 0) + float(account["movement_total"] or 0)
            balance += value
            item(
                f"{account['name']}: saldo {_money(value)} "
                f"(inicial {_money(account['opening_balance'])})"
            )
        item(f"Saldo consolidado: {_money(balance)}")
    if movements:
        inflow = [row for row in movements if row["type"] == "in"]
        outflow = [row for row in movements if row["type"] == "out"]
        item(
            f"Últimas {len(movements)} movimentações: entradas {_money(_total(inflow, 'amount'))}, "
            f"saídas {_money(_total(outflow, 'amount'))}"
        )
        lines.append("Movimentações recentes:")
        for movement in movements[:12]:
            party_map = supplier_name if movement["party_type"] == "supplier" else company_name
            party_label = "fornecedor" if movement["party_type"] == "supplier" else "cliente"
            item(
                f"{_day(movement['date'])} · "
                f"{'entrada' if movement['type'] == 'in' else 'saída'} "
                f"{_money(movement['amount'])} · {movement['description']} · "
                f"{party_label} {party_map.get(str(movement['party_id']), 'removido')} · "
                f"caixa {account_name.get(str(movement['cash_account_id']), '—')}"
            )

    section("CRM")
    item(
        f"Empresas/clientes: {len(companies)} · contatos: {len(contacts)} · "
        f"negócios: {len(deals)}"
    )
    for company in companies[:20]:
        suffix = f" — {company['description']}" if company["description"] else ""
        item(f"Empresa: {company['name']}{suffix}")
    closed_stages = {"won", "ganho", "closed", "lost", "perdido"}
    open_deals = [row for row in deals if str(row["stage"]).lower() not in closed_stages]
    item(
        f"Pipeline aberto: {_money(_total(open_deals, 'value'))} em "
        f"{len(open_deals)} negócio(s)"
    )
    by_stage: dict[str, dict[str, float]] = {}
    for deal in open_deals:
        entry = by_stage.setdefault(str(deal["stage"]), {"total": 0.0, "count": 0})
        entry["total"] += float(deal["value"] or 0)
        entry["count"] += 1
    for stage, value in sorted(by_stage.items(), key=lambda pair: -pair[1]["total"]):
        item(f"Etapa {stage}: {int(value['count'])} negócio(s) · {_money(value['total'])}")
    for deal in deals[:12]:
        item(
            f"Negócio: {deal['title']} · {_money(deal['value'])} · etapa {deal['stage']} · "
            f"{_num(deal['probability'])}% · fecha {_day(deal['closing_date'])}"
        )
    for contact in contacts[:10]:
        full_name = " ".join(
            part for part in [contact["first_name"], contact["last_name"]] if part
        )
        role = f" ({contact['role']})" if contact["role"] else ""
        email = f" · {contact['email']}" if contact["email"] else ""
        company = (
            f" · {company_name.get(str(contact['company_id']), '—')}"
            if contact["company_id"]
            else ""
        )
        item(f"Contato: {full_name}{role}{email}{company}")

    section("PRODUÇÃO")
    done = [row for row in jobs if _job_tone(row["status"]) == "done"]
    printing = [row for row in jobs if _job_tone(row["status"]) == "printing"]
    failed = [row for row in jobs if _job_tone(row["status"]) == "failed"]
    queued = [row for row in jobs if _job_tone(row["status"]) == "queued"]
    item(
        f"Jobs: {len(jobs)} · na fila {len(queued)} · imprimindo {len(printing)} · "
        f"concluídos {len(done)} · falhas {len(failed)}"
    )
    if jobs:
        revenue = _total(done, "sell_price")
        cost = _total(done, "cost_price")
        item(
            f"Receita dos concluídos: {_money(revenue)} · custo {_money(cost)} · "
            f"margem {_money(revenue - cost)} · filamento total "
            f"{_num(_total(jobs, 'filament_used'))} g"
        )
        active = (printing + queued)[:15]
        if active:
            lines.append("Em andamento / fila:")
            for job in active:
                customer = (
                    f"cliente {job['customer_name']}"
                    if job["customer_name"]
                    else "sem cliente"
                )
                item(
                    f"{job['name']} · {job['status']} · prioridade {job['priority']} · "
                    f"{job['material'] or 'material não informado'} · "
                    f"{_num(job['filament_used'])} g · {customer} · "
                    f"{'prazo ' + _day(job['due_at']) if job['due_at'] else 'sem prazo'} · "
                    f"{job['printer'] or 'impressora não definida'}"
                )
        if done:
            lines.append("Concluídos recentes:")
            for job in done[:10]:
                item(
                    f"{job['name']} · {job['material'] or 'material não informado'} · "
                    f"{_num(job['final_weight'])} g · venda {_money(job['sell_price'])} · "
                    f"custo {_money(job['cost_price'])} · "
                    f"{_day(job['completed_at'] or job['created_at'])}"
                )
        if failed:
            lines.append("Falhas:")
            for job in failed[:8]:
                item(
                    f"{job['name']} · {job['material'] or '—'} · "
                    f"criado {_day(job['created_at'])}"
                )
    if logs:
        successes = len([row for row in logs if int(row["success"] or 0) == 1])
        item(
            f"Logs de produção: {len(logs)} registros · "
            f"{round(successes / len(logs) * 100)}% de sucesso · "
            f"{_num(_total(logs, 'weight_used'))} g consumidos · "
            f"{_num(_total(logs, 'duration_minutes'))} minutos"
        )

    section("ESTOQUE")
    if not materials:
        item("Nenhum material cadastrado.")
    else:
        stock_value = sum(
            float(material["current_stock"] or 0) * float(material["cost_per_unit"] or 0)
            for material in materials
        )
        item(f"Materiais: {len(materials)} · valor imobilizado {_money(stock_value)}")
        for material in materials:
            flag = STOCK_FLAG.get(stock_level(material), "")
            blocked = float(material["blocked_stock"] or 0)
            maximum = (
                _num(material["maximum_stock"]) if material["maximum_stock"] else "—"
            )
            item(
                f"{material['name']}: {_num(material['current_stock'])} {material['unit']} "
                f"(mínimo {_num(material['minimum_stock'])}, máximo {maximum}) · "
                f"custo {_money(material['cost_per_unit'])}/{material['unit']} · "
                f"fornecedor {material['supplier'] or '—'} · "
                f"ponto de pedido {_num(material['reorder_point'])}"
                f"{f' · {_num(blocked)} em lote bloqueado' if blocked else ''}"
                f"{flag}"
            )
        low_stock = [
            material["name"]
            for material in materials
            if stock_level(material) != "ok"
        ]
        if low_stock:
            item(f"Reposição necessária: {', '.join(low_stock)}")
    if suppliers:
        lines.append("Fornecedores:")
        for supplier in suppliers[:15]:
            contact = f" · {supplier['contact_person']}" if supplier["contact_person"] else ""
            terms = f" · {supplier['payment_terms']}" if supplier["payment_terms"] else ""
            item(f"{supplier['name']}{contact}{terms}")

    section("FATURAS RECORRENTES")
    if not recurring:
        item("Nenhum modelo recorrente cadastrado.")
    else:
        for model in recurring:
            item(
                f"{model['name']} · "
                f"{company_name.get(str(model['company_id']), 'cliente removido')} · "
                f"{_money(model['amount'])} · vencimento dia {model['due_day']} · "
                f"início {model['start_month']} · "
                f"{'ativa' if int(model['active'] or 0) else 'inativa'}"
            )

    if not invoices and not jobs and not materials and not companies:
        lines.extend(
            [
                "",
                "O workspace ainda está vazio: informe ao usuário que não há dados para "
                "analisar e sugira começar pelo cadastro de clientes, faturas e materiais.",
            ]
        )

    return "\n".join(lines)


# ------------------------------------------------------- provedor (OpenAI-like)


def _is_local_base_url(base_url: str) -> bool:
    try:
        host = urlparse(base_url).hostname or ""
    except ValueError:
        return False
    return host in LOCAL_HOSTS or host.endswith(".local")


def _provider_error(status: int, raw: str, settings: dict) -> str:
    detail = re.sub(r"\s+", " ", raw)[:240]
    if status in (401, 403):
        return f"O provedor recusou a chave de API ({status}). Confira a chave em Configurações."
    if status == 404:
        return (
            f'Endpoint ou modelo não encontrado (404). Confira a URL base (deve terminar em /v1) '
            f'e o modelo "{settings["model"]}".'
        )
    if status == 429:
        return "O provedor limitou as requisições (429). Tente novamente em instantes."
    if status == 400:
        return f"O provedor recusou a requisição (400). {detail}"
    return f"O provedor respondeu {status}. {detail}"


def _network_error(settings: dict, reason: str) -> str:
    timeout = "timeout" in reason.lower() or "timed out" in reason.lower()
    where = (
        ' Endereços locais só são alcançáveis quando o servidor roda nesta máquina; em um site '
        'publicado use a opção "Neste navegador".'
        if _is_local_base_url(settings["baseUrl"])
        else ""
    )
    if timeout:
        return (
            "O provedor demorou mais de 2 minutos para responder. "
            f"Tente um modelo menor ou mais rápido.{where}"
        )
    return (
        f"Não foi possível conectar em {settings['baseUrl']}. Verifique se o serviço está no ar "
        f"e se a URL base termina em /v1.{where}"
    )


def _payload(settings: dict, messages: list[dict], stream: bool) -> dict:
    payload = {
        "model": settings["model"],
        "messages": messages,
        "temperature": 0.2,
        "max_tokens": 1000,
        "stream": stream,
    }
    if settings.get("preset") == "google":
        # No Gemini o raciocínio conta dentro de max_tokens: pensa pouco e
        # deixa folga para a resposta não sair cortada.
        payload["max_tokens"] = 4000
        payload["reasoning_effort"] = "low"
    return payload


def _headers(settings: dict) -> dict[str, str]:
    headers = {"Content-Type": "application/json"}
    if settings.get("apiKey"):
        headers["Authorization"] = f"Bearer {settings['apiKey']}"
    return headers


def _message_text(parsed: Any) -> str:
    try:
        content = parsed["choices"][0]["message"]["content"]
    except (KeyError, IndexError, TypeError):
        content = None
    if isinstance(content, str) and content.strip():
        return content.strip()
    if isinstance(content, list):
        joined = "".join(
            part.get("text", "") for part in content if isinstance(part, dict)
        ).strip()
        if joined:
            return joined
    native = parsed.get("message", {}).get("content") if isinstance(parsed, dict) else None
    return native.strip() if isinstance(native, str) else ""


def _delta_from_line(line: str) -> str:
    trimmed = line.strip()
    if not trimmed.startswith("data:"):
        return ""
    data = trimmed[5:].strip()
    if not data or data == "[DONE]":
        return ""
    try:
        parsed = json.loads(data)
    except json.JSONDecodeError:
        # Linha JSON parcial: o próximo pedaço completa.
        return ""
    choices = parsed.get("choices") if isinstance(parsed, dict) else None
    delta: Any = ""
    if isinstance(choices, list) and choices:
        first = choices[0] if isinstance(choices[0], dict) else {}
        delta = (first.get("delta") or {}).get("content")
        if delta is None:
            delta = (first.get("message") or {}).get("content")
    if delta is None:
        delta = parsed.get("message", {}).get("content") or parsed.get("response") or ""
    if isinstance(delta, str):
        return delta
    if isinstance(delta, list):
        return "".join(part.get("text", "") for part in delta if isinstance(part, dict))
    return ""


async def complete(settings: dict, messages: list[dict]) -> dict:
    url = f"{settings['baseUrl']}/chat/completions"
    try:
        async with httpx.AsyncClient(timeout=120.0) as client:
            response = await client.post(
                url, headers=_headers(settings), json=_payload(settings, messages, False)
            )
    except httpx.TimeoutException:
        raise AiError(_network_error(settings, "timeout"))
    except httpx.HTTPError as exc:
        raise AiError(_network_error(settings, str(exc)))
    if response.status_code >= 400:
        raise AiError(_provider_error(response.status_code, response.text, settings))
    try:
        parsed = response.json()
    except ValueError:
        raise AiError(
            "O provedor respondeu em um formato inesperado. "
            "Confira a URL base (deve terminar em /v1)."
        )
    text = _message_text(parsed)
    if not text:
        raise AiError("O provedor não devolveu texto. Confira se o modelo está carregado.")
    model = parsed.get("model") if isinstance(parsed, dict) else None
    return {"reply": text, "model": model if isinstance(model, str) else settings["model"]}


async def open_stream(settings: dict, messages: list[dict]) -> tuple[httpx.AsyncClient, Any, bool]:
    """Abre a conexão antes de responder, para erros do provedor virarem 502."""
    client = httpx.AsyncClient(timeout=120.0)
    request = client.build_request(
        "POST",
        f"{settings['baseUrl']}/chat/completions",
        headers=_headers(settings),
        json=_payload(settings, messages, True),
    )
    try:
        response = await client.send(request, stream=True)
    except httpx.TimeoutException:
        await client.aclose()
        raise AiError(_network_error(settings, "timeout"))
    except httpx.HTTPError as exc:
        await client.aclose()
        raise AiError(_network_error(settings, str(exc)))
    if response.status_code >= 400:
        raw = (await response.aread()).decode("utf-8", "replace")
        await response.aclose()
        await client.aclose()
        raise AiError(_provider_error(response.status_code, raw, settings))
    content_type = response.headers.get("content-type", "")
    return client, response, "application/json" in content_type


async def iter_stream(client: httpx.AsyncClient, response: Any) -> AsyncIterator[bytes]:
    """Repassa os deltas como texto puro, para o painel ir preenchendo."""
    try:
        buffer = ""
        async for chunk in response.aiter_text():
            buffer += chunk
            lines = buffer.split("\n")
            buffer = lines.pop() if lines else ""
            out = "".join(_delta_from_line(line) for line in lines)
            if out:
                yield out.encode("utf-8")
        tail = _delta_from_line(buffer.strip())
        if tail:
            yield tail.encode("utf-8")
    finally:
        await response.aclose()
        await client.aclose()


# --------------------------------------------------------- prompt e settings

SYSTEM_PROMPT = """Você é o assistente de IA do Filamenta, um ERP para empresas de impressão 3D.
Responda em português do Brasil, com objetividade e foco em decisão.

Regras:
- Use apenas os dados do snapshot abaixo, que é gerado a cada mensagem com o estado atual do sistema.
- Se um dado não estiver no snapshot, diga que não há registro — nunca invente números, clientes ou datas.
- Cite valores em reais, nomes de clientes, números de fatura e prazos exatos.
- Prefira listas curtas (até 6 itens) e frases diretas; use títulos em negrito quando ajudar.
- Termine com ações concretas e priorizadas, citando apenas registros que aparecem no snapshot (nunca invente números de fatura, clientes ou materiais).
- Você é somente leitura: não altera dados, apenas analisa, explica e recomenda.
- Quando o usuário pedir comparações ou tendências, calcule a partir dos registros disponíveis e diga o período considerado."""


def sanitize_history(raw: Any) -> list[dict]:
    if not isinstance(raw, list):
        return []
    history = []
    for message in raw:
        if not isinstance(message, dict):
            continue
        if message.get("role") not in ("user", "assistant"):
            continue
        content = message.get("content")
        if not isinstance(content, str):
            continue
        history.append({"role": message["role"], "content": content[:4000]})
    return history[-12:]


def build_messages(conn: sqlite3.Connection, owner: str, history: Any) -> tuple[list[dict], int]:
    stamp = now_ms()
    snapshot = build_snapshot(conn, owner)
    messages = [
        {"role": "system", "content": f"{SYSTEM_PROMPT}\n\nSNAPSHOT DO SISTEMA\n{snapshot}"},
        *sanitize_history(history),
    ]
    return messages, stamp


def normalize_base_url(raw: Any) -> str | None:
    if not isinstance(raw, str):
        return None
    trimmed = raw.strip().rstrip("/")
    if not trimmed:
        return None
    parsed = urlparse(trimmed)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return None
    if parsed.hostname in ("169.254.169.254", "metadata.google.internal"):
        return None
    return trimmed


def read_settings(conn: sqlite3.Connection, owner: str) -> dict | None:
    row = conn.execute(SETTINGS_SQL, (owner,)).fetchone()
    if row is None:
        return None
    return {
        "preset": str(row["preset"] or "custom"),
        "transport": "browser" if row["transport"] == "browser" else "server",
        "baseUrl": str(row["base_url"] or DEFAULT_SETTINGS["baseUrl"]),
        "model": str(row["model"] or DEFAULT_SETTINGS["model"]),
        "apiKey": decrypt(str(row["api_key"])) if row["api_key"] else None,
        "alertsAi": bool(row["alerts_ai"]),
    }


def public_settings(settings: dict, configured: bool) -> dict:
    return {
        "preset": settings["preset"],
        "transport": settings["transport"],
        "baseUrl": settings["baseUrl"],
        "model": settings["model"],
        "hasKey": bool(settings["apiKey"]),
        "configured": configured,
        "alertsAi": bool(settings.get("alertsAi")),
    }


# ------------------------------------------------------------------- rotas

AI_MAX_BODY = 128 * 1024
STREAM_HEADERS = {"Cache-Control": "private, no-store", "X-Accel-Buffering": "no"}


async def _ai_body(request: Request) -> tuple[Any, JSONResponse | None]:
    """Payloads de conversa carregam histórico, então têm limite próprio."""
    raw = await request.body()
    if len(raw) > AI_MAX_BODY:
        return None, error("A conversa é grande demais. Envie uma pergunta menor.", 413)
    if not raw:
        return None, None
    try:
        return json.loads(raw), None
    except json.JSONDecodeError:
        return None, None


@router.get("/api/ai/settings")
def get_settings(conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)):
    settings = read_settings(conn, user["sub"])
    return {"settings": public_settings(settings or DEFAULT_SETTINGS, settings is not None)}


@router.put("/api/ai/settings")
async def put_settings(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body, failure = await _ai_body(request)
    if failure is not None:
        return failure
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    base_url = normalize_base_url(body.get("baseUrl"))
    if not base_url:
        return error("Informe uma URL base http(s) válida, terminando em /v1.")
    model = body.get("model").strip() if isinstance(body.get("model"), str) else ""
    if not model:
        return error("Informe o nome do modelo.")
    if len(model) > 120:
        return error("O nome do modelo é longo demais.")
    preset = body.get("preset") if body.get("preset") in PRESETS else "custom"
    transport = "browser" if body.get("transport") == "browser" else "server"
    owner = user["sub"]
    existing = read_settings(conn, owner)
    api_key = existing["apiKey"] if existing else None
    if isinstance(body.get("apiKey"), str) and body["apiKey"].strip():
        api_key = body["apiKey"].strip()[:500]
    elif body.get("clearKey") is True:
        api_key = None
    # Análise de alertas por IA: desligada até o usuário ligar. Sem o campo no
    # corpo, mantém o que já estava salvo.
    alerts_ai = bool(existing["alertsAi"]) if existing else False
    if isinstance(body.get("alertsAi"), bool):
        alerts_ai = body["alertsAi"]
    conn.execute(
        "INSERT INTO ai_settings (owner_sub, preset, transport, base_url, model, api_key, "
        "alerts_ai, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) "
        "ON CONFLICT(owner_sub) DO UPDATE SET preset = excluded.preset, "
        "transport = excluded.transport, base_url = excluded.base_url, "
        "model = excluded.model, api_key = excluded.api_key, alerts_ai = excluded.alerts_ai, "
        "updated_at = excluded.updated_at",
        (owner, preset, transport, base_url, model, encrypt(api_key), int(alerts_ai), now_ms()),
    )
    settings = read_settings(conn, owner)
    return {"settings": public_settings(settings or DEFAULT_SETTINGS, True)}


@router.post("/api/ai/context")
async def ai_context(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body, failure = await _ai_body(request)
    if failure is not None:
        return failure
    history = body.get("messages") if isinstance(body, dict) else None
    messages, stamp = build_messages(conn, user["sub"], history)
    return {"messages": messages, "snapshotAt": stamp}


@router.post("/api/ai/chat")
async def ai_chat(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body, failure = await _ai_body(request)
    if failure is not None:
        return failure
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    history = sanitize_history(body.get("messages"))
    if not history or history[-1]["role"] != "user":
        return error("Envie uma pergunta para o assistente.")
    settings = read_settings(conn, user["sub"])
    if not settings:
        return error(
            "Conecte uma LLM em Configurações antes de conversar com o assistente.", 409
        )
    messages, _ = build_messages(conn, user["sub"], history)
    try:
        client, response, is_json = await open_stream(settings, messages)
    except AiError as exc:
        return error(str(exc), 502)
    if is_json:
        # Provedores que ignoram `stream: true` respondem tudo de uma vez.
        raw = (await response.aread()).decode("utf-8", "replace")
        await response.aclose()
        await client.aclose()
        try:
            text = _message_text(json.loads(raw))
        except json.JSONDecodeError:
            return error(
                "O provedor respondeu em um formato inesperado. "
                "Confira a URL base (deve terminar em /v1).",
                502,
            )
        if not text:
            return error(
                "O provedor não devolveu texto. Confira se o modelo está carregado.", 502
            )
        return StreamingResponse(
            iter([text.encode("utf-8")]), media_type="text/plain; charset=utf-8",
            headers=STREAM_HEADERS,
        )
    return StreamingResponse(
        iter_stream(client, response),
        media_type="text/plain; charset=utf-8",
        headers=STREAM_HEADERS,
    )


@router.post("/api/ai/test")
async def ai_test(conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)):
    settings = read_settings(conn, user["sub"])
    if not settings:
        return error("Salve a conexão antes de testar.", 409)
    started = now_ms()
    try:
        answer = await complete(
            settings, [{"role": "user", "content": "Responda apenas com a palavra: ok"}]
        )
    except AiError as exc:
        return error(str(exc), 502)
    return {
        "ok": True,
        "model": answer["model"],
        "latencyMs": now_ms() - started,
        "sample": answer["reply"][:200],
    }
