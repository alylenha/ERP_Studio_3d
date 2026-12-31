export type Note = {
  id: string
  content: string
  createdAt: number
  updatedAt: number
}
export type Partner = {
  id: string
  name: string
  description: string | null
  phone: string | null
  email: string | null
  address: string | null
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
  // Conta a receber de fornecedor (reembolso, rendimento); aí partnerId é nulo.
  supplierId: string | null
  description: string | null
  category: string | null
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
  // Peças do job; jobs antigos valem 1.
  quantity?: number
  quoteId?: string | null
  cancelledAt?: number | null
  cancelReason?: string | null
  // Dia do prazo (meia-noite de Brasília, em ms) e nome da impressora.
  dueAt?: number | null
  printer?: string | null
}
// Registro da trilha de auditoria do job (editar, cancelar, reativar, remover).
export type JobChangeItem = {
  field: string
  label: string
  before: string | null
  after: string | null
}
export type JobChange = {
  id: string
  printJobId: string
  jobName: string | null
  action: 'edit' | 'cancel' | 'reactivate' | 'delete'
  actor: string | null
  reason: string | null
  changes: JobChangeItem[]
  createdAt: number
}
export type JobImpact = {
  stage: string
  done: boolean
  cancelled: boolean
  canCancel: boolean
  consumedGrams: number
  consumedComponents: number
  failures: number
  quoteNumber: string | null
  editWarnings: string[]
  cancelWarnings: string[]
}
export type Material = {
  id: string
  name: string
  category: 'filament' | 'aggregate'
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
  // Preço pago pelo rolo (R$). Com o peso do rolo, define o custo por grama.
  spoolPrice?: number | null
  supplier: string | null
  reorderPoint: number
  location: string | null
  // Insumo de acabamento/montagem/embalagem (só itens agregados). Sem grupo,
  // o agregado é componente do produto (argola, ímã, switch).
  supplyGroup?: 'finishing' | 'assembly' | 'packaging' | null
  // Especificação livre: grão da lixa, volume do spray, número do pincel.
  spec?: string | null
  // Parte do saldo em lotes bloqueados por defeito e quantidade já comprada a caminho.
  blockedStock?: number
  onOrder?: number
  ownerSub: string
  createdAt: number
  updatedAt: number
}
// Uso de insumo lançado à mão (pode ter saído de mais de um lote).
export type MaterialUsage = {
  id: string
  materialId: string
  materialName: string | null
  unit: string | null
  quantity: number
  totalCost: number
  notes: string | null
  usedAt: number
  createdAt: number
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
  // Linha do extrato que confirma o lançamento (conciliado).
  bankLineId: string | null
  createdAt: number
  updatedAt: number
}
export type BankImport = {
  id: string
  cashAccountId: string
  profile: string
  fileName: string | null
  fileHash: string | null
  periodStart: number | null
  periodEnd: number | null
  lineCount: number
  importedCount: number
  skippedCount: number
  totalIn: number
  totalOut: number
  createdAt: number
  // Importação antiga: lançamentos que ela criou direto no caixa.
  createdMovements: number
}
export type BankLine = {
  id: string
  bankImportId: string | null
  date: number
  amount: number
  description: string
  counterparty: string | null
  category: string | null
  movementIds: string[]
  suggestedMovementId: string | null
}
export type BankDuplicate = {
  lineId: string
  amount: number
  removeId: string
  removeDescription: string
  removeDate: number
  keepId: string
  keepDescription: string
  keepDate: number
}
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
export type RecurringInvoiceOccurrence = {
  id: string
  recurringInvoiceId: string
  month: string
  invoiceId: string
  createdAt: number
}
export type InvoiceSettlement = {
  id: string
  invoiceId: string
  cashMovementId: string
  amount: number
  // Parcela quitada por esta baixa (fatura parcelada); null = à vista.
  installmentId?: string | null
  createdAt: number
}
// Parcela da fatura: entrada (isDownPayment) ou parcela com vencimento próprio.
export type InvoiceInstallment = {
  id: string
  invoiceId: string
  seq: number
  amount: number
  dueDate: number | null
  isDownPayment: boolean
  status: string
  paidDate: number | null
  cashMovementId: string | null
}
export type MaterialLot = {
  id: string
  materialId: string | null
  materialName: string | null
  supplierId: string | null
  supplierName: string | null
  code: string
  quantity: number
  remainingQuantity: number
  unit: string
  totalCost: number
  unitCost: number
  purchasedAt: number
  notes: string | null
  /**
   * ordered = pedido aguardando chegada (fora do estoque); received = ativo;
   * depleted = esgotado (lote único: zerou, fica só no histórico); cancelled.
   */
  status: 'ordered' | 'received' | 'depleted' | 'cancelled'
  depletedAt?: number | null
  expectedAt: number | null
  receivedAt: number | null
  payableId: string | null
  payableStatus: PayableStatus | null
  payableDueDate: number | null
  // Bloqueio por defeito em vigor (null = lote liberado).
  blockedAt?: number | null
  blockedBy?: string | null
  blockReason?: string | null
  blockReasonLabel?: string | null
  blockNotes?: string | null
  ownerSub: string
  createdAt: number
  updatedAt: number
}
/** Histórico de bloqueios do lote; sem `releasedAt` = ainda bloqueado. */
export type MaterialLotBlock = {
  id: string
  materialLotId: string
  reason: string
  reasonLabel: string
  notes: string | null
  blockedBy: string | null
  blockedAt: number
  releasedBy: string | null
  releasedAt: number | null
  releaseNotes: string | null
}
export type PayableStatus = 'open' | 'paid' | 'cancelled'
/** Ajuste de saldo do estoque, com motivo (trilha de auditoria). */
export type StockAdjustment = {
  id: string
  materialId: string | null
  materialName: string | null
  materialLotId: string | null
  lotCode: string | null
  unit: string | null
  quantityBefore: number
  quantityAfter: number
  delta: number
  reason: string
  reasonLabel: string
  notes: string | null
  unitCost: number
  createdAt: number
}
/** Conta a pagar: só vira saída no caixa quando é paga. */
export type Payable = {
  id: string
  description: string
  amount: number
  category: string | null
  supplierId: string | null
  companyId: string | null
  supplierName: string | null
  reconciled: boolean
  dueDate: number | null
  status: PayableStatus
  paidAt: number | null
  cashMovementId: string | null
  cashAccountId: string | null
  refundMovementId: string | null
  materialLotId: string | null
  notes: string | null
  createdAt: number
  updatedAt: number
}
export type Product = {
  id: string
  name: string
  sku: string | null
  description: string | null
  materialId: string | null
  weightG: number
  printHours: number
  costPrice: number
  sellPrice: number
  marginPct: number
  currentVersion: number
  costBreakdown: string | null
  active: boolean
  ownerSub: string
  createdAt: number
  updatedAt: number
  /** Ausente enquanto o servidor da versão anterior não é reiniciado. */
  isKit?: boolean
  kit?: ProductKit | null
}
/** Produto dentro do kit: o valor gravado no kit e, em current*, o do cadastro. */
export type KitItem = {
  productId: string
  name: string
  sku: string | null
  active: boolean
  quantity: number
  costPrice: number
  sellPrice: number
  version: number
  currentCostPrice: number
  currentSellPrice: number
  currentVersion: number
  stale: boolean
}
export type ProductKit = {
  /** null = o preço do kit acompanha a soma dos produtos. */
  manualPrice: number | null
  suggestedPrice: number
  stale: boolean
  items: KitItem[]
  /** Agregados do próprio kit, como na calculadora. */
  aggregates: KitExtra[]
  finishing: KitExtra[]
}
export type KitExtra = {
  id: string
  name: string
  quantity: number
  unitCost: number
  materialId?: string
  unit?: string
  discountPct?: number
  group?: 'packaging'
}
export type TechLink = { label: string; url: string }
/** Separa os produtos por época ou tema; veja backend/app/campaigns.py. */
export type ProductCampaign = {
  id: string
  name: string
  /** Produto cadastrado enquanto ela é a atual já entra nela. */
  current: boolean
  productIds: string[]
  createdAt: number
  updatedAt: number
}

