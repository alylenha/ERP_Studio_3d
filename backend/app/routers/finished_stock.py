"""Estoque de produtos prontos (acabados).

Peças já prontas de um produto do catálogo, que podem atender um orçamento sem
passar pela produção e ser faturadas na hora. O estoque é um razão
(`product_stock_moves`): entradas da produção, compras para revenda e acertos;
saídas quando o orçamento é faturado. O saldo é a soma das linhas.

No orçamento, cada item com produto pode reservar peças (`quote_items.from_stock`).
A reserva vale enquanto o orçamento não foi faturado nem perdido; ao faturar,
a reserva vira baixa (kind 'sale') ligada ao orçamento, ao item e à fatura. Só
o restante (quantidade − estoque) vira job na produção. Excluir a fatura
devolve as peças (kind 'return').
"""

from __future__ import annotations

import sqlite3
from typing import Any

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse

from ..auth import current_user
from ..db import db_dep
from ._common import confirmed, error, json_body, new_id, now_ms, num, text

router = APIRouter()

MANUAL_KINDS = ("production", "purchase", "adjust")
KIND_LABELS = {
    "production": "Entrada da produção",
    "purchase": "Compra",
    "adjust": "Acerto",
    "sale": "Baixa (faturado)",
    "return": "Devolução (fatura excluída)",
}
EPS = 1e-9


def on_hand(conn: sqlite3.Connection, owner: str, product_id: str) -> float:
    row = conn.execute(
        "SELECT COALESCE(SUM(quantity), 0) FROM product_stock_moves "
        "WHERE owner_sub = ? AND product_id = ?",
        (owner, product_id),
    ).fetchone()
    return float(row[0] or 0)


def reserved(
    conn: sqlite3.Connection, owner: str, product_id: str, exclude_quote: str | None = None
) -> float:
    """Peças prometidas a orçamentos em aberto (não faturados nem perdidos)."""
    query = (
        "SELECT COALESCE(SUM(qi.from_stock), 0) FROM quote_items qi "
        "JOIN quotes q ON q.id = qi.quote_id AND q.owner_sub = qi.owner_sub "
        "WHERE qi.owner_sub = ? AND qi.product_id = ? AND qi.from_stock > 0 "
        "AND q.converted_invoice_id IS NULL AND q.crm_stage != 'lost'"
    )
    params: list[Any] = [owner, product_id]
    if exclude_quote:
        query += " AND q.id != ?"
        params.append(exclude_quote)
    return float(conn.execute(query, tuple(params)).fetchone()[0] or 0)


def average_cost(conn: sqlite3.Connection, owner: str, product_id: str) -> float:
    """Custo médio ponderado das entradas (o que a peça custou para ficar pronta)."""
    row = conn.execute(
        "SELECT COALESCE(SUM(quantity * unit_cost), 0), COALESCE(SUM(quantity), 0) "
        "FROM product_stock_moves WHERE owner_sub = ? AND product_id = ? AND quantity > 0",
        (owner, product_id),
    ).fetchone()
    total, qty = float(row[0] or 0), float(row[1] or 0)
    return total / qty if qty > EPS else 0.0


def _product(conn: sqlite3.Connection, owner: str, product_id: Any) -> sqlite3.Row | None:
    if not isinstance(product_id, str) or not product_id:
        return None
    return conn.execute(
        "SELECT id, name, cost_price, sell_price FROM products WHERE id = ? AND owner_sub = ?",
        (product_id, owner),
    ).fetchone()


