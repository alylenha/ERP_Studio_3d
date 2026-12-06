import type {
  JobChecklistItem,
  JobComponent,
  JobComponentConsumption,
  JobStageEvent,
  MaterialLot,
  Note,
  Product,
  ProductChecklistItem,
  ProductComponent,
  ProductVersion,
  ProductionLot,
  ProductionLotMaterial,
  Quote,
  QuoteItem,
  QuoteNote,
} from '../shared/types'

const schema = [
  // Partners (CRM)
  `CREATE TABLE IF NOT EXISTS partners (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  // Contacts (CRM)
  `CREATE TABLE IF NOT EXISTS contacts (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    partner_id TEXT,
    first_name TEXT NOT NULL,
    last_name TEXT,
    email TEXT,
    phone TEXT,
    role TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  // Deals/Pipeline (CRM)
  `CREATE TABLE IF NOT EXISTS deals (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    title TEXT NOT NULL,
    value REAL NOT NULL,
    stage TEXT NOT NULL DEFAULT 'prospect',
    probability REAL NOT NULL DEFAULT 0,
    closing_date INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  // Invoices (Financial)
  `CREATE TABLE IF NOT EXISTS invoices (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    number TEXT NOT NULL,
    partner_id TEXT,
    subtotal REAL NOT NULL DEFAULT 0,
    tax_rate REAL NOT NULL DEFAULT 0,
    total REAL NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'draft',
    issue_date INTEGER NOT NULL,
    due_date INTEGER,
    paid_date INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  // Invoice line items (Financial)
  `CREATE TABLE IF NOT EXISTS invoice_items (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    invoice_id TEXT NOT NULL,
    description TEXT NOT NULL,
    quantity REAL NOT NULL DEFAULT 1,
    unit_price REAL NOT NULL DEFAULT 0,
    total REAL NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  // Expenses (Financial)
  `CREATE TABLE IF NOT EXISTS expenses (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    description TEXT NOT NULL,
    amount REAL NOT NULL DEFAULT 0,
    category TEXT NOT NULL,
    date INTEGER NOT NULL,
    receipt_url TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  // Cash accounts (Financial - multi-cash)
  `CREATE TABLE IF NOT EXISTS cash_accounts (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    opening_balance REAL NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  // Cash movements (Financial - inflow/outflow linked to a customer or supplier)
  `CREATE TABLE IF NOT EXISTS cash_movements (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    cash_account_id TEXT NOT NULL,
    type TEXT NOT NULL DEFAULT 'in',
    amount REAL NOT NULL DEFAULT 0,
    description TEXT NOT NULL,
    category TEXT,
    party_type TEXT NOT NULL DEFAULT 'customer',
    party_id TEXT NOT NULL,
    date INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  // Invoice settlements (links a paid invoice to its cash movement)
  `CREATE TABLE IF NOT EXISTS invoice_settlements (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    invoice_id TEXT NOT NULL,
    cash_movement_id TEXT NOT NULL,
    amount REAL NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  )`,
  // Recurring invoices (monthly templates)
  `CREATE TABLE IF NOT EXISTS recurring_invoices (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    partner_id TEXT NOT NULL,
    name TEXT NOT NULL,
    code TEXT NOT NULL DEFAULT 'REC',
    amount REAL NOT NULL DEFAULT 0,
    due_day INTEGER NOT NULL DEFAULT 10,
    start_month TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  // One row per generated month, guarantees a single invoice per model per month
  `CREATE TABLE IF NOT EXISTS recurring_invoice_occurrences (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    recurring_invoice_id TEXT NOT NULL,
    month TEXT NOT NULL,
    invoice_id TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  // Print jobs / Production (Production)
  `CREATE TABLE IF NOT EXISTS print_jobs (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    priority TEXT NOT NULL DEFAULT 'normal',
    material TEXT,
    material_id TEXT,
    filament_used REAL NOT NULL DEFAULT 0,
    print_time INTEGER NOT NULL DEFAULT 0,
    volume_used REAL NOT NULL DEFAULT 0,
    final_weight REAL NOT NULL DEFAULT 0,
    sell_price REAL NOT NULL DEFAULT 0,
    cost_price REAL NOT NULL DEFAULT 0,
    customer_name TEXT,
    partner_id TEXT,
    quote_id TEXT,
    started_at INTEGER,
    completed_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  // Materials / Inventory (Inventory)
  `CREATE TABLE IF NOT EXISTS materials (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    name TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'filament',
    unit TEXT NOT NULL DEFAULT 'kg',
    current_stock REAL NOT NULL DEFAULT 0,
    minimum_stock REAL NOT NULL DEFAULT 0,
    maximum_stock REAL,
    cost_per_unit REAL NOT NULL DEFAULT 0,
    brand TEXT,
    filament_type TEXT,
    finish TEXT,
    color_name TEXT,
    color_hex TEXT,
    spool_weight_g REAL,
    spool_price REAL,
    supplier TEXT,
    reorder_point INTEGER NOT NULL DEFAULT 0,
    location TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  // Print jobs history / Production logs
  `CREATE TABLE IF NOT EXISTS production_logs (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    print_job_id TEXT,
    material_id TEXT,
    material_lot_id TEXT,
    weight_used REAL NOT NULL DEFAULT 0,
    duration_minutes INTEGER NOT NULL DEFAULT 0,
    success INTEGER NOT NULL DEFAULT 1,
    notes TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  // Suppliers (Inventory)
  `CREATE TABLE IF NOT EXISTS suppliers (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    name TEXT NOT NULL,
    contact_person TEXT,
    email TEXT,
    phone TEXT,
    address TEXT,
    payment_terms TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  // AI assistant connection (one row per owner; the key never leaves the server)
  `CREATE TABLE IF NOT EXISTS ai_settings (
    owner_sub TEXT PRIMARY KEY,
    preset TEXT NOT NULL DEFAULT 'ollama',
    transport TEXT NOT NULL DEFAULT 'server',
    base_url TEXT NOT NULL,
    model TEXT NOT NULL,
    api_key TEXT,
    updated_at INTEGER NOT NULL
  )`,
  // Pricing calculator defaults (one JSON row per owner)
  `CREATE TABLE IF NOT EXISTS pricing_settings (
    owner_sub TEXT PRIMARY KEY,
    data TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  // Material purchase lots (Inventory)
  `CREATE TABLE IF NOT EXISTS material_lots (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    material_id TEXT,
    supplier_id TEXT,
    code TEXT NOT NULL,
    quantity REAL NOT NULL DEFAULT 0,
    remaining_quantity REAL NOT NULL DEFAULT 0,
    unit TEXT NOT NULL DEFAULT 'kg',
    total_cost REAL NOT NULL DEFAULT 0,
    purchased_at INTEGER NOT NULL,
    notes TEXT,
    status TEXT NOT NULL DEFAULT 'received',
    expected_at INTEGER,
    received_at INTEGER,
    payable_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  // Contas a pagar: só viram saída no caixa quando pagas.
  `CREATE TABLE IF NOT EXISTS payables (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    description TEXT NOT NULL,
    amount REAL NOT NULL DEFAULT 0,
    category TEXT,
    supplier_id TEXT,
    due_date INTEGER,
    status TEXT NOT NULL DEFAULT 'open',
    paid_at INTEGER,
    cash_movement_id TEXT,
    refund_movement_id TEXT,
    material_lot_id TEXT,
    notes TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS payables_owner_due ON payables(owner_sub, status, due_date)`,
  // Production lots (Inventory) — a batch of pieces fed by purchase lots
  `CREATE TABLE IF NOT EXISTS production_lots (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    code TEXT NOT NULL,
    name TEXT NOT NULL,
    quantity_pieces REAL NOT NULL DEFAULT 1,
    piece_weight_g REAL NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'planned',
    notes TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  // Which purchase lots a production lot consumed (cost snapshot per gram/unit)
  `CREATE TABLE IF NOT EXISTS production_lot_materials (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    production_lot_id TEXT NOT NULL,
    material_lot_id TEXT NOT NULL,
    material_id TEXT,
    quantity REAL NOT NULL DEFAULT 0,
    unit_cost REAL NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  )`,
  // Products priced by the calculator (Production)
  `CREATE TABLE IF NOT EXISTS products (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    name TEXT NOT NULL,
    sku TEXT,
    description TEXT,
    material_id TEXT,
    production_lot_id TEXT,
    weight_g REAL NOT NULL DEFAULT 0,
    print_hours REAL NOT NULL DEFAULT 0,
    cost_price REAL NOT NULL DEFAULT 0,
    sell_price REAL NOT NULL DEFAULT 0,
    margin_pct REAL NOT NULL DEFAULT 0,
    current_version INTEGER NOT NULL DEFAULT 1,
    cost_breakdown TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  // Every saved calculation of a product (version history)
  `CREATE TABLE IF NOT EXISTS product_versions (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    product_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    label TEXT,
    notes TEXT,
    inputs TEXT NOT NULL,
    cost_breakdown TEXT NOT NULL,
    cost_price REAL NOT NULL DEFAULT 0,
    sell_price REAL NOT NULL DEFAULT 0,
    margin_pct REAL NOT NULL DEFAULT 0,
    production_lot_id TEXT,
    created_at INTEGER NOT NULL
  )`,
  // Aggregate items that make up the product (stock-linked BOM)
  `CREATE TABLE IF NOT EXISTS product_components (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    product_id TEXT NOT NULL,
    material_id TEXT NOT NULL,
    quantity REAL NOT NULL DEFAULT 1,
    position INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  // Quotes are their own document — never an invoice (Financial)
  `CREATE TABLE IF NOT EXISTS quotes (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    number TEXT NOT NULL,
    partner_id TEXT,
    contact_id TEXT,
    status TEXT NOT NULL DEFAULT 'draft',
    crm_stage TEXT NOT NULL DEFAULT 'budget',
    issue_date INTEGER NOT NULL,
    valid_until INTEGER,
    notes TEXT,
    subtotal REAL NOT NULL DEFAULT 0,
    total REAL NOT NULL DEFAULT 0,
    converted_invoice_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  // Quote line items (Financial)
  `CREATE TABLE IF NOT EXISTS quote_items (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    quote_id TEXT NOT NULL,
    product_id TEXT,
    description TEXT NOT NULL,
    quantity REAL NOT NULL DEFAULT 1,
    unit_price REAL NOT NULL DEFAULT 0,
    total REAL NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  // Contact annotations of a quote (first contact, proposal, negotiation)
  `CREATE TABLE IF NOT EXISTS quote_notes (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    quote_id TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'note',
    content TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  // Every stage a print job went through (kanban history + KPIs)
  `CREATE TABLE IF NOT EXISTS job_stage_events (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    print_job_id TEXT NOT NULL,
    from_stage TEXT,
    to_stage TEXT NOT NULL,
    entered_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  // Checklist tasks a product carries, grouped by production stage
  `CREATE TABLE IF NOT EXISTS product_checklist_items (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    product_id TEXT NOT NULL,
    stage TEXT NOT NULL DEFAULT 'pending',
    label TEXT NOT NULL,
    position INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  // Checklist copied from the product when the job is created (snapshot)
  `CREATE TABLE IF NOT EXISTS job_checklist_items (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    print_job_id TEXT NOT NULL,
    stage TEXT NOT NULL DEFAULT 'pending',
    label TEXT NOT NULL,
    done INTEGER NOT NULL DEFAULT 0,
    position INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  // Aggregate snapshot copied from the product when the job is created
  `CREATE TABLE IF NOT EXISTS job_components (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    print_job_id TEXT NOT NULL,
    material_id TEXT NOT NULL,
    material_name TEXT NOT NULL,
    unit TEXT NOT NULL DEFAULT 'un',
    quantity REAL NOT NULL DEFAULT 1,
    unit_cost REAL NOT NULL DEFAULT 0,
    position INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  // Real stock withdrawal of an aggregate when the job is finished
  `CREATE TABLE IF NOT EXISTS job_component_consumptions (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    print_job_id TEXT NOT NULL,
    job_component_id TEXT NOT NULL,
    material_id TEXT NOT NULL,
    material_lot_id TEXT,
    quantity REAL NOT NULL DEFAULT 0,
    unit_cost REAL NOT NULL DEFAULT 0,
    source TEXT NOT NULL DEFAULT 'lot',
    created_at INTEGER NOT NULL
  )`,
  // Indexes for performance
  `CREATE INDEX IF NOT EXISTS partners_owner_created ON partners(owner_sub, created_at DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS contacts_owner_created ON contacts(owner_sub, created_at DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS deals_owner_created ON deals(owner_sub, created_at DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS invoices_owner_created ON invoices(owner_sub, created_at DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS invoices_status ON invoices(status)`,
  `CREATE INDEX IF NOT EXISTS print_jobs_owner_created ON print_jobs(owner_sub, created_at DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS print_jobs_status ON print_jobs(status)`,
  `CREATE INDEX IF NOT EXISTS materials_owner_created ON materials(owner_sub, created_at DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS production_logs_created ON production_logs(created_at DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS suppliers_owner_created ON suppliers(owner_sub, created_at DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS cash_accounts_owner ON cash_accounts(owner_sub, created_at ASC)`,
  `CREATE INDEX IF NOT EXISTS cash_movements_owner_date ON cash_movements(owner_sub, date DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS cash_movements_account ON cash_movements(cash_account_id, date DESC)`,
  `CREATE INDEX IF NOT EXISTS invoice_settlements_invoice ON invoice_settlements(invoice_id)`,
  `CREATE INDEX IF NOT EXISTS invoice_settlements_movement ON invoice_settlements(cash_movement_id)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS recurring_invoice_occurrences_month ON recurring_invoice_occurrences(recurring_invoice_id, month)`,
  `CREATE INDEX IF NOT EXISTS recurring_invoices_owner ON recurring_invoices(owner_sub, active DESC, name)`,
  `CREATE INDEX IF NOT EXISTS recurring_invoice_occurrences_owner_month ON recurring_invoice_occurrences(owner_sub, month)`,
  `CREATE INDEX IF NOT EXISTS material_lots_owner_created ON material_lots(owner_sub, created_at DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS production_lots_owner_created ON production_lots(owner_sub, created_at DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS production_lot_materials_owner ON production_lot_materials(owner_sub, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS products_owner_created ON products(owner_sub, created_at DESC, id DESC)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS product_versions_product_version ON product_versions(product_id, version)`,
  `CREATE INDEX IF NOT EXISTS product_versions_owner ON product_versions(owner_sub, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS product_components_owner_product ON product_components(owner_sub, product_id, position)`,
  `CREATE INDEX IF NOT EXISTS quotes_owner_created ON quotes(owner_sub, created_at DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS quote_items_owner ON quote_items(owner_sub, quote_id)`,
  `CREATE INDEX IF NOT EXISTS quote_notes_owner ON quote_notes(owner_sub, quote_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS job_stage_events_owner_job ON job_stage_events(owner_sub, print_job_id, entered_at)`,
  `CREATE INDEX IF NOT EXISTS product_checklist_items_owner ON product_checklist_items(owner_sub, product_id, position)`,
  `CREATE INDEX IF NOT EXISTS job_checklist_items_owner ON job_checklist_items(owner_sub, print_job_id, position)`,
  `CREATE INDEX IF NOT EXISTS job_components_owner_job ON job_components(owner_sub, print_job_id, position)`,
  `CREATE INDEX IF NOT EXISTS job_component_consumptions_owner_job ON job_component_consumptions(owner_sub, print_job_id)`,
  `CREATE INDEX IF NOT EXISTS job_component_consumptions_lot ON job_component_consumptions(owner_sub, material_lot_id)`,
]


// Filamentos antigos: o custo estava em R$/kg e a convenção agora é R$/g (a
// mesma dos lotes de compra, com o estoque sempre em gramas). A primeira
// instrução converte todos os materiais de uma vez, sem filtrar por nome: a
// coluna color_hex acabou de ser criada, então toda linha é antiga. As demais
// instruções só preenchem marca/tipo/acabamento/cor dos nomes conhecidos.
//
// Isso roda apenas quando color_hex ainda não existe (ver ensureSchema), então
// um banco já migrado não divide o custo de novo. Como só a primeira instrução
// divide o custo, não há risco de divisão dupla.
const filamentBackfill: string[] = [
  "UPDATE materials SET unit = 'g', cost_per_unit = cost_per_unit / 1000.0",
  "UPDATE materials SET brand = 'MasterPrint', filament_type = 'PETG', finish = 'comum', color_name = 'Branco', color_hex = '#F5F2EA' WHERE name = 'PETG - Branco'",
  "UPDATE materials SET brand = 'MasterPrint', filament_type = 'PETG', finish = 'comum', color_name = 'Preto', color_hex = '#1C1C1C' WHERE name = 'PETG Preto'",
  "UPDATE materials SET brand = 'MasterPrint', filament_type = 'PETG', finish = 'comum', color_name = 'Preto', color_hex = '#1C1C1C' WHERE name = 'PETG - Preto - Master Print'",
  "UPDATE materials SET brand = 'F3D', filament_type = 'PLA', finish = 'comum', color_name = 'Rosa Nude', color_hex = '#E8B4B8' WHERE name = 'PLA Rosa Nude'",
  "UPDATE materials SET brand = 'Pulse', filament_type = 'PLA', finish = 'comum', color_name = 'Branco Osso', color_hex = '#EDE6D6' WHERE name = 'A - Branco Osso'",
  "UPDATE materials SET brand = 'Pulse', filament_type = 'PLA', finish = 'comum', color_name = 'Branco Osso', color_hex = '#EDE6D6' WHERE name = 'I - Branco Osso'",
  "UPDATE materials SET brand = 'Pulse', filament_type = 'PLA', finish = 'madeira', color_name = 'Madeira', color_hex = '#A9744F' WHERE name = 'Madeira Leve'",
  "UPDATE materials SET brand = 'Wilker', filament_type = 'PLA', finish = 'texturizado', color_name = 'Marmore', color_hex = '#D9D9D4' WHERE name = 'Winkler - PLA Marmore - Testurizado'",
]

// Columns added after a table already existed. Each one is applied only when
// PRAGMA table_info shows it is missing, so existing databases keep their data.
const migrations: { table: string; column: string; sql: string; after?: string[] }[] = [
  {
    table: 'print_jobs',
    column: 'product_id',
    sql: 'ALTER TABLE print_jobs ADD COLUMN product_id TEXT',
  },
  {
    table: 'print_jobs',
    column: 'stage',
    sql: "ALTER TABLE print_jobs ADD COLUMN stage TEXT NOT NULL DEFAULT 'pending'",
    // Existing jobs keep the stage that matches the status they already had.
    after: [
      "UPDATE print_jobs SET stage = 'done' WHERE status IN ('completed', 'concluído', 'concluido', 'done')",
      "UPDATE print_jobs SET stage = 'printing' WHERE status IN ('printing', 'imprimindo', 'in_progress') AND stage = 'pending'",
      'CREATE INDEX IF NOT EXISTS print_jobs_stage ON print_jobs(stage)',
    ],
  },
  {
    table: 'print_jobs',
    column: 'quote_id',
    sql: 'ALTER TABLE print_jobs ADD COLUMN quote_id TEXT',
  },
  {
    table: 'quotes',
    column: 'crm_stage',
    sql: "ALTER TABLE quotes ADD COLUMN crm_stage TEXT NOT NULL DEFAULT 'budget'",
    // Existing quotes move to the CRM stage that matches their current status.
    after: [
      "UPDATE quotes SET crm_stage = 'billed' WHERE converted_invoice_id IS NOT NULL",
      "UPDATE quotes SET crm_stage = 'lost' WHERE status IN ('rejected', 'expired', 'cancelled') AND converted_invoice_id IS NULL",
      "UPDATE quotes SET crm_stage = 'closed' WHERE status = 'approved' AND converted_invoice_id IS NULL",
      "UPDATE quotes SET crm_stage = 'budget' WHERE status = 'sent' AND converted_invoice_id IS NULL",
      "UPDATE quotes SET crm_stage = 'budget' WHERE status = 'draft' AND converted_invoice_id IS NULL",
      'CREATE INDEX IF NOT EXISTS quotes_crm_stage ON quotes(crm_stage)',
    ],
  },
  {
    table: 'print_jobs',
    column: 'material_id',
    sql: 'ALTER TABLE print_jobs ADD COLUMN material_id TEXT',
  },
  {
    table: 'materials',
    column: 'brand',
    sql: 'ALTER TABLE materials ADD COLUMN brand TEXT',
  },
  {
    table: 'materials',
    column: 'filament_type',
    sql: 'ALTER TABLE materials ADD COLUMN filament_type TEXT',
  },
  {
    table: 'materials',
    column: 'finish',
    sql: 'ALTER TABLE materials ADD COLUMN finish TEXT',
  },
  {
    table: 'materials',
    column: 'color_name',
    sql: 'ALTER TABLE materials ADD COLUMN color_name TEXT',
  },
  {
    table: 'materials',
    column: 'spool_weight_g',
    sql: 'ALTER TABLE materials ADD COLUMN spool_weight_g REAL',
  },
  {
    // Preço do rolo (R$): com o peso, define o custo por grama.
    table: 'materials',
    column: 'spool_price',
    sql: 'ALTER TABLE materials ADD COLUMN spool_price REAL',
  },
  {
    table: 'materials',
    column: 'color_hex',
    sql: 'ALTER TABLE materials ADD COLUMN color_hex TEXT',
    after: filamentBackfill,
  },
  {
    table: 'materials',
    column: 'category',
    sql: "ALTER TABLE materials ADD COLUMN category TEXT NOT NULL DEFAULT 'filament'",
  },
  {
    // Pedido de compra: 'ordered' (aguardando chegada) não soma no estoque.
    table: 'material_lots',
    column: 'status',
    sql: "ALTER TABLE material_lots ADD COLUMN status TEXT NOT NULL DEFAULT 'received'",
  },
  {
    table: 'material_lots',
    column: 'expected_at',
    sql: 'ALTER TABLE material_lots ADD COLUMN expected_at INTEGER',
  },
  {
    table: 'material_lots',
    column: 'received_at',
    sql: 'ALTER TABLE material_lots ADD COLUMN received_at INTEGER',
  },
  {
    table: 'material_lots',
    column: 'payable_id',
    sql: 'ALTER TABLE material_lots ADD COLUMN payable_id TEXT',
  },
  {
    table: 'production_logs',
    column: 'material_lot_id',
    sql: 'ALTER TABLE production_logs ADD COLUMN material_lot_id TEXT',
  },
]

const ready = new WeakMap<D1Database, Promise<void>>()
export function ensureSchema(db: D1Database): Promise<void> {
  let pending = ready.get(db)
  if (!pending) {
    pending = (async () => {
      await db.batch(schema.map((sql) => db.prepare(sql)))
      for (const migration of migrations) {
        const info = await db
          .prepare(`PRAGMA table_info(${migration.table})`)
          .all<{ name: string }>()
        const columns = (info.results ?? []).map((column) => column.name)
        if (!columns.includes(migration.column)) {
          await db.prepare(migration.sql).run()
          for (const statement of migration.after ?? []) await db.prepare(statement).run()
        }
      }
      // Index created here, not in the schema list: on older databases the
      // column only exists after the migrations above run.
      await db
        .prepare('CREATE INDEX IF NOT EXISTS print_jobs_quote ON print_jobs(owner_sub, quote_id)')
        .run()
      // Saída de material: qual compra (lote) foi consumida por qual job.
      await db
        .prepare(
          'CREATE INDEX IF NOT EXISTS material_lots_filament ON material_lots(owner_sub, material_id, purchased_at)',
        )
        .run()
      await db
        .prepare(
          'CREATE INDEX IF NOT EXISTS production_logs_job ON production_logs(owner_sub, print_job_id)',
        )
        .run()
      await db
        .prepare('CREATE INDEX IF NOT EXISTS material_lots_status ON material_lots(owner_sub, status)')
        .run()
      // Old quotes created from a prospect land in "Em contato".
      await db
        .prepare("UPDATE quotes SET crm_stage = 'contact' WHERE crm_stage = 'prospecting'")
        .run()
      // A aprovação deixou de existir: orçamentos antigos viram "Enviado".
      await db.prepare("UPDATE quotes SET status = 'sent' WHERE status = 'approved'").run()
    })().catch((error) => {
      ready.delete(db)
      throw error
    })
    ready.set(db, pending)
  }
  return pending
}

export type NoteRow = {
  id: string
  content: string
  created_at: number
  updated_at: number
}
export const mapNote = (row: NoteRow): Note => ({
  id: row.id,
  content: row.content,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
})

export type PartnerRow = {
  id: string
  name: string
  description: string | null
  owner_sub: string
  created_at: number
  updated_at: number
}
export const mapPartner = (row: PartnerRow): Partner => ({
  id: row.id,
  name: row.name,
  description: row.description,
  ownerSub: row.owner_sub,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
})

export type ContactRow = {
  id: string
  first_name: string
  last_name: string | null
  email: string | null
  phone: string | null
  role: string | null
  partner_id: string | null
  owner_sub: string
  created_at: number
  updated_at: number
}
export const mapContact = (row: ContactRow): Contact => ({
  id: row.id,
  firstName: row.first_name,
  lastName: row.last_name,
  email: row.email,
  phone: row.phone,
  role: row.role,
  partnerId: row.partner_id,
  ownerSub: row.owner_sub,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
})

export type DealRow = {
  id: string
  title: string
  value: number
  stage: string
  probability: number
  closing_date: number | null
  owner_sub: string
  created_at: number
  updated_at: number
}
export const mapDeal = (row: DealRow): Deal => ({
  id: row.id,
  title: row.title,
  value: row.value,
  stage: row.stage,
  probability: row.probability,
  closingDate: row.closing_date,
  ownerSub: row.owner_sub,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
})

export type InvoiceRow = {
  id: string
  number: string
  partner_id: string | null
  subtotal: number
  tax_rate: number
  total: number
  status: string
  issue_date: number
  due_date: number | null
  paid_date: number | null
  owner_sub: string
  created_at: number
  updated_at: number
}
export const mapInvoice = (row: InvoiceRow): Invoice => ({
  id: row.id,
  number: row.number,
  partnerId: row.partner_id,
  subtotal: row.subtotal,
  taxRate: row.tax_rate,
  total: row.total,
  status: row.status,
  issueDate: row.issue_date,
  dueDate: row.due_date,
  paidDate: row.paid_date,
  ownerSub: row.owner_sub,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
})

export type InvoiceItemRow = {
  id: string
  invoice_id: string
  description: string
  quantity: number
  unit_price: number
  total: number
  owner_sub: string
  created_at: number
  updated_at: number
}
export const mapInvoiceItem = (row: InvoiceItemRow): InvoiceItem => ({
  id: row.id,
  invoiceId: row.invoice_id,
  description: row.description,
  quantity: row.quantity,
  unitPrice: row.unit_price,
  total: row.total,
  ownerSub: row.owner_sub,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
})

export type ExpenseRow = {
  id: string
  description: string
  amount: number
  category: string
  date: number
  receipt_url: string | null
  owner_sub: string
  created_at: number
  updated_at: number
}
export const mapExpense = (row: ExpenseRow): Expense => ({
  id: row.id,
  description: row.description,
  amount: row.amount,
  category: row.category,
  date: row.date,
  receiptUrl: row.receipt_url,
  ownerSub: row.owner_sub,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
})

export type PrintJobRow = {
  id: string
  name: string
  description: string | null
  status: string
  stage?: string | null
  priority: string
  material: string | null
  material_id?: string | null
  filament_used: number
  print_time: number
  volume_used: number
  final_weight: number
  sell_price: number
  cost_price: number
  customer_name: string | null
  product_id: string | null
  partner_id: string | null
  started_at: number | null
  completed_at: number | null
  owner_sub: string
  created_at: number
  updated_at: number
}
export const mapPrintJob = (row: PrintJobRow): PrintJob => ({
  id: row.id,
  name: row.name,
  description: row.description,
  status: row.status,
  stage: row.stage ?? 'pending',
  priority: row.priority,
  material: row.material,
  materialId: row.material_id ?? null,
  filamentUsed: row.filament_used,
  printTime: row.print_time,
  volumeUsed: row.volume_used,
  finalWeight: row.final_weight,
  sellPrice: row.sell_price,
  costPrice: row.cost_price,
  customerName: row.customer_name,
  productId: row.product_id ?? null,
  partnerId: row.partner_id ?? null,
  startedAt: row.started_at,
  completedAt: row.completed_at,
  ownerSub: row.owner_sub,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
})

export type MaterialRow = {
  id: string
  name: string
  category?: string | null
  unit: string
  current_stock: number
  minimum_stock: number
  maximum_stock: number | null
  cost_per_unit: number
  brand?: string | null
  filament_type?: string | null
  finish?: string | null
  color_name?: string | null
  color_hex?: string | null
  spool_weight_g?: number | null
  spool_price?: number | null
  supplier: string | null
  reorder_point: number
  location: string | null
  owner_sub: string
  created_at: number
  updated_at: number
}
export const mapMaterial = (row: MaterialRow): Material => ({
  id: row.id,
  name: row.name,
  category: row.category === 'aggregate' ? 'aggregate' : 'filament',
  unit: row.unit,
  currentStock: row.current_stock,
  minimumStock: row.minimum_stock,
  maximumStock: row.maximum_stock,
  costPerUnit: row.cost_per_unit,
  brand: row.brand ?? null,
  filamentType: row.filament_type ?? null,
  finish: row.finish ?? null,
  colorName: row.color_name ?? null,
  colorHex: row.color_hex ?? null,
  spoolWeightG: row.spool_weight_g ?? null,
  spoolPrice: row.spool_price ?? null,
  supplier: row.supplier,
  reorderPoint: row.reorder_point,
  location: row.location,
  ownerSub: row.owner_sub,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
})

export type ProductionLogRow = {
  id: string
  print_job_id: string | null
  material_id: string | null
  material_lot_id?: string | null
  weight_used: number
  duration_minutes: number
  success: number
  notes: string | null
  owner_sub: string
  created_at: number
  updated_at: number
}
export const mapProductionLog = (row: ProductionLogRow): ProductionLog => ({
  id: row.id,
  printJobId: row.print_job_id,
  materialId: row.material_id,
  materialLotId: row.material_lot_id ?? null,
  weightUsed: row.weight_used,
  durationMinutes: row.duration_minutes,
  success: row.success,
  notes: row.notes,
  ownerSub: row.owner_sub,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
})

export type CustomerRow = {
  id: string
  partner_id: string | null
  contact_id: string | null
  name: string
  email: string | null
  phone: string | null
  address: string | null
  owner_sub: string
  created_at: number
  updated_at: number
}
export const mapCustomer = (row: CustomerRow): Customer => ({
  id: row.id,
  partnerId: row.partner_id,
  contactId: row.contact_id,
  name: row.name,
  email: row.email,
  phone: row.phone,
  address: row.address,
  ownerSub: row.owner_sub,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
})

export type SupplierRow = {
  id: string
  name: string
  contact_person: string | null
  email: string | null
  phone: string | null
  address: string | null
  payment_terms: string | null
  owner_sub: string
  created_at: number
  updated_at: number
}
export const mapSupplier = (row: SupplierRow): Supplier => ({
  id: row.id,
  name: row.name,
  contactPerson: row.contact_person,
  email: row.email,
  phone: row.phone,
  address: row.address,
  paymentTerms: row.payment_terms,
  ownerSub: row.owner_sub,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
})

export type Partner = {
  id: string
  name: string
  description: string | null
  ownerSub: string
  createdAt: number
  updatedAt: number
}
export type Contact = {
  id: string
  firstName: string
  lastName: string | null
  email: string | null
  phone: string | null
  role: string | null
  partnerId: string | null
  ownerSub: string
  createdAt: number
  updatedAt: number
}
export type Deal = {
  id: string
  title: string
  value: number
  stage: string
  probability: number
  closingDate: number | null
  ownerSub: string
  createdAt: number
  updatedAt: number
}
export type Invoice = {
  id: string
  number: string
  partnerId: string | null
  subtotal: number
  taxRate: number
  total: number
  status: string
  issueDate: number
  dueDate: number | null
  paidDate: number | null
  ownerSub: string
  createdAt: number
  updatedAt: number
}
export type InvoiceItem = {
  id: string
  invoiceId: string
  description: string
  quantity: number
  unitPrice: number
  total: number
  ownerSub: string
  createdAt: number
  updatedAt: number
}
export type Expense = {
  id: string
  description: string
  amount: number
  category: string
  date: number
  receiptUrl: string | null
  ownerSub: string
  createdAt: number
  updatedAt: number
}
export type PrintJob = {
  id: string
  name: string
  description: string | null
  status: string
  stage: string
  priority: string
  material: string | null
  materialId: string | null
  filamentUsed: number
  printTime: number
  volumeUsed: number
  finalWeight: number
  sellPrice: number
  costPrice: number
  customerName: string | null
  productId: string | null
  partnerId: string | null
  startedAt: number | null
  completedAt: number | null
  ownerSub: string
  createdAt: number
  updatedAt: number
}
export type Material = {
  id: string
  name: string
  category?: 'filament' | 'aggregate'
  unit: string
  currentStock: number
  minimumStock: number
  maximumStock: number | null
  costPerUnit: number
  brand: string | null
  filamentType: string | null
  finish: string | null
  colorName: string | null
  colorHex: string | null
  spoolWeightG: number | null
  spoolPrice: number | null
  supplier: string | null
  reorderPoint: number
  location: string | null
  ownerSub: string
  createdAt: number
  updatedAt: number
}
export type ProductionLog = {
  id: string
  printJobId: string | null
  materialId: string | null
  materialLotId: string | null
  weightUsed: number
  durationMinutes: number
  success: number
  notes: string | null
  ownerSub: string
  createdAt: number
  updatedAt: number
}
export type Customer = {
  id: string
  partnerId: string | null
  contactId: string | null
  name: string
  email: string | null
  phone: string | null
  address: string | null
  ownerSub: string
  createdAt: number
  updatedAt: number
}
export type Supplier = {
  id: string
  name: string
  contactPerson: string | null
  email: string | null
  phone: string | null
  address: string | null
  paymentTerms: string | null
  ownerSub: string
  createdAt: number
  updatedAt: number
}

export type CashAccountRow = {
  id: string
  name: string
  description: string | null
  opening_balance: number
  active: number
  created_at: number
  updated_at: number
}
export const mapCashAccount = (row: CashAccountRow): CashAccount => ({
  id: row.id,
  name: row.name,
  description: row.description,
  openingBalance: row.opening_balance,
  balance: row.opening_balance,
  movementCount: 0,
  active: Boolean(row.active),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
})

export type CashMovementRow = {
  id: string
  cash_account_id: string
  type: string
  amount: number
  description: string
  category: string | null
  party_type: string
  party_id: string
  date: number
  created_at: number
  updated_at: number
}
export const mapCashMovement = (row: CashMovementRow): CashMovement => ({
  id: row.id,
  cashAccountId: row.cash_account_id,
  type: row.type === 'out' ? 'out' : 'in',
  amount: row.amount,
  description: row.description,
  category: row.category,
  partyType: row.party_type === 'supplier' ? 'supplier' : 'customer',
  partyId: row.party_id,
  date: row.date,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
})

export type CashAccount = {
  id: string
  name: string
  description: string | null
  openingBalance: number
  balance: number
  movementCount: number
  active: boolean
  createdAt: number
  updatedAt: number
}
export type InvoiceSettlementRow = {
  id: string
  invoice_id: string
  cash_movement_id: string
  amount: number
  created_at: number
}
export const mapInvoiceSettlement = (row: InvoiceSettlementRow): InvoiceSettlement => ({
  id: row.id,
  invoiceId: row.invoice_id,
  cashMovementId: row.cash_movement_id,
  amount: row.amount,
  createdAt: row.created_at,
})

export type InvoiceSettlement = {
  id: string
  invoiceId: string
  cashMovementId: string
  amount: number
  createdAt: number
}
export type RecurringInvoiceRow = {
  id: string
  partner_id: string
  name: string
  code: string
  amount: number
  due_day: number
  start_month: string
  active: number
  created_at: number
  updated_at: number
}
export const mapRecurringInvoice = (row: RecurringInvoiceRow): RecurringInvoice => ({
  id: row.id,
  partnerId: row.partner_id,
  name: row.name,
  code: row.code,
  amount: row.amount,
  dueDay: row.due_day,
  startMonth: row.start_month,
  active: Boolean(row.active),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
})
export type RecurringInvoice = {
  id: string
  partnerId: string
  name: string
  code: string
  amount: number
  dueDay: number
  startMonth: string
  active: boolean
  createdAt: number
  updatedAt: number
}
export type RecurringInvoiceOccurrenceRow = {
  id: string
  recurring_invoice_id: string
  month: string
  invoice_id: string
  created_at: number
}
export const mapRecurringInvoiceOccurrence = (
  row: RecurringInvoiceOccurrenceRow,
): RecurringInvoiceOccurrence => ({
  id: row.id,
  recurringInvoiceId: row.recurring_invoice_id,
  month: row.month,
  invoiceId: row.invoice_id,
  createdAt: row.created_at,
})
export type RecurringInvoiceOccurrence = {
  id: string
  recurringInvoiceId: string
  month: string
  invoiceId: string
  createdAt: number
}
export type CashMovement = {
  id: string
  cashAccountId: string
  type: 'in' | 'out'
  amount: number
  description: string
  category: string | null
  partyType: 'customer' | 'supplier'
  partyId: string
  date: number
  createdAt: number
  updatedAt: number
}

export type MaterialLotRow = {
  id: string
  material_id: string | null
  material_name?: string | null
  supplier_id: string | null
  supplier_name?: string | null
  code: string
  quantity: number
  remaining_quantity: number
  unit: string
  total_cost: number
  purchased_at: number
  notes: string | null
  status?: 'ordered' | 'received' | 'cancelled' | null
  expected_at?: number | null
  received_at?: number | null
  payable_id?: string | null
  payable_status?: 'open' | 'paid' | 'cancelled' | null
  payable_due_date?: number | null
  owner_sub: string
  created_at: number
  updated_at: number
}
export const mapMaterialLot = (row: MaterialLotRow): MaterialLot => ({
  id: row.id,
  materialId: row.material_id,
  materialName: row.material_name ?? null,
  supplierId: row.supplier_id,
  supplierName: row.supplier_name ?? null,
  code: row.code,
  quantity: row.quantity,
  remainingQuantity: row.remaining_quantity,
  unit: row.unit,
  totalCost: row.total_cost,
  // Real cost of what was actually paid, not the material's nominal price.
  unitCost: row.quantity > 0 ? row.total_cost / row.quantity : 0,
  purchasedAt: row.purchased_at,
  notes: row.notes,
  status: row.status ?? 'received',
  expectedAt: row.expected_at ?? null,
  receivedAt: row.received_at ?? null,
  payableId: row.payable_id ?? null,
  payableStatus: row.payable_status ?? null,
  payableDueDate: row.payable_due_date ?? null,
  ownerSub: row.owner_sub,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
})

export type ProductionLotRow = {
  id: string
  code: string
  name: string
  quantity_pieces: number
  piece_weight_g: number
  status: string
  notes: string | null
  owner_sub: string
  created_at: number
  updated_at: number
}
export const mapProductionLot = (row: ProductionLotRow): ProductionLot => ({
  id: row.id,
  code: row.code,
  name: row.name,
  quantityPieces: row.quantity_pieces,
  pieceWeightG: row.piece_weight_g,
  status: row.status,
  notes: row.notes,
  ownerSub: row.owner_sub,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
})

export type ProductionLotMaterialRow = {
  id: string
  production_lot_id: string
  material_lot_id: string
  material_id: string | null
  quantity: number
  unit_cost: number
  owner_sub: string
  created_at: number
}
export const mapProductionLotMaterial = (
  row: ProductionLotMaterialRow,
): ProductionLotMaterial => ({
  id: row.id,
  productionLotId: row.production_lot_id,
  materialLotId: row.material_lot_id,
  materialId: row.material_id,
  quantity: row.quantity,
  unitCost: row.unit_cost,
  total: row.quantity * row.unit_cost,
  ownerSub: row.owner_sub,
  createdAt: row.created_at,
})

export type ProductRow = {
  id: string
  name: string
  sku: string | null
  description: string | null
  material_id: string | null
  production_lot_id: string | null
  weight_g: number
  print_hours: number
  cost_price: number
  sell_price: number
  margin_pct: number
  current_version: number
  cost_breakdown: string | null
  active: number
  owner_sub: string
  created_at: number
  updated_at: number
}
export const mapProduct = (row: ProductRow): Product => ({
  id: row.id,
  name: row.name,
  sku: row.sku,
  description: row.description,
  materialId: row.material_id,
  productionLotId: row.production_lot_id,
  weightG: row.weight_g,
  printHours: row.print_hours,
  costPrice: row.cost_price,
  sellPrice: row.sell_price,
  marginPct: row.margin_pct,
  currentVersion: row.current_version,
  costBreakdown: row.cost_breakdown,
  active: Boolean(row.active),
  ownerSub: row.owner_sub,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
})

export type ProductVersionRow = {
  id: string
  product_id: string
  version: number
  label: string | null
  notes: string | null
  inputs: string
  cost_breakdown: string
  cost_price: number
  sell_price: number
  margin_pct: number
  production_lot_id: string | null
  owner_sub: string
  created_at: number
}
export const mapProductVersion = (row: ProductVersionRow): ProductVersion => ({
  id: row.id,
  productId: row.product_id,
  version: row.version,
  label: row.label,
  notes: row.notes,
  inputs: row.inputs,
  costBreakdown: row.cost_breakdown,
  costPrice: row.cost_price,
  sellPrice: row.sell_price,
  marginPct: row.margin_pct,
  productionLotId: row.production_lot_id,
  ownerSub: row.owner_sub,
  createdAt: row.created_at,
})

export type ProductComponentRow = {
  id: string
  product_id: string
  material_id: string
  material_name?: string | null
  unit?: string | null
  unit_cost?: number | null
  quantity: number
  position: number
  owner_sub: string
  created_at: number
  updated_at: number
}
export const mapProductComponent = (row: ProductComponentRow): ProductComponent => {
  const quantity = row.quantity || 0
  const unitCost = row.unit_cost || 0
  return {
    id: row.id,
    productId: row.product_id,
    materialId: row.material_id,
    materialName: row.material_name ?? null,
    unit: row.unit || 'un',
    quantity,
    unitCost,
    total: quantity * unitCost,
    position: row.position,
    ownerSub: row.owner_sub,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export type JobComponentRow = {
  id: string
  print_job_id: string
  material_id: string
  material_name: string
  unit: string
  quantity: number
  unit_cost: number
  position: number
  owner_sub: string
  created_at: number
  updated_at: number
}
export const mapJobComponent = (row: JobComponentRow): JobComponent => {
  const quantity = row.quantity || 0
  const unitCost = row.unit_cost || 0
  return {
    id: row.id,
    printJobId: row.print_job_id,
    materialId: row.material_id,
    materialName: row.material_name,
    unit: row.unit,
    quantity,
    unitCost,
    total: quantity * unitCost,
    position: row.position,
    ownerSub: row.owner_sub,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export type JobComponentConsumptionRow = {
  id: string
  print_job_id: string
  job_component_id: string
  material_id: string
  material_lot_id: string | null
  quantity: number
  unit_cost: number
  source: string
  owner_sub: string
  created_at: number
}
export const mapJobComponentConsumption = (
  row: JobComponentConsumptionRow,
): JobComponentConsumption => {
  const quantity = row.quantity || 0
  const unitCost = row.unit_cost || 0
  return {
    id: row.id,
    printJobId: row.print_job_id,
    jobComponentId: row.job_component_id,
    materialId: row.material_id,
    materialLotId: row.material_lot_id,
    quantity,
    unitCost,
    total: quantity * unitCost,
    source: row.source as JobComponentConsumption['source'],
    ownerSub: row.owner_sub,
    createdAt: row.created_at,
  }
}

export type QuoteRow = {
  id: string
  number: string
  partner_id: string | null
  contact_id: string | null
  status: string
  crm_stage: string
  issue_date: number
  valid_until: number | null
  notes: string | null
  subtotal: number
  total: number
  converted_invoice_id: string | null
  owner_sub: string
  created_at: number
  updated_at: number
}
export const mapQuote = (row: QuoteRow): Quote => ({
  id: row.id,
  number: row.number,
  partnerId: row.partner_id,
  contactId: row.contact_id,
  status: row.status,
  crmStage: row.crm_stage,
  issueDate: row.issue_date,
  validUntil: row.valid_until,
  notes: row.notes,
  subtotal: row.subtotal,
  total: row.total,
  convertedInvoiceId: row.converted_invoice_id,
  ownerSub: row.owner_sub,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
})

export type QuoteItemRow = {
  id: string
  quote_id: string
  product_id: string | null
  description: string
  quantity: number
  unit_price: number
  total: number
  owner_sub: string
  created_at: number
  updated_at: number
}
export const mapQuoteItem = (row: QuoteItemRow): QuoteItem => ({
  id: row.id,
  quoteId: row.quote_id,
  productId: row.product_id,
  description: row.description,
  quantity: row.quantity,
  unitPrice: row.unit_price,
  total: row.total,
  ownerSub: row.owner_sub,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
})

export type QuoteNoteRow = {
  id: string
  quote_id: string
  kind: string
  content: string
  owner_sub: string
  created_at: number
}
export const mapQuoteNote = (row: QuoteNoteRow): QuoteNote => ({
  id: row.id,
  quoteId: row.quote_id,
  kind: row.kind,
  content: row.content,
  ownerSub: row.owner_sub,
  createdAt: row.created_at,
})

export type JobStageEventRow = {
  id: string
  print_job_id: string
  from_stage: string | null
  to_stage: string
  entered_at: number
  owner_sub: string
  created_at: number
}
export const mapJobStageEvent = (row: JobStageEventRow): JobStageEvent => ({
  id: row.id,
  printJobId: row.print_job_id,
  fromStage: row.from_stage,
  toStage: row.to_stage,
  enteredAt: row.entered_at,
  ownerSub: row.owner_sub,
  createdAt: row.created_at,
})

export type ProductChecklistItemRow = {
  id: string
  product_id: string
  stage: string
  label: string
  position: number
  owner_sub: string
  created_at: number
  updated_at: number
}
export const mapProductChecklistItem = (row: ProductChecklistItemRow): ProductChecklistItem => ({
  id: row.id,
  productId: row.product_id,
  stage: row.stage,
  label: row.label,
  position: row.position,
  ownerSub: row.owner_sub,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
})

export type JobChecklistItemRow = {
  id: string
  print_job_id: string
  stage: string
  label: string
  done: number
  position: number
  owner_sub: string
  created_at: number
  updated_at: number
}
export const mapJobChecklistItem = (row: JobChecklistItemRow): JobChecklistItem => ({
  id: row.id,
  printJobId: row.print_job_id,
  stage: row.stage,
  label: row.label,
  done: Boolean(row.done),
  position: row.position,
  ownerSub: row.owner_sub,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
})