export type ProductVersion = {
  id: string
  productId: string
  version: number
  label: string | null
  notes: string | null
  inputs: string
  costBreakdown: string
  costPrice: number
  sellPrice: number
  marginPct: number
  ownerSub: string
  createdAt: number
  /** Retrato do produto nesta versão. */
  name: string | null
  sku: string | null
  description: string | null
  techLinks: TechLink[]
  techNotes: string | null
}
export type ProductComponent = {
  id: string
  productId: string
  materialId: string
  materialName: string | null
  unit: string
  quantity: number
  unitCost: number
  total: number
  position: number
  ownerSub: string
  createdAt: number
  updatedAt: number
}
export type Quote = {
  id: string
  number: string
  partnerId: string | null
  contactId: string | null
  status: string
  crmStage: string
  issueDate: number
  validUntil: number | null
  notes: string | null
  subtotal: number
  total: number
  convertedInvoiceId: string | null
  ownerSub: string
  createdAt: number
  updatedAt: number
}
export type QuoteNote = {
  id: string
  quoteId: string
  kind: string
  content: string
  ownerSub: string
  createdAt: number
}
export type QuoteItem = {
  id: string
  quoteId: string
  productId: string | null
  description: string
  quantity: number
  unitPrice: number
  total: number
  // Peças atendidas pelo estoque de prontos (sem produção).
  fromStock: number
  // Desconto do item em % (total já vem com o desconto aplicado).
  discountPct: number
  ownerSub: string
  createdAt: number
  updatedAt: number
}
// Estoque de produtos prontos: saldo por produto do catálogo.
export type FinishedStockItem = {
  productId: string
  name: string
  sku: string | null
  active: boolean
  sellPrice: number
  costPrice: number
  onHand: number
  reserved: number
  available: number
  averageCost: number
  stockValue: number
  lastMoveAt: number | null
}
export type FinishedStockMove = {
  id: string
  productId: string
  productName: string | null
  kind: string
  kindLabel: string
  quantity: number
  unitCost: number
  quoteId: string | null
  quoteNumber: string | null
  invoiceId: string | null
  invoiceNumber: string | null
  printJobId: string | null
  printJobName: string | null
  notes: string | null
  movedAt: number
  createdAt: number
}
export type JobStageEvent = {
  id: string
  printJobId: string
  fromStage: string | null
  toStage: string
  enteredAt: number
  ownerSub: string
  createdAt: number
}
export type ProductChecklistItem = {
  id: string
  productId: string
  stage: string
  label: string
  position: number
  ownerSub: string
  createdAt: number
  updatedAt: number
}
export type JobChecklistItem = {
  id: string
  printJobId: string
  stage: string
  label: string
  done: boolean
  position: number
  ownerSub: string
  createdAt: number
  updatedAt: number
}
export type JobComponent = {
  id: string
  printJobId: string
  materialId: string
  materialName: string
  unit: string
  quantity: number
  unitCost: number
  total: number
  position: number
  ownerSub: string
  createdAt: number
  updatedAt: number
}
export type JobComponentConsumption = {
  id: string
  printJobId: string
  jobComponentId: string
  materialId: string
  materialLotId: string | null
  quantity: number
  unitCost: number
  total: number
  source: 'lot' | 'stock' | 'shortfall'
  ownerSub: string
  createdAt: number
}
export type Session = {
  user: { sub: string; name?: string; email?: string } | null
  mode: 'local' | 'freebuff' | 'setup'
  database: boolean
}