def check_quote_reservations(
    conn: sqlite3.Connection, owner: str, quote_id: str | None, items: list[dict]
) -> str | None:
    """Valida o `from_stock` dos itens. Devolve a mensagem de erro ou None.

    Só olha o que aumentou em relação ao que o próprio orçamento já reservava,
    para que editar um orçamento antigo não trave se o estoque mudou depois.
    """
    wanted: dict[str, float] = {}
    for item in items:
        amount = float(item.get("from_stock") or 0)
        if amount <= 0:
            continue
        if not item.get("product_id"):
            return f'"{item["description"]}": só um produto do catálogo pode sair do estoque de prontos.'
        if amount > float(item["quantity"]) + EPS:
            return f'"{item["description"]}": o estoque usado não pode passar da quantidade do item.'
        wanted[item["product_id"]] = wanted.get(item["product_id"], 0.0) + amount
    for product_id, amount in wanted.items():
        product = _product(conn, owner, product_id)
        if product is None:
            return "Produto do item não encontrado."
        already = 0.0
        if quote_id:
            already = float(
                conn.execute(
                    "SELECT COALESCE(SUM(from_stock), 0) FROM quote_items "
                    "WHERE owner_sub = ? AND quote_id = ? AND product_id = ?",
                    (owner, quote_id, product_id),
                ).fetchone()[0]
                or 0
            )
        if amount <= already + EPS:
            continue
        free = on_hand(conn, owner, product_id) - reserved(conn, owner, product_id, quote_id)
        if amount > free + EPS:
            return (
                f'Estoque de prontos insuficiente para "{product["name"]}": '
                f"{max(free, 0):g} disponível, {amount:g} pedido."
            )
    return None


def consume_for_invoice(
    conn: sqlite3.Connection, owner: str, quote_id: str, invoice_id: str, when: int
) -> JSONResponse | None:
    """Baixa as peças reservadas do orçamento faturado. Devolve erro ou None."""
    items = conn.execute(
        "SELECT qi.id, qi.product_id, qi.description, qi.from_stock, p.name "
        "FROM quote_items qi LEFT JOIN products p ON p.id = qi.product_id AND p.owner_sub = qi.owner_sub "
        "WHERE qi.owner_sub = ? AND qi.quote_id = ? AND qi.from_stock > 0 AND qi.product_id IS NOT NULL "
        "ORDER BY qi.created_at ASC",
        (owner, quote_id),
    ).fetchall()
    needed: dict[str, float] = {}
    for item in items:
        needed[item["product_id"]] = needed.get(item["product_id"], 0.0) + float(item["from_stock"])
    for product_id, amount in needed.items():
        have = on_hand(conn, owner, product_id)
        if amount > have + EPS:
            name = next(i["name"] or i["description"] for i in items if i["product_id"] == product_id)
            return error(
                f'Estoque de prontos insuficiente para "{name}": {have:g} em estoque, '
                f"{amount:g} reservado(s) neste orçamento. Ajuste o item ou lance a entrada.",
                409,
            )
    for item in items:
        cost = average_cost(conn, owner, item["product_id"])
        conn.execute(
            "INSERT INTO product_stock_moves (id, owner_sub, product_id, kind, quantity, unit_cost, "
            "quote_id, quote_item_id, invoice_id, print_job_id, notes, moved_at, created_at) "
            "VALUES (?, ?, ?, 'sale', ?, ?, ?, ?, ?, NULL, NULL, ?, ?)",
            (
                new_id(),
                owner,
                item["product_id"],
                -float(item["from_stock"]),
                cost,
                quote_id,
                item["id"],
                invoice_id,
                when,
                when,
            ),
        )
    return None


def return_for_invoice(conn: sqlite3.Connection, owner: str, invoice_id: str, when: int) -> None:
    """Fatura excluída: as peças baixadas voltam ao estoque (linha de devolução)."""
    rows = conn.execute(
        "SELECT product_id, quantity, unit_cost, quote_id, quote_item_id FROM product_stock_moves "
        "WHERE owner_sub = ? AND invoice_id = ? AND kind = 'sale'",
        (owner, invoice_id),
    ).fetchall()
    for row in rows:
        conn.execute(
            "INSERT INTO product_stock_moves (id, owner_sub, product_id, kind, quantity, unit_cost, "
            "quote_id, quote_item_id, invoice_id, print_job_id, notes, moved_at, created_at) "
            "VALUES (?, ?, ?, 'return', ?, ?, ?, ?, NULL, NULL, ?, ?, ?)",
            (
                new_id(),
                owner,
                row["product_id"],
                -float(row["quantity"]),
                float(row["unit_cost"] or 0),
                row["quote_id"],
                row["quote_item_id"],
                "Fatura excluída",
                when,
                when,
            ),
        )
    # A baixa original fica no histórico, mas sem o vínculo com a fatura apagada.
    conn.execute(
        "UPDATE product_stock_moves SET invoice_id = NULL WHERE owner_sub = ? AND invoice_id = ?",
        (owner, invoice_id),
    )


