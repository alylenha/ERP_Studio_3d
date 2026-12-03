#!/usr/bin/env python3
"""Migração do banco antigo `patoboia.db` para o novo sistema FastAPI.

Leitura SOMENTE do banco antigo. Grava no banco novo (`backend/data/app.db`)
dentro de uma única transação, com PRAGMA foreign_keys = ON.

Uso:
    python scripts/migrate_patoboia.py \
        --source "H:\Meu Drive\PatoboiaStudio\patoboiaFinan\dados\patoboia.db" \
        --dest backend/data/app.db \
        --owner-sub local \
        --dry-run

    # depois de confirmar o relatório:
    python scripts/migrate_patoboia.py ... --apply
"""

from __future__ import annotations

import argparse
import json
import sqlite3
import sys
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

NAMESPACE = uuid.UUID("6ba7b810-9dad-11d1-80b4-00c04fd430c8")  # namespace fixo (DNS)


def stable_uuid(table: str, old_id: Any) -> str:
    """UUID determinístico a partir do ID antigo, para ser reproduzível."""
    return str(uuid.uuid5(NAMESPACE, f"patoboia:{table}:{old_id}"))


def to_epoch_ms(value: Any) -> int:
    """Converte data/hora ISO do banco antigo para epoch em milissegundos."""
    if value is None:
        return int(datetime.now(timezone.utc).timestamp() * 1000)
    s = str(value).strip()
    if not s:
        return int(datetime.now(timezone.utc).timestamp() * 1000)
    for fmt in (
        "%Y-%m-%dT%H:%M:%S.%f",
        "%Y-%m-%dT%H:%M:%S",
        "%Y-%m-%d %H:%M:%S",
        "%Y-%m-%d",
    ):
        try:
            dt = datetime.strptime(s, fmt)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return int(dt.timestamp() * 1000)
        except ValueError:
            continue
    try:
        dt = datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return int(dt.timestamp() * 1000)
    except Exception:
        return int(datetime.now(timezone.utc).timestamp() * 1000)


def cents_to_real(value: Any) -> float:
    """Converte centavos (int) ou string monetária para REAL (ex: 17800 -> 178.00)."""
    if value is None or value == "":
        return 0.0
    try:
        return round(int(value) / 100.0, 2)
    except (TypeError, ValueError):
        try:
            return round(float(str(value).replace(",", ".").replace("R$", "").strip()), 2)
        except Exception:
            return 0.0


def parse_json_list(value: Any) -> list[dict]:
    if value is None or value == "":
        return []
    try:
        data = json.loads(value)
        if isinstance(data, list):
            return data
        if isinstance(data, dict):
            return [data]
    except Exception:
        pass
    return []


