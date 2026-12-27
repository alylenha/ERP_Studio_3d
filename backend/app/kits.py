"""Kits: produto pai formado por outros produtos do catálogo.

O kit é um produto comum (`products.is_kit = 1`), então orçamento, fatura e
estoque de prontos funcionam como sempre. A composição vigente fica em
`product_kit_items`, com uma foto do custo e do preço de cada filho. Quando o
filho muda e a mudança não é levada ao kit, a foto fica diferente do cadastro:
é essa diferença que acende o alerta, sem nenhum outro estado para manter.

Agregados do próprio kit (caixa, etiqueta, fita) ficam nos `inputs` da versão com
as mesmas chaves da calculadora (`aggregates` e `finishing`). Entram no custo e na
soma sugerida pelo custo, e viram a ficha do kit em `product_components`.

Kit dentro de kit não é permitido.
"""

from __future__ import annotations

import json
import sqlite3
from typing import Any

from .campaigns import join_current_campaign
from .component_usage import sync_product_components
from .routers._common import new_id, num, text

EXTRA_KEYS = ("aggregates", "finishing")
ASSEMBLY_NAME = "Montagem do kit"
KIT_ACTIONS = ("apply", "ignore")
MAX_KIT_ITEMS = 50
MAX_QUANTITY = 9999
JOB_MESSAGE = (
    "Kit não vira um job único, porque cada produto tem filamento e tempo próprios. "
    "Crie um job por produto do kit, ou use o orçamento, que abre todos sozinho."
)


def _dict(raw: Any) -> dict:
    try:
        data = json.loads(raw) if isinstance(raw, str) else raw
    except ValueError:
        return {}
    return data if isinstance(data, dict) else {}


def charges_of(inputs: Any) -> tuple[float, float]:
    """Taxas de venda da calculadora: (percentual total, fixo por peça)."""
    data = _dict(inputs)
    pct = sum(
        min(max(num(data.get(key), 0.0) or 0.0, 0.0), 100.0)
        for key in ("taxPct", "platformPct", "cardPct")
    )
    per_order = num(data.get("piecesPerOrder"), 1.0) or 1.0
    fixed = max(num(data.get("platformFixed"), 0.0) or 0.0, 0.0)
    return pct, fixed / (per_order if per_order > 0 else 1.0)


def extras_of(inputs: Any) -> dict[str, list[dict]]:
    """Agregados do próprio kit, nas duas listas da calculadora."""
    data = _dict(inputs)
    return {
        key: [item for item in data.get(key) or [] if isinstance(item, dict)]
        for key in EXTRA_KEYS
    }


def extra_cost(item: dict) -> float:
    """Mesma conta da calculadora: quantidade × custo, menos o desconto."""
    discount = min(max(num(item.get("discountPct"), 0.0) or 0.0, 0.0), 100.0)
    quantity = max(num(item.get("quantity"), 0.0) or 0.0, 0.0)
    return quantity * max(num(item.get("unitCost"), 0.0) or 0.0, 0.0) * (1 - discount / 100)


def extras_cost(extras: dict[str, list[dict]]) -> float:
    return sum(extra_cost(item) for items in extras.values() for item in items)