# ------------------------------------------------------------------ rotas


def map_stock(row: sqlite3.Row, reserved_qty: float, avg: float) -> dict:
    on = float(row["on_hand"] or 0)
    return {
        "productId": row["id"],
        "name": row["name"],
        "sku": row["sku"],
        "active": bool(row["active"]),
        "sellPrice": float(row["sell_price"] or 0),
        "costPrice": float(row["cost_price"] or 0),
        "onHand": on,
        "reserved": reserved_qty,
        "available": on - reserved_qty,
        "averageCost": avg,
        "stockValue": on * avg,
        "lastMoveAt": row["last_move_at"],
    }


@router.get("/api/finished-stock")
def list_finished_stock(
    conn: sqlite3.Connection = Depends(db_dep, scope="function"), user: dict = Depends(current_user)
):
    owner = user["sub"]
    rows = conn.execute(
        "SELECT p.id, p.name, p.sku, p.active, p.sell_price, p.cost_price, "
        "SUM(m.quantity) AS on_hand, MAX(m.moved_at) AS last_move_at "
        "FROM product_stock_moves m JOIN products p ON p.id = m.product_id AND p.owner_sub = m.owner_sub "
        "WHERE m.owner_sub = ? GROUP BY p.id ORDER BY p.name COLLATE NOCASE",
        (owner,),
    ).fetchall()
    return {
        "finished_stock": [
            map_stock(row, reserved(conn, owner, row["id"]), average_cost(conn, owner, row["id"]))
            for row in rows
        ]
    }


def map_move(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "productId": row["product_id"],
        "productName": row["product_name"],
        "kind": row["kind"],
        "kindLabel": KIND_LABELS.get(row["kind"], row["kind"]),
        "quantity": float(row["quantity"] or 0),
        "unitCost": float(row["unit_cost"] or 0),
        "quoteId": row["quote_id"],
        "quoteNumber": row["quote_number"],
        "invoiceId": row["invoice_id"],
        "invoiceNumber": row["invoice_number"],
        "printJobId": row["print_job_id"],
        "printJobName": row["job_name"],
        "notes": row["notes"],
        "movedAt": row["moved_at"],
        "createdAt": row["created_at"],
    }


MOVE_SELECT = (
    "SELECT m.id, m.product_id, p.name AS product_name, m.kind, m.quantity, m.unit_cost, "
    "m.quote_id, q.number AS quote_number, m.invoice_id, i.number AS invoice_number, "
    "m.print_job_id, j.name AS job_name, m.notes, m.moved_at, m.created_at "
    "FROM product_stock_moves m "
    "LEFT JOIN products p ON p.id = m.product_id AND p.owner_sub = m.owner_sub "
    "LEFT JOIN quotes q ON q.id = m.quote_id AND q.owner_sub = m.owner_sub "
    "LEFT JOIN invoices i ON i.id = m.invoice_id AND i.owner_sub = m.owner_sub "
    "LEFT JOIN print_jobs j ON j.id = m.print_job_id AND j.owner_sub = m.owner_sub "
    "WHERE m.owner_sub = ?"
)


