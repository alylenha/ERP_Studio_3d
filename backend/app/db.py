"""Conexão SQLite e criação do esquema.

O esquema em `schema.sql` é o mesmo que o Cloudflare D1 usava: mesma estrutura
de tabelas, mesmos nomes de coluna. Isso mantém o frontend intacto e permite
trazer os dados existentes via dump SQL.
"""

from __future__ import annotations

import os
import re
import sqlite3
import threading
from contextlib import contextmanager
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
ROOT = BASE_DIR.parents[1]
SCHEMA_PATH = BASE_DIR / "schema.sql"
DEFAULT_DB_PATH = BASE_DIR.parent / "data" / "app.db"

_initialized: set[str] = set()
# O FastAPI atende endpoints síncronos em várias threads; sem esta trava duas
# requisições simultâneas poderiam rodar o schema ao mesmo tempo no primeiro
# acesso e disputar o lock do SQLite.
_init_lock = threading.Lock()

# Filamentos antigos: o custo estava em R$/kg e a convencao agora e R$/g (a
# mesma dos lotes de compra, com o estoque sempre em gramas). A primeira
# instrucao converte todos os materiais de uma vez, sem filtrar por nome: a
# coluna color_hex acabou de ser criada, entao toda linha e antiga. As demais
# instrucoes so preenchem marca/tipo/acabamento/cor dos nomes conhecidos.
#
# Isso roda apenas quando color_hex ainda nao existe (ver _ensure_schema), entao
# um banco ja migrado nao divide o custo de novo. Como so a primeira instrucao
# divide o custo, nao ha risco de divisao dupla.
_FILAMENT_BACKFILL = [
    "UPDATE materials SET unit = 'g', cost_per_unit = cost_per_unit / 1000.0",
    "UPDATE materials SET brand = 'MasterPrint', filament_type = 'PETG', finish = 'comum', "
    "color_name = 'Branco', color_hex = '#F5F2EA' WHERE name = 'PETG - Branco'",
    "UPDATE materials SET brand = 'MasterPrint', filament_type = 'PETG', finish = 'comum', "
    "color_name = 'Preto', color_hex = '#1C1C1C' WHERE name = 'PETG Preto'",
    "UPDATE materials SET brand = 'MasterPrint', filament_type = 'PETG', finish = 'comum', "
    "color_name = 'Preto', color_hex = '#1C1C1C' WHERE name = 'PETG - Preto - Master Print'",
    "UPDATE materials SET brand = 'F3D', filament_type = 'PLA', finish = 'comum', "
    "color_name = 'Rosa Nude', color_hex = '#E8B4B8' WHERE name = 'PLA Rosa Nude'",
    "UPDATE materials SET brand = 'Pulse', filament_type = 'PLA', finish = 'comum', "
    "color_name = 'Branco Osso', color_hex = '#EDE6D6' WHERE name = 'A - Branco Osso'",
    "UPDATE materials SET brand = 'Pulse', filament_type = 'PLA', finish = 'comum', "
    "color_name = 'Branco Osso', color_hex = '#EDE6D6' WHERE name = 'I - Branco Osso'",
    "UPDATE materials SET brand = 'Pulse', filament_type = 'PLA', finish = 'madeira', "
    "color_name = 'Madeira', color_hex = '#A9744F' WHERE name = 'Madeira Leve'",
    "UPDATE materials SET brand = 'Wilker', filament_type = 'PLA', finish = 'texturizado', "
    "color_name = 'Marmore', color_hex = '#D9D9D4' "
    "WHERE name = 'Winkler - PLA Marmore - Testurizado'",
]