def read_extras(
    conn: sqlite3.Connection, owner: str, body: dict, saved: dict[str, list[dict]]
) -> tuple[dict[str, list[dict]], str | None]:
    """Valida os agregados vindos da tela; lista ausente mantém a gravada."""
    extras: dict[str, list[dict]] = {}
    known = {item.get("materialId") for items in saved.values() for item in items}
    for key in EXTRA_KEYS:
        if key not in body:
            extras[key] = saved.get(key, [])
            continue
        raw = body[key]
        if not isinstance(raw, list) or not all(isinstance(entry, dict) for entry in raw):
            return {}, "Lista de agregados inválida."
        if len(raw) > MAX_KIT_ITEMS:
            return {}, f"Use no máximo {MAX_KIT_ITEMS} agregados por lista."
        extras[key] = []
        for index, entry in enumerate(raw):
            name = (text(entry.get("name")) or "")[:120]
            if not name:
                return {}, "Informe o nome de cada agregado."
            quantity, cost = num(entry.get("quantity")), num(entry.get("unitCost"))
            if quantity is None or quantity <= 0:
                return {}, f'A quantidade de "{name}" precisa ser maior que zero.'
            if cost is None or cost < 0:
                return {}, f'O custo de "{name}" não pode ser negativo.'
            item = {
                "id": text(entry.get("id")) or f"kit-{key}-{index}",
                "name": name,
                "quantity": quantity,
                "unitCost": cost,
                "discountPct": min(max(num(entry.get("discountPct"), 0.0) or 0.0, 0.0), 100.0),
            }
            material_id = text(entry.get("materialId"))
            if material_id:
                material = conn.execute(
                    "SELECT unit FROM materials WHERE id = ? AND owner_sub = ? "
                    "AND category = 'aggregate'",
                    (material_id, owner),
                ).fetchone()
                if material is None and material_id not in known:
                    return {}, f'"{name}" não está mais no Estoque. Recarregue a página.'
                item["materialId"] = material_id
                item["unit"] = material["unit"] if material else text(entry.get("unit")) or "un"
            if key == "finishing" and entry.get("group") == "packaging":
                item["group"] = "packaging"
            extras[key].append(item)
    return extras, None


def _cents(value: float) -> int:
    return round(value * 100)


def is_stale(item: dict) -> bool:
    """O filho mudou o bastante para alterar algum centavo do kit?"""
    quantity = item["quantity"]
    return any(
        _cents(item[f"current_{key}"] * quantity) != _cents(item[key] * quantity)
        for key in ("cost_price", "sell_price")
    )


def load_items(conn: sqlite3.Connection, owner: str, kit_id: str | None = None) -> dict[str, list[dict]]:
    """Itens por kit: a foto gravada e, em `current_*`, o cadastro de hoje."""
    query = (
        "SELECT k.kit_id, k.product_id, k.quantity, k.cost_price, k.sell_price, k.charges_pct, "
        "k.fixed_fee, k.version, p.name, p.sku, p.active, p.weight_g, p.print_hours, "
        "p.cost_price AS current_cost_price, p.sell_price AS current_sell_price, "
        "p.current_version AS current_version "
        "FROM product_kit_items k "
        "JOIN products p ON p.id = k.product_id AND p.owner_sub = k.owner_sub "
        "WHERE k.owner_sub = ?"
    )
    params: list[Any] = [owner]
    if kit_id is not None:
        query += " AND k.kit_id = ?"
        params.append(kit_id)
    kits: dict[str, list[dict]] = {}
    for row in conn.execute(f"{query} ORDER BY k.kit_id, k.position", params):
        kits.setdefault(row["kit_id"], []).append(dict(row))
    return kits


def fresh_item(
    conn: sqlite3.Connection, owner: str, product_id: str, quantity: float
) -> dict | None:
    """Item com a foto tirada agora do cadastro do filho."""
    row = conn.execute(
        "SELECT p.id AS product_id, p.name, p.sku, p.active, p.is_kit, p.weight_g, p.print_hours, "
        "p.cost_price, p.sell_price, p.current_version AS version, v.inputs "
        "FROM products p LEFT JOIN product_versions v ON v.product_id = p.id "
        "AND v.owner_sub = p.owner_sub AND v.version = p.current_version "
        "WHERE p.id = ? AND p.owner_sub = ?",
        (product_id, owner),
    ).fetchone()
    if row is None:
        return None
    item = dict(row)
    pct, fixed = charges_of(item.pop("inputs"))
    return {
        **item,
        "quantity": quantity,
        "charges_pct": pct,
        "fixed_fee": fixed,
        "current_cost_price": item["cost_price"],
        "current_sell_price": item["sell_price"],
        "current_version": item["version"],
    }


