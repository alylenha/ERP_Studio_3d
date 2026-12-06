-- Gerado de src/worker/db.ts (mesmo esquema do D1).

CREATE TABLE IF NOT EXISTS companies (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

CREATE TABLE IF NOT EXISTS contacts (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    company_id TEXT,
    first_name TEXT NOT NULL,
    last_name TEXT,
    email TEXT,
    phone TEXT,
    role TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

CREATE TABLE IF NOT EXISTS deals (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    title TEXT NOT NULL,
    value REAL NOT NULL,
    stage TEXT NOT NULL DEFAULT 'prospect',
    probability REAL NOT NULL DEFAULT 0,
    closing_date INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

CREATE TABLE IF NOT EXISTS invoices (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    number TEXT NOT NULL,
    company_id TEXT,
    subtotal REAL NOT NULL DEFAULT 0,
    tax_rate REAL NOT NULL DEFAULT 0,
    total REAL NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'draft',
    issue_date INTEGER NOT NULL,
    due_date INTEGER,
    paid_date INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

CREATE TABLE IF NOT EXISTS invoice_items (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    invoice_id TEXT NOT NULL,
    description TEXT NOT NULL,
    quantity REAL NOT NULL DEFAULT 1,
    unit_price REAL NOT NULL DEFAULT 0,
    total REAL NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

CREATE TABLE IF NOT EXISTS expenses (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    description TEXT NOT NULL,
    amount REAL NOT NULL DEFAULT 0,
    category TEXT NOT NULL,
    date INTEGER NOT NULL,
    receipt_url TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

CREATE TABLE IF NOT EXISTS cash_accounts (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    opening_balance REAL NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

CREATE TABLE IF NOT EXISTS cash_movements (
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
  );

CREATE TABLE IF NOT EXISTS invoice_settlements (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    invoice_id TEXT NOT NULL,
    cash_movement_id TEXT NOT NULL,
    amount REAL NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );

CREATE TABLE IF NOT EXISTS recurring_invoices (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    company_id TEXT NOT NULL,
    name TEXT NOT NULL,
    code TEXT NOT NULL DEFAULT 'REC',
    amount REAL NOT NULL DEFAULT 0,
    due_day INTEGER NOT NULL DEFAULT 10,
    start_month TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

CREATE TABLE IF NOT EXISTS recurring_invoice_occurrences (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    recurring_invoice_id TEXT NOT NULL,
    month TEXT NOT NULL,
    invoice_id TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

CREATE TABLE IF NOT EXISTS print_jobs (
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
    company_id TEXT,
    quote_id TEXT,
    started_at INTEGER,
    completed_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

CREATE TABLE IF NOT EXISTS materials (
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
  );

CREATE TABLE IF NOT EXISTS production_logs (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    print_job_id TEXT,
    material_id TEXT,
    material_lot_id TEXT,
    nonconformance_id TEXT,
    weight_used REAL NOT NULL DEFAULT 0,
    duration_minutes INTEGER NOT NULL DEFAULT 0,
    success INTEGER NOT NULL DEFAULT 1,
    notes TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

CREATE TABLE IF NOT EXISTS customers (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    company_id TEXT,
    contact_id TEXT,
    name TEXT NOT NULL,
    email TEXT,
    phone TEXT,
    address TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

CREATE TABLE IF NOT EXISTS suppliers (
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
  );

CREATE TABLE IF NOT EXISTS ai_settings (
    owner_sub TEXT PRIMARY KEY,
    preset TEXT NOT NULL DEFAULT 'ollama',
    transport TEXT NOT NULL DEFAULT 'server',
    base_url TEXT NOT NULL,
    model TEXT NOT NULL,
    api_key TEXT,
    updated_at INTEGER NOT NULL
  );

-- Padrões de custo da calculadora de preço (um registro por usuário). data é
-- um JSON só com os custos de operação (energia, máquina, hora homem, taxas,
-- margem...); a calculadora usa os valores de fábrica para o que faltar.
CREATE TABLE IF NOT EXISTS pricing_settings (
    owner_sub TEXT PRIMARY KEY,
    data TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );

CREATE TABLE IF NOT EXISTS material_lots (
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
  );

-- Contas a pagar: compromisso com fornecedor. Só vira saída no caixa
-- (cash_movements) quando é marcada como paga.
CREATE TABLE IF NOT EXISTS payables (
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
  );

CREATE INDEX IF NOT EXISTS payables_owner_due ON payables(owner_sub, status, due_date);

CREATE TABLE IF NOT EXISTS production_lots (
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
  );

CREATE TABLE IF NOT EXISTS production_lot_materials (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    production_lot_id TEXT NOT NULL,
    material_lot_id TEXT NOT NULL,
    material_id TEXT,
    quantity REAL NOT NULL DEFAULT 0,
    unit_cost REAL NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );

CREATE TABLE IF NOT EXISTS products (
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
  );

CREATE TABLE IF NOT EXISTS product_versions (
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
  );

CREATE TABLE IF NOT EXISTS product_components (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    product_id TEXT NOT NULL,
    material_id TEXT NOT NULL,
    quantity REAL NOT NULL DEFAULT 1,
    position INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

CREATE TABLE IF NOT EXISTS quotes (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    number TEXT NOT NULL,
    company_id TEXT,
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
  );

CREATE TABLE IF NOT EXISTS quote_items (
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
  );

CREATE TABLE IF NOT EXISTS quote_notes (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    quote_id TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'note',
    content TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

CREATE TABLE IF NOT EXISTS job_stage_events (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    print_job_id TEXT NOT NULL,
    from_stage TEXT,
    to_stage TEXT NOT NULL,
    entered_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );

CREATE TABLE IF NOT EXISTS product_checklist_items (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    product_id TEXT NOT NULL,
    stage TEXT NOT NULL DEFAULT 'pending',
    label TEXT NOT NULL,
    position INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

CREATE TABLE IF NOT EXISTS job_checklist_items (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    print_job_id TEXT NOT NULL,
    stage TEXT NOT NULL DEFAULT 'pending',
    label TEXT NOT NULL,
    done INTEGER NOT NULL DEFAULT 0,
    position INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

CREATE TABLE IF NOT EXISTS job_components (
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
  );

CREATE TABLE IF NOT EXISTS job_component_consumptions (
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
  );

-- Não conformidades (falhas de impressão, defeitos, reclamações). Listas de
-- defeito/fase/decisão ficam em app/quality.py e src/shared/quality.ts.
CREATE TABLE IF NOT EXISTS nonconformances (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    print_job_id TEXT,
    material_id TEXT,
    printer TEXT,
    slicer_profile TEXT,
    defect TEXT NOT NULL,
    phase TEXT NOT NULL,
    disposition TEXT NOT NULL,
    quantity_affected REAL NOT NULL DEFAULT 1,
    grams_lost REAL NOT NULL DEFAULT 0,
    hours_lost REAL NOT NULL DEFAULT 0,
    details TEXT,
    root_cause TEXT,
    corrective_action TEXT,
    action_owner TEXT,
    action_due INTEGER,
    effectiveness_check TEXT,
    status TEXT NOT NULL DEFAULT 'open',
    occurred_at INTEGER NOT NULL,
    closed_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

CREATE INDEX IF NOT EXISTS companies_owner_created ON companies(owner_sub, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS contacts_owner_created ON contacts(owner_sub, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS deals_owner_created ON deals(owner_sub, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS invoices_owner_created ON invoices(owner_sub, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS invoices_status ON invoices(status);

CREATE INDEX IF NOT EXISTS print_jobs_owner_created ON print_jobs(owner_sub, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS print_jobs_status ON print_jobs(status);

CREATE INDEX IF NOT EXISTS materials_owner_created ON materials(owner_sub, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS production_logs_created ON production_logs(created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS customers_owner_created ON customers(owner_sub, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS suppliers_owner_created ON suppliers(owner_sub, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS cash_accounts_owner ON cash_accounts(owner_sub, created_at ASC);

CREATE INDEX IF NOT EXISTS cash_movements_owner_date ON cash_movements(owner_sub, date DESC, id DESC);

CREATE INDEX IF NOT EXISTS cash_movements_account ON cash_movements(cash_account_id, date DESC);

CREATE INDEX IF NOT EXISTS invoice_settlements_invoice ON invoice_settlements(invoice_id);

CREATE INDEX IF NOT EXISTS invoice_settlements_movement ON invoice_settlements(cash_movement_id);

CREATE UNIQUE INDEX IF NOT EXISTS recurring_invoice_occurrences_month ON recurring_invoice_occurrences(recurring_invoice_id, month);

CREATE INDEX IF NOT EXISTS recurring_invoices_owner ON recurring_invoices(owner_sub, active DESC, name);

CREATE INDEX IF NOT EXISTS recurring_invoice_occurrences_owner_month ON recurring_invoice_occurrences(owner_sub, month);

CREATE INDEX IF NOT EXISTS material_lots_owner_created ON material_lots(owner_sub, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS production_lots_owner_created ON production_lots(owner_sub, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS production_lot_materials_owner ON production_lot_materials(owner_sub, created_at DESC);

CREATE INDEX IF NOT EXISTS products_owner_created ON products(owner_sub, created_at DESC, id DESC);

CREATE UNIQUE INDEX IF NOT EXISTS product_versions_product_version ON product_versions(product_id, version);

CREATE INDEX IF NOT EXISTS product_versions_owner ON product_versions(owner_sub, created_at DESC);

CREATE INDEX IF NOT EXISTS product_components_owner_product ON product_components(owner_sub, product_id, position);

CREATE INDEX IF NOT EXISTS job_components_owner_job ON job_components(owner_sub, print_job_id, position);

CREATE INDEX IF NOT EXISTS job_component_consumptions_owner_job ON job_component_consumptions(owner_sub, print_job_id);

CREATE INDEX IF NOT EXISTS job_component_consumptions_lot ON job_component_consumptions(owner_sub, material_lot_id);

CREATE INDEX IF NOT EXISTS quotes_owner_created ON quotes(owner_sub, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS quote_items_owner ON quote_items(owner_sub, quote_id);

CREATE INDEX IF NOT EXISTS quote_notes_owner ON quote_notes(owner_sub, quote_id, created_at DESC);

CREATE INDEX IF NOT EXISTS job_stage_events_owner_job ON job_stage_events(owner_sub, print_job_id, entered_at);

CREATE INDEX IF NOT EXISTS product_checklist_items_owner ON product_checklist_items(owner_sub, product_id, position);

CREATE INDEX IF NOT EXISTS job_checklist_items_owner ON job_checklist_items(owner_sub, print_job_id, position);

CREATE INDEX IF NOT EXISTS nonconformances_owner_occurred ON nonconformances(owner_sub, occurred_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS nonconformances_owner_job ON nonconformances(owner_sub, print_job_id);

-- Fotos dos produtos. O arquivo fica em data/product-photos/<stored_name>
-- (fora do banco e do Git); aqui só os metadados. purpose: commercial
-- (vender e divulgar) ou production (referência para imprimir e montar).
CREATE TABLE IF NOT EXISTS product_photos (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    product_id TEXT NOT NULL,
    purpose TEXT NOT NULL DEFAULT 'commercial',
    stored_name TEXT NOT NULL,
    original_name TEXT,
    mime TEXT NOT NULL,
    size_bytes INTEGER NOT NULL DEFAULT 0,
    caption TEXT,
    is_cover INTEGER NOT NULL DEFAULT 0,
    position INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

CREATE INDEX IF NOT EXISTS product_photos_owner_product ON product_photos(owner_sub, product_id, purpose, position);