# Colunas criadas depois que a tabela ja existia (mesmas migracoes do Worker).
# Cada uma roda so quando o PRAGMA table_info mostra que a coluna falta, entao
# bancos antigos mantem os dados.
MIGRATIONS = [
    (
        "print_jobs",
        "product_id",
        "ALTER TABLE print_jobs ADD COLUMN product_id TEXT",
        [],
    ),
    (
        "print_jobs",
        "stage",
        "ALTER TABLE print_jobs ADD COLUMN stage TEXT NOT NULL DEFAULT 'pending'",
        [
            "UPDATE print_jobs SET stage = 'done' WHERE status IN "
            "('completed', 'concluído', 'concluido', 'done')",
            "UPDATE print_jobs SET stage = 'printing' WHERE status IN "
            "('printing', 'imprimindo', 'in_progress') AND stage = 'pending'",
            "CREATE INDEX IF NOT EXISTS print_jobs_stage ON print_jobs(stage)",
        ],
    ),
    (
        "print_jobs",
        "quote_id",
        "ALTER TABLE print_jobs ADD COLUMN quote_id TEXT",
        [],
    ),
    (
        "quotes",
        "crm_stage",
        "ALTER TABLE quotes ADD COLUMN crm_stage TEXT NOT NULL DEFAULT 'budget'",
        [
            # Orçamentos já faturados entram direto em "faturado".
            "UPDATE quotes SET crm_stage = 'billed' WHERE converted_invoice_id IS NOT NULL",
            # Aprovados sem fatura ficam em "Fechado"; recusados vão para "Perdido".
            "UPDATE quotes SET crm_stage = 'closed' WHERE status = 'approved' "
            "AND converted_invoice_id IS NULL",
            "UPDATE quotes SET crm_stage = 'lost' WHERE status IN "
            "('rejected', 'expired', 'cancelled') AND converted_invoice_id IS NULL",
            # Enviados ao cliente ficam em "orçamento".
            "UPDATE quotes SET crm_stage = 'budget' WHERE status = 'sent' "
            "AND converted_invoice_id IS NULL",
            # Rascunhos sao propostas em preparo: ficam em "orcamento".
            "UPDATE quotes SET crm_stage = 'budget' WHERE status = 'draft' "
            "AND converted_invoice_id IS NULL",
            "CREATE INDEX IF NOT EXISTS quotes_crm_stage ON quotes(crm_stage)",
        ],
    ),
    (
        "print_jobs",
        "material_id",
        "ALTER TABLE print_jobs ADD COLUMN material_id TEXT",
        [],
    ),
    (
        "materials",
        "brand",
        "ALTER TABLE materials ADD COLUMN brand TEXT",
        [],
    ),
    (
        "materials",
        "filament_type",
        "ALTER TABLE materials ADD COLUMN filament_type TEXT",
        [],
    ),
    (
        "materials",
        "finish",
        "ALTER TABLE materials ADD COLUMN finish TEXT",
        [],
    ),
    (
        "materials",
        "color_name",
        "ALTER TABLE materials ADD COLUMN color_name TEXT",
        [],
    ),
    (
        "materials",
        "spool_weight_g",
        "ALTER TABLE materials ADD COLUMN spool_weight_g REAL",
        [],
    ),
    (
        # Preço pago pelo rolo inteiro (R$). Com o peso do rolo, define o
        # custo por grama do filamento (preço ÷ peso).
        "materials",
        "spool_price",
        "ALTER TABLE materials ADD COLUMN spool_price REAL",
        [],
    ),
    (
        "materials",
        "color_hex",
        "ALTER TABLE materials ADD COLUMN color_hex TEXT",
        _FILAMENT_BACKFILL,
    ),
    (
        # Todo material antigo era filamento: o cadastro só oferecia esse tipo.
        # Itens agregados novos entram com category = 'aggregate'.
        "materials",
        "category",
        "ALTER TABLE materials ADD COLUMN category TEXT NOT NULL DEFAULT 'filament'",
        [],
    ),
    (
        # Pedido de compra: 'ordered' (aguardando chegada) não soma no estoque
        # até ser recebido; 'cancelled' nunca entra. Lotes antigos já chegaram.
        "material_lots",
        "status",
        "ALTER TABLE material_lots ADD COLUMN status TEXT NOT NULL DEFAULT 'received'",
        [],
    ),
    (
        "material_lots",
        "expected_at",
        "ALTER TABLE material_lots ADD COLUMN expected_at INTEGER",
        [],
    ),
    (
        "material_lots",
        "received_at",
        "ALTER TABLE material_lots ADD COLUMN received_at INTEGER",
        [],
    ),
    (
        # Conta a pagar gerada pela compra (paga na hora ou com vencimento).
        "material_lots",
        "payable_id",
        "ALTER TABLE material_lots ADD COLUMN payable_id TEXT",
        [],
    ),
    (
        # Lote único: o rolo/lote nasce na compra e morre ao zerar. Lote
        # esgotado ('depleted') sai do estoque ativo e fica só no histórico.
        "material_lots",
        "depleted_at",
        "ALTER TABLE material_lots ADD COLUMN depleted_at INTEGER",
        [],
    ),
    (
        "production_logs",
        "material_lot_id",
        "ALTER TABLE production_logs ADD COLUMN material_lot_id TEXT",
        [],
    ),
    (
        # De onde saiu o filamento: "lot" (lote), "stock" (saldo sem lote) ou
        # "shortfall" (faltou). As duas últimas não têm lote; sem a coluna não
        # dava para saber quais gramas voltam ao estoque quando o job reabre.
        "production_logs",
        "source",
        "ALTER TABLE production_logs ADD COLUMN source TEXT",
        [
            "UPDATE production_logs SET source = CASE WHEN material_lot_id IS NULL "
            "THEN 'shortfall' ELSE 'lot' END WHERE source IS NULL"
        ],
    ),
    (
        # Filamento perdido numa falha (refugo): ligado à não conformidade, não
        # ao job, para não voltar ao estoque quando o job muda de fase.
        "production_logs",
        "nonconformance_id",
        "ALTER TABLE production_logs ADD COLUMN nonconformance_id TEXT",
        [],
    ),
    (
        # Extrato bancário importado: chave estável da linha (evita duplicar)
        # e a importação de origem (para desfazer).
        "cash_movements",
        "import_key",
        "ALTER TABLE cash_movements ADD COLUMN import_key TEXT",
        [],
    ),
    (
        "cash_movements",
        "import_batch_id",
        "ALTER TABLE cash_movements ADD COLUMN import_batch_id TEXT",
        [],
    ),
    (
        # Conciliação: linha do extrato que confirma este lançamento. Antes, a
        # importação criava o lançamento direto; esses ficam conciliados com a
        # própria linha de origem.
        "cash_movements",
        "bank_line_id",
        "ALTER TABLE cash_movements ADD COLUMN bank_line_id TEXT",
        [
            "INSERT OR IGNORE INTO bank_statement_lines (id, owner_sub, cash_account_id, "
            "bank_import_id, import_key, date, amount, description, category, created_at) "
            "SELECT 'line-' || id, owner_sub, cash_account_id, import_batch_id, import_key, date, "
            "CASE WHEN type = 'out' THEN -amount ELSE amount END, description, category, created_at "
            "FROM cash_movements WHERE import_key IS NOT NULL",
            "UPDATE cash_movements SET bank_line_id = 'line-' || id WHERE import_key IS NOT NULL",
        ],
    ),
    # Conta a receber avulsa: pode vir de fornecedor (reembolso, rendimento) e
    # leva descrição e categoria próprias. Conta a pagar também pode ser a cliente.
    ("invoices", "supplier_id", "ALTER TABLE invoices ADD COLUMN supplier_id TEXT", []),
    ("invoices", "description", "ALTER TABLE invoices ADD COLUMN description TEXT", []),
    ("invoices", "category", "ALTER TABLE invoices ADD COLUMN category TEXT", []),
    ("payables", "company_id", "ALTER TABLE payables ADD COLUMN company_id TEXT", []),
    # Baixa de fatura parcelada: qual parcela a baixa quitou.
    (
        "invoice_settlements",
        "installment_id",
        "ALTER TABLE invoice_settlements ADD COLUMN installment_id TEXT",
        [],
    ),
    # Insumos de acabamento/montagem/embalagem: grupo do item agregado e
    # especificação livre (grão da lixa, volume do spray, número do pincel).
    ("materials", "supply_group", "ALTER TABLE materials ADD COLUMN supply_group TEXT", []),
    ("materials", "spec", "ALTER TABLE materials ADD COLUMN spec TEXT", []),
    # Contato do cliente no CRM (telefone para o atalho do WhatsApp).
    ("companies", "phone", "ALTER TABLE companies ADD COLUMN phone TEXT", []),
    ("companies", "email", "ALTER TABLE companies ADD COLUMN email TEXT", []),
    ("companies", "address", "ALTER TABLE companies ADD COLUMN address TEXT", []),
    # WhatsApp pelo OpenWA local (gateway não oficial): endereço, sessão e chave cifrada.
    ("whatsapp_settings", "openwa_url", "ALTER TABLE whatsapp_settings ADD COLUMN openwa_url TEXT", []),
    (
        "whatsapp_settings",
        "openwa_session_id",
        "ALTER TABLE whatsapp_settings ADD COLUMN openwa_session_id TEXT",
        [],
    ),
    ("whatsapp_settings", "openwa_api_key", "ALTER TABLE whatsapp_settings ADD COLUMN openwa_api_key TEXT", []),
    # Edição e cancelamento rastreáveis do job: peças do job e dados do cancelamento.
    # A quantidade dos jobs antigos sai do "×N" da descrição (backfill_job_quantity).
    ("print_jobs", "quantity", "ALTER TABLE print_jobs ADD COLUMN quantity REAL NOT NULL DEFAULT 1", []),
    ("print_jobs", "cancelled_at", "ALTER TABLE print_jobs ADD COLUMN cancelled_at INTEGER", []),
    ("print_jobs", "cancel_reason", "ALTER TABLE print_jobs ADD COLUMN cancel_reason TEXT", []),
    # Estoque de prontos: quantas peças do item saem do estoque (sem produção).
    (
        "quote_items",
        "from_stock",
        "ALTER TABLE quote_items ADD COLUMN from_stock REAL NOT NULL DEFAULT 0",
        [],
    ),
    # Desconto por item do orçamento, em % (total = qtd × unitário × (1 − desc/100)).
    (
        "quote_items",
        "discount_pct",
        "ALTER TABLE quote_items ADD COLUMN discount_pct REAL NOT NULL DEFAULT 0",
        [],
    ),
    # Mercado Livre: de qual pedido/anúncio o job veio (vínculo feito depois aplica a ficha).
    ("print_jobs", "ml_order_id", "ALTER TABLE print_jobs ADD COLUMN ml_order_id TEXT", []),
    ("print_jobs", "ml_item_id", "ALTER TABLE print_jobs ADD COLUMN ml_item_id TEXT", []),
    ("print_jobs", "ml_variation_id", "ALTER TABLE print_jobs ADD COLUMN ml_variation_id TEXT", []),
    # Prazo do job (meia-noite de Brasília do dia, em ms) e impressora. Jobs do
    # Mercado Livre já nascem com o limite de despacho do pedido.
    (
        "print_jobs",
        "due_at",
        "ALTER TABLE print_jobs ADD COLUMN due_at INTEGER",
        [
            "UPDATE print_jobs SET due_at = (SELECT (CAST(strftime('%s', o.handling_limit) AS INTEGER) "
            "+ 10800) * 1000 FROM ml_orders o WHERE o.owner_sub = print_jobs.owner_sub "
            "AND o.order_id = print_jobs.ml_order_id AND o.handling_limit IS NOT NULL) "
            "WHERE ml_order_id IS NOT NULL"
        ],
    ),
    ("print_jobs", "printer", "ALTER TABLE print_jobs ADD COLUMN printer TEXT", []),
    # Opt-in da análise de alertas por IA (envia a lista de alertas ao provedor).
    (
        "ai_settings",
        "alerts_ai",
        "ALTER TABLE ai_settings ADD COLUMN alerts_ai INTEGER NOT NULL DEFAULT 0",
        [],
    ),
    # Cada versão guarda nome, SKU e descrição do produto na época. Até aqui eles
    # não eram editáveis na tela, então os atuais valem para todas as versões.
    (
        "product_versions",
        "name",
        "ALTER TABLE product_versions ADD COLUMN name TEXT",
        [
            "UPDATE product_versions SET name = "
            "(SELECT p.name FROM products p WHERE p.id = product_versions.product_id)"
        ],
    ),
    (
        "product_versions",
        "sku",
        "ALTER TABLE product_versions ADD COLUMN sku TEXT",
        [
            "UPDATE product_versions SET sku = "
            "(SELECT p.sku FROM products p WHERE p.id = product_versions.product_id)"
        ],
    ),
    (
        "product_versions",
        "description",
        "ALTER TABLE product_versions ADD COLUMN description TEXT",
        [
            "UPDATE product_versions SET description = "
            "(SELECT p.description FROM products p WHERE p.id = product_versions.product_id)"
        ],
    ),
    # Kit: produto pai formado por outros produtos (product_kit_items).
    ("products", "is_kit", "ALTER TABLE products ADD COLUMN is_kit INTEGER NOT NULL DEFAULT 0", []),
    # Ficha técnica da versão: links (JSON [{label, url}]) e texto livre.
    ("product_versions", "tech_links", "ALTER TABLE product_versions ADD COLUMN tech_links TEXT", []),
    ("product_versions", "tech_notes", "ALTER TABLE product_versions ADD COLUMN tech_notes TEXT", []),
]