def totals(items: list[dict], manual_price: float | None, extras: float = 0.0) -> dict:
    """Custo, preço e margem do kit a partir das fotos dos filhos.

    As taxas em % são a média dos filhos, pesada pelo preço. A taxa fixa é
    cobrada por venda, então vale a maior e não a soma. `extras` é o custo dos
    agregados do kit, somado também ao preço sugerido.
    """
    cost = sum(item["cost_price"] * item["quantity"] for item in items) + extras
    suggested = round(sum(item["sell_price"] * item["quantity"] for item in items) + extras, 2)
    sell = suggested if manual_price is None else manual_price
    weights = [item["sell_price"] * item["quantity"] for item in items]
    if sum(weights) > 0:
        pct = sum(i["charges_pct"] * w for i, w in zip(items, weights)) / sum(weights)
    else:
        pct = max((item["charges_pct"] for item in items), default=0.0)
    fixed = max((item["fixed_fee"] for item in items), default=0.0)
    profit = sell * (1 - pct / 100) - fixed - cost
    return {
        "cost": cost,
        "suggested": suggested,
        "sell": sell,
        "charges_pct": pct,
        "fixed_fee": fixed,
        "margin": profit / sell * 100 if sell > 0 else 0.0,
    }


def _version_inputs(conn: sqlite3.Connection, owner: str, kit_id: str) -> dict:
    row = conn.execute(
        "SELECT v.inputs FROM product_versions v JOIN products p ON p.id = v.product_id "
        "AND p.owner_sub = v.owner_sub AND p.current_version = v.version "
        "WHERE p.id = ? AND p.owner_sub = ?",
        (kit_id, owner),
    ).fetchone()
    return _dict(row["inputs"]) if row is not None else {}


def current_extras(conn: sqlite3.Connection, owner: str, kit_id: str) -> dict[str, list[dict]]:
    return extras_of(_version_inputs(conn, owner, kit_id))


def manual_price_of(inputs: Any) -> float | None:
    """Preço específico do kit, ou None quando ele acompanha a soma dos filhos."""
    return num(_dict(inputs).get("kitManualPrice"))


def kits_payload(conn: sqlite3.Connection, owner: str, kit_id: str | None = None) -> dict[str, dict]:
    """Composição de cada kit como a tela usa."""
    payload = {}
    for key, items in load_items(conn, owner, kit_id).items():
        inputs = _version_inputs(conn, owner, key)
        extras = extras_of(inputs)
        payload[key] = {
            "manualPrice": manual_price_of(inputs),
            "suggestedPrice": totals(items, None, extras_cost(extras))["suggested"],
            "aggregates": extras["aggregates"],
            "finishing": extras["finishing"],
            "stale": any(is_stale(item) for item in items),
            "items": [
                {
                    "productId": item["product_id"],
                    "name": item["name"],
                    "sku": item["sku"],
                    "active": bool(item["active"]),
                    "quantity": item["quantity"],
                    "costPrice": item["cost_price"],
                    "sellPrice": item["sell_price"],
                    "version": item["version"],
                    "currentCostPrice": item["current_cost_price"],
                    "currentSellPrice": item["current_sell_price"],
                    "currentVersion": item["current_version"],
                    "stale": is_stale(item),
                }
                for item in items
            ],
        }
    return payload


def _write_items(
    conn: sqlite3.Connection, owner: str, kit_id: str, items: list[dict], now: int
) -> None:
    conn.execute(
        "DELETE FROM product_kit_items WHERE owner_sub = ? AND kit_id = ?", (owner, kit_id)
    )
    for position, item in enumerate(items):
        conn.execute(
            "INSERT INTO product_kit_items (id, owner_sub, kit_id, product_id, quantity, position, "
            "cost_price, sell_price, charges_pct, fixed_fee, version, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                new_id(),
                owner,
                kit_id,
                item["product_id"],
                item["quantity"],
                position,
                item["cost_price"],
                item["sell_price"],
                item["charges_pct"],
                item["fixed_fee"],
                item["version"],
                now,
            ),
        )


