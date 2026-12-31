-- Gerado de src/worker/db.ts (mesmo esquema do D1).

CREATE TABLE IF NOT EXISTS companies (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    phone TEXT,
    email TEXT,
    address TEXT,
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

-- Extratos bancários importados (XLSX/CSV). As linhas ficam em
-- bank_statement_lines e não mexem no saldo do caixa.
CREATE TABLE IF NOT EXISTS bank_imports (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    cash_account_id TEXT NOT NULL,
    profile TEXT NOT NULL,
    file_name TEXT,
    file_hash TEXT,
    period_start INTEGER,
    period_end INTEGER,
    line_count INTEGER NOT NULL DEFAULT 0,
    imported_count INTEGER NOT NULL DEFAULT 0,
    skipped_count INTEGER NOT NULL DEFAULT 0,
    total_in REAL NOT NULL DEFAULT 0,
    total_out REAL NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );

CREATE INDEX IF NOT EXISTS bank_imports_account ON bank_imports(owner_sub, cash_account_id, created_at DESC);

-- Linha do extrato do banco. Conciliada = algum lançamento já baixado no caixa
-- aponta para ela (cash_movements.bank_line_id).
CREATE TABLE IF NOT EXISTS bank_statement_lines (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    cash_account_id TEXT NOT NULL,
    bank_import_id TEXT,
    import_key TEXT NOT NULL,
    date INTEGER NOT NULL,
    amount REAL NOT NULL,
    description TEXT NOT NULL,
    counterparty TEXT,
    category TEXT,
    created_at INTEGER NOT NULL
  );

CREATE UNIQUE INDEX IF NOT EXISTS bank_statement_lines_key ON bank_statement_lines(owner_sub, cash_account_id, import_key);

CREATE TABLE IF NOT EXISTS invoice_settlements (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    invoice_id TEXT NOT NULL,
    cash_movement_id TEXT NOT NULL,
    amount REAL NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );

-- Parcelamento da fatura: entrada + parcelas com vencimento próprio. Fatura sem
-- linhas aqui é à vista (uma baixa só, do total).
CREATE TABLE IF NOT EXISTS invoice_installments (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    invoice_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    amount REAL NOT NULL DEFAULT 0,
    due_date INTEGER,
    is_down_payment INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'open',
    paid_date INTEGER,
    cash_movement_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

CREATE INDEX IF NOT EXISTS invoice_installments_invoice ON invoice_installments(owner_sub, invoice_id, seq);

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
    supply_group TEXT,
    spec TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

-- Uso de insumo (primer, tinta, lixa, cola...) lançado à mão: cada uso pode
-- tirar de mais de um lote (FIFO); as linhas do mesmo uso dividem usage_group.
CREATE TABLE IF NOT EXISTS material_usages (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    usage_group TEXT NOT NULL,
    material_id TEXT NOT NULL,
    material_lot_id TEXT,
    quantity REAL NOT NULL DEFAULT 0,
    unit_cost REAL NOT NULL DEFAULT 0,
    notes TEXT,
    used_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );

CREATE TABLE IF NOT EXISTS production_logs (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    print_job_id TEXT,
    material_id TEXT,
    material_lot_id TEXT,
    nonconformance_id TEXT,
    source TEXT,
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
    alerts_ai INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  );

-- WhatsApp (um registro por usuário). provider 'web' só monta o link do
-- WhatsApp Web; 'meta' usa a Cloud API oficial. access_token fica cifrado.
-- 'openwa' usa um gateway OpenWA local (NÃO oficial, risco de bloqueio do
-- número); openwa_api_key também fica cifrada.
CREATE TABLE IF NOT EXISTS whatsapp_settings (
    owner_sub TEXT PRIMARY KEY,
    provider TEXT NOT NULL DEFAULT 'web',
    phone_number_id TEXT,
    business_account_id TEXT,
    api_version TEXT NOT NULL DEFAULT 'v23.0',
    default_country_code TEXT NOT NULL DEFAULT '55',
    access_token TEXT,
    openwa_url TEXT,
    openwa_session_id TEXT,
    openwa_api_key TEXT,
    updated_at INTEGER NOT NULL
  );

-- Modelos de mensagem. Variáveis entre chaves: {cliente}, {orcamento},
-- {total}, {validade}. meta_template_name liga ao modelo aprovado na Meta.
CREATE TABLE IF NOT EXISTS whatsapp_templates (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    name TEXT NOT NULL,
    body TEXT NOT NULL,
    meta_template_name TEXT,
    language TEXT NOT NULL DEFAULT 'pt_BR',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

-- Histórico de envios pela API (o link do WhatsApp Web não passa pelo servidor).
CREATE TABLE IF NOT EXISTS whatsapp_messages (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    to_phone TEXT NOT NULL,
    body TEXT,
    template_id TEXT,
    quote_id TEXT,
    company_id TEXT,
    status TEXT NOT NULL,
    provider_message_id TEXT,
    error TEXT,
    created_at INTEGER NOT NULL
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

-- Ajuste de saldo do estoque (contagem, pesagem do rolo, perda, fim do rolo).
-- Cada linha é um registro de auditoria: o saldo antes, o depois e o motivo.
-- material_lot_id vazio = ajuste no estoque sem lote do material.
CREATE TABLE IF NOT EXISTS stock_adjustments (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    material_id TEXT,
    material_lot_id TEXT,
    quantity_before REAL NOT NULL DEFAULT 0,
    quantity_after REAL NOT NULL DEFAULT 0,
    delta REAL NOT NULL DEFAULT 0,
    reason TEXT NOT NULL,
    notes TEXT,
    unit_cost REAL NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );

CREATE INDEX IF NOT EXISTS stock_adjustments_material
  ON stock_adjustments(owner_sub, material_id, created_at DESC);

-- Bloqueio de lote com defeito (úmido, diâmetro irregular, cor errada...).
-- O lote está bloqueado enquanto houver uma linha sem released_at; as linhas
-- já liberadas são o histórico. O saldo continua no estoque, mas não é usado.
CREATE TABLE IF NOT EXISTS material_lot_blocks (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    material_lot_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    notes TEXT,
    blocked_by TEXT,
    blocked_at INTEGER NOT NULL,
    released_by TEXT,
    released_at INTEGER,
    release_notes TEXT
  );

CREATE UNIQUE INDEX IF NOT EXISTS material_lot_blocks_open
  ON material_lot_blocks(material_lot_id) WHERE released_at IS NULL;

CREATE INDEX IF NOT EXISTS material_lot_blocks_lot
  ON material_lot_blocks(owner_sub, material_lot_id, blocked_at DESC);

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
    updated_at INTEGER NOT NULL,
    is_kit INTEGER NOT NULL DEFAULT 0
  );

-- Composição do kit (produto com is_kit = 1). Custo, preço e taxas são a foto
-- do filho quando o kit foi gravado; diferença para o cadastro = desatualizado.
CREATE TABLE IF NOT EXISTS product_kit_items (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    kit_id TEXT NOT NULL,
    product_id TEXT NOT NULL,
    quantity REAL NOT NULL DEFAULT 1,
    position INTEGER NOT NULL DEFAULT 0,
    cost_price REAL NOT NULL DEFAULT 0,
    sell_price REAL NOT NULL DEFAULT 0,
    charges_pct REAL NOT NULL DEFAULT 0,
    fixed_fee REAL NOT NULL DEFAULT 0,
    version INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
  );

CREATE UNIQUE INDEX IF NOT EXISTS product_kit_items_kit ON product_kit_items(owner_sub, kit_id, product_id);

CREATE INDEX IF NOT EXISTS product_kit_items_product ON product_kit_items(owner_sub, product_id);

-- Campanhas para separar os produtos ("Volta às aulas"). is_current = 1 em no
-- máximo uma: produto cadastrado enquanto ela vale já entra nela.
CREATE TABLE IF NOT EXISTS product_campaigns (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    name TEXT NOT NULL,
    is_current INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

CREATE TABLE IF NOT EXISTS product_campaign_items (
    owner_sub TEXT NOT NULL,
    campaign_id TEXT NOT NULL,
    product_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (owner_sub, campaign_id, product_id)
  );

CREATE INDEX IF NOT EXISTS product_campaign_items_product ON product_campaign_items(owner_sub, product_id);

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
    created_at INTEGER NOT NULL,
    name TEXT,
    sku TEXT,
    description TEXT,
    tech_links TEXT,
    tech_notes TEXT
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
    discount_pct REAL NOT NULL DEFAULT 0,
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

-- Trilha de auditoria do job: cada edição, cancelamento, reativação ou
-- remoção grava quem, quando, o motivo e o antes/depois de cada campo
-- (changes = JSON [{field, label, before, after}]). Fica mesmo se o job sumir.
CREATE TABLE IF NOT EXISTS job_changes (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    print_job_id TEXT NOT NULL,
    job_name TEXT,
    action TEXT NOT NULL,
    actor TEXT,
    reason TEXT,
    changes TEXT NOT NULL DEFAULT '[]',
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

CREATE INDEX IF NOT EXISTS job_changes_owner_job ON job_changes(owner_sub, print_job_id, created_at);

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

-- Anexos da ficha técnica (STL, 3MF, PDF...). O arquivo fica em
-- data/product-files/<stored_name> (fora do banco e do Git). version: versão
-- vigente do produto quando o arquivo foi enviado.
CREATE TABLE IF NOT EXISTS product_files (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    product_id TEXT NOT NULL,
    version INTEGER,
    stored_name TEXT NOT NULL,
    original_name TEXT NOT NULL,
    size_bytes INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );

CREATE INDEX IF NOT EXISTS product_files_owner_product ON product_files(owner_sub, product_id, created_at);

-- Estoque de produtos prontos (acabados): cada linha é uma entrada (+) ou
-- saída (-) de peças de um produto do catálogo. O saldo é a soma. kind:
-- production (veio da produção), purchase (compra para revenda), adjust
-- (acerto de inventário, + ou -), sale (baixa ao faturar um orçamento) e
-- return (devolução da baixa quando a fatura é excluída).
CREATE TABLE IF NOT EXISTS product_stock_moves (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    product_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    quantity REAL NOT NULL,
    unit_cost REAL NOT NULL DEFAULT 0,
    quote_id TEXT,
    quote_item_id TEXT,
    invoice_id TEXT,
    print_job_id TEXT,
    notes TEXT,
    moved_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );

CREATE INDEX IF NOT EXISTS product_stock_moves_product ON product_stock_moves(owner_sub, product_id, moved_at);

CREATE INDEX IF NOT EXISTS product_stock_moves_invoice ON product_stock_moves(owner_sub, invoice_id);

-- Integração com o Mercado Livre (consulta periódica) e avisos pelo ntfy.
-- Segredos (client_secret, tokens, tópico, token do ntfy) ficam cifrados (secret_box).
CREATE TABLE IF NOT EXISTS ml_settings (
    owner_sub TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 0,
    client_id TEXT,
    client_secret TEXT,
    redirect_uri TEXT,
    access_token TEXT,
    refresh_token TEXT,
    token_expires_at INTEGER,
    seller_id TEXT,
    seller_nickname TEXT,
    oauth_state TEXT,
    code_verifier TEXT,
    sync_interval_minutes INTEGER NOT NULL DEFAULT 240,
    last_sync_at INTEGER,
    last_sync_from INTEGER,
    last_sync_error TEXT,
    last_sync_count INTEGER,
    ntfy_enabled INTEGER NOT NULL DEFAULT 0,
    ntfy_server TEXT,
    ntfy_topic TEXT,
    ntfy_token TEXT,
    digest_hour INTEGER NOT NULL DEFAULT 8,
    last_digest_day TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

CREATE TABLE IF NOT EXISTS ml_listing_links (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    item_id TEXT NOT NULL,
    variation_id TEXT NOT NULL DEFAULT '',
    product_id TEXT NOT NULL,
    pieces_per_unit REAL NOT NULL DEFAULT 1,
    title TEXT,
    source TEXT NOT NULL DEFAULT 'manual',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (owner_sub, item_id, variation_id)
  );

CREATE TABLE IF NOT EXISTS ml_orders (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    order_id TEXT NOT NULL,
    pack_id TEXT,
    shipment_id TEXT,
    status TEXT,
    buyer_id TEXT,
    buyer_nickname TEXT,
    total_amount REAL NOT NULL DEFAULT 0,
    date_created INTEGER,
    summary TEXT,
    tags TEXT,
    handling_limit TEXT,
    logistic_type TEXT,
    shipment_status TEXT,
    jobs_created INTEGER NOT NULL DEFAULT 0,
    skipped_reason TEXT,
    notified_new INTEGER NOT NULL DEFAULT 0,
    notified_cancel INTEGER NOT NULL DEFAULT 0,
    notified_deadline TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (owner_sub, order_id)
  );

-- Aviso de e-mail de venda do Mercado Livre (Gmail somente leitura, escopo
-- gmail.metadata). Tokens e e-mail da conta cifrados com secret_box.
CREATE TABLE IF NOT EXISTS gmail_settings (
    owner_sub TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 0,
    client_id TEXT,
    client_secret TEXT,
    redirect_uri TEXT,
    access_token TEXT,
    refresh_token TEXT,
    token_expires_at INTEGER,
    account_email TEXT,
    oauth_state TEXT,
    code_verifier TEXT,
    check_interval_minutes INTEGER NOT NULL DEFAULT 240,
    history_id TEXT,
    connected_at INTEGER,
    last_check_at INTEGER,
    last_check_error TEXT,
    last_check_found INTEGER,
    last_check_suspicious INTEGER,
    auth_alerted INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

-- Só o ID opaco da mensagem do Gmail (sem assunto, remetente ou conteúdo):
-- cada e-mail de venda avisa uma vez só.
CREATE TABLE IF NOT EXISTS gmail_seen (
    owner_sub TEXT NOT NULL,
    message_id TEXT NOT NULL,
    received_at INTEGER,
    notified_at INTEGER,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (owner_sub, message_id)
  );