class Migrator:
    def __init__(self, source_path: str, dest_path: str, owner_sub: str, dry_run: bool = True):
        self.source_path = source_path
        self.dest_path = dest_path
        self.owner_sub = owner_sub
        self.dry_run = dry_run
        # tabela -> {id_antigo: uuid_novo}
        self.id_map: dict[str, dict[Any, str]] = {}
        self.counts: dict[str, int] = {}
        self.warnings: list[str] = []
        self.src: sqlite3.Connection | None = None
        self.dst: sqlite3.Connection | None = None

    # ------------------------------------------------------------------ util

    def log(self, msg: str) -> None:
        print(msg)

    def warn(self, msg: str) -> None:
        self.warnings.append(msg)
        self.log(f"  AVISO: {msg}")

    def ensure_map(self, table: str) -> None:
        if table not in self.id_map:
            self.id_map[table] = {}

    def map_id(self, table: str, old_id: Any) -> str:
        self.ensure_map(table)
        if old_id in self.id_map[table]:
            return self.id_map[table][old_id]
        new = stable_uuid(table, old_id)
        self.id_map[table][old_id] = new
        return new

    def get_mapped(self, table: str, old_id: Any) -> str | None:
        if old_id is None:
            return None
        self.ensure_map(table)
        return self.id_map[table].get(old_id)

    def insert(self, table: str, row: dict[str, Any]) -> None:
        if self.dry_run:
            keys = ", ".join(row.keys())
            self.log(f"  [DRY] INSERT INTO {table} ({keys})")
            return
        cols = ", ".join(f"[{k}]" for k in row.keys())
        placeholders = ", ".join("?" for _ in row)
        sql = f"INSERT INTO [{table}] ({cols}) VALUES ({placeholders})"
        self.dst.execute(sql, tuple(row.values()))

    def count(self, table: str, n: int) -> None:
        self.counts[table] = self.counts.get(table, 0) + n

    # ---------------------------------------------------------------- conexão

    def connect(self) -> None:
        # Banco antigo: somente leitura, para não alterar nada.
        src_uri = f"file:{self.source_path}?mode=ro"
        self.src = sqlite3.connect(src_uri, uri=True)
        self.src.row_factory = sqlite3.Row

        self.dst = sqlite3.connect(self.dest_path)
        self.dst.row_factory = sqlite3.Row
        self.dst.execute("PRAGMA foreign_keys = ON")

        # Garante que o esquema novo exista (CREATE TABLE IF NOT EXISTS é seguro).
        schema = Path(__file__).resolve().parents[1] / "backend" / "app" / "schema.sql"
        if schema.exists():
            self.log(f"Aplicando esquema: {schema}")
            self.dst.executescript(schema.read_text(encoding="utf-8"))
        else:
            self.warn(f"schema.sql não encontrado em {schema}")

    def close(self) -> None:
        if self.src:
            self.src.close()
        if self.dst:
            self.dst.close()

    # ---------------------------------------------------------------- migração

    def migrate_caixas(self) -> None:
        """caixas -> cash_accounts"""
        rows = self.src.execute("SELECT * FROM caixas").fetchall()
        for r in rows:
            new_id = self.map_id("caixas", r["id"])
            self.insert("cash_accounts", {
                "id": new_id,
                "owner_sub": self.owner_sub,
                "name": r["nome"] or "Caixa",
                "description": r["descricao"] or "",
                "opening_balance": cents_to_real(r["saldo_inicial_centavos"]),
                "active": int(r["ativo"] or 1),
                "created_at": to_epoch_ms(r["criado_em"]),
                "updated_at": to_epoch_ms(r["atualizado_em"]),
            })
        self.count("cash_accounts", len(rows))
        self.log(f"caixas -> cash_accounts: {len(rows)}")

    def migrate_fabricantes(self) -> None:
        """fabricantes -> suppliers"""
        rows = self.src.execute("SELECT * FROM fabricantes").fetchall()
        for r in rows:
            new_id = self.map_id("fabricantes", r["id"])
            self.insert("suppliers", {
                "id": new_id,
                "owner_sub": self.owner_sub,
                "name": r["nome"] or "Fornecedor",
                "contact_person": r["contato"] or "",
                "email": "",
                "phone": "",
                "address": r["observacoes"] or "",
                "payment_terms": "",
                "created_at": to_epoch_ms(r["criado_em"]),
                "updated_at": to_epoch_ms(r["atualizado_em"]),
            })
        self.count("suppliers", len(rows))
        self.log(f"fabricantes -> suppliers: {len(rows)}")

    def migrate_clientes(self) -> None:
        """clientes -> customers"""
        rows = self.src.execute("SELECT * FROM clientes").fetchall()
        for r in rows:
            new_id = self.map_id("clientes", r["id"])
            self.insert("customers", {
                "id": new_id,
                "owner_sub": self.owner_sub,
                "company_id": None,
                "contact_id": None,
                "name": r["nome"] or "Cliente",
                "email": r["email"] or None,
                "phone": r["whatsapp"] or None,
                "address": r["instagram"] or None,
                "created_at": to_epoch_ms(r["criado_em"]),
                "updated_at": to_epoch_ms(r["atualizado_em"]),
            })
        self.count("customers", len(rows))
        self.log(f"clientes -> customers: {len(rows)}")

    def migrate_itens_materials(self) -> None:
        """itens com categoria='filamento' -> materials"""
        rows = self.src.execute(
            "SELECT * FROM itens WHERE lower(categoria) = 'filamento'"
        ).fetchall()
        for r in rows:
            new_id = self.map_id("itens", r["id"])
            self.insert("materials", {
                "id": new_id,
                "owner_sub": self.owner_sub,
                "name": r["nome"] or "Material",
                "unit": r["unidade"] or "un",
                "current_stock": float(r["estoque_saldo"] or 0),
                "minimum_stock": float(r["estoque_minimo"] or 0),
                "maximum_stock": None,
                "cost_per_unit": cents_to_real(r["custo_pacote_centavos"]),
                "supplier": r["marca"] or None,
                "reorder_point": 0,
                "location": None,
                "created_at": to_epoch_ms(r["criado_em"]),
                "updated_at": to_epoch_ms(r["atualizado_em"]),
            })
        self.count("materials", len(rows))
        self.log(f"itens(filamento) -> materials: {len(rows)}")

    def migrate_itens_products(self) -> None:
        """itens com categoria diferente de 'filamento' -> products"""
        rows = self.src.execute(
            "SELECT * FROM itens WHERE lower(categoria) != 'filamento'"
        ).fetchall()
        for r in rows:
            new_id = self.map_id("itens", r["id"])
            self.insert("products", {
                "id": new_id,
                "owner_sub": self.owner_sub,
                "name": r["nome"] or "Produto",
                "sku": None,
                "description": r["lote_codigo"] or "",
                "material_id": None,
                "production_lot_id": None,
                "weight_g": float(r["dim_peso_g"] or 0),
                "print_hours": float(r["tempo_impressao_horas"] or 0),
                "cost_price": cents_to_real(r["custo_unit_centavos"]),
                "sell_price": cents_to_real(r["preco_centavos"]),
                "margin_pct": 0.0,
                "current_version": 1,
                "cost_breakdown": None,
                "active": int(r["ativo"] or 1),
                "created_at": to_epoch_ms(r["criado_em"]),
                "updated_at": to_epoch_ms(r["atualizado_em"]),
            })
        self.count("products", len(rows))
        self.log(f"itens(produto) -> products: {len(rows)}")

    # ----------------------------------------------------------------- orçamentos

    def _resolve_customer(self, cliente_id: Any, cliente_nome: str) -> str | None:
        """Retorna UUID do customer, criando placeholder se necessário."""
        mapped = self.get_mapped("clientes", cliente_id)
        if mapped:
            return mapped
        if cliente_id is not None:
            self.warn(
                f"cliente_id={cliente_id} não existe no banco antigo; "
                f"criando customer placeholder '{cliente_nome}'"
            )
        # placeholder: insere um customer temporário e mapa o id antigo para ele
        placeholder_id = stable_uuid("clientes", f"placeholder:{cliente_id or cliente_nome}")
        self.id_map.setdefault("clientes", {})[cliente_id] = placeholder_id
        self.insert("customers", {
            "id": placeholder_id,
            "owner_sub": self.owner_sub,
            "company_id": None,
            "contact_id": None,
            "name": cliente_nome or "Cliente",
            "email": None,
            "phone": None,
            "address": None,
            "created_at": int(datetime.now(timezone.utc).timestamp() * 1000),
            "updated_at": int(datetime.now(timezone.utc).timestamp() * 1000),
        })
        return placeholder_id

    def migrate_orcamentos_quotes(self) -> None:
        """orcamentos (status != finalizado) -> quotes"""
        rows = self.src.execute(
            "SELECT * FROM orcamentos WHERE lower(status) != 'finalizado'"
        ).fetchall()
        for r in rows:
            new_id = self.map_id("orcamentos", r["id"])
            customer_id = self._resolve_customer(r["cliente_id"], r["cliente"])
            self.insert("quotes", {
                "id": new_id,
                "owner_sub": self.owner_sub,
                "number": r["titulo"] or f"ORC-{r['id']}",
                "company_id": customer_id,
                "contact_id": None,
                "status": (r["status"] or "draft") if r["status"] else "draft",
                "issue_date": to_epoch_ms(r["criado_em"]),
                "valid_until": to_epoch_ms(r["prazo"]),
                "notes": r["descricao"] or "",
                "subtotal": cents_to_real(r["valor_centavos"]),
                "total": cents_to_real(r["valor_centavos"]),
                "converted_invoice_id": None,
                "created_at": to_epoch_ms(r["criado_em"]),
                "updated_at": to_epoch_ms(r["atualizado_em"]),
            })
        self.count("quotes", len(rows))
        self.log(f"orcamentos(nao finalizados) -> quotes: {len(rows)}")

    def migrate_orcamento_itens_quotes(self) -> None:
        """itens JSON dos orcamentos -> quote_items"""
        rows = self.src.execute(
            "SELECT id, itens, criado_em, atualizado_em FROM orcamentos WHERE lower(status) != 'finalizado'"
        ).fetchall()
        total_itens = 0
        for r in rows:
            quote_id = self.get_mapped("orcamentos", r["id"])
            if not quote_id:
                continue
            for item in parse_json_list(r["itens"]):
                qtd = float(item.get("qtd", item.get("quantidade", 1)) or 1)
                unit_price = float(
                    item.get("unit_price", item.get("valor", item.get("preco", 0))) or 0
                )
                self.insert("quote_items", {
                    "id": stable_uuid("quote_items", f"{r['id']}:{total_itens}"),
                    "owner_sub": self.owner_sub,
                    "quote_id": quote_id,
                    "product_id": None,
                    "description": item.get("nome") or item.get("descricao") or "Item",
                    "quantity": qtd,
                    "unit_price": unit_price,
                    "total": round(qtd * unit_price, 2),
                    "created_at": to_epoch_ms(r["criado_em"]),
                    "updated_at": to_epoch_ms(r["atualizado_em"]),
                })
                total_itens += 1
        self.count("quote_items", total_itens)
        self.log(f"orcamento itens -> quote_items: {total_itens}")

    def migrate_orcamentos_invoices(self) -> None:
        """orcamentos (status = finalizado) -> invoices"""
        rows = self.src.execute(
            "SELECT * FROM orcamentos WHERE lower(status) = 'finalizado'"
        ).fetchall()
        for r in rows:
            new_id = self.map_id("orcamentos", r["id"])
            customer_id = self._resolve_customer(r["cliente_id"], r["cliente"])
            status = "paid" if int(r["venda_lancada"] or 0) == 1 else "issued"
            self.insert("invoices", {
                "id": new_id,
                "owner_sub": self.owner_sub,
                "number": r["titulo"] or f"INV-{r['id']}",
                "company_id": customer_id,
                "subtotal": cents_to_real(r["valor_centavos"]),
                "tax_rate": 0.0,
                "total": cents_to_real(r["valor_centavos"]),
                "status": status,
                "issue_date": to_epoch_ms(r["criado_em"]),
                "due_date": to_epoch_ms(r["prazo"]),
                "paid_date": to_epoch_ms(r["concluido_em"]) if r["concluido_em"] else None,
                "created_at": to_epoch_ms(r["criado_em"]),
                "updated_at": to_epoch_ms(r["atualizado_em"]),
            })
        self.count("invoices", len(rows))
        self.log(f"orcamentos(finalizados) -> invoices: {len(rows)}")

    def migrate_orcamento_itens_invoices(self) -> None:
        """itens JSON dos orcamentos finalizados -> invoice_items"""
        rows = self.src.execute(
            "SELECT id, itens, criado_em, atualizado_em FROM orcamentos WHERE lower(status) = 'finalizado'"
        ).fetchall()
        total_itens = 0
        for r in rows:
            invoice_id = self.get_mapped("orcamentos", r["id"])
            if not invoice_id:
                continue
            for item in parse_json_list(r["itens"]):
                qtd = float(item.get("qtd", item.get("quantidade", 1)) or 1)
                unit_price = float(
                    item.get("unit_price", item.get("valor", item.get("preco", 0))) or 0
                )
                self.insert("invoice_items", {
                    "id": stable_uuid("invoice_items", f"{r['id']}:{total_itens}"),
                    "owner_sub": self.owner_sub,
                    "invoice_id": invoice_id,
                    "description": item.get("nome") or item.get("descricao") or "Item",
                    "quantity": qtd,
                    "unit_price": unit_price,
                    "total": round(qtd * unit_price, 2),
                    "created_at": to_epoch_ms(r["criado_em"]),
                    "updated_at": to_epoch_ms(r["atualizado_em"]),
                })
                total_itens += 1
        self.count("invoice_items", total_itens)
        self.log(f"orcamento itens(finalizados) -> invoice_items: {total_itens}")

    # ---------------------------------------------------------------- financeiro

    def migrate_contas_pagar(self) -> None:
        """contas_pagar -> expenses"""
        rows = self.src.execute("SELECT * FROM contas_pagar").fetchall()
        for r in rows:
            new_id = self.map_id("contas_pagar", r["id"])
            caixa_id = self.get_mapped("caixas", r["caixa_id"])
            self.insert("expenses", {
                "id": new_id,
                "owner_sub": self.owner_sub,
                "description": r["descricao"] or "Despesa",
                "amount": cents_to_real(r["valor_centavos"]),
                "category": r["categoria"] or "Outros",
                "date": to_epoch_ms(r["vencimento"]),
                "receipt_url": None,
                "created_at": to_epoch_ms(r["criado_em"]),
                "updated_at": to_epoch_ms(r["atualizado_em"]),
            })
            # Se houver caixa vinculado, cria um cash_movement correspondente
            if caixa_id:
                mov_id = stable_uuid("cash_movements", f"conta_pagar:{r['id']}")
                tipo = "out" if int(r["pago"] or 0) == 1 else "in"
                self.insert("cash_movements", {
                    "id": mov_id,
                    "owner_sub": self.owner_sub,
                    "cash_account_id": caixa_id,
                    "type": tipo,
                    "amount": cents_to_real(r["valor_centavos"]),
                    "description": f"Pagamento: {r['descricao'] or 'Despesa'}",
                    "category": r["categoria"] or "Outros",
                    "party_type": "supplier",
                    "party_id": caixa_id,
                    "date": to_epoch_ms(r["vencimento"]),
                    "created_at": to_epoch_ms(r["criado_em"]),
                    "updated_at": to_epoch_ms(r["atualizado_em"]),
                })
        self.count("expenses", len(rows))
        self.log(f"contas_pagar -> expenses: {len(rows)}")

    def migrate_lancamentos(self) -> None:
        """lancamentos -> cash_movements"""
        rows = self.src.execute("SELECT * FROM lancamentos").fetchall()
        for r in rows:
            new_id = self.map_id("lancamentos", r["id"])
            caixa_id = self.get_mapped("caixas", r["caixa_id"])
            if not caixa_id:
                self.warn(
                    f"lancamento id={r['id']} tem caixa_id={r['caixa_id']} inexistente; pulando"
                )
                continue
            tipo = "in" if str(r["tipo"] or "").lower() == "entrada" else "out"
            party_id = self.get_mapped("clientes", r["cliente_id"]) if r["cliente_id"] else None
            # lancamentos antigo não tem criado_em/atualizado_em; usa 'data'.
            ts = to_epoch_ms(r["data"])
            self.insert("cash_movements", {
                "id": new_id,
                "owner_sub": self.owner_sub,
                "cash_account_id": caixa_id,
                "type": tipo,
                "amount": cents_to_real(r["valor_centavos"] or r["valor"]),
                "description": r["descricao"] or "Lançamento",
                "category": r["categoria"] or "",
                "party_type": "customer" if party_id else "supplier",
                "party_id": party_id or "",
                "date": ts,
                "created_at": ts,
                "updated_at": ts,
            })
        self.count("cash_movements", len(rows))
        self.log(f"lancamentos -> cash_movements: {len(rows)}")

    # ---------------------------------------------------------------- produção

    def _status_producao(self, coluna: str) -> str:
        c = (coluna or "").lower()
        if c in ("entregue", "finalizado", "concluído", "concluido"):
            return "completed"
        if c in ("imprimindo", "printing", "producao", "produção"):
            return "printing"
        if c in ("acabamento", "finishing"):
            return "finishing"
        if c in ("imprimir", "to_print", "pending"):
            return "pending"
        return "pending"

    def migrate_producao(self) -> None:
        """producao_cards + producao_arquivados -> print_jobs"""
        rows = self.src.execute(
            "SELECT * FROM producao_cards WHERE lower(coalesce(coluna,'')) != 'entregue'"
        ).fetchall()
        arquivados = self.src.execute(
            "SELECT * FROM producao_arquivados WHERE lower(coalesce(coluna,'')) = 'entregue'"
        ).fetchall()
        todas = list(rows) + list(arquivados)
        for r in todas:
            new_id = self.map_id("producao", r["id"])
            company_id = None
            # tenta resolver referencia JSON para orçamento
            try:
                ref = json.loads(r["referencia"]) if r["referencia"] else {}
                if isinstance(ref, dict) and ref.get("tipo") == "orcamento":
                    company_id = self.get_mapped("orcamentos", ref.get("id"))
            except Exception:
                pass
            status = "completed" if r["coluna"].lower() == "entregue" else self._status_producao(r["coluna"])
            self.insert("print_jobs", {
                "id": new_id,
                "owner_sub": self.owner_sub,
                "name": r["titulo"] or "Job",
                "description": r["descricao"] or None,
                "status": status,
                "priority": (r["prioridade"] or "normal"),
                "material": None,
                "filament_used": 0.0,
                "print_time": int(float(r["tempo_apontado_horas"] or 0) * 60),
                "volume_used": 0.0,
                "final_weight": 0.0,
                "sell_price": cents_to_real(r["quantidade"] or 0),
                "cost_price": 0.0,
                "customer_name": None,
                "company_id": company_id,
                "started_at": to_epoch_ms(r["criado_em"]),
                "completed_at": to_epoch_ms(r["concluido_em"]) if r["concluido_em"] else None,
                "created_at": to_epoch_ms(r["criado_em"]),
                "updated_at": to_epoch_ms(r["atualizado_em"]),
            })
        self.count("print_jobs", len(todas))
        self.log(f"producao_cards + producao_arquivados -> print_jobs: {len(todas)}")

    # ------------------------------------------------------------------ execução

    def run(self) -> None:
        try:
            self.connect()
            if not self.dry_run:
                self.dst.execute("BEGIN")

            self.migrate_caixas()
            self.migrate_fabricantes()
            self.migrate_clientes()
            self.migrate_itens_materials()
            self.migrate_itens_products()
            self.migrate_orcamentos_quotes()
            self.migrate_orcamento_itens_quotes()
            self.migrate_orcamentos_invoices()
            self.migrate_orcamento_itens_invoices()
            self.migrate_contas_pagar()
            self.migrate_lancamentos()
            self.migrate_producao()

            # Verificação de integridade referencial
            cur = self.dst.execute("PRAGMA foreign_key_check")
            fk_errors = cur.fetchall()
            if fk_errors:
                self.warn(f"PRAGMA foreign_key_check: {len(fk_errors)} erro(s) encontrado(s)")
                for e in fk_errors[:10]:
                    self.warn(f"  {e}")
            else:
                self.log("PRAGMA foreign_key_check: OK")

            if self.dry_run:
                self.log("[DRY-RUN] nenhuma gravação foi feita no banco destino.")
            else:
                self.dst.commit()
                self.log("Transação commitada com sucesso.")
        except Exception as exc:
            self.log(f"ERRO durante a migração: {exc}")
            if self.dst and not self.dry_run:
                try:
                    self.dst.rollback()
                    self.log("Transação revertida (ROLLBACK).")
                except Exception as roll_exc:
                    self.log(f"Erro ao fazer rollback: {roll_exc}")
            raise
        finally:
            self.close()

    def relatorio(self) -> None:
        print("\n" + "=" * 60)
        print("RELATÓRIO DE MIGRAÇÃO")
        print("=" * 60)
        print(f"Modo: {'DRY-RUN (sem gravação)' if self.dry_run else 'APLICADO'}")
        print(f"Banco antigo (somente leitura): {self.source_path}")
        print(f"Banco novo: {self.dest_path}")
        print(f"owner_sub: {self.owner_sub}")
        print("-" * 60)
        for tabela, n in self.counts.items():
            print(f"  {tabela:25s} -> {n} linha(s)")
        print("-" * 60)
        if self.warnings:
            print(f"Avisos ({len(self.warnings)}):")
            for w in self.warnings:
                print(f"  - {w}")
        else:
            print("Nenhum aviso.")
        print("=" * 60)


def main() -> None:
    parser = argparse.ArgumentParser(description="Migra patoboia.db para o novo sistema.")
    parser.add_argument("--source", required=True, help="caminho do banco antigo (somente leitura)")
    parser.add_argument("--dest", required=True, help="caminho do banco novo (app.db)")
    parser.add_argument("--owner-sub", default="local", help="valor de owner_sub (padrão: local)")
    parser.add_argument("--apply", action="store_true", help="executa de fato (sem isso é dry-run)")
    args = parser.parse_args()

    src = Path(args.source)
    if not src.is_file():
        print(f"ERRO: banco antigo não encontrado: {src}")
        sys.exit(1)

    dest = Path(args.dest)
    dest.parent.mkdir(parents=True, exist_ok=True)

    migrator = Migrator(str(src), str(dest), args.owner_sub, dry_run=not args.apply)
    migrator.run()
    migrator.relatorio()


if __name__ == "__main__":
    main()