def save_kit(
    conn: sqlite3.Connection,
    owner: str,
    kit_id: str | None,
    identity: dict,
    items: list[dict],
    manual_price: float | None,
    extras: dict[str, list[dict]],
    now: int,
    label: str | None = None,
    notes: str | None = None,
) -> str:
    """Cria o kit ou grava uma nova versão vigente dele. Devolve o id."""
    result = totals(items, manual_price, extras_cost(extras))
    weight = sum(float(item["weight_g"] or 0) * item["quantity"] for item in items)
    hours = sum(float(item["print_hours"] or 0) * item["quantity"] for item in items)
    # Mesmas chaves da calculadora: peso, horas e taxas são lidos dali pela
    # ativação de versões e pela composição do orçamento.
    inputs = json.dumps(
        {
            "kit": True,
            "kitManualPrice": manual_price,
            "pieces": 1,
            "weightG": weight,
            "printHours": hours,
            "taxPct": result["charges_pct"],
            "platformPct": 0,
            "cardPct": 0,
            "platformFixed": result["fixed_fee"],
            "piecesPerOrder": 1,
            **extras,
            "kitItems": [
                {
                    key: item[key]
                    for key in (
                        "product_id",
                        "quantity",
                        "cost_price",
                        "sell_price",
                        "charges_pct",
                        "fixed_fee",
                        "version",
                    )
                }
                for item in items
            ],
        }
    )
    breakdown = json.dumps(
        [
            {
                "key": item["product_id"],
                "label": f"{item['quantity']:g}× {item['name']}",
                "value": item["cost_price"] * item["quantity"],
            }
            for item in items
        ]
        + [
            {
                "key": f"agregado:{item.get('materialId') or item['name']}",
                "label": f"{item['quantity']:g}× {item['name']}",
                "value": extra_cost(item),
            }
            for group in extras.values()
            for item in group
        ],
        ensure_ascii=False,
    )
    sheet = None
    if kit_id is None:
        kit_id = new_id()
        version = 1
        conn.execute(
            "INSERT INTO products (id, owner_sub, name, is_kit, active, created_at, updated_at) "
            "VALUES (?, ?, ?, 1, 1, ?, ?)",
            (kit_id, owner, identity["name"], now, now),
        )
        join_current_campaign(conn, owner, kit_id, now)
    else:
        last = conn.execute(
            "SELECT MAX(version) AS version FROM product_versions "
            "WHERE product_id = ? AND owner_sub = ?",
            (kit_id, owner),
        ).fetchone()
        version = (last["version"] or 0) + 1
        sheet = conn.execute(
            "SELECT v.tech_links, v.tech_notes FROM product_versions v JOIN products p "
            "ON p.id = v.product_id AND p.owner_sub = v.owner_sub "
            "AND p.current_version = v.version WHERE p.id = ? AND p.owner_sub = ?",
            (kit_id, owner),
        ).fetchone()
    conn.execute(
        "INSERT INTO product_versions (id, owner_sub, product_id, version, label, notes, inputs, "
        "cost_breakdown, cost_price, sell_price, margin_pct, created_at, name, sku, description, "
        "tech_links, tech_notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            new_id(),
            owner,
            kit_id,
            version,
            label,
            notes,
            inputs,
            breakdown,
            result["cost"],
            result["sell"],
            result["margin"],
            now,
            identity["name"],
            identity["sku"],
            identity["description"],
            sheet["tech_links"] if sheet else None,
            sheet["tech_notes"] if sheet else None,
        ),
    )
    conn.execute(
        "UPDATE products SET name = ?, sku = ?, description = ?, weight_g = ?, print_hours = ?, "
        "cost_price = ?, sell_price = ?, margin_pct = ?, current_version = ?, cost_breakdown = ?, "
        "updated_at = ? WHERE id = ? AND owner_sub = ?",
        (
            identity["name"],
            identity["sku"],
            identity["description"],
            weight,
            hours,
            result["cost"],
            result["sell"],
            result["margin"],
            version,
            breakdown,
            now,
            kit_id,
            owner,
        ),
    )
    _write_items(conn, owner, kit_id, items, now)
    sync_product_components(conn, owner, kit_id, inputs, now)
    return kit_id


