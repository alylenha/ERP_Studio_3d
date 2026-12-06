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
  createdAt: number
  updatedAt: number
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
  createdAt: number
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
  /** ordered = pedido aguardando chegada (fora do estoque); received; cancelled. */
  status: 'ordered' | 'received' | 'cancelled'
  expectedAt: number | null
  receivedAt: number | null
  payableId: string | null
  payableStatus: PayableStatus | null
  payableDueDate: number | null
  ownerSub: string
  createdAt: number
  updatedAt: number
}
export type PayableStatus = 'open' | 'paid' | 'cancelled'
/** Conta a pagar: só vira saída no caixa quando é paga. */
export type Payable = {
  id: string
  description: string
  amount: number
  category: string | null
  supplierId: string | null
  supplierName: string | null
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
export type ProductionLot = {
  id: string
  code: string
  name: string
  quantityPieces: number
  pieceWeightG: number
  status: string
  notes: string | null
  ownerSub: string
  createdAt: number
  updatedAt: number
}
export type ProductionLotMaterial = {
  id: string
  productionLotId: string
  materialLotId: string
  materialId: string | null
  quantity: number
  unitCost: number
  total: number
  ownerSub: string
  createdAt: number
}
export type Product = {
  id: string
  name: string
  sku: string | null
  description: string | null
  materialId: string | null
  productionLotId: string | null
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
  productionLotId: string | null
  ownerSub: string
  createdAt: number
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
  ownerSub: string
  createdAt: number
  updatedAt: number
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