@router.get("/api/finished-stock/moves")
def list_finished_stock_moves(
    product_id: str | None = None,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    query = MOVE_SELECT
    params: list[Any] = [user["sub"]]
    if product_id:
        query += " AND m.product_id = ?"
        params.append(product_id)
    rows = conn.execute(
        query + " ORDER BY m.moved_at DESC, m.created_at DESC LIMIT 300", tuple(params)
    ).fetchall()
    return {"finished_stock_moves": [map_move(row) for row in rows]}


@router.post("/api/finished-stock/moves")
async def create_finished_stock_move(
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    """Entrada (produção/compra) ou acerto manual.

    body: {product_id, kind: production|purchase|adjust, quantity, unit_cost?,
    print_job_id?, notes?, date?}. Acerto aceita quantidade negativa, mas o
    saldo não pode ficar abaixo do que já está reservado em orçamentos.
    """
    body: Any = await json_body(request)
    if not isinstance(body, dict):
        return error("Dados inválidos.")
    owner = user["sub"]
    product = _product(conn, owner, body.get("product_id"))
    if product is None:
        return error("Escolha o produto.")
    kind = body.get("kind")
    if kind not in MANUAL_KINDS:
        return error("Tipo de lançamento inválido.")
    quantity = num(body.get("quantity"))
    if quantity is None or abs(quantity) < EPS:
        return error("Informe a quantidade de peças.")
    if kind != "adjust" and quantity < 0:
        return error("A entrada precisa de quantidade positiva.")
    unit_cost = num(body.get("unit_cost"))
    if unit_cost is None:
        unit_cost = average_cost(conn, owner, product["id"]) if quantity < 0 else 0.0
        if unit_cost <= 0:
            unit_cost = float(product["cost_price"] or 0)
    if unit_cost < 0:
        return error("O custo não pode ser negativo.")
    job_id = text(body.get("print_job_id"))
    if job_id:
        if kind != "production":
            return error("Só a entrada da produção se liga a um job.")
        job = conn.execute(
            "SELECT id FROM print_jobs WHERE id = ? AND owner_sub = ?", (job_id, owner)
        ).fetchone()
        if job is None:
            return error("Job não encontrado.")
        if conn.execute(
            "SELECT 1 FROM product_stock_moves WHERE owner_sub = ? AND print_job_id = ? LIMIT 1",
            (owner, job_id),
        ).fetchone():
            return error("Este job já deu entrada no estoque de prontos.", 409)
    if quantity < 0:
        after = on_hand(conn, owner, product["id"]) + quantity
        if after < -EPS:
            return error("O acerto deixaria o estoque negativo.")
        if after + EPS < reserved(conn, owner, product["id"]):
            return error(
                "O acerto deixaria menos peças do que as reservadas em orçamentos abertos. "
                "Tire a reserva do orçamento antes."
            )
    date = num(body.get("date"))
    now = now_ms()
    move_id = new_id()
    conn.execute(
        "INSERT INTO product_stock_moves (id, owner_sub, product_id, kind, quantity, unit_cost, "
        "quote_id, quote_item_id, invoice_id, print_job_id, notes, moved_at, created_at) "
        "VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?)",
        (
            move_id,
            owner,
            product["id"],
            kind,
            quantity,
            unit_cost,
            job_id,
            (text(body.get("notes")) or None),
            int(date) if date is not None else now,
            now,
        ),
    )
    row = conn.execute(MOVE_SELECT + " AND m.id = ?", (owner, move_id)).fetchone()
    return JSONResponse({"move": map_move(row)}, status_code=201)


@router.delete("/api/finished-stock/moves/{move_id}")
async def delete_finished_stock_move(
    move_id: str,
    request: Request,
    conn: sqlite3.Connection = Depends(db_dep, scope="function"),
    user: dict = Depends(current_user),
):
    body: Any = await json_body(request)
    if not confirmed(body):
        return error('Digite "apagar" para confirmar a exclusão.')
    owner = user["sub"]
    move = conn.execute(
        "SELECT id, product_id, kind, quantity FROM product_stock_moves WHERE id = ? AND owner_sub = ?",
        (move_id, owner),
    ).fetchone()
    if move is None:
        return error("Lançamento não encontrado.", 404)
    if move["kind"] not in MANUAL_KINDS:
        return error(
            "A baixa de um faturamento só sai excluindo a fatura (as peças voltam sozinhas).", 409
        )
    after = on_hand(conn, owner, move["product_id"]) - float(move["quantity"])
    if after < -EPS or after + EPS < reserved(conn, owner, move["product_id"]):
        return error(
            "Excluir este lançamento deixaria o estoque abaixo do que já foi vendido ou reservado.",
            409,
        )
    conn.execute("DELETE FROM product_stock_moves WHERE id = ? AND owner_sub = ?", (move_id, owner))
    return {"ok": True}