def refresh_kit(
    conn: sqlite3.Connection,
    owner: str,
    kit_id: str,
    product_ids: set[str] | None,
    now: int,
) -> list[str]:
    """Traz para o kit o custo e o preço atuais dos filhos (todos ou só alguns).

    Grava uma nova versão do kit e devolve os nomes atualizados. Preço
    específico continua como está: só custo e margem mudam.
    """
    items = load_items(conn, owner, kit_id).get(kit_id, [])
    updated = []
    fresh = []
    for item in items:
        wanted = product_ids is None or item["product_id"] in product_ids
        if wanted and is_stale(item):
            updated.append(item["name"])
            item = fresh_item(conn, owner, item["product_id"], item["quantity"]) or item
        fresh.append(item)
    if not updated:
        return []
    kit = conn.execute(
        "SELECT name, sku, description FROM products WHERE id = ? AND owner_sub = ?",
        (kit_id, owner),
    ).fetchone()
    inputs = _version_inputs(conn, owner, kit_id)
    label = f"Atualização: {', '.join(updated)}"[:120]
    save_kit(
        conn,
        owner,
        kit_id,
        dict(kit),
        fresh,
        manual_price_of(inputs),
        extras_of(inputs),
        now,
        label,
    )
    return updated


def child_impact(
    conn: sqlite3.Connection,
    owner: str,
    product_id: str,
    cost_price: float,
    sell_price: float,
    inputs: Any,
) -> list[dict]:
    """O que muda em cada kit se o filho passar a ter este custo e este preço.

    Vazio quando o ajuste não mexe em custo nem preço (ex.: só o nome) ou
    quando o kit já está com esses valores.
    """
    current = conn.execute(
        "SELECT cost_price, sell_price FROM products WHERE id = ? AND owner_sub = ?",
        (product_id, owner),
    ).fetchone()
    if current is None:
        return []
    unchanged = (
        abs(current["cost_price"] - cost_price) < 1e-9
        and abs(current["sell_price"] - sell_price) < 1e-9
    )
    if unchanged:
        return []
    kit_ids = [
        row["kit_id"]
        for row in conn.execute(
            "SELECT k.kit_id FROM product_kit_items k JOIN products p ON p.id = k.kit_id "
            "AND p.owner_sub = k.owner_sub WHERE k.owner_sub = ? AND k.product_id = ? "
            "ORDER BY p.name COLLATE NOCASE",
            (owner, product_id),
        )
    ]
    pct, fixed = charges_of(inputs)
    impact = []
    for kit_id in kit_ids:
        before = load_items(conn, owner, kit_id)[kit_id]
        after = [
            {**item, "cost_price": cost_price, "sell_price": sell_price, "charges_pct": pct, "fixed_fee": fixed}
            if item["product_id"] == product_id
            else item
            for item in before
        ]
        pairs = list(zip(before, after))
        changed = [
            any(
                _cents(old[key] * old["quantity"]) != _cents(new[key] * new["quantity"])
                for key in ("cost_price", "sell_price")
            )
            for old, new in pairs
        ]
        if not any(changed):
            continue
        kit_inputs = _version_inputs(conn, owner, kit_id)
        manual = manual_price_of(kit_inputs)
        extras = extras_cost(extras_of(kit_inputs))
        old_total, new_total = totals(before, manual, extras), totals(after, manual, extras)
        name = conn.execute(
            "SELECT name FROM products WHERE id = ? AND owner_sub = ?", (kit_id, owner)
        ).fetchone()["name"]
        impact.append(
            {
                "kitId": kit_id,
                "name": name,
                "manualPrice": manual is not None,
                "extrasCost": extras,
                "costBefore": old_total["cost"],
                "costAfter": new_total["cost"],
                "sellBefore": old_total["sell"],
                "sellAfter": new_total["sell"],
                "suggestedAfter": new_total["suggested"],
                "marginBefore": old_total["margin"],
                "marginAfter": new_total["margin"],
                "items": [
                    {
                        "productId": old["product_id"],
                        "name": old["name"],
                        "quantity": old["quantity"],
                        "costBefore": old["cost_price"] * old["quantity"],
                        "costAfter": new["cost_price"] * new["quantity"],
                        "sellBefore": old["sell_price"] * old["quantity"],
                        "sellAfter": new["sell_price"] * new["quantity"],
                        "changed": flag,
                    }
                    for (old, new), flag in zip(pairs, changed)
                ],
            }
        )
    return impact