_PIECES_SUFFIX = re.compile(r"×\s*(\d+(?:[.,]\d+)?)\s*$")


def pieces_from_description(description: str | None) -> float | None:
    """Jobs do orçamento guardam as peças no fim da descrição ("Chaveiro ×3")."""
    if not description:
        return None
    match = _PIECES_SUFFIX.search(description)
    if not match:
        return None
    value = float(match.group(1).replace(",", "."))
    return value if value > 0 else None


def backfill_job_quantity(conn: sqlite3.Connection) -> None:
    rows = conn.execute(
        "SELECT id, description FROM print_jobs WHERE description LIKE '%×%'"
    ).fetchall()
    for row in rows:
        pieces = pieces_from_description(row["description"])
        if pieces:
            conn.execute("UPDATE print_jobs SET quantity = ? WHERE id = ?", (pieces, row["id"]))


def db_path() -> Path:
    """Caminho do banco. Caminhos relativos são resolvidos a partir da raiz."""
    raw = os.environ.get("APP_DB")
    path = Path(raw).expanduser() if raw else DEFAULT_DB_PATH
    if not path.is_absolute():
        path = ROOT / path
    return path


def _ensure_schema(conn: sqlite3.Connection, key: str) -> None:
    if key in _initialized:
        return
    with _init_lock:
        if key in _initialized:
            return
        conn.executescript(SCHEMA_PATH.read_text(encoding="utf-8"))
        for table, column, sql, after in MIGRATIONS:
            columns = {row["name"] for row in conn.execute(f"PRAGMA table_info({table})")}
            if column not in columns:
                conn.execute(sql)
                for statement in after:
                    conn.execute(statement)
                if (table, column) == ("print_jobs", "quantity"):
                    backfill_job_quantity(conn)
        # Índice criado aqui, e não no schema.sql: em bancos antigos a coluna só
        # existe depois das migrações acima.
        conn.execute(
            "CREATE INDEX IF NOT EXISTS print_jobs_quote ON print_jobs(owner_sub, quote_id)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS print_jobs_ml_order ON print_jobs(owner_sub, ml_order_id)"
        )
        # Saida de material: qual compra (lote) foi consumida por qual job.
        conn.execute(
            "CREATE INDEX IF NOT EXISTS material_lots_filament "
            "ON material_lots(owner_sub, material_id, purchased_at)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS production_logs_job "
            "ON production_logs(owner_sub, print_job_id)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS production_logs_nonconformance "
            "ON production_logs(owner_sub, nonconformance_id)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS material_lots_status ON material_lots(owner_sub, status)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS material_usages_material "
            "ON material_usages(owner_sub, material_id, used_at)"
        )
        # Ciclo de vida do lote: zerou -> 'depleted' (inativo, só histórico).
        # O gatilho cobre todas as baixas (job, refugo, insumo, produção,
        # ajuste). Se uma baixa for desfeita (job volta de fase), o mesmo lote
        # volta a 'received' com o que foi devolvido: é desfazer, não reusar.
        conn.execute("DROP TRIGGER IF EXISTS material_lots_lifecycle")
        conn.execute(
            "CREATE TRIGGER material_lots_lifecycle AFTER UPDATE OF remaining_quantity "
            "ON material_lots "
            "WHEN (NEW.status = 'received' AND NEW.remaining_quantity <= 0.000001) "
            "OR (NEW.status = 'depleted' AND NEW.remaining_quantity > 0.000001) "
            "BEGIN "
            "UPDATE material_lots SET "
            "status = CASE WHEN NEW.remaining_quantity <= 0.000001 THEN 'depleted' "
            "ELSE 'received' END, "
            "remaining_quantity = CASE WHEN NEW.remaining_quantity <= 0.000001 THEN 0 "
            "ELSE NEW.remaining_quantity END, "
            "depleted_at = CASE WHEN NEW.remaining_quantity <= 0.000001 "
            "THEN CAST(strftime('%s','now') AS INTEGER) * 1000 ELSE NULL END "
            "WHERE id = NEW.id; "
            "END"
        )
        # Lotes recebidos que já estavam zerados antes da regra.
        conn.execute(
            "UPDATE material_lots SET status = 'depleted', "
            "depleted_at = COALESCE(depleted_at, updated_at) "
            "WHERE status = 'received' AND remaining_quantity <= 0.000001"
        )
        # A mesma linha de extrato não entra duas vezes no mesmo caixa.
        conn.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS cash_movements_import_key "
            "ON cash_movements(owner_sub, cash_account_id, import_key) "
            "WHERE import_key IS NOT NULL"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS cash_movements_import_batch "
            "ON cash_movements(owner_sub, import_batch_id)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS cash_movements_bank_line "
            "ON cash_movements(owner_sub, bank_line_id)"
        )
        # Orçamento faturado é conta a receber em aberto, não rascunho.
        conn.execute(
            "UPDATE invoices SET status = 'unpaid' WHERE LOWER(status) IN ('draft', 'rascunho') "
            "AND id IN (SELECT converted_invoice_id FROM quotes WHERE converted_invoice_id IS NOT NULL)"
        )
        # Orçamentos antigos criados a partir de prospecção entram em "Em contato".
        conn.execute("UPDATE quotes SET crm_stage = 'contact' WHERE crm_stage = 'prospecting'")
        # Fatura excluída antes da correção deixava o orçamento preso como
        # "faturado", sem poder gerar outra fatura.
        conn.execute(
            "UPDATE quotes SET converted_invoice_id = NULL WHERE converted_invoice_id IS NOT NULL "
            "AND NOT EXISTS (SELECT 1 FROM invoices i WHERE i.id = quotes.converted_invoice_id)"
        )
        # A aprovação deixou de existir: orçamentos antigos viram "Enviado".
        conn.execute("UPDATE quotes SET status = 'sent' WHERE status = 'approved'")
        conn.commit()
        _initialized.add(key)


def connect() -> sqlite3.Connection:
    path = db_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    # Cada requisição tem sua própria conexão; o FastAPI pode alternar
    # entre a thread do event loop e o threadpool, então liberamos o check.
    conn = sqlite3.connect(path, timeout=5, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode = WAL")
    # WAL + NORMAL: gravações rápidas e seguras contra queda do processo.
    conn.execute("PRAGMA synchronous = NORMAL")
    conn.execute("PRAGMA busy_timeout = 5000")
    conn.execute("PRAGMA foreign_keys = ON")
    _ensure_schema(conn, str(path))
    return conn


@contextmanager
def get_db():
    conn = connect()
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def db_dep():
    """Dependência do FastAPI: abre, devolve e fecha a conexão por requisição.

    Use sempre `Depends(db_dep, scope="function")`: assim o commit acontece ANTES
    da resposta sair. No escopo padrão ("request") a tela recebia o "ok" antes de
    o dado estar gravado, e uma falha no commit passava despercebida.
    """
    with get_db() as conn:
        yield conn


def row_to_dict(row: sqlite3.Row | None) -> dict | None:
    return dict(row) if row is not None else None


def rows_to_dicts(rows) -> list[dict]:
    return [dict(row) for row in rows]