def apply_child(
    conn: sqlite3.Connection, owner: str, product_id: str, impact: list[dict], now: int
) -> None:
    """Leva o ajuste do filho aos kits listados no impacto."""
    for kit in impact:
        refresh_kit(conn, owner, kit["kitId"], {product_id}, now)


def missing_children(conn: sqlite3.Connection, owner: str, inputs: Any) -> bool:
    """A versão do kit usa algum produto que já foi excluído?"""
    return any(
        conn.execute(
            "SELECT 1 FROM products WHERE id = ? AND owner_sub = ?", (item["product_id"], owner)
        ).fetchone()
        is None
        for item in _dict(inputs).get("kitItems") or []
    )


def restore_items(
    conn: sqlite3.Connection, owner: str, kit_id: str, inputs: Any, now: int
) -> None:
    """Volta a composição guardada numa versão do kit, com os valores da época."""
    _write_items(conn, owner, kit_id, _dict(inputs).get("kitItems") or [], now)


def production_parts(
    conn: sqlite3.Connection, owner: str, product_id: str, pieces: float, sell_total: float
) -> list[dict] | None:
    """Produtos que o kit manda para a produção; None se o produto não é kit.

    Cada filho vira um job com o próprio filamento, tempo e checklist. O valor
    vendido é dividido na proporção do preço dos filhos. Kit com agregados ganha
    mais um job, sem impressão: a montagem, que dá baixa neles ao ser concluída.
    """
    kit = conn.execute(
        "SELECT is_kit FROM products WHERE id = ? AND owner_sub = ?", (product_id, owner)
    ).fetchone()
    if kit is None or not kit["is_kit"]:
        return None
    items = load_items(conn, owner, product_id).get(product_id, [])
    weights = [item["current_sell_price"] * item["quantity"] for item in items]
    if sum(weights) <= 0:
        weights = [item["quantity"] for item in items]
    works = [
        (item["product_id"], item["name"], pieces * item["quantity"], weight)
        for item, weight in zip(items, weights)
    ]
    extras = extras_of(_version_inputs(conn, owner, product_id))
    if any(extras.values()):
        works.append((product_id, ASSEMBLY_NAME, pieces, extras_cost(extras)))
    total = sum(weight for *_, weight in works)
    return [
        {
            "product_id": work_id,
            "name": name,
            "pieces": quantity,
            "sell_price": sell_total * weight / total,
        }
        for work_id, name, quantity, weight in works
    ]


def job_product(conn: sqlite3.Connection, owner: str, product_id: str) -> dict | None:
    """Ficha por peça que o job usa. A do kit é só a montagem: nada é impresso
    nela e o custo é o dos agregados, porque os filhos têm os próprios jobs."""
    row = conn.execute(
        "SELECT id, sku, material_id, weight_g, print_hours, cost_price, is_kit FROM products "
        "WHERE id = ? AND owner_sub = ?",
        (product_id, owner),
    ).fetchone()
    if row is None:
        return None
    product = dict(row)
    if product["is_kit"]:
        extras = extras_of(_version_inputs(conn, owner, product_id))
        product.update(weight_g=0, print_hours=0, cost_price=extras_cost(extras))
    return product


def is_kit(conn: sqlite3.Connection, owner: str, product_id: str | None) -> bool:
    if not product_id:
        return False
    row = conn.execute(
        "SELECT is_kit FROM products WHERE id = ? AND owner_sub = ?", (product_id, owner)
    ).fetchone()
    return row is not None and bool(row["is_kit"])
