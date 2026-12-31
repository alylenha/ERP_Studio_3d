import { Fragment, lazy, Suspense, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode, type MouseEvent as ReactMouseEvent } from 'react'
import { createRoot } from 'react-dom/client'
import {
  DepositModal,
  emptyPlan,
  InstallmentList,
  installmentLabel,
  InstallmentPlanFields,
  InstallmentPlanModal,
  planFromInstallments,
  planPayload,
  type DepositPayload,
  type PlanDraft,
  type PlanPayload,
} from './installments'
import type {
  Session,
  Partner,
  Contact,
  Deal,
  Invoice,
  InvoiceItem,
  PrintJob,
  Material,
  MaterialUsage,
  Supplier,
  CashAccount,
  CashMovement,
  InvoiceSettlement,
  InvoiceInstallment,
  RecurringInvoice,
  RecurringInvoiceOccurrence,
  MaterialLot,
  Payable,
  Product,
  ProductVersion,
  ProductionLog,
  Quote,
  QuoteItem,
  QuoteNote,
  JobChecklistItem,
  JobStageEvent,
  ProductCampaign,
  ProductChecklistItem,
  ProductComponent,
  KitItem,
  JobComponent,
  JobComponentConsumption,
  FinishedStockItem,
  FinishedStockMove,
} from '../shared/types'
import {
  BACKWARD_STAGE_CONFIRMATION,
  JOB_STAGES,
  JOB_STAGE_KEYS,
  isBackwardMove,
  stageForStatus,
  stageIndex,
  stageLabel,
  CRM_STAGES,
  CRM_STAGE_KEYS,
  isCrmStage,
  crmStageIndex,
} from '../shared/stages'
import { decimal, localDate, numberText, parseNumber, plural, qty, toNumber } from './number'
import { availableStock, needsRestock, recentValues, stockLevel, stockStatus, stockTag } from './stats'
import {
  QUEUE_ORDERS,
  dueTag,
  groupQueue,
  knownPrinters,
  saveQueueOrder,
  savedQueueOrder,
  sortQueue,
  type QueueOrder,
} from './job-queue'
import { LotBlockLog, LotBlockModal } from './lot-block'
import { StockLimitsModal } from './stock-limits'
import { PricingWorkspace } from './pricing-defaults'
import {
  computePricing,
  DEFAULT_PRICING_INPUTS,
  type PricingInputs,
  type SaveProductPayload,
} from './pricing'
import { AssistantDock } from './ai'
import { AlertsBell } from './ai-alerts'
import { QuoteDocument, compositionFor } from './quote-document'
import { FilamentChart } from './filament-chart'
import { QualityPanel, QuickFailureModal, canQuickReportFailure } from './quality'
import {
  CampaignBar,
  CampaignModal,
  ProductCampaigns,
  productsInCampaign,
  type CampaignFilter,
  type CampaignPayload,
} from './campaigns'
import { ProductAvatar, ProductPhotos } from './product-photos'
import { ProductFiles, ProductSheet, SheetContent } from './product-sheet'
import {
  KitComposition,
  KitEditorModal,
  KitImpactModal,
  refreshedTotals,
  type KitChoice,
  type KitImpact,
  type KitPayload,
} from './kits'
import { ThemeToggle } from './theme'
import { ErrorBoundary } from './error-boundary'
import { installTabKeys } from './tab-keys'
import {
  parseRoute,
  routeHash,
  type FinanceView,
  type InventoryView,
  type Module,
  type ProductionView,
  type Route,
} from './route'
import { JobCancelModal, JobChangeLog, JobEditModal, isCancelledJob } from './job-changes'
import { FinishedStockBoard, QuoteItemStockLine, stockForQuote } from './finished-stock'
import { MercadoLivreStrip } from './mercadolivre'
import { StockAdjustModal, StockAdjustmentLog, type AdjustTarget } from './stock-adjust'
import patoboiaWordmark from './brand/patoboia-wordmark.png'
import patoboiaPato from './brand/patoboia-pato.png'
import { Overlay } from './overlay'
// Estilos das telas sob demanda: ficam no pacote principal porque outras telas usam
// parte deles e porque precisam vir antes do tema.
import './settings.css'
import './bank-import.css'
import './whatsapp-settings.css'
import './style.css'
import './theme.css'

// Telas usadas de vez em quando: o código delas só é baixado ao abrir.
const SettingsView = lazy(() => import('./settings').then((m) => ({ default: m.SettingsView })))
const BankImportView = lazy(() => import('./bank-import').then((m) => ({ default: m.BankImportView })))
const WhatsAppComposer = lazy(() =>
  import('./whatsapp-settings').then((m) => ({ default: m.WhatsAppComposer })),
)

type SupplyGroup = 'finishing' | 'assembly' | 'packaging'
type SupplyFilter = 'all' | SupplyGroup

// Insumos de acabamento, montagem e embalagem: itens agregados com grupo.
const SUPPLY_GROUPS: { value: SupplyGroup; label: string; examples: string }[] = [
  { value: 'finishing', label: 'Acabamento', examples: 'primer, tinta spray, verniz, lixa, pincel' },
  { value: 'assembly', label: 'Montagem', examples: 'cola, parafuso, fita dupla face' },
  { value: 'packaging', label: 'Embalagem', examples: 'caixa, plástico bolha, etiqueta' },
]
const supplyGroupLabel = (group: string | null | undefined) =>
  SUPPLY_GROUPS.find((item) => item.value === group)?.label ?? 'Insumo'
const isSupply = (material: Material) =>
  material.category === 'aggregate' && Boolean(material.supplyGroup)
// Acabou (0), Repor (no mínimo ou abaixo), Pedir (ponto de pedido), Acabando (sem ponto
// de pedido definido: até 50% acima do mínimo) ou OK.
const supplyStatus = (material: Material) => {
  const level = stockLevel(material)
  if (level === 'empty') return { label: 'Acabou', pill: 'overdue', level: 0 }
  if (level === 'low') return { label: 'Repor', pill: 'overdue', level: 1 }
  if (level === 'reorder') return { label: 'Pedir', pill: 'unpaid', level: 2 }
  if (
    !material.reorderPoint &&
    material.minimumStock > 0 &&
    availableStock(material) <= material.minimumStock * 1.5
  )
    return { label: 'Acabando', pill: 'unpaid', level: 2 }
  return { label: 'OK', pill: 'paid', level: 3 }
}
const supplyDetails = (material: Material) =>
  [material.brand, material.colorName, material.spec].filter(Boolean).join(' · ')

const FILAMENT_TYPES = ['PLA', 'PETG', 'ABS', 'TPU', 'ASA']
const FILAMENT_FINISHES = [
  { value: 'comum', label: 'Comum' },
  { value: 'matte', label: 'Matte' },
  { value: 'silk', label: 'Silk' },
  { value: 'texturizado', label: 'Texturizado' },
  { value: 'marmore', label: 'Mármore' },
  { value: 'madeira', label: 'Madeira' },
]

const STOCK_CHIP = {
  empty: 'Repor',
  low: 'Repor',
  reorder: 'No ponto de pedido',
  ok: 'Disponível',
}

/** Aviso no detalhe do material: quanto do saldo está em lote bloqueado e o que vem a caminho. */
function StockNote({ material }: { material: Material }) {
  const parts = [
    material.blockedStock
      ? `${qty(material.blockedStock)} ${material.unit} em lote bloqueado; dá para usar ${qty(availableStock(material))} ${material.unit}`
      : '',
    material.onOrder ? `${qty(material.onOrder)} ${material.unit} a caminho` : '',
  ].filter(Boolean)
  return parts.length ? <p className="lot-status-note">{parts.join(' · ')}.</p> : null
}

const filamentStockRatio = (material: Material) => {
  const reference =
    material.maximumStock ||
    material.spoolWeightG ||
    Math.max(material.minimumStock * 2, material.currentStock, 1)
  return Math.max(0, Math.min(100, (material.currentStock / reference) * 100))
}
type StatusFilter = 'all' | 'draft' | 'unpaid' | 'paid'
type MovementFilter = 'all' | 'in' | 'out'
type FinanceSubtypeFilter = 'all' | 'invoice' | 'payable' | 'movement' | 'reconciled' | 'unreconciled'

// Uma linha do caixa: baixa de conta a receber, baixa de conta a pagar ou
// lançamento antigo, de antes de tudo nascer de uma conta.
type FinanceRow = {
  id: string
  kind: 'invoice' | 'payable' | 'movement'
  title: string
  subtitle: string | null
  date: number
  type: 'in' | 'out'
  label: string
  amount: number
  partyName: string | null
  accountName: string | null
  accountBalance: number | null
  accountMovementCount: number | null
  category: string | null
  invoiceId: string | null
  invoiceNumber: string | null
  invoiceStatus: string | null
  itemCount: number | null
  settlementId: string | null
  payableId: string | null
  movement: CashMovement | null
}
// Conta em aberto (a receber ou a pagar) esperando a baixa no caixa.
type OpenBill = {
  id: string
  type: 'in' | 'out'
  title: string
  partyName: string
  amount: number
  dueDate: number | null
  settle: (preset?: SettlePreset) => void
}
type SettlePreset = { accountId: string; date: number }
type CreateKey =
  | 'invoices'
  | 'recurring'
  | 'cash-account'
  | 'movement'
  | 'payable'
  | 'company'
  | 'supplier'
  | 'production'
  | 'inventory'
  | 'aggregate'
  | 'supply'
  | 'supply-usage'
  | 'material-lot'

const MODULES: { id: Module; label: string }[] = [
  { id: 'dashboard', label: 'Painel' },
  { id: 'financeiro', label: 'Financeiro' },
  { id: 'crm', label: 'CRM' },
  { id: 'production', label: 'Produção' },
  { id: 'inventory', label: 'Estoque' },
]

const HEADERS: Record<Module, { title: string; subtitle: string; action: string }> = {
  dashboard: {
    title: 'Painel',
    subtitle: 'Os indicadores principais de cada setor, em um só lugar.',
    action: '',
  },
  financeiro: {
    title: 'Financeiro',
    subtitle: 'Contas a receber e a pagar, baixa no caixa e conciliação com o banco.',
    action: 'Novo lançamento',
  },
  crm: {
    title: 'CRM',
    subtitle: 'Pipeline comercial: do orçamento ao faturamento em um só lugar.',
    action: 'Novo orçamento',
  },
  production: {
    title: 'Produção',
    subtitle: 'Fila de impressão, materiais e status dos jobs.',
    action: 'Novo job',
  },
  inventory: {
    title: 'Estoque',
    subtitle: 'Filamentos e insumos com níveis de reposição.',
    action: 'Novo material',
  },
  settings: {
    title: 'Configurações',
    subtitle: 'Sistema, aparência, usuário e integrações em um só lugar.',
    action: '',
  },
}

const ACTIONS: Record<Module, CreateKey | null> = {
  dashboard: null,
  // O botão do Financeiro depende da aba: ver financeAction.
  financeiro: null,
  crm: null,
  production: 'production',
  inventory: 'inventory',
  settings: null,
}

const QUOTE_STATUS: Record<string, { label: string; tone: string }> = {
  draft: { label: 'Rascunho', tone: 'draft' },
  sent: { label: 'Enviado', tone: 'unpaid' },
  rejected: { label: 'Recusado', tone: 'overdue' },
  expired: { label: 'Expirado', tone: 'overdue' },
  cancelled: { label: 'Cancelado', tone: 'overdue' },
}

const ICONS: Record<string, string> = {
  cube: 'M12 2 3 7v10l9 5 9-5V7l-9-5Zm0 2.3 6.9 3.8L12 12 5.1 8.1 12 4.3ZM5 9.4l6 3.4v6.8l-6-3.3V9.4Zm14 0v6.9l-6 3.3v-6.8l6-3.4Z',
  search:
    'M10.5 3a7.5 7.5 0 1 0 4.7 13.36l4.22 4.22 1.42-1.42-4.22-4.22A7.5 7.5 0 0 0 10.5 3Zm0 2a5.5 5.5 0 1 1 0 11 5.5 5.5 0 0 1 0-11Z',
  plus: 'M11 5h2v6h6v2h-6v6h-2v-6H5v-2h6V5Z',
  grid: 'M4 4h7v7H4V4Zm9 0h7v7h-7V4ZM4 13h7v7H4v-7Zm9 0h7v7h-7v-7Z',
  list: 'M4 6h16v2H4V6Zm0 5h16v2H4v-2Zm0 5h16v2H4v-2Z',
  calendar:
    'M7 2h2v2h6V2h2v2h3a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3V2Zm13 7H5v11h15V9Z',
  link: 'M9.9 14.1a4 4 0 0 1 0-5.7l2.8-2.8a4 4 0 0 1 5.7 5.7l-1.4 1.4-1.4-1.4 1.4-1.4a2 2 0 0 0-2.9-2.9l-2.8 2.8a2 2 0 0 0 0 2.9l-1.4 1.4Zm-1.4-.2-1.4 1.4a2 2 0 0 0 2.9 2.9l2.8-2.8a2 2 0 0 0 0-2.9l1.4-1.4a4 4 0 0 1 0 5.7l-2.8 2.8a4 4 0 0 1-5.7-5.7l1.4-1.4 1.4 1.4Z',
  warn: 'M12 2 1 21h22L12 2Zm0 5 6.6 12H5.4L12 7Zm-1 3v5h2v-5h-2Zm0 6v2h2v-2h-2Z',
  check: 'M9 16.2 4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4L9 16.2Z',
  users:
    'M16 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm-8 0a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm0 2c-2.7 0-6 1.3-6 4v3h12v-3c0-2.7-3.3-4-6-4Zm8 0c-.6 0-1.3.1-2 .2 1.2.9 2 2.1 2 3.8v3h6v-3c0-2.7-3.3-4-6-4Z',
  printer: 'M6 3h12v4H6V3Zm-2 6h16a1 1 0 0 1 1 1v6h-4v4H7v-4H3v-6a1 1 0 0 1 1-1Zm5 8h6v3H9v-3Z',
  // Cédula (o desenho antigo era um relógio).
  coins:
    'M2 6h20v12H2V6Zm2 2v8h16V8H4Zm8 1.5a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5Z',
  close: 'M19 6.4 17.6 5 12 10.6 6.4 5 5 6.4 10.6 12 5 17.6 6.4 19 12 13.4 17.6 19 19 17.6 13.4 12 19 6.4Z',
  logout: 'M10 4H5v16h5v-2H7V6h3V4Zm5.6 3.4L14.2 8.8 16.4 11H10v2h6.4l-2.2 2.2 1.4 1.4L20 12l-4.4-4.6Z',
  filter: 'M4 6h16v2H4V6Zm2 5h12v2H6v-2Zm3 5h6v2H9v-2Z',
  arrow: 'M4 11h12.2l-5.6-5.6L12 4l8 8-8 8-1.4-1.4 5.6-5.6H4v-2Z',
  in: 'M11 4h2v12.2l5.6-5.6L20 12l-8 8-8-8 1.4-1.4 5.6 5.6V4Z',
  out: 'M13 20h-2V7.8l-5.6 5.6L4 12l8-8 8 8-1.4 1.4L13 7.8V20Z',
  trash:
    'M9 3h6l1 2h4v2H4V5h4l1-2ZM6 9h12l-1 11a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1L6 9Zm3 2v8h2v-8H9Zm4 0v8h2v-8h-2Z',
  gear: 'M19.14 12.94a7.07 7.07 0 0 0 0-1.88l2.03-1.58a.5.5 0 0 0 .12-.64l-1.92-3.32a.5.5 0 0 0-.6-.22l-2.39.96a7 7 0 0 0-1.63-.94l-.36-2.54A.5.5 0 0 0 13.9 2h-3.8a.5.5 0 0 0-.5.42l-.36 2.54c-.59.24-1.13.56-1.63.94l-2.39-.96a.5.5 0 0 0-.6.22L2.7 8.48a.5.5 0 0 0 .12.64l2.03 1.58a7.07 7.07 0 0 0 0 1.88l-2.03 1.58a.5.5 0 0 0-.12.64l1.92 3.32c.13.22.39.3.6.22l2.39-.96c.5.38 1.04.7 1.63.94l.36 2.54c.04.24.25.42.5.42h3.8c.25 0 .46-.18.5-.42l.36-2.54c.59-.24 1.13-.56 1.63-.94l2.39.96c.22.08.47 0 .6-.22l1.92-3.32a.5.5 0 0 0-.12-.64l-2.03-1.58ZM12 15.5a3.5 3.5 0 1 1 0-7 3.5 3.5 0 0 1 0 7Z',
}

function Icon({ name, size = 16 }: { name: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d={ICONS[name] ?? ''} />
    </svg>
  )
}

const brl = (value: number) =>
  new Intl.NumberFormat('pt-BR', {
    style: 'currency',
    currency: 'BRL',
    maximumFractionDigits: 2,
  }).format(Number.isFinite(value) ? value : 0)

const percent = (value: number) =>
  `${new Intl.NumberFormat('pt-BR', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Number.isFinite(value) ? value : 0)}%`

const dateLabel = (value: number | null | undefined) =>
  value
    ? new Date(value).toLocaleDateString('pt-BR', { day: '2-digit', month: 'short' })
    : '—'

const dateTimeLabel = (value: number) =>
  new Date(value).toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })

const durationLabel = (ms: number) => {
  if (!Number.isFinite(ms) || ms <= 0) return '0 min'
  const minutes = Math.round(ms / 60_000)
  if (minutes < 60) return `${Math.max(1, minutes)} min`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ${String(minutes % 60).padStart(2, '0')}`
  return `${Math.floor(hours / 24)}d ${hours % 24}h`
}

type StageSlice = { stage: string; from: string | null; at: number; ms: number }

// Time spent in each stage, taken from the stage events recorded by the server.
// Jobs created before the history existed fall back to the current stage.
function stageTimeline(job: PrintJob, events: JobStageEvent[]): StageSlice[] {
  const ordered = [...events].sort((a, b) => a.enteredAt - b.enteredAt)
  const end = job.stage === 'done' ? (job.completedAt ?? Date.now()) : Date.now()
  if (!ordered.length)
    return [
      {
        stage: job.stage || stageForStatus(job.status),
        from: null,
        at: job.createdAt,
        ms: Math.max(0, end - job.createdAt),
      },
    ]
  return ordered.map((event, index) => {
    const next = ordered[index + 1]
    return {
      stage: event.toStage,
      from: event.fromStage,
      at: event.enteredAt,
      ms: Math.max(0, (next ? next.enteredAt : end) - event.enteredAt),
    }
  })
}

// Atalho gratuito do WhatsApp Web. Número brasileiro com DDD (10 ou 11 dígitos)
// ganha o DDI 55; número com "+" ou "00" na frente já traz o DDI e fica como está.
// Sem DDD (menos de 10 dígitos) não há como montar o link.
export function whatsappUrl(phone: string | null | undefined): string | null {
  const raw = (phone ?? '').trim()
  const hasCountryCode = raw.startsWith('+') || raw.startsWith('00')
  let digits = raw.replace(/\D/g, '').replace(/^00/, '')
  if (hasCountryCode) {
    // Formato internacional (E.164): 8 a 15 dígitos com o DDI.
    if (digits.length < 8 || digits.length > 15) return null
    return `https://web.whatsapp.com/send?phone=${digits}`
  }
  if (digits.length === 10 || digits.length === 11) digits = `55${digits}`
  if (digits.length < 12 || digits.length > 15) return null
  return `https://web.whatsapp.com/send?phone=${digits}`
}

const initials = (value: string) =>
  value
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? '')
    .join('') || '—'

// Nome padrão do filamento: marca + tipo + acabamento + cor, sem partes vazias.
// O acabamento "comum" fica de fora (não diferencia nada).
const defaultFilamentName = (values: Record<string, string>) =>
  [
    values.brand?.trim(),
    values.filament_type?.trim().toUpperCase(),
    values.finish && values.finish !== 'comum'
      ? FILAMENT_FINISHES.find((finish) => finish.value === values.finish)?.label ?? values.finish
      : '',
    values.color_name?.trim(),
  ]
    .filter(Boolean)
    .join(' ')

// Custo por grama do filamento: preço do rolo ÷ peso do rolo em gramas.
const spoolCostPerGram = (values: Record<string, string>) => {
  const price = toNumber(values.spool_price?.trim() || '0')
  const weight = toNumber(values.spool_weight_g?.trim() || '0')
  if (price <= 0 || weight <= 0) return ''
  return (price / weight).toLocaleString('pt-BR', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 4,
  })
}

const isPaid = (invoice: Invoice) => ['paid', 'paga', 'pago'].includes(invoice.status.toLowerCase())
// Cancelada: o saldo deixou de ser cobrado; o que já entrou continua no caixa.
const isCancelled = (invoice: Invoice) => invoice.status.toLowerCase() === 'cancelled'
const isDraft = (invoice: Invoice) =>
  ['draft', 'rascunho'].includes(invoice.status.toLowerCase())
const isOverdue = (invoice: Invoice) =>
  !isPaid(invoice) &&
  !isCancelled(invoice) &&
  !isDraft(invoice) &&
  Boolean(invoice.dueDate) &&
  // Vencimento hoje ainda não está em atraso (ex.: entrada para hoje).
  (invoice.dueDate as number) < new Date().setHours(0, 0, 0, 0)

function invoiceStatus(invoice: Invoice) {
  if (isPaid(invoice)) return { label: 'Recebida', tone: 'paid' }
  if (isCancelled(invoice)) return { label: 'Cancelada', tone: 'draft' }
  if (isDraft(invoice)) return { label: 'Rascunho', tone: 'draft' }
  if (isOverdue(invoice)) return { label: 'Em atraso', tone: 'overdue' }
  // Recebeu parte (entrada ou parcelas), falta o resto.
  if (invoice.status.toLowerCase() === 'partial') return { label: 'Parcial', tone: 'unpaid' }
  return { label: 'Em aberto', tone: 'unpaid' }
}

function jobStatus(status: string) {
  const value = status.toLowerCase()
  if (['completed', 'concluído', 'concluido', 'done'].includes(value))
    return { label: 'Concluído', tone: 'paid' }
  if (['printing', 'imprimindo', 'in_progress'].includes(value))
    return { label: 'Em impressão', tone: 'unpaid' }
  if (['failed', 'falhou', 'error'].includes(value)) return { label: 'Falhou', tone: 'overdue' }
  if (['cancelled', 'canceled', 'cancelado'].includes(value))
    return { label: 'Cancelado', tone: 'overdue' }
  return { label: 'Na fila', tone: 'draft' }
}

// Erro de requisição com o status e o corpo da resposta (ex.: 409 que pede confirmação).
class RequestError extends Error {
  status: number
  data: Record<string, unknown>
  constructor(message: string, status: number, data: Record<string, unknown>) {
    super(message)
    this.status = status
    this.data = data
  }
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  // O backend exige Content-Type JSON em gravações com corpo (proteção CSRF).
  const headers = new Headers(init?.headers)
  if (typeof init?.body === 'string' && !headers.has('Content-Type'))
    headers.set('Content-Type', 'application/json')
  const response = await fetch(url, { ...init, headers })
  let body: T & { error?: string }
  try {
    body = (await response.json()) as T & { error?: string }
  } catch {
    body = { error: 'Não foi possível falar com o servidor. Tente novamente.' } as T & {
      error?: string
    }
  }
  if (!response.ok)
    throw new RequestError(
      body.error || 'A requisição falhou. Tente novamente.',
      response.status,
      body as Record<string, unknown>,
    )
  return body
}

// Orçamento que volta de "Produzindo" tira o job da produção. Se o job já
// começou, o servidor responde 409 com o impacto; o usuário confirma e o
// pedido é refeito com `remove_production_job`. Retorna false se desistir.
async function patchQuote(quoteId: string, payload: Record<string, unknown>): Promise<boolean> {
  const send = (extra: Record<string, unknown> = {}) =>
    request(`/api/quotes/${quoteId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, ...extra }),
    })
  try {
    await send()
    return true
  } catch (reason) {
    if (
      !(reason instanceof RequestError) ||
      reason.status !== 409 ||
      reason.data.code !== 'production_job_started'
    )
      throw reason
    const message = typeof reason.data.confirm === 'string' ? reason.data.confirm : reason.message
    if (!window.confirm(message)) return false
    await send({ remove_production_job: true })
    return true
  }
}

/** Tela baixada sob demanda: aviso enquanto chega e falha contida nela. */
function LazyScreen({ children }: { children: ReactNode }) {
  return (
    <ErrorBoundary>
      <Suspense
        fallback={
          <p className="notice" role="status">
            Abrindo…
          </p>
        }
      >
        {children}
      </Suspense>
    </ErrorBoundary>
  )
}

function MiniBars({ values }: { values: number[] }) {
  // Sem dados não há gráfico: barras de enfeite pareceriam movimento real.
  if (!values.length) return null
  const recent = recentValues(values)
  const max = Math.max(...recent, 1)
  const bars = recent.map((value) => value / max)
  return (
    <div className="bars" aria-hidden="true">
      {bars.map((bar, index) => (
        <span
          key={index}
          className={index === bars.length - 1 ? 'peak' : undefined}
          style={{ height: `${Math.max(10, bar * 100)}%` }}
        />
      ))}
    </div>
  )
}

function Stat({
  label,
  value,
  note,
  tone,
  icon,
  children,
  art,
}: {
  label: string
  value: string
  note: string
  // Cor só quando quer dizer algo: 'neg' pede atenção, 'pos' confirma que está em dia.
  tone?: 'pos' | 'neg'
  icon: string
  children?: ReactNode
  art?: boolean
}) {
  return (
    <article className="stat">
      <div className="stat-top">
        <span className="stat-label">{label}</span>
        <span className="stat-icon">
          <Icon name={icon} size={15} />
        </span>
      </div>
      <strong className="stat-value">{value}</strong>
      <span className={`delta ${tone ?? ''}`}>
        {tone && <Icon name={tone === 'neg' ? 'warn' : 'check'} size={12} />}
        {note}
      </span>
      {children}
      {art && <span className="stat-art" aria-hidden="true" />}
    </article>
  )
}

/** Só aparece com filtro ligado: diz quantos são e tira todos de uma vez. */
function ClearFilters({ count, onClear }: { count: number; onClear: () => void }) {
  if (!count) return null
  return (
    <button type="button" className="filter-pill filter-clear" onClick={onClear}>
      <Icon name="close" size={13} />
      Limpar filtros
      <em>{count}</em>
    </button>
  )
}

type SectorKpi = { label: string; value: string; tone?: 'neg' | 'pos' }

function SectorCard({
  icon,
  title,
  hint,
  kpis,
  onOpen
}: {
  icon: string
  title: string
  hint: string
  kpis: SectorKpi[]
  onOpen: () => void
}) {
  return (
    <article className="dash-card">
      <header>
        <span className="dash-icon">
          <Icon name={icon} size={15} />
        </span>
        <div>
          <strong>{title}</strong>
          <small>{hint}</small>
        </div>
      </header>
      <dl className="dash-kpis">
        {kpis.map((kpi) => (
          <div key={kpi.label}>
            <dt>{kpi.label}</dt>
            <dd className={kpi.tone}>{kpi.value}</dd>
          </div>
        ))}
      </dl>
      <button type="button" className="dash-open" onClick={onOpen}>
        Abrir setor
        <Icon name="arrow" size={12} />
      </button>
    </article>
  )
}
type Field = {
  key: string
  label: string
  type?: 'text' | 'number' | 'date' | 'month' | 'select' | 'color' | 'tel' | 'email'
  options?: { value: string; label: string }[]
  required?: boolean
  placeholder?: string
  // Função = calculado ao abrir a janela (datas): o ERP fica aberto por dias.
  defaultValue?: string | (() => string)
  // Campo calculado a partir dos outros: aparece só para leitura e não é enviado
  // (o backend refaz a conta).
  computed?: (values: Record<string, string>) => string
  // Valor usado quando o campo fica em branco; aparece como placeholder.
  autoValue?: (values: Record<string, string>) => string
  hint?: string
  // Texto da opção vazia de um select opcional.
  emptyLabel?: string
  // Campo condicional: só aparece (e só é enviado) quando devolve true.
  visible?: (values: Record<string, string>) => boolean
}

const today = () => localDate()
const currentMonth = () => {
  const now = new Date()
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
}
const monthLabel = (month: string) => {
  const [year, index] = month.split('-').map(Number)
  if (!year || !index) return month
  return new Intl.DateTimeFormat('pt-BR', { month: 'short', year: 'numeric' }).format(
    new Date(year, index - 1, 1),
  )
}

const CREATE: Record<CreateKey, { title: string; endpoint: string; fields: Field[] }> = {
  invoices: {
    title: 'Nova conta a receber',
    endpoint: '/api/invoices',
    fields: [
      { key: 'number', label: 'Número da fatura', required: true, placeholder: 'INV-1042' },
      { key: 'partner_id', label: 'Cliente', type: 'select', required: true },
      { key: 'total', label: 'Valor total (R$)', type: 'number', required: true, placeholder: '0,00' },
      {
        key: 'due_date',
        label: 'Vencimento',
        type: 'date',
        // Parcelado: o vencimento de cada parcela vem do parcelamento abaixo.
        visible: (values) => values.__plan_mode !== 'split',
      },
    ],
  },
  recurring: {
    title: 'Nova fatura recorrente',
    endpoint: '/api/recurring-invoices',
    fields: [
      { key: 'name', label: 'Identificação', required: true, placeholder: 'Manutenção mensal' },
      { key: 'partner_id', label: 'Partner', type: 'select', required: true },
      { key: 'code', label: 'Prefixo do número', placeholder: 'REC', defaultValue: 'REC' },
      { key: 'amount', label: 'Valor mensal (R$)', type: 'number', required: true, placeholder: '0,00' },
      { key: 'due_day', label: 'Dia do vencimento', type: 'number', required: true, defaultValue: '10' },
      { key: 'start_month', label: 'Mês inicial', type: 'month', required: true, defaultValue: currentMonth },
    ],
  },
  'cash-account': {
    title: 'Novo caixa',
    endpoint: '/api/cash-accounts',
    fields: [
      { key: 'name', label: 'Nome do caixa', required: true, placeholder: 'Caixa principal' },
      { key: 'description', label: 'Descrição', placeholder: 'Operação da loja' },
      { key: 'opening_balance', label: 'Saldo inicial (R$)', type: 'number', placeholder: '0,00' },
    ],
  },
  movement: {
    title: 'Novo lançamento',
    endpoint: '/api/finance-entries',
    fields: [
      {
        key: 'type',
        label: 'Tipo',
        type: 'select',
        required: true,
        defaultValue: 'out',
        options: [
          { value: 'out', label: 'Conta a pagar' },
          { value: 'in', label: 'Conta a receber' },
        ],
      },
      { key: 'amount', label: 'Valor (R$)', type: 'number', required: true, placeholder: '0,00' },
      { key: 'description', label: 'Descrição', required: true, placeholder: 'Rolo de PLA, venda de peças…' },
      { key: 'category', label: 'Categoria', placeholder: 'Vendas, Insumos…' },
      {
        key: 'party_type',
        label: 'Vinculado a',
        type: 'select',
        required: true,
        defaultValue: 'supplier',
        options: [
          { value: 'customer', label: 'Cliente' },
          { value: 'supplier', label: 'Fornecedor' },
        ],
      },
      { key: 'party_id', label: 'Cadastro', type: 'select', required: true },
      { key: 'due_date', label: 'Vencimento', type: 'date', required: true, defaultValue: today },
      {
        key: 'cash_account_id',
        label: 'Já baixar no caixa',
        type: 'select',
        emptyLabel: 'Não, deixar em aberto',
        hint: 'Escolha o caixa só se o dinheiro já entrou ou saiu.',
      },
      {
        key: 'date',
        label: 'Data da baixa',
        type: 'date',
        required: true,
        defaultValue: today,
        visible: (values) => Boolean(values.cash_account_id),
      },
    ],
  },
  payable: {
    title: 'Nova conta a pagar',
    endpoint: '/api/payables',
    fields: [
      { key: 'description', label: 'Descrição', required: true, placeholder: 'Energia de dezembro' },
      { key: 'supplier_id', label: 'Fornecedor', type: 'select', required: true },
      { key: 'amount', label: 'Valor (R$)', type: 'number', required: true, placeholder: '0,00' },
      { key: 'due_date', label: 'Vencimento', type: 'date', required: true, defaultValue: today },
      { key: 'category', label: 'Categoria', placeholder: 'Contas fixas, Serviços…' },
      { key: 'notes', label: 'Observações' },
    ],
  },
  company: {
    title: 'Novo cliente',
    endpoint: '/api/companies',
    fields: [
      { key: 'name', label: 'Nome do cliente', required: true, placeholder: 'BrightWave ou Ana Souza' },
      {
        key: 'phone',
        label: 'Telefone / WhatsApp',
        type: 'tel',
        placeholder: '(11) 99999-0000',
        hint: 'Com DDD. Usado no atalho do WhatsApp no orçamento.',
      },
      { key: 'email', label: 'E-mail', type: 'email', placeholder: 'contato@cliente.com' },
      { key: 'address', label: 'Endereço', placeholder: 'Rua, número, bairro, cidade - UF' },
      { key: 'description', label: 'Observações', placeholder: 'Cliente de prototipagem' },
    ],
  },
  supplier: {
    title: 'Novo fornecedor',
    endpoint: '/api/suppliers',
    fields: [
      { key: 'name', label: 'Nome do fornecedor', required: true, placeholder: 'Filamentos Sul' },
      { key: 'contact_person', label: 'Contato', placeholder: 'Ana Souza' },
      { key: 'email', label: 'E-mail', placeholder: 'contato@fornecedor.com' },
      { key: 'phone', label: 'Telefone', placeholder: '(11) 99999-0000' },
      { key: 'payment_terms', label: 'Condição de pagamento', placeholder: '30 dias' },
    ],
  },
  production: {
    title: 'Novo job de impressão',
    endpoint: '/api/print-jobs',
    fields: [
      { key: 'product_id', label: 'Produto (opcional)', type: 'select' },
      { key: 'name', label: 'Nome do job', required: true, placeholder: 'Suporte de drone' },
      {
        key: 'stage',
        label: 'Fase de produção',
        type: 'select',
        defaultValue: 'pending',
        options: JOB_STAGES.map((stage) => ({ value: stage.key, label: stage.label })),
      },
      { key: 'due_at', label: 'Prazo', type: 'date' },
      { key: 'printer', label: 'Impressora', placeholder: 'A1 Mini' },
      { key: 'material_id', label: 'Filamento', type: 'select' },
      { key: 'filament_used', label: 'Filamento usado (g)', type: 'number', placeholder: '120' },
      { key: 'cost_price', label: 'Custo de produção (R$)', type: 'number', placeholder: '0,00' },
      { key: 'sell_price', label: 'Preço de venda (R$)', type: 'number', placeholder: '0,00' },
    ],
  },
  inventory: {
    title: 'Novo filamento',
    endpoint: '/api/materials',
    fields: [
      {
        key: 'name',
        label: 'Nome do filamento',
        placeholder: 'Volt PLA Matte Preto',
        autoValue: defaultFilamentName,
        hint: 'Em branco, vira marca + tipo + acabamento + cor.',
      },
      { key: 'brand', label: 'Marca', placeholder: 'Volt' },
      {
        key: 'filament_type',
        label: 'Tipo',
        type: 'select',
        defaultValue: 'PLA',
        options: FILAMENT_TYPES.map((type) => ({ value: type, label: type })),
      },
      {
        key: 'finish',
        label: 'Acabamento',
        type: 'select',
        defaultValue: 'comum',
        options: FILAMENT_FINISHES,
      },
      { key: 'color_name', label: 'Nome da cor', placeholder: 'Preto' },
      { key: 'color_hex', label: 'Cor (hexadecimal)', type: 'color', defaultValue: '#1C1C1C' },
      { key: 'spool_weight_g', label: 'Peso do rolo (g)', type: 'number', placeholder: '1000' },
      { key: 'spool_price', label: 'Preço do rolo (R$)', type: 'number', placeholder: '89,90' },
      {
        key: 'cost_per_unit',
        label: 'Custo por grama (R$)',
        type: 'number',
        computed: spoolCostPerGram,
        placeholder: 'Calculado: preço ÷ peso',
        hint: 'Calculado sozinho: preço do rolo ÷ peso do rolo.',
      },
      { key: 'current_stock', label: 'Estoque atual (g)', type: 'number', placeholder: '1000' },
      { key: 'minimum_stock', label: 'Estoque mínimo (g)', type: 'number', placeholder: '200' },
      {
        key: 'reorder_point',
        label: 'Ponto de pedido (g)',
        type: 'number',
        placeholder: '500',
        hint: 'Avisa que é hora de comprar, antes de chegar ao mínimo.',
      },
    ],
  },
  aggregate: {
    title: 'Novo item agregado',
    endpoint: '/api/materials',
    fields: [
      { key: 'name', label: 'Nome do item', required: true, placeholder: 'Argola dourada 25 mm' },
      { key: 'unit', label: 'Unidade', defaultValue: 'un', placeholder: 'un' },
      { key: 'current_stock', label: 'Estoque atual', type: 'number', placeholder: '0' },
      { key: 'minimum_stock', label: 'Estoque mínimo', type: 'number', placeholder: '10' },
      {
        key: 'reorder_point',
        label: 'Ponto de pedido',
        type: 'number',
        placeholder: '25',
        hint: 'Avisa que é hora de comprar, antes de chegar ao mínimo.',
      },
      { key: 'maximum_stock', label: 'Estoque máximo', type: 'number', placeholder: '100' },
      { key: 'cost_per_unit', label: 'Custo por unidade (R$)', type: 'number', placeholder: '0,20' },
      { key: 'supplier', label: 'Fornecedor', placeholder: 'Nome do fornecedor' },
      { key: 'location', label: 'Localização', placeholder: 'Caixa A3' },
    ],
  },
  supply: {
    title: 'Novo insumo',
    endpoint: '/api/materials',
    fields: [
      {
        key: 'name',
        label: 'Nome do insumo',
        required: true,
        placeholder: 'Tinta spray, primer, lixa d\'água, cola…',
      },
      {
        key: 'supply_group',
        label: 'Uso',
        type: 'select',
        required: true,
        defaultValue: 'finishing',
        options: SUPPLY_GROUPS.map((group) => ({
          value: group.value,
          label: `${group.label} (${group.examples})`,
        })),
      },
      { key: 'color_name', label: 'Cor', placeholder: 'Preto fosco (opcional)' },
      { key: 'brand', label: 'Marca', placeholder: 'Colorgin (opcional)' },
      {
        key: 'spec',
        label: 'Especificação',
        placeholder: '400 ml, grão 400, nº 6, 20 g…',
        hint: 'Volume, grão, número ou modelo: o que diferencia dois itens de mesmo nome.',
      },
      {
        key: 'unit',
        label: 'Unidade',
        required: true,
        defaultValue: 'un',
        placeholder: 'un, lata, folha, frasco, ml…',
        hint: 'Use a mesma unidade na compra e no uso (ex.: lata, ou ml se for usar aos poucos).',
      },
      { key: 'current_stock', label: 'Estoque atual', type: 'number', placeholder: '0' },
      {
        key: 'minimum_stock',
        label: 'Avisar quando chegar a',
        type: 'number',
        defaultValue: '1',
        placeholder: '1',
        hint: 'Estoque mínimo: no mínimo ou abaixo, o insumo aparece como “Repor” no Estoque e no Painel.',
      },
      {
        key: 'reorder_point',
        label: 'Ponto de pedido',
        type: 'number',
        placeholder: '3',
        hint: 'Opcional: avisa que é hora de comprar, antes de chegar ao mínimo.',
      },
      { key: 'cost_per_unit', label: 'Custo por unidade (R$)', type: 'number', placeholder: '0,00' },
      { key: 'supplier', label: 'Onde comprar', placeholder: 'Loja ou fornecedor' },
      { key: 'location', label: 'Localização', placeholder: 'Armário de pintura' },
    ],
  },
  'supply-usage': {
    title: 'Registrar uso de insumo',
    endpoint: '/api/materials',
    fields: [
      { key: 'material_id', label: 'Insumo', type: 'select', required: true },
      { key: 'quantity', label: 'Quantidade usada', type: 'number', required: true, placeholder: '1' },
      { key: 'used_at', label: 'Data', type: 'date', defaultValue: today },
      { key: 'notes', label: 'Para quê', placeholder: 'Pintura do lote 12 (opcional)' },
    ],
  },
  'material-lot': {
    title: 'Nova compra (lote)',
    endpoint: '/api/material-lots',
    fields: [
      { key: 'material_id', label: 'Material', type: 'select', required: true },
      { key: 'code', label: 'Código do lote', placeholder: 'PLA-PRT-01' },
      { key: 'supplier_id', label: 'Fornecedor', type: 'select' },
      { key: 'quantity', label: 'Quantidade comprada', type: 'number', required: true, placeholder: '1000' },
      { key: 'total_cost', label: 'Valor da compra (R$)', type: 'number', required: true, placeholder: '0,00' },
      { key: 'purchased_at', label: 'Data da compra', type: 'date', defaultValue: today },
      {
        key: 'status',
        label: 'Situação da entrega',
        type: 'select',
        required: true,
        defaultValue: 'ordered',
        options: [
          { value: 'ordered', label: 'Aguardando chegada (pedido)' },
          { value: 'received', label: 'Já chegou (entra no estoque agora)' },
        ],
      },
      {
        key: 'expected_at',
        label: 'Previsão de chegada',
        type: 'date',
        visible: (values) => values.status === 'ordered',
        hint: 'Enquanto aguarda, o material não soma no estoque nem pode ser consumido.',
      },
      {
        key: 'payment_mode',
        label: 'Lançar no financeiro',
        type: 'select',
        required: true,
        defaultValue: 'pending',
        options: [
          { value: 'pending', label: 'Conta a pagar (com vencimento)' },
          { value: 'paid', label: 'Conta a pagar já baixada no caixa' },
          { value: 'none', label: 'Não lançar (só estoque)' },
        ],
      },
      {
        key: 'cash_account_id',
        label: 'Pago pelo caixa',
        type: 'select',
        required: true,
        visible: (values) => values.payment_mode === 'paid',
      },
      {
        key: 'due_date',
        label: 'Vencimento',
        type: 'date',
        required: true,
        visible: (values) => values.payment_mode === 'pending',
        hint: 'Fica em Financeiro › A pagar e só sai do caixa quando você der baixa.',
      },
      { key: 'notes', label: 'Observações', placeholder: 'Compra promocional' },
    ],
  },
}

function CreateModal({
  configKey,
  partyOptions,
  accountOptions,
  companyOptions,
  materialOptions,
  filamentOptions,
  productOptions,
  products,
  printers,
  initialValues,
  title,
  onClose,
  onCreate,
}: {
  configKey: CreateKey
  partyOptions: { customer: { value: string; label: string }[]; supplier: { value: string; label: string }[] }
  accountOptions: { value: string; label: string }[]
  companyOptions: { value: string; label: string }[]
  materialOptions: { value: string; label: string; unit?: string; category?: string; supply?: boolean }[]
  filamentOptions: { value: string; label: string }[]
  productOptions: { value: string; label: string }[]
  products: Product[]
  printers: string[]
  initialValues?: Record<string, string>
  title?: string
  onClose: () => void
  onCreate: (values: Record<string, string>) => Promise<void>
}) {
  const config = CREATE[configKey]
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      config.fields.map((field) => [field.key, initialValues?.[field.key] ??
          (typeof field.defaultValue === 'function' ? field.defaultValue() : field.defaultValue) ??
          '']),
    ),
  )
  const [busy, setBusy] = useState(false)
  // Nova fatura: à vista ou parcelado (entrada + parcelas).
  const [plan, setPlan] = useState<PlanDraft>(emptyPlan)
  const [error, setError] = useState('')

  function optionsFor(field: Field) {
    if (field.key === 'partner_id') return companyOptions
    if (field.key === 'cash_account_id') return accountOptions
    if (field.key === 'material_id')
      return configKey === 'production'
        ? filamentOptions
        : configKey === 'supply-usage'
          ? materialOptions.filter((option) => option.supply)
          : materialOptions
    if (field.key === 'supplier_id') return partyOptions.supplier
    if (field.key === 'product_id') return productOptions
    if (field.key === 'party_id')
      return values.party_type === 'supplier' ? partyOptions.supplier : partyOptions.customer
    return field.options ?? []
  }

  // Choosing a product fills the job with the price its latest version defined.
  function selectValue(field: Field, value: string) {
    if (field.key === 'product_id') {
      const product = products.find((item) => item.id === value) ?? null
      setValues((previous) => ({
        ...previous,
        product_id: value,
        ...(product
          ? {
              name: previous.name?.trim() ? previous.name : product.name,
              material_id: product.materialId ?? previous.material_id ?? '',
              filament_used: product.weightG ? numberText(product.weightG) : previous.filament_used,
              cost_price: numberText(product.costPrice),
              sell_price: numberText(product.sellPrice),
            }
          : {}),
      }))
      return
    }
    setValues((previous) => ({
      ...previous,
      [field.key]: value,
      ...(field.key === 'party_type' ? { party_id: '' } : {}),
      // Conta a pagar costuma ser de fornecedor; a receber, de cliente.
      ...(configKey === 'movement' && field.key === 'type'
        ? { party_type: value === 'in' ? 'customer' : 'supplier', party_id: '' }
        : {}),
    }))
  }

  const missingParty =
    configKey === 'movement' && optionsFor({ key: 'party_id', label: '' }).length === 0
  const missingCompany =
    (configKey === 'invoices' || configKey === 'recurring') && companyOptions.length === 0

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await onCreate(
        configKey === 'invoices'
          ? { ...values, __plan: JSON.stringify(plan) }
          : values,
      )
      onClose()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível salvar.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Overlay onClose={onClose} busy={busy}>
      <form className="modal" onSubmit={submit}>
        <div className="modal-head">
          <h2>{title ?? config.title}</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Fechar">
            <Icon name="close" size={15} />
          </button>
        </div>
        {config.fields
          .filter((field) => !field.visible || field.visible(values))
          // Campos escondidos na edição (ex.: saldo, que só muda por ajuste com motivo).
          .filter((field) => !(initialValues?.__hide ?? '').split(',').includes(field.key))
          .map((field) => {
          const options = optionsFor(field)
          const selectedMaterial =
            configKey === 'material-lot' || configKey === 'supply-usage'
              ? materialOptions.find((option) => option.value === values.material_id)
              : null
          const label =
            field.key === 'quantity' && selectedMaterial?.unit
              ? `${field.label} (${selectedMaterial.unit})`
              : field.label
          return (
            <label className="field" key={field.key}>
              <span>{label}</span>
              {field.type === 'select' ? (
                <select
                  value={values[field.key] ?? ''}
                  required={field.required}
                  onChange={(event) => selectValue(field, event.target.value)}
                >
                  <option value="">{field.emptyLabel ?? 'Selecione…'}</option>
                  {options.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              ) : field.type === 'color' ? (
                <span className="color-field">
                  <input
                    type="color"
                    value={values[field.key] || '#1C1C1C'}
                    onChange={(event) =>
                      setValues((previous) => ({
                        ...previous,
                        [field.key]: event.target.value.toUpperCase(),
                      }))
                    }
                    aria-label={field.label}
                  />
                  <input
                    type="text"
                    value={values[field.key] ?? ''}
                    placeholder="#1C1C1C"
                    onChange={(event) =>
                      setValues((previous) => ({ ...previous, [field.key]: event.target.value }))
                    }
                  />
                </span>
              ) : field.computed ? (
                <input
                  type="text"
                  readOnly
                  tabIndex={-1}
                  className="computed"
                  placeholder={field.placeholder}
                  value={field.computed(values)}
                />
              ) : (
                <input
                  type={
                    field.type === 'number'
                      ? 'text'
                      : field.type === 'date'
                        ? 'date'
                        : field.type === 'month'
                          ? 'month'
                          : field.type === 'tel' || field.type === 'email'
                            ? field.type
                            : 'text'
                  }
                  inputMode={field.type === 'number' ? 'decimal' : undefined}
                  list={field.key === 'printer' ? 'known-printers' : undefined}
                  maxLength={field.key === 'printer' ? 80 : undefined}
                  required={field.required}
                  placeholder={(field.autoValue && field.autoValue(values)) || field.placeholder}
                  value={values[field.key] ?? ''}
                  onChange={(event) =>
                    setValues((previous) => ({ ...previous, [field.key]: event.target.value }))
                  }
                />
              )}
              {field.key === 'printer' && (
                <datalist id="known-printers">
                  {printers.map((name) => (
                    <option key={name} value={name} />
                  ))}
                </datalist>
              )}
              {field.hint && <p className="modal-hint">{field.hint}</p>}
              {field.key === 'partner_id' && options.length === 0 && (
                <p className="modal-hint">
                  Nenhum cliente cadastrado. Crie um cliente no CRM ou use "+ Cliente" na tela Caixa.
                </p>
              )}
              {field.key === 'party_id' && options.length === 0 && (
                <p className="modal-hint">
                  {values.party_type === 'supplier'
                    ? 'Nenhum fornecedor cadastrado. Use o botão "+ Fornecedor" na página Caixa.'
                    : 'Nenhum cliente cadastrado. Use o botão "+ Cliente" na página Caixa.'}
                </p>
              )}
            </label>
          )
        })}
        {configKey === 'invoices' && (
          <InstallmentPlanFields
            total={toNumber(values.total ?? '')}
            draft={plan}
            onChange={(next) => {
              setPlan(next)
              setValues((previous) => ({ ...previous, __plan_mode: next.mode }))
            }}
          />
        )}
        {error && (
          <p className="modal-error" role="alert">
            {error}
          </p>
        )}
        <div className="modal-foot">
          <button type="button" className="ghost" onClick={onClose}>
            Cancelar
          </button>
          <button
            type="submit"
            className="primary"
            disabled={busy || missingParty || missingCompany}
          >
            {busy ? 'Salvando…' : 'Salvar'}
          </button>
        </div>
      </form>
    </Overlay>
  )
}

function SettleModal({
  invoice,
  clientName,
  accounts,
  installment,
  installmentCount,
  balance,
  preset,
  onClose,
  onConfirm,
}: {
  invoice: Invoice
  clientName: string
  accounts: CashAccount[]
  // Fatura parcelada: a baixa recebe só esta parcela.
  installment?: InvoiceInstallment | null
  installmentCount?: number
  // Quanto falta receber (da parcela ou da fatura). Pode receber menos: o resto fica em aberto.
  balance: number
  preset?: SettlePreset
  onClose: () => void
  onConfirm: (accountId: string, date: string, amount: number) => Promise<void>
}) {
  const [accountId, setAccountId] = useState(preset?.accountId ?? accounts[0]?.id ?? '')
  const [date, setDate] = useState(preset ? localDate(preset.date) : today())
  const [amountText, setAmountText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const amount = amountText.trim() ? toNumber(amountText) : balance
  const partial = amount > 0 && amount < balance - 0.005

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy || !accountId) return
    if (!(amount > 0)) return setError('Informe um valor recebido maior que zero.')
    if (amount > balance + 0.005) return setError(`O valor passa do que falta receber: ${brl(balance)}.`)
    setBusy(true)
    setError('')
    try {
      await onConfirm(accountId, date, amount)
      onClose()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível baixar a fatura.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Overlay onClose={onClose} busy={busy}>
      <form className="modal" onSubmit={submit}>
        <div className="modal-head">
          <h2>Baixar conta a receber</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Fechar">
            <Icon name="close" size={15} />
          </button>
        </div>
        <div className="settle-summary">
          <span>
            <small>Fatura</small>
            <strong># {invoice.number}</strong>
          </span>
          <span>
            <small>Recebido de</small>
            <strong>{clientName}</strong>
          </span>
          {installment && (
            <span>
              <small>Parcela</small>
              <strong>{installmentLabel(installment, installmentCount ?? 1)}</strong>
            </span>
          )}
          <span>
            <small>Falta receber</small>
            <strong>{brl(balance)}</strong>
          </span>
        </div>
        <label className="field">
          <span>Valor recebido (R$)</span>
          <input
            inputMode="decimal"
            placeholder={balance.toFixed(2).replace('.', ',')}
            value={amountText}
            onChange={(event) => setAmountText(event.target.value)}
          />
        </label>
        <label className="field">
          <span>Caixa de destino</span>
          <select value={accountId} onChange={(event) => setAccountId(event.target.value)} required>
            {accounts.map((account) => (
              <option key={account.id} value={account.id}>
                {account.name}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Data da baixa</span>
          <input type="date" value={date} onChange={(event) => setDate(event.target.value)} required />
        </label>
        <p className="modal-hint">
          {partial
            ? `Recebimento parcial: entra ${brl(amount)} no caixa e ${brl(balance - amount)} continua em aberto ${installment ? 'nesta parcela' : 'na fatura'}.`
            : installment
              ? `A baixa cria uma entrada de ${brl(amount)} no caixa selecionado. A fatura fica paga quando todas as parcelas forem recebidas.`
              : `A baixa cria uma entrada de ${brl(amount)} no caixa selecionado e quita a fatura.`}
        </p>
        {error && (
          <p className="modal-error" role="alert">
            {error}
          </p>
        )}
        <div className="modal-foot">
          <button type="button" className="ghost" onClick={onClose}>
            Cancelar
          </button>
          <button type="submit" className="primary" disabled={busy || !accountId}>
            {busy ? 'Baixando…' : 'Confirmar baixa'}
          </button>
        </div>
      </form>
    </Overlay>
  )
}

const FINANCE_KIND: Record<FinanceRow['kind'], string> = {
  invoice: 'Baixa de conta a receber',
  payable: 'Baixa de conta a pagar',
  movement: 'Lançamento antigo, sem conta vinculada',
}

const LOT_STATUS: Record<MaterialLot['status'], { label: string; tone: string }> = {
  ordered: { label: 'Aguardando chegada', tone: 'unpaid' },
  received: { label: 'Recebido', tone: 'paid' },
  depleted: { label: 'Esgotado', tone: 'overdue' },
  cancelled: { label: 'Cancelado', tone: 'overdue' },
}

const dayInput = (value: number | null | undefined) => localDate(value || new Date())

const startOfToday = () => {
  const now = new Date()
  return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
}

function payableState(payable: Pick<Payable, 'status' | 'dueDate'>) {
  if (payable.status === 'paid') return { label: 'Pago', tone: 'paid' }
  if (payable.status === 'cancelled') return { label: 'Cancelado', tone: 'draft' }
  if (payable.dueDate && payable.dueDate < startOfToday()) return { label: 'Vencido', tone: 'overdue' }
  return { label: 'A pagar', tone: 'unpaid' }
}

function lotFinanceLabel(lot: MaterialLot) {
  if (!lot.payableId || !lot.payableStatus) return 'Não lançado no financeiro'
  if (lot.payableStatus === 'paid') return 'Pago'
  if (lot.payableStatus === 'cancelled') return 'Cancelado no financeiro'
  return `A pagar · vence ${dateLabel(lot.payableDueDate)}`
}

function ReceiveLotModal({
  lot,
  onClose,
  onConfirm,
}: {
  lot: MaterialLot
  onClose: () => void
  onConfirm: (values: { quantity: number; totalCost: number; date: string }) => Promise<void>
}) {
  const [quantity, setQuantity] = useState(numberText(lot.quantity))
  const [totalCost, setTotalCost] = useState(numberText(lot.totalCost))
  const [date, setDate] = useState(today())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const cost = toNumber(totalCost || '0')
  const changed = Math.abs(cost - lot.totalCost) > 0.004

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await onConfirm({ quantity: toNumber(quantity || '0'), totalCost: cost, date })
      onClose()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível receber o pedido.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Overlay onClose={onClose} busy={busy}>
      <form className="modal" onSubmit={submit}>
        <div className="modal-head">
          <h2>Receber pedido</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Fechar">
            <Icon name="close" size={15} />
          </button>
        </div>
        <div className="settle-summary">
          <span>
            <small>Lote</small>
            <strong>{lot.code}</strong>
          </span>
          <span>
            <small>Material</small>
            <strong>{lot.materialName ?? 'Material removido'}</strong>
          </span>
          <span>
            <small>Pedido</small>
            <strong>
              {qty(lot.quantity)} {lot.unit} · {brl(lot.totalCost)}
            </strong>
          </span>
        </div>
        <label className="field">
          <span>Quantidade que chegou ({lot.unit})</span>
          <input
            type="text"
            inputMode="decimal"
            required
            value={quantity}
            onChange={(event) => setQuantity(event.target.value)}
          />
        </label>
        <label className="field">
          <span>Valor final da compra (R$)</span>
          <input
            type="text"
            inputMode="decimal"
            required
            value={totalCost}
            onChange={(event) => setTotalCost(event.target.value)}
          />
        </label>
        <label className="field">
          <span>Data de chegada</span>
          <input type="date" value={date} onChange={(event) => setDate(event.target.value)} required />
        </label>
        <p className="modal-hint">
          A quantidade entra no estoque agora.
          {changed && lot.payableId
            ? ` O lançamento no financeiro passa de ${brl(lot.totalCost)} para ${brl(cost)}.`
            : ''}
        </p>
        {error && (
          <p className="modal-error" role="alert">
            {error}
          </p>
        )}
        <div className="modal-foot">
          <button type="button" className="ghost" onClick={onClose}>
            Cancelar
          </button>
          <button type="submit" className="primary" disabled={busy}>
            {busy ? 'Salvando…' : 'Confirmar chegada'}
          </button>
        </div>
      </form>
    </Overlay>
  )
}

function CancelLotModal({
  lot,
  onClose,
  onConfirm,
}: {
  lot: MaterialLot
  onClose: () => void
  onConfirm: () => Promise<void>
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const effect =
    lot.payableStatus === 'paid'
      ? `O valor pago (${brl(lot.totalCost)}) volta como estorno (entrada) no mesmo caixa.`
      : lot.payableStatus === 'open'
        ? 'A conta a pagar deste pedido é cancelada.'
        : 'Nada é lançado no financeiro.'

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await onConfirm()
      onClose()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível cancelar o pedido.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Overlay onClose={onClose} busy={busy}>
      <form className="modal" onSubmit={submit}>
        <div className="modal-head">
          <h2>Cancelar pedido</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Fechar">
            <Icon name="close" size={15} />
          </button>
        </div>
        <p className="modal-hint">
          O lote {lot.code} ({lot.materialName ?? 'material removido'}) fica como cancelado e nunca
          entra no estoque. {effect}
        </p>
        {error && (
          <p className="modal-error" role="alert">
            {error}
          </p>
        )}
        <div className="modal-foot">
          <button type="button" className="ghost" onClick={onClose}>
            Voltar
          </button>
          <button type="submit" className="danger" disabled={busy}>
            {busy ? 'Cancelando…' : 'Cancelar pedido'}
          </button>
        </div>
      </form>
    </Overlay>
  )
}

function PayPayableModal({
  payable,
  accounts,
  preset,
  onClose,
  onConfirm,
}: {
  payable: Payable
  accounts: CashAccount[]
  preset?: SettlePreset
  onClose: () => void
  onConfirm: (accountId: string, date: string) => Promise<void>
}) {
  const [accountId, setAccountId] = useState(preset?.accountId ?? accounts[0]?.id ?? '')
  const [date, setDate] = useState(preset ? localDate(preset.date) : today())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy || !accountId) return
    setBusy(true)
    setError('')
    try {
      await onConfirm(accountId, date)
      onClose()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível registrar o pagamento.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Overlay onClose={onClose} busy={busy}>
      <form className="modal" onSubmit={submit}>
        <div className="modal-head">
          <h2>Baixar conta a pagar</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Fechar">
            <Icon name="close" size={15} />
          </button>
        </div>
        <div className="settle-summary">
          <span>
            <small>Conta</small>
            <strong>{payable.description}</strong>
          </span>
          <span>
            <small>Fornecedor</small>
            <strong>{payable.supplierName ?? '—'}</strong>
          </span>
          <span>
            <small>Valor</small>
            <strong>{brl(payable.amount)}</strong>
          </span>
        </div>
        <label className="field">
          <span>Pago pelo caixa</span>
          <select value={accountId} onChange={(event) => setAccountId(event.target.value)} required>
            {accounts.map((account) => (
              <option key={account.id} value={account.id}>
                {account.name}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Data do pagamento</span>
          <input type="date" value={date} onChange={(event) => setDate(event.target.value)} required />
        </label>
        <p className="modal-hint">
          Cria uma saída de {brl(payable.amount)} no caixa selecionado e marca a conta como paga.
        </p>
        {error && (
          <p className="modal-error" role="alert">
            {error}
          </p>
        )}
        <div className="modal-foot">
          <button type="button" className="ghost" onClick={onClose}>
            Cancelar
          </button>
          <button type="submit" className="primary" disabled={busy || !accountId}>
            {busy ? 'Baixando…' : 'Confirmar baixa'}
          </button>
        </div>
      </form>
    </Overlay>
  )
}

// Aviso de insumos no mínimo ou abaixo (Painel e aba Insumos do Estoque).
function SupplyAlert({ supplies, onOpen }: { supplies: Material[]; onOpen?: () => void }) {
  const names = supplies
    .slice(0, 4)
    .map(
      (material) =>
        `${material.name}${material.colorName ? ` ${material.colorName}` : ''} (${qty(material.currentStock)} ${material.unit})`,
    )
    .join(', ')
  const rest = supplies.length - 4
  return (
    <div className="supply-alert" role="note">
      <Icon name="warn" size={16} />
      <p>
        <strong>
          {supplies.length === 1
            ? '1 insumo precisa de reposição'
            : `${supplies.length} insumos precisam de reposição`}
        </strong>
        <span>
          {names}
          {rest > 0 ? ` e mais ${rest}` : ''}
        </span>
      </p>
      {onOpen && (
        <button type="button" className="tiny-btn" onClick={onOpen}>
          Ver insumos
        </button>
      )}
    </div>
  )
}

type DeleteTarget =
  | { kind: 'invoice'; invoice: Invoice }
  | { kind: 'movement'; movement: CashMovement }
  | { kind: 'movements'; movements: CashMovement[] }
  | { kind: 'recurring'; recurring: RecurringInvoice }
  | { kind: 'quote'; quote: Quote }
  | { kind: 'product'; product: Product }
  | { kind: 'campaign'; campaign: ProductCampaign }
  | { kind: 'material'; material: Material }
  | { kind: 'material-usage'; usage: MaterialUsage }
  | { kind: 'material-lot'; lot: MaterialLot }

function ConfirmDeleteModal({
  title,
  confirmLabel,
  summary,
  hint,
  onClose,
  onConfirm,
  word: expected = 'apagar',
  busyLabel = 'Excluindo…',
  tone = 'danger',
}: {
  title: string
  confirmLabel: string
  summary: { label: string; value: string }[]
  hint: ReactNode
  onClose: () => void
  onConfirm: (confirmation: string) => Promise<void>
  word?: string
  busyLabel?: string
  tone?: 'danger' | 'primary'
}) {
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const confirmed = typed.trim().toLowerCase() === expected.toLowerCase()

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!confirmed || busy) return
    setBusy(true)
    setError('')
    try {
      await onConfirm(expected)
      onClose()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível concluir.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Overlay onClose={onClose} busy={busy}>
      <form className="modal" onSubmit={submit}>
        <div className="modal-head">
          <h2>{title}</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Fechar">
            <Icon name="close" size={15} />
          </button>
        </div>
        <div className="settle-summary">
          {summary.map((row) => (
            <span key={row.label}>
              <small>{row.label}</small>
              <strong>{row.value}</strong>
            </span>
          ))}
        </div>
        <p className="modal-hint">{hint}</p>
        <label className="field">
          <span>
            Escreva <strong>{expected}</strong> para confirmar
          </span>
          <input
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
            placeholder={expected}
            autoFocus
            autoComplete="off"
            spellCheck={false}
          />
        </label>
        {error && (
          <p className="modal-error" role="alert">
            {error}
          </p>
        )}
        <div className="modal-foot">
          <button type="button" className="ghost" onClick={onClose}>
            Cancelar
          </button>
          <button type="submit" className={tone} disabled={!confirmed || busy}>
            {busy ? busyLabel : confirmLabel}
          </button>
        </div>
      </form>
    </Overlay>
  )
}

type QuoteDraftItem = {
  id: string
  productId: string
  description: string
  quantity: string
  unitPrice: string
  // Peças do estoque de prontos (texto do campo; vazio = nenhuma).
  fromStock: string
  // Desconto do item em % (texto do campo; vazio = sem desconto).
  discountPct: string
}

/** Desconto do item do orçamento, em %, limitado a 0–100. */
const quoteDiscount = (raw: string | number | undefined) =>
  Math.min(Math.max(typeof raw === 'number' ? raw : toNumber(raw || '0'), 0), 100)

/** Valor do item já com o desconto: quantidade × unitário × (1 − desc/100). */
const quoteDraftItemTotal = (item: QuoteDraftItem) =>
  toNumber(item.quantity || '0') *
  toNumber(item.unitPrice || '0') *
  (1 - quoteDiscount(item.discountPct) / 100)

function QuoteItemsEditor({
  items,
  setItems,
  products,
  title = 'Itens do orçamento',
  stock = {},
}: {
  items: QuoteDraftItem[]
  setItems: React.Dispatch<React.SetStateAction<QuoteDraftItem[]>>
  products: Product[]
  title?: string
  // Peças prontas que este orçamento pode usar, por produto.
  stock?: Record<string, number>
}) {
  const gross = items.reduce(
    (sum, item) => sum + toNumber(item.quantity || '0') * toNumber(item.unitPrice || '0'),
    0,
  )
  const total = items.reduce((sum, item) => sum + quoteDraftItemTotal(item), 0)

  function updateItem(id: string, patch: Partial<QuoteDraftItem>) {
    setItems((previous) => previous.map((item) => (item.id === id ? { ...item, ...patch } : item)))
  }

  function pickProduct(id: string, productId: string) {
    const product = products.find((item) => item.id === productId)
    const row = items.find((item) => item.id === id)
    // Com peça pronta disponível, já sugere tirar do estoque (dá para mudar).
    const free = productId ? stock[productId] ?? 0 : 0
    const wanted = toNumber(row?.quantity || '1') || 1
    updateItem(id, {
      productId,
      fromStock: free > 0 ? numberText(Math.min(free, wanted)) : '',
      ...(product
        ? { description: product.name, unitPrice: numberText(product.sellPrice) }
        : {}),
    })
  }

  return (
    <div className="quote-items">
      <span className="calc-lines-head">{title}</span>
      {items.length > 0 && (
        <div className="quote-item-row has-disc quote-edit-cols" aria-hidden="true">
          <span>Produto</span>
          <span>Descrição</span>
          <span>Qtd</span>
          <span>Unitário</span>
          <span>Desc. %</span>
          <span />
        </div>
      )}
      {items.map((item) => (
        <Fragment key={item.id}>
        <div className="quote-item-row has-disc">
          <select
            value={item.productId}
            onChange={(event) => pickProduct(item.id, event.target.value)}
            aria-label="Produto"
          >
            <option value="">Item livre</option>
            {products
              .filter((product) => product.active)
              .map((product) => (
                <option key={product.id} value={product.id}>
                  {product.name}
                </option>
              ))}
          </select>
          <input
            value={item.description}
            onChange={(event) => updateItem(item.id, { description: event.target.value })}
            placeholder="Descrição"
            aria-label="Descrição"
          />
          <input
            value={item.quantity}
            inputMode="decimal"
            onChange={(event) => updateItem(item.id, { quantity: event.target.value })}
            aria-label="Quantidade"
          />
          <input
            value={item.unitPrice}
            inputMode="decimal"
            onChange={(event) => updateItem(item.id, { unitPrice: event.target.value })}
            placeholder="Valor"
            aria-label="Valor unitário"
          />
          <input
            value={item.discountPct}
            inputMode="decimal"
            onChange={(event) => updateItem(item.id, { discountPct: event.target.value })}
            placeholder="0"
            aria-label="Desconto em %"
            title="Desconto do item em %"
          />
          <button
            type="button"
            className="calc-item-remove"
            aria-label="Remover item"
            onClick={() => setItems((previous) => previous.filter((row) => row.id !== item.id))}
          >
            ×
          </button>
        </div>
        {item.productId &&
          ((stock[item.productId] ?? 0) > 0 || toNumber(item.fromStock || '0') > 0) && (
            <QuoteItemStockLine
              available={stock[item.productId] ?? 0}
              quantity={toNumber(item.quantity || '1') || 1}
              value={item.fromStock}
              onChange={(value) => updateItem(item.id, { fromStock: value })}
            />
          )}
        </Fragment>
      ))}
      <div className="quote-items-foot">
        <button
          type="button"
          className="tiny-btn"
          onClick={() =>
            setItems((previous) => [
              ...previous,
              { id: `qi-${Date.now()}`, productId: '', description: '', quantity: '1', unitPrice: '', fromStock: '', discountPct: '' },
            ])
          }
        >
          + Adicionar item
        </button>
        <span className="quote-items-total">
          {gross - total > 0.004 && (
            <small>
              {brl(gross)} − desconto {brl(gross - total)}
            </small>
          )}
          <strong>{brl(total)}</strong>
        </span>
      </div>
    </div>
  )
}

function QuoteModal({
  quote,
  initialItems,
  companyOptions,
  initialPartnerId,
  products,
  finishedStock,
  onClose,
  onSave,
}: {
  quote: Quote | null
  initialItems: QuoteItem[]
  companyOptions: { value: string; label: string }[]
  initialPartnerId?: string | null
  products: Product[]
  finishedStock: FinishedStockItem[]
  onClose: () => void
  onSave: (payload: {
    number: string
    partner_id: string
    valid_until: number | null
    notes: string
    items: {
      product_id: string
      description: string
      quantity: number
      unit_price: number
      from_stock: number
      discount_pct: number
    }[]
  }) => Promise<void>
}) {
  const [number, setNumber] = useState(quote?.number ?? '')
  const [companyId, setCompanyId] = useState(quote?.partnerId ?? initialPartnerId ?? '')
  const [validUntil, setValidUntil] = useState(
    quote?.validUntil ? localDate(quote.validUntil) : '',
  )
  const [notes, setNotes] = useState(quote?.notes ?? '')
  const [items, setItems] = useState<QuoteDraftItem[]>(() =>
    initialItems.length
      ? initialItems.map((item) => ({
          id: item.id,
          productId: item.productId ?? '',
          description: item.description,
          quantity: numberText(item.quantity),
          unitPrice: numberText(item.unitPrice),
          fromStock: item.fromStock > 0 ? numberText(item.fromStock) : '',
          discountPct: item.discountPct > 0 ? numberText(item.discountPct) : '',
        }))
      : [{ id: `qi-${Date.now()}`, productId: '', description: '', quantity: '1', unitPrice: '', fromStock: '', discountPct: '' }],
  )
  // Orçamento já faturado ou perdido não reserva mais: só conta o disponível.
  const quoteStock = useMemo(
    () =>
      stockForQuote(
        finishedStock,
        quote && !quote.convertedInvoiceId && quote.crmStage !== 'lost' ? initialItems : [],
      ),
    [finishedStock, initialItems, quote],
  )
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy) return
    const rows = items
      .filter((item) => item.description.trim())
      .map((item) => {
        const quantity = toNumber(item.quantity || '1') || 1
        return {
          product_id: item.productId,
          description: item.description.trim(),
          quantity,
          unit_price: toNumber(item.unitPrice || '0'),
          from_stock: item.productId
            ? Math.max(0, Math.min(toNumber(item.fromStock || '0'), quantity))
            : 0,
          discount_pct: quoteDiscount(item.discountPct),
        }
      })
    setBusy(true)
    setError('')
    try {
      await onSave({
        number: number.trim(),
        partner_id: companyId,
        valid_until: validUntil ? new Date(`${validUntil}T00:00:00`).getTime() : null,
        notes: notes.trim(),
        items: rows,
      })
      onClose()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível salvar o orçamento.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Overlay onClose={onClose} busy={busy}>
      <form className="modal modal-wide" onSubmit={submit}>
        <div className="modal-head">
          <h2>{quote ? 'Editar orçamento' : 'Novo orçamento'}</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Fechar">
            <Icon name="close" size={15} />
          </button>
        </div>
        <div className="calc-grid-2">
          <label className="field">
            <span>Número</span>
            <input
              value={number}
              onChange={(event) => setNumber(event.target.value)}
              placeholder="Automático"
            />
          </label>
          <label className="field">
            <span>Cliente</span>
            <select value={companyId} onChange={(event) => setCompanyId(event.target.value)}>
              <option value="">Sem cliente</option>
              {companyOptions.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Validade</span>
            <input type="date" value={validUntil} onChange={(event) => setValidUntil(event.target.value)} />
          </label>
          <label className="field">
            <span>Observações</span>
            <input value={notes} onChange={(event) => setNotes(event.target.value)} />
          </label>
        </div>

        <QuoteItemsEditor items={items} setItems={setItems} products={products} stock={quoteStock} />

        {error && (
          <p className="modal-error" role="alert">
            {error}
          </p>
        )}
        <div className="modal-foot">
          <button type="button" className="ghost" onClick={onClose}>
            Cancelar
          </button>
          <button type="submit" className="primary" disabled={busy}>
            {busy ? 'Salvando…' : 'Salvar orçamento'}
          </button>
        </div>
      </form>
    </Overlay>
  )
}

function parseVersionInputs(raw: string): PricingInputs | null {
  try {
    const parsed = JSON.parse(raw) as Partial<PricingInputs>
    return { ...DEFAULT_PRICING_INPUTS, ...parsed }
  } catch {
    return null
  }
}

function parseVersionLines(raw: string): { key: string; label: string; value: number }[] {
  try {
    const parsed = JSON.parse(raw) as { key?: string; label?: string; value?: number }[]
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((line) => line && typeof line.label === 'string' && Number.isFinite(Number(line.value)))
      .map((line) => ({
        key: line.key ?? String(line.label),
        label: String(line.label),
        value: Number(line.value),
      }))
  } catch {
    return []
  }
}

function ProductPanel({
  product,
  versions,
  checklist,
  components,
  onActivate,
  onLoad,
  onEdit,
  onSheetSaved,
  onDeleteVersion,
  onDeleteProduct,
  onToggleActive,
  onAddChecklist,
  onUpdateChecklist,
  onDeleteChecklist,
  onRefreshKit,
  onOpenProduct,
  campaigns,
}: {
  product: Product
  versions: ProductVersion[]
  checklist: ProductChecklistItem[]
  components: ProductComponent[]
  onActivate: (product: Product, version: ProductVersion) => Promise<void>
  onLoad: (product: Product, version: ProductVersion) => void
  onEdit: (product: Product) => void
  onSheetSaved: () => Promise<void>
  onDeleteVersion: (version: ProductVersion) => Promise<void>
  onDeleteProduct: (product: Product) => void
  onToggleActive: (product: Product) => Promise<void>
  onAddChecklist: (productId: string, stage: string, label: string) => Promise<void>
  onUpdateChecklist: (
    item: ProductChecklistItem,
    patch: { stage?: string; label?: string },
  ) => Promise<void>
  onDeleteChecklist: (item: ProductChecklistItem) => Promise<void>
  onRefreshKit: (product: Product, items: KitItem[]) => void
  onOpenProduct: (productId: string) => void
  campaigns: ReactNode
}) {
  const [taskLabel, setTaskLabel] = useState('')
  const [taskStage, setTaskStage] = useState('prep')
  const [detailsId, setDetailsId] = useState('')
  const tasks = checklist.filter((item) => item.productId === product.id)

  async function submitTask() {
    const label = taskLabel.trim()
    if (!label) return
    await onAddChecklist(product.id, taskStage, label)
    setTaskLabel('')
  }
  const ordered = versions
    .filter((version) => version.productId === product.id)
    .sort((a, b) => b.version - a.version)
  const current = ordered.find((version) => version.version === product.currentVersion) ?? null
  const [aId, setAId] = useState('')
  const [bId, setBId] = useState('')
  const versionA = ordered.find((version) => version.id === aId) ?? ordered[1] ?? ordered[0] ?? null
  const versionB = ordered.find((version) => version.id === bId) ?? ordered[0] ?? null
  const resultA = versionA ? parseVersionInputs(versionA.inputs) : null
  const resultB = versionB ? parseVersionInputs(versionB.inputs) : null
  const pricingA = resultA ? computePricing(resultA) : null
  const pricingB = resultB ? computePricing(resultB) : null

  // Versions store the composition that was actually saved; inputs are only a
  // fallback for rows created before the breakdown existed.
  const storedA = versionA ? parseVersionLines(versionA.costBreakdown) : []
  const storedB = versionB ? parseVersionLines(versionB.costBreakdown) : []
  const linesA = storedA.length ? storedA : (pricingA?.lines ?? [])
  const linesB = storedB.length ? storedB : (pricingB?.lines ?? [])

  const labels = new Map<string, string>()
  for (const line of [...linesA, ...linesB]) {
    labels.set(line.key, line.label)
  }
  const keys = Array.from(labels.keys())
  const priceOf = (lines: typeof linesA, key: string) =>
    lines.find((line) => line.key === key)?.value ?? 0
  const variation = (from: number, to: number) =>
    from === 0 ? (to === 0 ? 0 : 100) : ((to - from) / Math.abs(from)) * 100

  return (
    <>
      <div className="detail-head">
        <div>
          <small className="kicker">{product.isKit ? 'Kit' : 'Produto'}</small>
          <h3>{product.name}</h3>
          <div className="product-head-actions">
            <span className="chip-light">
              v{product.currentVersion} vigente{product.active ? '' : ' · inativo'}
            </span>
            <button
              className="pay-btn"
              disabled={!current}
              title={
                product.isKit
                  ? 'Abre os produtos e o preço do kit; salvar cria uma nova versão'
                  : 'Abre os dados e custos da versão vigente; salvar cria uma nova versão'
              }
              onClick={() => onEdit(product)}
            >
              {product.isKit ? 'Editar kit' : 'Editar produto'}
            </button>
          </div>
          {product.description && <p className="product-description">{product.description}</p>}
        </div>
        <div className="parties">
          <div className="party">
            <small>SKU</small>
            <div className="party-row">
              <span className="party-logo">{initials(product.sku || product.name)}</span>
              <strong>{product.sku || '—'}</strong>
            </div>
          </div>
        </div>
      </div>

      <div className="tiles">
        <div className="tile">
          <span>
            <small>Custo</small>
            <strong>{brl(product.costPrice)}</strong>
          </span>
        </div>
        <div className="tile">
          <span>
            <small>Preço de venda</small>
            <strong>{brl(product.sellPrice)}</strong>
          </span>
        </div>
        <div className="tile">
          <span>
            <small>Margem</small>
            <strong>{decimal(product.marginPct, 1)}%</strong>
          </span>
        </div>
        <div className="tile">
          <span>
            <small>Versões</small>
            <strong>{ordered.length}</strong>
          </span>
        </div>
      </div>

      {campaigns}

      <KitComposition product={product} onRefresh={onRefreshKit} onOpen={onOpenProduct} />

      <div className="version-block">
        <div className="calc-lines-head">
          <span>Histórico de versões</span>
          <em>{plural(ordered.length, 'cálculo', 'cálculos')}</em>
        </div>
        <ul className="version-list">
          {ordered.map((version) => (
            <li
              key={version.id}
              className={`${version.version === product.currentVersion ? 'current' : ''} ${
                detailsId === version.id ? 'has-details' : ''
              }`}
            >
              <span className="version-tag">v{version.version}</span>
              <span className="version-main">
                <strong>{version.label || `Versão ${version.version}`}</strong>
                <small>
                  {dateLabel(version.createdAt)} · custo {brl(version.costPrice)} · preço{' '}
                  {brl(version.sellPrice)} · margem {decimal(version.marginPct, 1)}%
                </small>
              </span>
              <span className="version-actions">
                {version.version === product.currentVersion ? (
                  <span className="pill paid">Vigente</span>
                ) : (
                  <button className="tiny-btn" onClick={() => void onActivate(product, version)}>
                    Tornar vigente
                  </button>
                )}
                <button
                  className="tiny-btn"
                  aria-expanded={detailsId === version.id}
                  onClick={() => setDetailsId(detailsId === version.id ? '' : version.id)}
                >
                  {detailsId === version.id ? 'Fechar' : 'Ver'}
                </button>
                {!product.isKit && (
                  <button
                    className="tiny-btn"
                    title="Abre esta versão na calculadora para criar uma nova a partir dela"
                    onClick={() => onLoad(product, version)}
                  >
                    Carregar
                  </button>
                )}
                {version.version !== product.currentVersion && ordered.length > 1 && (
                  <button className="tiny-btn" onClick={() => void onDeleteVersion(version)}>
                    Excluir
                  </button>
                )}
              </span>
              {detailsId === version.id && (
                <div className="version-details">
                  <dl>
                    <dt>Nome</dt>
                    <dd>{version.name || product.name}</dd>
                    <dt>SKU</dt>
                    <dd>{version.sku || '—'}</dd>
                    <dt>Descrição</dt>
                    <dd>{version.description || '—'}</dd>
                    <dt>Observação</dt>
                    <dd>{version.notes || '—'}</dd>
                  </dl>
                  <SheetContent links={version.techLinks ?? []} notes={version.techNotes ?? null} />
                </div>
              )}
            </li>
          ))}
        </ul>
      </div>

      {ordered.length > 1 && versionA && versionB && pricingA && pricingB && (
        <div className="version-block">
          <div className="calc-lines-head">
            <span>Comparar versões</span>
            <em>diferença por linha</em>
          </div>
          <div className="compare-pickers">
            <label className="calc-field">
              <span>Versão A</span>
              <select value={versionA.id} onChange={(event) => setAId(event.target.value)}>
                {ordered.map((version) => (
                  <option key={version.id} value={version.id}>
                    v{version.version} — {version.label || 'sem rótulo'}
                  </option>
                ))}
              </select>
            </label>
            <label className="calc-field">
              <span>Versão B</span>
              <select value={versionB.id} onChange={(event) => setBId(event.target.value)}>
                {ordered.map((version) => (
                  <option key={version.id} value={version.id}>
                    v{version.version} — {version.label || 'sem rótulo'}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <table className="compare-table">
            <thead>
              <tr>
                <th>Linha</th>
                <th>v{versionA.version}</th>
                <th>v{versionB.version}</th>
                <th>Δ</th>
              </tr>
            </thead>
            <tbody>
              {keys.map((key) => {
                const from = priceOf(linesA, key)
                const to = priceOf(linesB, key)
                return (
                  <tr key={key}>
                    <td>{labels.get(key)}</td>
                    <td>{brl(from)}</td>
                    <td>{brl(to)}</td>
                    <td className={to - from > 0 ? 'up' : to - from < 0 ? 'down' : ''}>
                      {brl(to - from)} ({decimal(variation(from, to), 1)}%)
                    </td>
                  </tr>
                )
              })}
              <tr className="compare-total">
                <td>Custo por peça</td>
                <td>{brl(versionA.costPrice)}</td>
                <td>{brl(versionB.costPrice)}</td>
                <td>
                  {brl(versionB.costPrice - versionA.costPrice)} (
                  {decimal(variation(versionA.costPrice, versionB.costPrice), 1)}%)
                </td>
              </tr>
              <tr className="compare-total">
                <td>Preço sugerido</td>
                <td>{brl(versionA.sellPrice)}</td>
                <td>{brl(versionB.sellPrice)}</td>
                <td>
                  {brl(versionB.sellPrice - versionA.sellPrice)} (
                  {decimal(variation(versionA.sellPrice, versionB.sellPrice), 1)}%)
                </td>
              </tr>
              <tr>
                <td>Lucro por peça</td>
                <td>{brl((versionA.sellPrice * versionA.marginPct) / 100)}</td>
                <td>{brl((versionB.sellPrice * versionB.marginPct) / 100)}</td>
                <td>
                  {brl(
                    (versionB.sellPrice * versionB.marginPct) / 100 -
                      (versionA.sellPrice * versionA.marginPct) / 100,
                  )}{' '}
                  (
                  {decimal(variation(
                    (versionA.sellPrice * versionA.marginPct) / 100,
                    (versionB.sellPrice * versionB.marginPct) / 100,
                  ), 1)}
                  %)
                </td>
              </tr>
              <tr>
                <td>Margem efetiva</td>
                <td>{decimal(versionA.marginPct, 1)}%</td>
                <td>{decimal(versionB.marginPct, 1)}%</td>
                <td>{decimal(versionB.marginPct - versionA.marginPct, 1)} p.p.</td>
              </tr>
              <tr>
                <td>Impostos / plataforma / cartão</td>
                <td>{decimal(pricingA.chargesPct, 1)}%</td>
                <td>{decimal(pricingB.chargesPct, 1)}%</td>
                <td>{decimal(pricingB.chargesPct - pricingA.chargesPct, 1)} p.p.</td>
              </tr>
            </tbody>
          </table>
          <p className="calc-hint">
            Preço {variation(versionA.sellPrice, versionB.sellPrice) >= 0 ? '+' : ''}
            {decimal(variation(versionA.sellPrice, versionB.sellPrice), 1)}% · custo{' '}
            {variation(versionA.costPrice, versionB.costPrice) >= 0 ? '+' : ''}
            {decimal(variation(versionA.costPrice, versionB.costPrice), 1)}%
          </p>
        </div>
      )}

      <ProductSheet
        key={`sheet-${current?.id ?? product.id}`}
        productId={product.id}
        version={current}
        onSaved={onSheetSaved}
      />
      <ProductFiles
        key={`files-${product.id}`}
        productId={product.id}
        enabled={Array.isArray(current?.techLinks)}
      />

      <ProductPhotos productId={product.id} productName={product.name} />

      {product.isKit ? (
        <p className="calc-hint">
          Filamento, insumos e checklist são de cada produto. No orçamento, o kit abre um job por
          produto. Se tiver agregados próprios, abre também um job de montagem, que dá baixa neles.
        </p>
      ) : (
        <>
      <div className="version-block">
        <div className="calc-lines-head">
          <span>Ficha técnica · itens agregados</span>
          <em>{components.length ? `${components.length} item(ns)` : 'sem vínculo'}</em>
        </div>
        {components.length ? (
          <div className="tiles">
            {components.map((component) => (
              <div className="tile" key={component.id}>
                <span>
                  <small>{component.materialName ?? 'Material removido'}</small>
                  <strong>
                    {qty(component.quantity)} {component.unit} · {brl(component.total)}
                  </strong>
                </span>
              </div>
            ))}
          </div>
        ) : (
          <p className="calc-hint">
            Nenhum item do Estoque vinculado. Na calculadora, busque o item no Estoque em Insumos
            agregados ou em Acabamento e embalagem para que a baixa aconteça ao concluir o job.
          </p>
        )}
      </div>

      <div className="version-block">
        <div className="calc-lines-head">
          <span>Etapas e checklist</span>
          <em>{tasks.length ? plural(tasks.length, 'tarefa', 'tarefas') : 'nenhuma tarefa'}</em>
        </div>
        {tasks.length ? (
          JOB_STAGES.map((stage) => {
            const list = tasks.filter((item) => item.stage === stage.key)
            if (!list.length) return null
            return (
              <div className="checklist-group" key={stage.key}>
                <small>{stage.label}</small>
                {list.map((item) => (
                  <div className="checklist-row" key={item.id}>
                    <input
                      defaultValue={item.label}
                      aria-label="Tarefa"
                      onBlur={(event) => {
                        const label = event.target.value.trim()
                        if (label && label !== item.label) void onUpdateChecklist(item, { label })
                        else event.target.value = item.label
                      }}
                    />
                    <select
                      value={item.stage}
                      aria-label="Fase da tarefa"
                      onChange={(event) => void onUpdateChecklist(item, { stage: event.target.value })}
                    >
                      {JOB_STAGES.map((option) => (
                        <option key={option.key} value={option.key}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                    <button
                      className="icon-btn"
                      title="Remover tarefa"
                      onClick={() => void onDeleteChecklist(item)}
                    >
                      <Icon name="trash" size={13} />
                    </button>
                  </div>
                ))}
              </div>
            )
          })
        ) : (
          <p className="calc-hint">
            Nenhuma tarefa ainda. Descreva o que precisa ser feito em cada fase: este checklist é
            copiado para cada job criado com o produto.
          </p>
        )}
        <div className="checklist-add">
          <input
            value={taskLabel}
            placeholder="Ex.: lixar bordas, conferir encaixe…"
            aria-label="Nova tarefa"
            onChange={(event) => setTaskLabel(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                void submitTask()
              }
            }}
          />
          <select
            value={taskStage}
            aria-label="Fase da nova tarefa"
            onChange={(event) => setTaskStage(event.target.value)}
          >
            {JOB_STAGES.map((option) => (
              <option key={option.key} value={option.key}>
                {option.label}
              </option>
            ))}
          </select>
          <button className="tiny-btn" disabled={!taskLabel.trim()} onClick={() => void submitTask()}>
            Adicionar
          </button>
        </div>
      </div>
        </>
      )}

      <div className="detail-foot">
        <div className="foot-values">
          <span>
            <small>Versão vigente</small>
            <strong>v{product.currentVersion}</strong>
          </span>
          <span>
            <small>Preço atual</small>
            <strong>{brl(product.sellPrice)}</strong>
          </span>
        </div>
        <div className="foot-actions">
          <button className="tiny-btn" onClick={() => void onToggleActive(product)}>
            {product.active ? 'Desativar' : 'Ativar'}
          </button>
          <button className="round-btn" title="Excluir produto" onClick={() => onDeleteProduct(product)}>
            <Icon name="trash" size={14} />
          </button>
        </div>
      </div>
    </>
  )
}

function CashAccountEditModal({
  account,
  busy,
  onClose,
  onSave,
}: {
  account: CashAccount
  busy: boolean
  onClose: () => void
  onSave: (patch: { name?: string; description?: string | null; openingBalance?: number; active?: boolean }) => void
}) {
  const [name, setName] = useState(account.name)
  const [description, setDescription] = useState(account.description ?? '')
  const [openingBalance, setOpeningBalance] = useState(numberText(account.openingBalance ?? 0))
  const [status, setStatus] = useState<'active' | 'inactive'>(account.active ? 'active' : 'inactive')

  return (
    <Overlay onClose={onClose} busy={busy}>
      <form
        className="modal"
        onSubmit={(event) => {
          event.preventDefault()
          const parsedOpening = parseNumber(openingBalance)
          onSave({
            name: name.trim(),
            description: description.trim() ? description.trim() : null,
            openingBalance: Number.isFinite(parsedOpening) ? parsedOpening : account.openingBalance,
            active: status === 'active',
          })
        }}
      >
        <div className="modal-head">
          <h2>Editar caixa</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Fechar">
            <Icon name="close" size={15} />
          </button>
        </div>
        <label className="field">
          <span>Nome</span>
          <input value={name} onChange={(event) => setName(event.target.value)} required />
        </label>
        <label className="field">
          <span>Descrição</span>
          <input value={description} onChange={(event) => setDescription(event.target.value)} />
        </label>
        <label className="field">
          <span>Saldo inicial</span>
          <input
            value={openingBalance}
            onChange={(event) => setOpeningBalance(event.target.value)}
            inputMode="decimal"
          />
        </label>
        <label className="field">
          <span>Status</span>
          <select value={status} onChange={(event) => setStatus(event.target.value as 'active' | 'inactive')}>
            <option value="active">Ativo</option>
            <option value="inactive">Inativo</option>
          </select>
        </label>
        <div className="modal-foot">
          <button type="button" className="ghost" onClick={onClose}>
            Cancelar
          </button>
          <button type="submit" className="primary" disabled={busy || !name.trim()}>
            {busy ? 'Salvando…' : 'Salvar'}
          </button>
        </div>
      </form>
    </Overlay>
  )
}

function App() {
  const [session, setSession] = useState<Session | null>(null)
  const [ready, setReady] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [module, setModule] = useState<Module>(() => parseRoute(window.location.hash)?.module ?? 'dashboard')
  const [financeView, setFinanceView] = useState<FinanceView>(() => {
    const route = parseRoute(window.location.hash)
    return route?.module === 'financeiro' ? route.view : 'fluxo'
  })
  const [modalKey, setModalKey] = useState<CreateKey | null>(null)
  const [modalInitialValues, setModalInitialValues] = useState<Record<string, string> | undefined>()
  const searchRef = useRef<HTMLInputElement>(null)
  const titleRef = useRef<HTMLHeadingElement>(null)

  const [companies, setCompanies] = useState<Partner[]>([])
  const [contacts, setContacts] = useState<Contact[]>([])
  const [deals, setDeals] = useState<Deal[]>([])
  const [invoices, setInvoices] = useState<Invoice[]>([])
  const [invoiceItems, setInvoiceItems] = useState<InvoiceItem[]>([])
  const [printJobs, setPrintJobs] = useState<PrintJob[]>([])
  const [materials, setMaterials] = useState<Material[]>([])
  const [materialUsages, setMaterialUsages] = useState<MaterialUsage[]>([])
  const [editingSupply, setEditingSupply] = useState<Material | null>(null)
  const [supplyFilter, setSupplyFilter] = useState<SupplyFilter>('all')
  const [suppliers, setSuppliers] = useState<Supplier[]>([])
  const [cashAccounts, setCashAccounts] = useState<CashAccount[]>([])
  const [cashMovements, setCashMovements] = useState<CashMovement[]>([])
  const [invoiceSettlements, setInvoiceSettlements] = useState<InvoiceSettlement[]>([])
  const [recurringInvoices, setRecurringInvoices] = useState<RecurringInvoice[]>([])
  const [recurringOccurrences, setRecurringOccurrences] = useState<RecurringInvoiceOccurrence[]>([])
  const [recurringMonth, setRecurringMonth] = useState(currentMonth())
  const [recurringMessage, setRecurringMessage] = useState('')
  const [editingRecurring, setEditingRecurring] = useState<RecurringInvoice | null>(null)
  const [editingCompany, setEditingCompany] = useState<Partner | null>(null)
  // Janela de mensagem do WhatsApp aberta a partir do orçamento.
  const [whatsappQuoteId, setWhatsappQuoteId] = useState<string | null>(null)

  const [search, setSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [companyFilter, setCompanyFilter] = useState('all')
  const [movementFilter, setMovementFilter] = useState<MovementFilter>('all')
  const [accountFilter, setAccountFilter] = useState('all')
  const [financeSubtypeFilter, setFinanceSubtypeFilter] = useState<FinanceSubtypeFilter>('all')
  const [selectedFinanceId, setSelectedFinanceId] = useState<string | null>(null)
  // Seleção múltipla no Fluxo de caixa (Ctrl/Cmd alterna, Shift seleciona o intervalo).
  const [checkedFinanceIds, setCheckedFinanceIds] = useState<string[]>([])
  const [selectedAccountId, setSelectedAccountId] = useState<string | null>(null)
  const [showOnlyActive, setShowOnlyActive] = useState(true)
  const [selectedInvoiceId, setSelectedInvoiceId] = useState<string | null>(null)
  const [selectedCompanyId, setSelectedCompanyId] = useState<string | null>(null)
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null)
  const [selectedMaterialId, setSelectedMaterialId] = useState<string | null>(null)
  const [selectedMovementId, setSelectedMovementId] = useState<string | null>(null)
  const [settlingInvoice, setSettlingInvoice] = useState<Invoice | null>(null)
  const [settlingInstallment, setSettlingInstallment] = useState<InvoiceInstallment | null>(null)
  const [invoiceInstallments, setInvoiceInstallments] = useState<InvoiceInstallment[]>([])
  const [planningInvoice, setPlanningInvoice] = useState<Invoice | null>(null)
  const [depositQuote, setDepositQuote] = useState<Quote | null>(null)
  const [payables, setPayables] = useState<Payable[]>([])
  const [selectedPayableId, setSelectedPayableId] = useState<string | null>(null)
  const [payingPayable, setPayingPayable] = useState<Payable | null>(null)
  // Caixa e data já preenchidos quando a baixa vem da conciliação.
  const [settlePreset, setSettlePreset] = useState<SettlePreset | undefined>()
  const [receivingLot, setReceivingLot] = useState<MaterialLot | null>(null)
  const [adjusting, setAdjusting] = useState<AdjustTarget | null>(null)
  const [limitsOf, setLimitsOf] = useState<Material | null>(null)
  const [blockingLot, setBlockingLot] = useState<MaterialLot | null>(null)
  const [queueOrder, setQueueOrder] = useState<QueueOrder>(savedQueueOrder)
  const [adjustVersion, setAdjustVersion] = useState(0)
  const [showDepletedLots, setShowDepletedLots] = useState(false)
  const [cancellingLot, setCancellingLot] = useState<MaterialLot | null>(null)
  const [pendingDelete, setPendingDelete] = useState<DeleteTarget | null>(null)
  const [addingItem, setAddingItem] = useState(false)
  const [itemDraft, setItemDraft] = useState({ description: '', value: '' })
  const [busy, setBusy] = useState(false)
  const [importingCashAccountId, setImportingCashAccountId] = useState<string | null>(null)
  const [openCashMenuId, setOpenCashMenuId] = useState<string | null>(null)
  const [editingCashAccount, setEditingCashAccount] = useState<CashAccount | null>(null)

  const [materialLots, setMaterialLots] = useState<MaterialLot[]>([])
  const [productionLogs, setProductionLogs] = useState<ProductionLog[]>([])
  const [products, setProducts] = useState<Product[]>([])
  const [productVersions, setProductVersions] = useState<ProductVersion[]>([])
  const [quotes, setQuotes] = useState<Quote[]>([])
  const [quoteItems, setQuoteItems] = useState<QuoteItem[]>([])
  const [jobChecklist, setJobChecklist] = useState<JobChecklistItem[]>([])
  const [productChecklist, setProductChecklist] = useState<ProductChecklistItem[]>([])
  const [productComponents, setProductComponents] = useState<ProductComponent[]>([])
  const [jobComponents, setJobComponents] = useState<JobComponent[]>([])
  const [jobComponentConsumptions, setJobComponentConsumptions] = useState<JobComponentConsumption[]>([])
  const [stageEvents, setStageEvents] = useState<JobStageEvent[]>([])
  const [draggingJobId, setDraggingJobId] = useState<string | null>(null)
  const [dragOverStage, setDragOverStage] = useState<string | null>(null)
  const [draggingQuoteId, setDraggingQuoteId] = useState<string | null>(null)
  const [dragOverCrmStage, setDragOverCrmStage] = useState<string | null>(null)
  const [stageMove, setStageMove] = useState<{ job: PrintJob; stage: string } | null>(null)
  const [quoteNotes, setQuoteNotes] = useState<QuoteNote[]>([])
  const [quoteNoteText, setQuoteNoteText] = useState('')
  const [quoteActionsOpen, setQuoteActionsOpen] = useState(false)

  const [inventoryView, setInventoryView] = useState<InventoryView>(() => {
    const route = parseRoute(window.location.hash)
    return route?.module === 'inventory' ? route.view : 'filaments'
  })
  const [filamentMode, setFilamentMode] = useState<'stock' | 'used'>('stock')
  const [filamentFilter, setFilamentFilter] = useState('all')
  const [productionView, setProductionView] = useState<ProductionView>(() => {
    const route = parseRoute(window.location.hash)
    return route?.module === 'production' ? route.view : 'queue'
  })
  // Job escolhido pela ação "Registrar falha"; abre a aba Qualidade já preenchida.
  const [qualityJobId, setQualityJobId] = useState<string | null>(null)
  // Atalho "Refugo / falha" do job (Preparação → Acabamento).
  const [failureJob, setFailureJob] = useState<PrintJob | null>(null)
  // Editar / cancelar / reativar job (trilha em job_changes).
  const [editingJob, setEditingJob] = useState<PrintJob | null>(null)
  const [jobStatusChange, setJobStatusChange] = useState<{
    job: PrintJob
    mode: 'cancel' | 'reactivate'
  } | null>(null)
  const [jobLogVersion, setJobLogVersion] = useState(0)
  const [showCancelledJobs, setShowCancelledJobs] = useState(false)
  const [selectedProductId, setSelectedProductId] = useState<string | null>(null)
  // Campanhas: null = o servidor ainda não tem a rota (falta fechar e abrir o ERP).
  const [campaigns, setCampaigns] = useState<ProductCampaign[] | null>(null)
  const [campaignFilter, setCampaignFilter] = useState<CampaignFilter>('all')
  const [campaignEditor, setCampaignEditor] = useState<{ campaign: ProductCampaign | null } | null>(null)
  // Kit em montagem (product null = novo), atualização de filhos e aviso de impacto.
  const [kitsReady, setKitsReady] = useState(false)
  const [kitEditor, setKitEditor] = useState<{ product: Product | null } | null>(null)
  const [kitRefresh, setKitRefresh] = useState<{ product: Product; items: KitItem[] } | null>(null)
  const [kitQuestion, setKitQuestion] = useState<{
    kits: KitImpact[]
    resolve: (choice: KitChoice) => void
  } | null>(null)
  const [selectedQuoteId, setSelectedQuoteId] = useState<string | null>(null)
  const [selectedLotId, setSelectedLotId] = useState<string | null>(null)
  const [quoteDraft, setQuoteDraft] = useState<{
    quote: Quote | null
    partnerId?: string | null
  } | null>(null)
  const [printingQuote, setPrintingQuote] = useState<Quote | null>(null)
  const [calculatorSeed, setCalculatorSeed] = useState<{
    token: number
    inputs: PricingInputs
    productId: string | null
  } | null>(null)

  // Estoque de prontos: carregado à parte, a cada loadAll.
  const [finishedStock, setFinishedStock] = useState<FinishedStockItem[]>([])
  const [finishedStockMoves, setFinishedStockMoves] = useState<FinishedStockMove[]>([])
  const [finishedEntryOpen, setFinishedEntryOpen] = useState(false)
  async function loadFinishedStock() {
    try {
      const [stockData, moveData] = await Promise.all([
        request<{ finished_stock: FinishedStockItem[] }>('/api/finished-stock'),
        request<{ finished_stock_moves: FinishedStockMove[] }>('/api/finished-stock/moves'),
      ])
      setFinishedStock(stockData.finished_stock)
      setFinishedStockMoves(moveData.finished_stock_moves)
    } catch {
      // Servidor antigo sem a rota: a aba fica vazia, o resto do ERP segue.
    }
  }

  async function loadCampaigns() {
    try {
      const data = await request<{ product_campaigns: ProductCampaign[] }>('/api/product-campaigns')
      setCampaigns(data.product_campaigns)
    } catch (reason) {
      // Servidor antigo sem a rota: a separação some, o resto do ERP segue.
      if (reason instanceof RequestError && reason.status === 404) setCampaigns(null)
      else setError('Não foi possível carregar as campanhas.')
    }
  }

  async function loadAll() {
    void loadFinishedStock()
    void loadCampaigns()
    const [
      companyData,
      contactData,
      dealData,
      invoiceData,
      itemData,
      jobData,
      materialData,
      supplierData,
      accountData,
      movementData,
      settlementData,
      recurringData,
      occurrenceData,
      materialLotData,
      productionLogData,
      productData,
      versionData,
      quoteData,
      quoteItemData,
      quoteNoteData,
      stageEventData,
      productChecklistData,
      jobChecklistData,
      productComponentData,
      jobComponentData,
      jobComponentConsumptionData,
      payableData,
      installmentData,
      usageData,
    ] = await Promise.all([
        request<{ companies: Partner[] }>('/api/companies'),
        request<{ contacts: Contact[] }>('/api/contacts'),
        request<{ deals: Deal[] }>('/api/deals'),
        request<{ invoices: Invoice[] }>('/api/invoices'),
        request<{ invoice_items: InvoiceItem[] }>('/api/invoice-items'),
        request<{ print_jobs: PrintJob[] }>('/api/print-jobs'),
        request<{ materials: Material[] }>('/api/materials'),
        request<{ suppliers: Supplier[] }>('/api/suppliers'),
        request<{ cash_accounts: CashAccount[] }>('/api/cash-accounts'),
        request<{ cash_movements: CashMovement[] }>('/api/cash-movements'),
        request<{ invoice_settlements: InvoiceSettlement[] }>('/api/invoice-settlements'),
        request<{ recurring_invoices: RecurringInvoice[] }>('/api/recurring-invoices'),
        request<{ recurring_invoice_occurrences: RecurringInvoiceOccurrence[] }>(
          '/api/recurring-invoices/occurrences',
        ),
        request<{ material_lots: MaterialLot[] }>('/api/material-lots'),
        request<{ production_logs: ProductionLog[] }>('/api/production-logs'),
        request<{ products: Product[]; kitExtras?: boolean }>('/api/products'),
        request<{ product_versions: ProductVersion[] }>('/api/product-versions'),
        request<{ quotes: Quote[] }>('/api/quotes'),
        request<{ quote_items: QuoteItem[] }>('/api/quote-items'),
        request<{ quote_notes: QuoteNote[] }>('/api/quote-notes'),
        request<{ job_stage_events: JobStageEvent[] }>('/api/job-stage-events'),
        request<{ product_checklist_items: ProductChecklistItem[] }>('/api/product-checklist'),
        request<{ job_checklist_items: JobChecklistItem[] }>('/api/job-checklist'),
        request<{ product_components: ProductComponent[] }>('/api/product-components'),
        request<{ job_components: JobComponent[] }>('/api/job-components'),
        request<{ job_component_consumptions: JobComponentConsumption[] }>(
          '/api/job-component-consumptions',
        ),
        request<{ payables: Payable[] }>('/api/payables'),
        request<{ invoice_installments: InvoiceInstallment[] }>('/api/invoice-installments'),
        request<{ material_usages: MaterialUsage[] }>('/api/material-usages'),
      ])
    setCompanies(companyData.companies)
    setContacts(contactData.contacts)
    setDeals(dealData.deals)
    setInvoices(invoiceData.invoices)
    setInvoiceItems(itemData.invoice_items)
    setPrintJobs(jobData.print_jobs)
    setMaterials(materialData.materials)
    setMaterialUsages(usageData.material_usages)
    setSuppliers(supplierData.suppliers)
    setCashAccounts(accountData.cash_accounts)
    setCashMovements(movementData.cash_movements)
    setInvoiceSettlements(settlementData.invoice_settlements)
    setInvoiceInstallments(installmentData.invoice_installments)
    setRecurringInvoices(recurringData.recurring_invoices)
    setRecurringOccurrences(occurrenceData.recurring_invoice_occurrences)
    setMaterialLots(materialLotData.material_lots)
    setProductionLogs(productionLogData.production_logs)
    setProducts(productData.products)
    setKitsReady(productData.kitExtras === true)
    setProductVersions(versionData.product_versions)
    setQuotes(quoteData.quotes)
    setQuoteItems(quoteItemData.quote_items)
    setQuoteNotes(quoteNoteData.quote_notes)
    setStageEvents(stageEventData.job_stage_events)
    setProductChecklist(productChecklistData.product_checklist_items)
    setJobChecklist(jobChecklistData.job_checklist_items)
    setProductComponents(productComponentData.product_components)
    setJobComponents(jobComponentData.job_components)
    setJobComponentConsumptions(jobComponentConsumptionData.job_component_consumptions)
    setPayables(payableData.payables)
  }

  // ------------------------------------------- pedidos de compra e contas a pagar

  async function receiveLot(
    lot: MaterialLot,
    values: { quantity: number; totalCost: number; date: string },
  ) {
    await request(`/api/material-lots/${lot.id}/receive`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        quantity: values.quantity,
        total_cost: values.totalCost,
        received_at: new Date(`${values.date}T12:00:00`).getTime(),
      }),
    })
    setReceivingLot(null)
    await loadAll()
  }

  async function cancelLot(lot: MaterialLot) {
    await request(`/api/material-lots/${lot.id}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    })
    setCancellingLot(null)
    await loadAll()
  }

  async function payPayable(payable: Payable, accountId: string, date: string) {
    await request(`/api/payables/${payable.id}/pay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cash_account_id: accountId,
        date: new Date(`${date}T12:00:00`).getTime(),
      }),
    })
    setPayingPayable(null)
    await loadAll()
  }

  async function reversePayable(payable: Payable) {
    if (busy) return
    if (
      !window.confirm(
        'Estornar a baixa? O lançamento sai do caixa e a conta volta a ficar em aberto.',
      )
    )
      return
    setBusy(true)
    try {
      await request(`/api/payables/${payable.id}/reverse`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
      await loadAll()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível estornar o pagamento.')
    } finally {
      setBusy(false)
    }
  }

  function openPayment(payable: Payable, preset?: SettlePreset) {
    if (!cashAccounts.some((account) => account.active)) {
      setError('Crie um caixa em Financeiro › Contas antes de pagar contas.')
      return
    }
    setSettlePreset(preset)
    setPayingPayable(payable)
  }

  async function exportCashAccountCsv(account: CashAccount) {
    try {
      setBusy(true)
      setNotice('')
      const response = await fetch(`/api/export/cash-movements/csv?account_id=${encodeURIComponent(account.id)}`)
      if (!response.ok) {
        let message = 'Não foi possível exportar os lançamentos.'
        try {
          const body = (await response.json()) as { error?: string }
          if (body?.error) message = body.error
        } catch {
          // ignore
        }
        throw new Error(message)
      }
      const blob = await response.blob()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `movimentos-${account.name.replace(/[^a-z0-9_-]+/gi, '_').toLowerCase() || account.id}.csv`
      document.body.appendChild(a)
      a.click()
      a.remove()
      URL.revokeObjectURL(url)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Falha ao exportar CSV do caixa.')
    } finally {
      setBusy(false)
    }
  }

  async function importCashAccountCsv(account: CashAccount, file: File) {
    try {
      setImportingCashAccountId(account.id)
      setBusy(true)
      setError('')
      setNotice('')
      const csvData = await file.text()
      const response = await fetch(`/api/import/cash-movements?account_id=${encodeURIComponent(account.id)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/csv; charset=utf-8' },
        body: csvData,
      })
      let body: { error?: string; imported?: number; skipped?: number; details?: string[]; errors?: string[] } = {}
      try {
        body = (await response.json()) as typeof body
      } catch {
        body = {}
      }
      if (!response.ok) {
        throw new Error(body.error || 'Não foi possível importar os lançamentos.')
      }
      await loadAll()
      const imported = body.imported ?? 0
      const skipped = body.skipped ?? 0
      const issues = body.errors ?? body.details ?? []
      const parts = [plural(imported, 'lançamento importado', 'lançamentos importados')]
      if (skipped) parts.push(plural(skipped, 'já existente ignorado', 'já existentes ignorados'))
      if (issues.length) parts.push(`avisos: ${issues.slice(0, 3).join(' | ')}`)
      setNotice(`Importação em "${account.name}": ${parts.join(' · ')}`)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Falha ao importar CSV do caixa.')
    } finally {
      setBusy(false)
      setImportingCashAccountId(null)
    }
  }

  async function saveCashAccount(
    account: CashAccount,
    patch: { name?: string; description?: string | null; openingBalance?: number; active?: boolean },
  ) {
    try {
      setBusy(true)
      await request(`/api/cash-accounts/${account.id}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      })
      setEditingCashAccount(null)
      await loadAll()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Falha ao salvar caixa.')
    } finally {
      setBusy(false)
    }
  }

  async function toggleCashAccountActive(account: CashAccount) {
    await saveCashAccount(account, { active: !account.active })
  }

  const onDown = (event: MouseEvent) => {
    const target = event.target as HTMLElement | null
    if (target?.closest('.account-card-menu-wrap')) return
    setOpenCashMenuId(null)
  }

  useEffect(() => installTabKeys(), [])

  // Tela atual no endereço: recarregar volta para ela e o "voltar" do navegador funciona.
  const currentRoute: Route =
    module === 'financeiro'
      ? { module, view: financeView }
      : module === 'production'
        ? { module, view: productionView }
        : module === 'inventory'
          ? { module, view: inventoryView }
          : { module }
  const currentHash = routeHash(currentRoute)
  const firstRoute = useRef(true)
  const hashRef = useRef(currentHash)
  useEffect(() => {
    hashRef.current = currentHash
    document.title = `${HEADERS[module].title} · PatoBoia Studio`
    if (window.location.hash !== currentHash) {
      if (firstRoute.current) window.history.replaceState(null, '', currentHash)
      else window.history.pushState(null, '', currentHash)
    }
    firstRoute.current = false
  }, [currentHash, module])

  useEffect(() => {
    // Quem abriu a tela por um botão que sumiu (ex.: "Abrir setor") continua do título.
    if (document.activeElement === document.body) titleRef.current?.focus({ preventScroll: true })
    // No celular a faixa de módulos rola: o atual precisa estar à vista.
    document
      .querySelector('.nav [aria-current]')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [module])

  useEffect(() => {
    const onPopState = () => {
      const route = parseRoute(window.location.hash)
      if (!route) return
      // Com uma janela aberta, "voltar" trocaria a tela por trás dela: fica onde está.
      if (window.location.hash !== hashRef.current && document.querySelector('.overlay')) {
        window.history.pushState(null, '', hashRef.current)
        return
      }
      setModule(route.module)
      // A ficha de falha só abre preenchida por "Registrar falha", nunca pelo histórico.
      setQualityJobId(null)
      if (route.module === 'financeiro') setFinanceView(route.view)
      if (route.module === 'production') setProductionView(route.view)
      if (route.module === 'inventory') setInventoryView(route.view)
      setSearch('')
      setError('')
      setNotice('')
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  // Esc fecha os menus de ações abertos.
  useEffect(() => {
    if (!openCashMenuId && !quoteActionsOpen) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setOpenCashMenuId(null)
      setQuoteActionsOpen(false)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [openCashMenuId, quoteActionsOpen])

  useEffect(() => {
    if (!openCashMenuId) return
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [openCashMenuId])

  useEffect(() => {
    if (accountFilter === 'all') return
    const selected = cashAccounts.find((account) => account.id === accountFilter)
    if (!selected || (showOnlyActive && !selected.active)) setAccountFilter('all')
  }, [showOnlyActive, accountFilter, cashAccounts])

  useEffect(() => {
    if (!showOnlyActive || !selectedAccountId) return
    const selected = cashAccounts.find((account) => account.id === selectedAccountId)
    if (!selected || !selected.active) setSelectedAccountId(null)
  }, [showOnlyActive, selectedAccountId, cashAccounts])

  useEffect(() => {
    let live = true
    void (async () => {
      try {
        const current = await request<Session>('/api/session')
        if (!live) return
        setSession(current)
        if (current.user && current.database) await loadAll()
      } catch (reason) {
        if (live) setError(reason instanceof Error ? reason.message : 'Não foi possível carregar o workspace.')
      } finally {
        if (live) setReady(true)
      }
    })()
    return () => {
      live = false
    }
  }, [])

  const enabled = Boolean(ready && session?.user && session.database)
  const userName = session?.user?.name || session?.user?.email || 'Convidado'
  const header = HEADERS[module]

  const companyName = (companyId: string) =>
    companies.find((company) => company.id === companyId)?.name ?? 'Cliente removido'

  const clientName = (invoice: Invoice) =>
    invoice.supplierId
      ? suppliers.find((supplier) => supplier.id === invoice.supplierId)?.name ?? 'Fornecedor removido'
      : invoice.partnerId
      ? companies.find((company) => company.id === invoice.partnerId)?.name ?? invoice.partnerId
      : 'Sem cliente'

  const partyName = (movement: CashMovement) =>
    // Linha de extrato importada pode não ter cadastro vinculado.
    !movement.partyId
      ? 'Sem cadastro'
      : movement.partyType === 'customer'
      ? companies.find((company) => company.id === movement.partyId)?.name ?? 'Cliente removido'
      : suppliers.find((supplier) => supplier.id === movement.partyId)?.name ?? 'Fornecedor removido'

  const openInvoices = invoices.filter((invoice) => !isPaid(invoice) && !isCancelled(invoice))
  const overdueInvoices = openInvoices.filter(isOverdue)
  const upcomingInvoices = openInvoices.filter((invoice) => !isOverdue(invoice))
  const paidInvoices = invoices.filter(isPaid)
  const total = (list: Invoice[]) => list.reduce((sum, invoice) => sum + invoice.total, 0)
  // Já recebido de cada fatura (entrada/parcelas baixadas no caixa).
  const receivedOf = (invoiceId: string) =>
    invoiceSettlements
      .filter((settlement) => settlement.invoiceId === invoiceId)
      .reduce((sum, settlement) => sum + settlement.amount, 0)
  const receivedOfInstallment = (installmentId: string) =>
    invoiceSettlements
      .filter((settlement) => settlement.installmentId === installmentId)
      .reduce((sum, settlement) => sum + settlement.amount, 0)
  const openBalance = (list: Invoice[]) =>
    list.reduce((sum, invoice) => sum + Math.max(0, invoice.total - receivedOf(invoice.id)), 0)
  const avgDays = paidInvoices.length
    ? Math.round(
        paidInvoices.reduce(
          (sum, invoice) => sum + ((invoice.paidDate ?? invoice.updatedAt) - invoice.issueDate) / 86_400_000,
          0,
        ) / paidInvoices.length,
      )
    : 0

  const filteredInvoices = useMemo(() => {
    const query = search.trim().toLowerCase()
    return invoices.filter((invoice) => {
      if (statusFilter === 'draft' && !isDraft(invoice)) return false
      if (statusFilter === 'paid' && !isPaid(invoice)) return false
      if (statusFilter === 'unpaid' && (isPaid(invoice) || isDraft(invoice) || isCancelled(invoice))) return false
      if (companyFilter !== 'all' && invoice.partnerId !== companyFilter) return false
      if (
        query &&
        !(
          invoice.number.toLowerCase().includes(query) ||
          clientName(invoice).toLowerCase().includes(query) ||
          (invoice.description ?? '').toLowerCase().includes(query)
        )
      )
        return false
      return true
    })
  }, [invoices, statusFilter, companyFilter, search, companies, suppliers])

  const activeInvoice =
    filteredInvoices.find((invoice) => invoice.id === selectedInvoiceId) ?? filteredInvoices[0] ?? null
  const activeItems = activeInvoice
    ? invoiceItems.filter((item) => item.invoiceId === activeInvoice.id)
    : []
  const activeInvoiceSettlement = activeInvoice
    ? invoiceSettlements.find((settlement) => settlement.invoiceId === activeInvoice.id) ?? null
    : null
  const activeInstallments = activeInvoice
    ? invoiceInstallments.filter((part) => part.invoiceId === activeInvoice.id)
    : []
  const activeReceived = activeInvoice ? receivedOf(activeInvoice.id) : 0
  const nextOpenInstallment =
    [...activeInstallments].sort((a, b) => a.seq - b.seq).find((part) => part.status !== 'paid') ?? null

  const invoiceTabs: { id: StatusFilter; label: string; count: number }[] = [
    { id: 'all', label: 'Todas', count: invoices.length },
    // Rascunho só existe em faturas antigas.
    ...(invoices.some(isDraft)
      ? [{ id: 'draft' as const, label: 'Rascunho', count: invoices.filter(isDraft).length }]
      : []),
    { id: 'unpaid', label: 'Em aberto', count: openInvoices.filter((invoice) => !isDraft(invoice)).length },
    { id: 'paid', label: 'Recebidas', count: paidInvoices.length },
  ]

  const totalBalance = cashAccounts.reduce((sum, account) => sum + account.balance, 0)
  const totalIn = cashMovements.filter((movement) => movement.type === 'in').reduce((sum, movement) => sum + movement.amount, 0)
  const totalOut = cashMovements.filter((movement) => movement.type === 'out').reduce((sum, movement) => sum + movement.amount, 0)
  const displayedAccounts = showOnlyActive ? cashAccounts.filter((account) => account.active) : cashAccounts
  const filteredMovements = useMemo(() => {
    const query = search.trim().toLowerCase()
    return cashMovements.filter((movement) => {
      if (movementFilter !== 'all' && movement.type !== movementFilter) return false
      if (accountFilter !== 'all' && movement.cashAccountId !== accountFilter) return false
      if (
        query &&
        !(
          movement.description.toLowerCase().includes(query) ||
          partyName(movement).toLowerCase().includes(query) ||
          (movement.category ?? '').toLowerCase().includes(query)
        )
      )
        return false
      return true
    })
  }, [cashMovements, movementFilter, accountFilter, search, companies, suppliers])

  const activeMovement =
    filteredMovements.find((movement) => movement.id === selectedMovementId) ??
    filteredMovements[0] ??
    null
  const activeMovementAccount = activeMovement
    ? cashAccounts.find((account) => account.id === activeMovement.cashAccountId) ?? null
    : null
  const activeMovementSettlement = activeMovement
    ? invoiceSettlements.find((settlement) => settlement.cashMovementId === activeMovement.id) ?? null
    : null

  const activeMovementPayable = activeMovement
    ? payables.find(
        (payable) =>
          payable.cashMovementId === activeMovement.id || payable.refundMovementId === activeMovement.id,
      ) ?? null
    : null

  const movementTabs: { id: MovementFilter; label: string; count: number }[] = [
    { id: 'all', label: 'Todos', count: cashMovements.length },
    { id: 'in', label: 'Entradas', count: cashMovements.filter((movement) => movement.type === 'in').length },
    { id: 'out', label: 'Saídas', count: cashMovements.filter((movement) => movement.type === 'out').length },
  ]

  // Extrato unificado: baixas de fatura (settlements) e lancamentos diretos
  // de caixa viram o mesmo tipo de linha. Um movimento que ja foi usado numa
  // baixa nao aparece de novo como lancamento solto.
  const financeRows = useMemo<FinanceRow[]>(() => {
    const accountOf = (movement: CashMovement | null) =>
      movement ? cashAccounts.find((account) => account.id === movement.cashAccountId) ?? null : null

    const invoiceRows: FinanceRow[] = invoiceSettlements.map((settlement) => {
      const movement =
        cashMovements.find((item) => item.id === settlement.cashMovementId) ?? null
      const invoice = invoices.find((item) => item.id === settlement.invoiceId) ?? null
      const account = accountOf(movement)
      const status = invoice ? invoiceStatus(invoice) : null
      return {
        id: `settlement-${settlement.id}`,
        kind: 'invoice',
        title: invoice ? invoice.description ?? `Fatura # ${invoice.number}` : 'Fatura removida',
        subtitle: invoice ? clientName(invoice) : null,
        date: movement?.date ?? settlement.createdAt,
        type: 'in',
        label: 'Recebimento',
        amount: settlement.amount,
        partyName: invoice ? clientName(invoice) : null,
        accountName: account?.name ?? null,
        accountBalance: account?.balance ?? null,
        accountMovementCount: account?.movementCount ?? null,
        category: movement?.category ?? null,
        invoiceId: settlement.invoiceId,
        invoiceNumber: invoice?.number ?? null,
        invoiceStatus: status?.label ?? null,
        itemCount: invoice
          ? invoiceItems.filter((item) => item.invoiceId === invoice.id).length
          : 0,
        settlementId: settlement.id,
        payableId: null,
        movement,
      }
    })

    const settledMovementIds = new Set(invoiceSettlements.map((item) => item.cashMovementId))
    const payableByMovement = new Map(
      payables
        .filter((payable) => payable.cashMovementId)
        .map((payable) => [payable.cashMovementId as string, payable.id]),
    )
    const movementRows: FinanceRow[] = cashMovements
      .filter((movement) => !settledMovementIds.has(movement.id))
      .map((movement) => {
        const account = accountOf(movement)
        return {
          id: `movement-${movement.id}`,
          kind: payableByMovement.has(movement.id) ? 'payable' : 'movement',
          title: movement.description,
          subtitle: partyName(movement),
          date: movement.date,
          type: movement.type,
          label: payableByMovement.has(movement.id)
            ? 'Pagamento'
            : movement.type === 'in'
              ? 'Entrada'
              : 'Saída',
          amount: movement.amount,
          partyName: partyName(movement),
          accountName: account?.name ?? null,
          accountBalance: account?.balance ?? null,
          accountMovementCount: account?.movementCount ?? null,
          category: movement.category,
          invoiceId: null,
          invoiceNumber: null,
          invoiceStatus: null,
          itemCount: null,
          settlementId: null,
          payableId: payableByMovement.get(movement.id) ?? null,
          movement,
        }
      })

    return [...invoiceRows, ...movementRows].sort((a, b) => b.date - a.date)
  }, [invoiceSettlements, cashMovements, invoices, invoiceItems, payables, cashAccounts, companies, suppliers])

  const filteredFinanceRows = useMemo(() => {
    const query = search.trim().toLowerCase()
    return financeRows.filter((row) => {
      if (movementFilter !== 'all' && row.type !== movementFilter) return false
      if (['invoice', 'payable', 'movement'].includes(financeSubtypeFilter) && row.kind !== financeSubtypeFilter)
        return false
      if (financeSubtypeFilter === 'reconciled' && !row.movement?.bankLineId) return false
      if (financeSubtypeFilter === 'unreconciled' && row.movement?.bankLineId) return false
      if (accountFilter !== 'all' && row.movement?.cashAccountId !== accountFilter) return false
      if (companyFilter !== 'all' && row.movement?.partyId !== companyFilter) return false
      if (query) {
        const haystack = [
          row.title,
          row.subtitle,
          row.partyName,
          row.category,
          row.invoiceNumber,
          row.accountName,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase()
        if (!haystack.includes(query)) return false
      }
      return true
    })
  }, [financeRows, movementFilter, financeSubtypeFilter, accountFilter, companyFilter, search])

  const checkedFinanceRows = filteredFinanceRows.filter((row) => checkedFinanceIds.includes(row.id))
  const payableMovementIds = new Set(
    payables.flatMap((payable) => [payable.cashMovementId, payable.refundMovementId]).filter(Boolean),
  )
  const bulkDeletable = checkedFinanceRows.filter(
    (row) =>
      row.kind === 'movement' &&
      row.movement &&
      !row.movement.bankLineId &&
      !payableMovementIds.has(row.movement.id),
  )
  const bulkBlocked = checkedFinanceRows.length - bulkDeletable.length

  function clickFinanceRow(event: ReactMouseEvent, rowId: string) {
    const ids = filteredFinanceRows.map((row) => row.id)
    if (event.shiftKey) {
      event.preventDefault()
      window.getSelection()?.removeAllRanges()
      const anchor = selectedFinanceId && ids.includes(selectedFinanceId) ? selectedFinanceId : rowId
      const [from, to] = [ids.indexOf(anchor), ids.indexOf(rowId)].sort((a, b) => a - b)
      const range = ids.slice(from, to + 1)
      setCheckedFinanceIds((current) =>
        event.ctrlKey || event.metaKey ? Array.from(new Set([...current, ...range])) : range,
      )
      return
    }
    if (event.ctrlKey || event.metaKey) {
      setCheckedFinanceIds((current) => {
        const base = current.length ? current : selectedFinanceId ? [selectedFinanceId] : []
        return base.includes(rowId) ? base.filter((id) => id !== rowId) : [...base, rowId]
      })
      setSelectedFinanceId(rowId)
      return
    }
    setCheckedFinanceIds([])
    setSelectedFinanceId(rowId)
  }

  const activeFinanceRow =
    filteredFinanceRows.find((row) => row.id === selectedFinanceId) ??
    filteredFinanceRows[0] ??
    null

  const accountMovements = selectedAccountId
    ? cashMovements.filter((movement) => movement.cashAccountId === selectedAccountId)
    : []

  // A fase do CRM vem do orcamento (quote.crmStage). Se o banco antigo nao
  // tiver a coluna preenchida, derivamos pelo status/fatura.
  const quoteCrmStage = (quote: Quote): string => {
    if (isCrmStage(quote.crmStage)) return quote.crmStage
    if (quote.convertedInvoiceId) return 'billed'
    if (['rejected', 'expired', 'cancelled'].includes(quote.status)) return 'lost'
    if (quote.status === 'approved') return 'closed'
    if (quote.status === 'sent') return 'budget'
    return 'contact'
  }

  // Fases antigas "prospecting" aparecem em "Em contato".
  const quoteBoardStage = (quote: Quote): string => {
    const stage = quoteCrmStage(quote)
    return stage === 'prospecting' ? 'contact' : stage
  }

  const quotesByStage = (stageKey: string) =>
    quotes.filter((quote) => quoteBoardStage(quote) === stageKey)

  const openCrmQuotes = quotes.filter(
    (quote) => !['billed', 'lost'].includes(quoteCrmStage(quote)),
  )
  const pipeline = openCrmQuotes.reduce((sum, quote) => sum + quote.total, 0)

  // Troca de coluna livre; só pede confirmação ao tirar da produção um job já iniciado.
  async function moveQuoteStage(quoteId: string, targetStage: string) {
    if (!isCrmStage(targetStage) || busy) return
    const quote = quotes.find((item) => item.id === quoteId)
    if (!quote) return
    if (quoteBoardStage(quote) === targetStage) return
    setBusy(true)
    setError('')
    try {
      if (await patchQuote(quote.id, { crm_stage: targetStage })) await loadAll()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível mover o orçamento.')
    } finally {
      setBusy(false)
    }
  }

  // Anotação livre: registra o texto sem mover o card.
  async function addQuoteNote(quote: Quote) {
    if (busy) return
    const content = quoteNoteText.trim()
    if (!content) {
      setError('Escreva a anotação.')
      return
    }
    setBusy(true)
    setError('')
    try {
      await request('/api/quote-notes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ quote_id: quote.id, content }),
      })
      setQuoteNoteText('')
      await loadAll()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível registrar a anotação.')
    } finally {
      setBusy(false)
    }
  }
  // Cancelados ficam na lista (com histórico), mas fora do kanban e dos números.
  const liveJobs = printJobs.filter((job) => !isCancelledJob(job))
  const cancelledJobsCount = printJobs.length - liveJobs.length
  const listedJobs = showCancelledJobs ? printJobs : liveJobs
  const queueGroups = groupQueue(listedJobs, queueOrder)
  const printers = knownPrinters(printJobs)
  const filamentTotal = liveJobs.reduce((sum, job) => sum + job.filamentUsed, 0)
  const filamentMaterials = materials.filter((material) => material.category !== 'aggregate')
  // Agregados = componentes do produto; insumos (com grupo) têm aba própria.
  const aggregateMaterials = materials.filter(
    (material) => material.category === 'aggregate' && !material.supplyGroup,
  )
  const supplyMaterials = materials
    .filter(isSupply)
    .sort(
      (a, b) =>
        supplyStatus(a).level - supplyStatus(b).level || a.name.localeCompare(b.name, 'pt-BR'),
    )
  const supplyLowStock = supplyMaterials.filter((material) => supplyStatus(material).level <= 1)
  const visibleSupplies =
    supplyFilter === 'all'
      ? supplyMaterials
      : supplyMaterials.filter((material) => material.supplyGroup === supplyFilter)
  const supplyStockValue = supplyMaterials.reduce(
    (sum, material) => sum + material.currentStock * material.costPerUnit,
    0,
  )
  const monthStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1).getTime()
  const supplySpentThisMonth = materialUsages
    .filter((usage) => usage.usedAt >= monthStart)
    .reduce((sum, usage) => sum + usage.totalCost, 0)
  const lowStock = materials.filter(needsRestock)
  const filamentLowStock = filamentMaterials.filter(needsRestock)
  const aggregateLowStock = aggregateMaterials.filter(needsRestock)
  const stockValue = materials.reduce(
    (sum, material) => sum + material.currentStock * material.costPerUnit,
    0,
  )
  const filamentStockValue = filamentMaterials.reduce(
    (sum, material) => sum + material.currentStock * material.costPerUnit,
    0,
  )
  const aggregateStockValue = aggregateMaterials.reduce(
    (sum, material) => sum + material.currentStock * material.costPerUnit,
    0,
  )

  const activeCompany =
    companies.find((company) => company.id === selectedCompanyId) ?? companies[0] ?? null
  const activeJob =
    printJobs.find((job) => job.id === selectedJobId) ?? queueGroups[0]?.jobs[0] ?? printJobs[0] ?? null
  const activeJobEvents = activeJob
    ? stageEvents.filter((event) => event.printJobId === activeJob.id)
    : []
  const activeJobTimeline = activeJob ? stageTimeline(activeJob, activeJobEvents) : []
  const activeJobChecklist = activeJob
    ? jobChecklist.filter((item) => item.printJobId === activeJob.id)
    : []

  // Sector KPIs: WIP, lead time, bottleneck stage and throughput of 30 days.
  const openJobs = liveJobs.filter((job) => job.stage !== 'done')
  const lateJobs = openJobs.filter((job) => dueTag(job)?.late).length
  const recentDone = liveJobs.filter(
    (job) =>
      job.stage === 'done' && Boolean(job.completedAt) && (job.completedAt as number) > Date.now() - 30 * 86_400_000,
  )
  const avgLeadTime = recentDone.length
    ? recentDone.reduce(
        (sum, job) => sum + ((job.completedAt ?? job.updatedAt) - job.createdAt),
        0,
      ) / recentDone.length
    : 0
  const stageAverages = JOB_STAGES.map((stage) => {
    const samples = printJobs
      .map((job) =>
        stageTimeline(
          job,
          stageEvents.filter((event) => event.printJobId === job.id),
        ),
      )
      .flat()
      .filter((slice) => slice.stage === stage.key)
    const total = samples.reduce((sum, slice) => sum + slice.ms, 0)
    return { stage: stage.key, label: stage.label, ms: samples.length ? total / samples.length : 0 }
  })
  const bottleneck = stageAverages.reduce(
    (worst, current) => (current.ms > worst.ms ? current : worst),
    { stage: '', label: '', ms: 0 },
  )
  const selectedMaterial = materials.find((material) => material.id === selectedMaterialId) ?? null
  const activeMaterial =
    selectedMaterial?.category === 'aggregate'
      ? null
      : (selectedMaterial ?? filamentMaterials[0] ?? null)
  const activeAggregate =
    selectedMaterial?.category === 'aggregate' && !selectedMaterial.supplyGroup
      ? selectedMaterial
      : (aggregateMaterials[0] ?? null)
  const activeSupply =
    selectedMaterial && isSupply(selectedMaterial) &&
    (supplyFilter === 'all' || selectedMaterial.supplyGroup === supplyFilter)
      ? selectedMaterial
      : (visibleSupplies[0] ?? null)
  const activeSupplyUsages = activeSupply
    ? materialUsages.filter((usage) => usage.materialId === activeSupply.id)
    : []

  // Visão por tipo: só filamentos classificados entram no agrupamento.
  const filamentTypes = [
    ...new Set(filamentMaterials.map((material) => material.filamentType as string).filter(Boolean)),
  ].sort()
  const chartMaterials =
    filamentFilter === 'all'
      ? filamentMaterials
      : filamentMaterials.filter((material) => material.filamentType === filamentFilter)
  const totalFilamentStock = filamentMaterials.reduce((sum, material) => sum + material.currentStock, 0)
  const consumedLast30 = productionLogs
    .filter((log) => log.createdAt > Date.now() - 30 * 86_400_000)
    .reduce((sum, log) => sum + log.weightUsed, 0)

  // Dashboard: the headline KPI of each sector, computed from the same data
  // every module already loads.
  const cashResult = totalIn - totalOut

  const sectorCards: {
    id: string
    icon: string
    title: string
    hint: string
    kpis: SectorKpi[]
  }[] = [
    {
      id: 'invoices',
      icon: 'list',
      title: 'Financeiro',
      hint: 'Faturas e recebimentos',
      kpis: [
        { label: 'A receber', value: brl(openBalance(openInvoices)) },
        {
          label: 'Em atraso',
          value: brl(openBalance(overdueInvoices)),
          tone: overdueInvoices.length ? 'neg' : undefined,
        },
        { label: 'Recebido', value: brl(invoiceSettlements.reduce((sum, settlement) => sum + settlement.amount, 0)) },
        { label: 'Prazo médio', value: `${avgDays} dias` },
      ],
    },
    {
      id: 'cash',
      icon: 'coins',
      title: 'Caixa',
      hint: 'Entradas, saídas e saldo',
      kpis: [
        { label: 'Saldo', value: brl(totalBalance) },
        { label: 'Entradas', value: brl(totalIn) },
        { label: 'Saídas', value: brl(totalOut) },
        { label: 'Resultado', value: brl(cashResult), tone: cashResult < 0 ? 'neg' : 'pos' },
      ],
    },
    {
      id: 'crm',
      icon: 'users',
      title: 'CRM',
      hint: 'Clientes e negócios',
      kpis: [
        { label: 'Empresas', value: String(companies.length) },
        { label: 'Contatos', value: String(contacts.length) },
        { label: 'Orcamentos abertos', value: String(openCrmQuotes.length) },
        { label: 'Pipeline', value: brl(pipeline) },
      ],
    },
    {
      id: 'production',
      icon: 'printer',
      title: 'Produção',
      hint: 'Fila, prazos e gargalos',
      kpis: [
        { label: 'Na fila', value: String(openJobs.length) },
        { label: 'Concluídos 30d', value: String(recentDone.length) },
        { label: 'Lead time médio', value: durationLabel(avgLeadTime) },
        {
          label: 'Gargalo',
          value: bottleneck.ms > 0 ? `${bottleneck.label} · ${durationLabel(bottleneck.ms)}` : '—',
        },
      ],
    },
    {
      id: 'inventory',
      icon: 'cube',
      title: 'Estoque',
      hint: 'Filamentos, agregados, insumos e lotes',
      kpis: [
        { label: 'Valor em estoque', value: brl(stockValue) },
        {
          label: 'Insumos para repor',
          value: String(supplyLowStock.length),
          tone: supplyLowStock.length ? 'neg' : undefined,
        },
        {
          label: 'Abaixo do mínimo',
          value: String(lowStock.length),
          tone: lowStock.length ? 'neg' : undefined,
        },
        { label: 'Itens', value: String(materials.length) },
      ],
    },
  ]

  const openCreate = (key: CreateKey, initialValues?: Record<string, string>) => {
    setEditingRecurring(null)
    setEditingCompany(null)
    setEditingSupply(null)
    setModalInitialValues(initialValues)
    setModalKey(key)
  }

  function openActionButton() {
    if (module === 'crm') {
      openQuote()
      return
    }
    if (module === 'inventory' && inventoryView === 'aggregates') {
      openCreate('aggregate')
      return
    }
    if (module === 'inventory' && inventoryView === 'supplies') {
      openCreate('supply', supplyFilter === 'all' ? undefined : { supply_group: supplyFilter })
      return
    }
    if (module === 'inventory' && inventoryView === 'lots') {
      openCreate('material-lot')
      return
    }
    if (module === 'inventory' && inventoryView === 'finished') {
      setFinishedEntryOpen(true)
      return
    }
    if (actionKey) openCreate(actionKey)
  }

  // Os cartoes do painel apontam para visoes especificas do Financeiro.
  function openSector(id: string) {
    setSearch('')
    if (id === 'invoices') {
      setFinanceView('cobrancas')
      setModule('financeiro')
      return
    }
    if (id === 'cash') {
      setFinanceView('contas')
      setModule('financeiro')
      return
    }
    setModule(id as Module)
  }

  // Ajuste em produto que está em kits: o servidor responde 409 com o resumo, a
  // tela pergunta e repete com a escolha. Retorna null se o usuário cancelar.
  async function postAskingKits<T>(url: string, body: Record<string, unknown>): Promise<T | null> {
    const send = (extra: Record<string, unknown>) =>
      request<T>(url, { method: 'POST', body: JSON.stringify({ ...body, ...extra }) })
    try {
      return await send({})
    } catch (reason) {
      if (!(reason instanceof RequestError) || reason.data.code !== 'kit_impact') throw reason
      const kits = reason.data.kits as KitImpact[]
      const choice = await new Promise<KitChoice>((resolve) => setKitQuestion({ kits, resolve }))
      setKitQuestion(null)
      return choice ? await send({ kit_action: choice }) : null
    }
  }

  function openKitEditor(product: Product | null) {
    if (!kitsReady) {
      setError('Feche e abra o ERP para liberar os kits: o servidor ainda está na versão anterior.')
      return
    }
    setKitEditor({ product })
  }

  const currentCampaign = campaigns?.find((campaign) => campaign.current) ?? null
  const createdNotice = (name: string) =>
    `${name} criado${currentCampaign ? ` na campanha ${currentCampaign.name}` : ''}.`

  async function saveCampaign(campaign: ProductCampaign | null, payload: CampaignPayload) {
    const saved = await request<{ product_campaign: ProductCampaign }>(
      campaign ? `/api/product-campaigns/${campaign.id}` : '/api/product-campaigns',
      { method: campaign ? 'PATCH' : 'POST', body: JSON.stringify(payload) },
    )
    await loadCampaigns()
    filterByCampaign(saved.product_campaign.id)
    setNotice(`Campanha ${payload.name} ${campaign ? 'salva' : 'criada'}.`)
  }

  function filterByCampaign(filter: CampaignFilter) {
    setCampaignFilter(filter)
    setSelectedProductId(null)
  }

  async function setProductCampaigns(product: Product, campaignIds: string[]) {
    if (busy) return
    setBusy(true)
    // Continua no detalhe mesmo que o produto saia da campanha filtrada.
    setSelectedProductId(product.id)
    try {
      await request(`/api/products/${product.id}/campaigns`, {
        method: 'PUT',
        body: JSON.stringify({ campaign_ids: campaignIds }),
      })
      await loadCampaigns()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível mudar as campanhas.')
    } finally {
      setBusy(false)
    }
  }

  async function saveKit(product: Product | null, payload: KitPayload) {
    const saved = await request<{ product: { id: string } }>(
      product ? `/api/kits/${product.id}` : '/api/kits',
      { method: product ? 'PUT' : 'POST', body: JSON.stringify(payload) },
    )
    await loadAll()
    setSelectedProductId(saved.product.id)
    setNotice(product ? `Nova versão de ${payload.name} salva.` : createdNotice(payload.name))
  }

  async function confirmKitRefresh(target: { product: Product; items: KitItem[] }, confirmation: string) {
    await request(`/api/kits/${target.product.id}/refresh`, {
      method: 'POST',
      body: JSON.stringify({ confirmation, product_ids: target.items.map((item) => item.productId) }),
    })
    await loadAll()
    setNotice(`${target.product.name} atualizado.`)
  }

  function kitRefreshSummary({ product, items }: { product: Product; items: KitItem[] }) {
    const next = refreshedTotals(product, items)
    const change = (from: number, to: number) =>
      Math.round(from * 100) === Math.round(to * 100) ? `${brl(to)} (não muda)` : `${brl(from)} → ${brl(to)}`
    return [
      ...items.map((item) => ({
        label: `${qty(item.quantity)}× ${item.name}`,
        value:
          `custo ${change(item.costPrice * item.quantity, item.currentCostPrice * item.quantity)} · ` +
          `preço ${change(item.sellPrice * item.quantity, item.currentSellPrice * item.quantity)}`,
      })),
      { label: 'Custo do kit', value: change(product.costPrice, next.cost) },
      { label: 'Preço do kit', value: change(product.sellPrice, next.sell) },
    ]
  }

  async function saveCalculatorProduct(payload: SaveProductPayload) {
    const target = products.find((product) => product.id === calculatorSeed?.productId) ?? null
    // Interface nova com servidor ainda não reiniciado: ele ignoraria o nome novo.
    if (
      target &&
      !productVersions.some((version) => Array.isArray(version.techLinks)) &&
      (payload.name !== target.name ||
        payload.sku !== (target.sku ?? '') ||
        payload.description !== (target.description ?? ''))
    )
      throw new Error('Feche e abra o ERP antes de mudar nome, SKU ou descrição do produto.')
    const body = {
      name: payload.name || target?.name || 'Produto',
      sku: payload.sku,
      description: payload.description,
      weight_g: payload.inputs.weightG,
      // O tempo da calculadora é da mesa inteira; o do produto (e do job) é por peça.
      print_hours: payload.inputs.printHours / Math.max(1, payload.inputs.pieces || 1),
      cost_price: payload.result.costPerPiece,
      sell_price: payload.result.salePrice,
      margin_pct: payload.result.effectiveMarginPct,
      material_id: payload.inputs.materialId || null,
      inputs: JSON.stringify(payload.inputs),
      cost_breakdown: JSON.stringify(payload.result.lines),
      version_label: payload.versionLabel,
      version_notes: payload.versionNotes,
    }
    const endpoint = target ? `/api/products/${target.id}/versions` : '/api/products'
    const saved = await postAskingKits<{ product: Product }>(endpoint, body)
    if (!saved) throw new Error('Ajuste cancelado: nada foi salvo.')
    if (!target)
      setCalculatorSeed((previous) => ({
        token: previous?.token ?? 0,
        inputs: payload.inputs,
        productId: saved.product.id,
      }))
    await loadAll()
    if (!target) setNotice(createdNotice(body.name))
    if (target) {
      // Volta ao detalhe do produto, já com a versão nova vigente.
      setSelectedProductId(target.id)
      setCalculatorSeed(null)
      setProductionView('products')
      setNotice(`Nova versão de ${payload.name} salva.`)
    }
  }

  async function activateProductVersion(product: Product, version: ProductVersion) {
    if (busy) return
    setBusy(true)
    try {
      const done = await postAskingKits(`/api/products/${product.id}/versions/${version.id}/activate`, {})
      if (done) await loadAll()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível ativar a versão.')
    } finally {
      setBusy(false)
    }
  }

  async function deleteProductVersion(version: ProductVersion) {
    if (busy) return
    if (!window.confirm(`Excluir a versão v${version.version}? Esta ação não pode ser desfeita.`)) return
    setBusy(true)
    try {
      await request(`/api/product-versions/${version.id}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmation: 'apagar' }),
      })
      await loadAll()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível excluir a versão.')
    } finally {
      setBusy(false)
    }
  }

  async function toggleProductActive(product: Product) {
    if (busy) return
    setBusy(true)
    try {
      await request(`/api/products/${product.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ active: !product.active }),
      })
      await loadAll()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível atualizar o produto.')
    } finally {
      setBusy(false)
    }
  }

  function editProduct(product: Product) {
    if (product.isKit) {
      openKitEditor(product)
      return
    }
    const current = productVersions.find(
      (version) => version.productId === product.id && version.version === product.currentVersion,
    )
    if (current) loadVersionIntoCalculator(product, current)
  }

  // Token novo sempre: é ele que recria a calculadora com os campos zerados.
  function startNewCalculation() {
    setCalculatorSeed({ token: Date.now(), inputs: DEFAULT_PRICING_INPUTS, productId: null })
    setProductionView('calculator')
  }

  function cancelProductEdit() {
    if (calculatorSeed?.productId) setSelectedProductId(calculatorSeed.productId)
    setCalculatorSeed(null)
    setProductionView('products')
  }

  function loadVersionIntoCalculator(product: Product, version: ProductVersion) {
    const inputs = parseVersionInputs(version.inputs) ?? DEFAULT_PRICING_INPUTS
    setCalculatorSeed({ token: Date.now(), inputs, productId: product.id })
    setProductionView('calculator')
  }

  async function saveQuote(payload: {
    number: string
    partner_id: string
    valid_until: number | null
    notes: string
    items: {
      product_id: string
      description: string
      quantity: number
      unit_price: number
      discount_pct?: number
    }[]
  }) {
    const editing = quoteDraft?.quote ?? null
    if (editing) {
      await request(`/api/quotes/${editing.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          number: payload.number || editing.number,
          partner_id: payload.partner_id,
          valid_until: payload.valid_until,
          notes: payload.notes,
          items: payload.items,
        }),
      })
    } else {
      await request('/api/quotes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
    }
    setQuoteDraft(null)
    await loadAll()
  }

  function openQuote(partnerId?: string | null) {
    setQuoteDraft({ quote: null, partnerId: partnerId ?? null })
  }

  async function updateQuoteStatus(quote: Quote, status: string) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      // O servidor ajusta a coluna conforme o status; cancelar um orçamento em
      // produção pode pedir confirmação para tirar o job da fila.
      if (await patchQuote(quote.id, { status })) await loadAll()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível atualizar o orçamento.')
    } finally {
      setBusy(false)
    }
  }

  async function duplicateQuote(quote: Quote) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const items = quoteItems
        .filter((item) => item.quoteId === quote.id)
        .map((item) => ({
          product_id: item.productId ?? '',
          description: item.description,
          quantity: item.quantity,
          unit_price: item.unitPrice,
          discount_pct: item.discountPct ?? 0,
        }))
      const created = await request<{ quote: Quote }>('/api/quotes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          partner_id: quote.partnerId ?? '',
          contact_id: quote.contactId ?? '',
          valid_until: quote.validUntil,
          notes: quote.notes ?? '',
          items,
        }),
      })
      await loadAll()
      setSelectedQuoteId(created.quote.id)
      setNotice(`Orçamento ${created.quote.number} duplicado de ${quote.number}.`)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível duplicar o orçamento.')
    } finally {
      setBusy(false)
    }
  }

  async function receiveDeposit(quote: Quote, payload: DepositPayload) {
    const result = await request<{ number: string }>(`/api/quotes/${quote.id}/deposit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    await loadAll()
    setNotice(`Sinal de ${brl(payload.amount)} recebido. Fatura ${result.number} criada com o restante em aberto.`)
  }

  async function convertQuote(quote: Quote) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const result = await request<{ number: string }>(`/api/quotes/${quote.id}/convert`, {
        method: 'POST',
      })
      await loadAll()
      setFinanceView('cobrancas')
      setModule('financeiro')
      setNotice(`Fatura ${result.number} criada em rascunho a partir do orçamento.`)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível gerar a fatura.')
    } finally {
      setBusy(false)
    }
  }

  function openRecurringEditor(recurring: RecurringInvoice) {
    setEditingRecurring(recurring)
    setModalKey('recurring')
  }

  async function updateRecurring(values: Record<string, string>) {
    if (!editingRecurring) return
    await request(`/api/recurring-invoices/${editingRecurring.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: values.name?.trim(),
        partner_id: values.partner_id,
        code: values.code?.trim() || 'REC',
        amount: toNumber(values.amount || '0'),
        due_day: toNumber(values.due_day || '10'),
        start_month: values.start_month,
      }),
    })
    setEditingRecurring(null)
    await loadAll()
  }

  function openCompanyEditor(company: Partner) {
    setEditingRecurring(null)
    setModalInitialValues(undefined)
    setEditingCompany(company)
    setModalKey('company')
  }

  async function updateCompany(values: Record<string, string>) {
    if (!editingCompany) return
    await request(`/api/companies/${editingCompany.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: values.name?.trim() || editingCompany.name,
        phone: values.phone?.trim() || null,
        email: values.email?.trim() || null,
        address: values.address?.trim() || null,
        description: values.description?.trim() || null,
      }),
    })
    setEditingCompany(null)
    await loadAll()
  }

  function editSupply(material: Material) {
    setEditingRecurring(null)
    setEditingCompany(null)
    setModalInitialValues(undefined)
    setEditingSupply(material)
    setModalKey('supply')
  }

  async function updateSupply(values: Record<string, string>) {
    if (!editingSupply) return
    const numberOr = (raw: string | undefined, fallback: number) =>
      raw?.trim() ? toNumber(raw) : fallback
    await request(`/api/materials/${editingSupply.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: values.name?.trim() || editingSupply.name,
        supply_group: values.supply_group || editingSupply.supplyGroup,
        color_name: values.color_name?.trim() || null,
        brand: values.brand?.trim() || null,
        spec: values.spec?.trim() || null,
        unit: values.unit?.trim() || editingSupply.unit,
        minimum_stock: numberOr(values.minimum_stock, 0),
        reorder_point: numberOr(values.reorder_point, 0),
        cost_per_unit: numberOr(values.cost_per_unit, 0),
        supplier: values.supplier?.trim() || null,
        location: values.location?.trim() || null,
      }),
    })
    setEditingSupply(null)
    await loadAll()
  }

  async function createEntity(values: Record<string, string>) {
    if (!modalKey) return
    const config = CREATE[modalKey]
    const payload: Record<string, unknown> = {}
    for (const field of config.fields) {
      // Campos calculados (custo por grama) são refeitos pelo backend.
      if (field.computed) continue
      if (field.visible && !field.visible(values)) continue
      const raw = values[field.key]?.trim() || field.autoValue?.(values).trim()
      if (!raw) continue
      if (field.type === 'number' && Number.isNaN(parseNumber(raw)))
        throw new Error(`O valor de "${field.label}" não é um número: ${raw}`)
      payload[field.key] =
        field.type === 'number'
          ? toNumber(raw)
          : field.type === 'date'
            ? new Date(`${raw}T00:00:00`).getTime()
            : raw
    }
    if (modalKey === 'invoices') {
      payload.subtotal = payload.total ?? 0
      payload.tax_rate = 0
      payload.issue_date = Date.now()
      payload.due_date = payload.due_date ?? null
      if (values.__plan) {
        const draft = JSON.parse(values.__plan) as PlanDraft
        if (draft.mode === 'split') {
          const plan = planPayload(draft, Number(payload.total) || 0)
          if ('error' in plan) throw new Error(plan.error)
          payload.installments = plan
        }
      }
    }
    if (modalKey === 'inventory') payload.category = 'filament'
    if (modalKey === 'aggregate') payload.category = 'aggregate'
    if (modalKey === 'supply') payload.category = 'aggregate'
    if (modalKey === 'supply-usage') {
      const materialId = String(payload.material_id ?? '')
      delete payload.material_id
      await request(`/api/materials/${materialId}/usages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      await loadAll()
      return
    }
    if (modalKey === 'material-lot') {
      // Compra → financeiro: paga na hora (saída no caixa) ou conta a pagar.
      payload.payment = {
        mode: payload.payment_mode ?? 'none',
        cash_account_id: payload.cash_account_id,
        due_date: payload.due_date,
      }
      delete payload.payment_mode
      delete payload.cash_account_id
      delete payload.due_date
    }
    await request(config.endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    await loadAll()
  }

  function settleInvoice(invoice: Invoice, installment?: InvoiceInstallment, preset?: SettlePreset) {
    if (
      !companies.some((company) => company.id === invoice.partnerId) &&
      !suppliers.some((supplier) => supplier.id === invoice.supplierId)
    ) {
      setError('Vincule a fatura a um cliente cadastrado antes de baixar.')
      return
    }
    if (!cashAccounts.length) {
      setError('Crie um caixa no módulo Caixa antes de baixar faturas.')
      return
    }
    // Parcelada: recebe a parcela escolhida ou a próxima em aberto.
    const open = invoiceInstallments
      .filter((part) => part.invoiceId === invoice.id && part.status !== 'paid')
      .sort((a, b) => a.seq - b.seq)
    setSettlingInstallment(installment ?? open[0] ?? null)
    setSettlePreset(preset)
    setSettlingInvoice(invoice)
  }

  async function confirmSettlement(invoice: Invoice, accountId: string, date: string, amount: number) {
    await request(`/api/invoices/${invoice.id}/settle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cash_account_id: accountId,
        date: new Date(`${date}T00:00:00`).getTime(),
        amount,
        ...(settlingInstallment ? { installment_id: settlingInstallment.id } : {}),
      }),
    })
    setSettlingInvoice(null)
    setSettlingInstallment(null)
    await loadAll()
  }

  async function cancelInvoice(invoice: Invoice) {
    if (busy) return
    const got = receivedOf(invoice.id)
    const open = Math.max(0, invoice.total - got)
    if (
      !window.confirm(
        got > 0
          ? `Cancelar a fatura ${invoice.number}? ${brl(got)} já recebido continua no caixa e ${brl(open)} deixa de ser cobrado. Dá para reabrir depois.`
          : `Cancelar a fatura ${invoice.number}? ${brl(open)} deixa de ser cobrado. Dá para reabrir depois.`,
      )
    )
      return
    setBusy(true)
    try {
      await request(`/api/invoices/${invoice.id}/cancel`, { method: 'POST' })
      await loadAll()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível cancelar a fatura.')
    } finally {
      setBusy(false)
    }
  }

  async function reopenInvoice(invoice: Invoice) {
    if (busy) return
    setBusy(true)
    try {
      await request(`/api/invoices/${invoice.id}/reopen`, { method: 'POST' })
      await loadAll()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível reabrir a fatura.')
    } finally {
      setBusy(false)
    }
  }

  async function saveInstallmentPlan(invoice: Invoice, plan: PlanPayload) {
    await request(`/api/invoices/${invoice.id}/installments`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(plan),
    })
    await loadAll()
  }

  async function addInvoiceItem(invoice: Invoice) {
    if (!itemDraft.description.trim() || busy) return
    setBusy(true)
    setError('')
    try {
      await request('/api/invoice-items', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          invoice_id: invoice.id,
          description: itemDraft.description.trim(),
          quantity: 1,
          unit_price: toNumber(itemDraft.value || '0'),
        }),
      })
      setItemDraft({ description: '', value: '' })
      setAddingItem(false)
      await loadAll()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível adicionar o item.')
    } finally {
      setBusy(false)
    }
  }

  async function moveJob(job: PrintJob, stage: string, confirmation?: string) {
    if (busy || !stage || job.stage === stage) return
    setBusy(true)
    try {
      await request(`/api/print-jobs/${job.id}/stage`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stage, ...(confirmation ? { confirmation } : {}) }),
      })
      setStageMove(null)
      await loadAll()
    } finally {
      setBusy(false)
    }
  }

  function requestStageMove(job: PrintJob, stage: string) {
    if (!stage || job.stage === stage) return
    // Going back undoes recorded progress, so it asks for a typed confirmation.
    if (isBackwardMove(job.stage, stage)) {
      setStageMove({ job, stage })
      return
    }
    void moveJob(job, stage).catch((reason) =>
      setError(reason instanceof Error ? reason.message : 'Não foi possível mover o job.'),
    )
  }

  async function toggleJobChecklist(item: JobChecklistItem) {
    try {
      await request(`/api/job-checklist/${item.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ done: !item.done }),
      })
      await loadAll()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível atualizar o checklist.')
    }
  }

  async function addProductChecklist(productId: string, stage: string, label: string) {
    try {
      await request('/api/product-checklist', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ product_id: productId, stage, label }),
      })
      await loadAll()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível salvar a tarefa.')
    }
  }

  async function updateProductChecklist(
    item: ProductChecklistItem,
    patch: { stage?: string; label?: string },
  ) {
    try {
      await request(`/api/product-checklist/${item.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      })
      await loadAll()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível atualizar a tarefa.')
    }
  }

  async function deleteProductChecklist(item: ProductChecklistItem) {
    if (!window.confirm(`Remover a tarefa "${item.label}"?`)) return
    try {
      await request(`/api/product-checklist/${item.id}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmation: 'apagar' }),
      })
      await loadAll()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível remover a tarefa.')
    }
  }

  async function completeJob(job: PrintJob) {
    if (busy) return
    setBusy(true)
    try {
      await request(`/api/print-jobs/${job.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: job.name,
          description: job.description,
          status: 'completed',
          priority: job.priority,
          material: job.material,
          material_id: job.materialId,
          filament_used: job.filamentUsed,
          print_time: job.printTime,
          volume_used: job.volumeUsed,
          final_weight: job.finalWeight,
          sell_price: job.sellPrice,
          cost_price: job.costPrice,
          customer_name: job.customerName,
          partner_id: job.partnerId,
          started_at: job.startedAt,
          completed_at: Date.now(),
        }),
      })
      await loadAll()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível concluir o job.')
    } finally {
      setBusy(false)
    }
  }

  async function generateRecurringInvoices() {
    if (busy || !recurringMonth) return
    setBusy(true)
    setError('')
    setRecurringMessage('')
    try {
      const result = await request<{ created: number; skipped: number }>(
        '/api/recurring-invoices/generate',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ month: recurringMonth }),
        },
      )
      await loadAll()
      setRecurringMessage(
        result.created
          ? `${plural(result.created, 'fatura gerada', 'faturas geradas')} em ${monthLabel(recurringMonth)}.`
          : `Nenhuma fatura nova em ${monthLabel(recurringMonth)} — já estava tudo gerado.`,
      )
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível gerar as faturas.')
    } finally {
      setBusy(false)
    }
  }

  async function toggleRecurringInvoice(recurring: RecurringInvoice) {
    if (busy) return
    setBusy(true)
    try {
      await request(`/api/recurring-invoices/${recurring.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ active: !recurring.active }),
      })
      await loadAll()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível atualizar a recorrência.')
    } finally {
      setBusy(false)
    }
  }

  // Sem settlementId estorna a última baixa da fatura (em parcelada, a última parcela recebida).
  async function reverseSettlement(invoiceId: string, settlementId?: string) {
    if (busy) return
    if (
      !window.confirm(
        'Estornar a baixa? O lançamento será excluído do caixa e o valor voltará a ficar em aberto na fatura.',
      )
    )
      return
    setBusy(true)
    try {
      await request(`/api/invoices/${invoiceId}/reverse`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(settlementId ? { settlement_id: settlementId } : {}),
      })
      setSelectedMovementId(null)
      await loadAll()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível estornar a baixa.')
    } finally {
      setBusy(false)
    }
  }

  async function confirmDelete(target: DeleteTarget, confirmation: string) {
    if (target.kind === 'movements') {
      await request('/api/cash-movements/bulk-delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: target.movements.map((movement) => movement.id), confirmation }),
      })
      setCheckedFinanceIds([])
      setSelectedFinanceId(null)
      await loadAll()
      return
    }
    let endpoint = ''
    if (target.kind === 'invoice') endpoint = `/api/invoices/${target.invoice.id}`
    else if (target.kind === 'movement') endpoint = `/api/cash-movements/${target.movement.id}`
    else if (target.kind === 'recurring') endpoint = `/api/recurring-invoices/${target.recurring.id}`
    else if (target.kind === 'quote') endpoint = `/api/quotes/${target.quote.id}`
    else if (target.kind === 'product') endpoint = `/api/products/${target.product.id}`
    else if (target.kind === 'campaign') endpoint = `/api/product-campaigns/${target.campaign.id}`
    else if (target.kind === 'material') endpoint = `/api/materials/${target.material.id}`
    else if (target.kind === 'material-usage') endpoint = `/api/material-usages/${target.usage.id}`
    else endpoint = `/api/material-lots/${target.lot.id}`
    await request(endpoint, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmation }),
    })
    if (target.kind === 'invoice') setSelectedInvoiceId(null)
    if (target.kind === 'movement') setSelectedMovementId(null)
    if (target.kind === 'quote') setSelectedQuoteId(null)
    if (target.kind === 'product') setSelectedProductId(null)
    if (target.kind === 'material') setSelectedMaterialId(null)
    if (target.kind === 'material-lot') setSelectedLotId(null)
    await loadAll()
  }

  function deleteDescription(target: DeleteTarget) {
    if (target.kind === 'movements') {
      const total = (type: 'in' | 'out') =>
        target.movements
          .filter((movement) => movement.type === type)
          .reduce((sum, movement) => sum + movement.amount, 0)
      return {
        title: `Excluir ${target.movements.length} lançamentos`,
        confirmLabel: `Excluir ${target.movements.length} lançamentos`,
        summary: [
          { label: 'Lançamentos', value: String(target.movements.length) },
          { label: 'Entradas', value: brl(total('in')) },
          { label: 'Saídas', value: brl(total('out')) },
        ],
        hint: 'Os lançamentos saem do caixa e do saldo de uma vez. Se algum tiver virado baixa de fatura ou pagamento de conta a pagar, nada é excluído.',
      }
    }
    if (target.kind === 'invoice')
      return {
        title: 'Excluir fatura',
        confirmLabel: 'Excluir fatura',
        summary: [
          { label: 'Fatura', value: `# ${target.invoice.number}` },
          { label: 'Cliente', value: clientName(target.invoice) },
          { label: 'Valor', value: brl(target.invoice.total) },
        ],
        hint: 'A fatura e os itens dela serão removidos definitivamente. Somente faturas não pagas podem ser excluídas.',
      }
    if (target.kind === 'movement') {
      const account = cashAccounts.find((item) => item.id === target.movement.cashAccountId)
      return {
        title: 'Excluir lançamento',
        confirmLabel: 'Excluir lançamento',
        summary: [
          { label: 'Tipo', value: target.movement.type === 'in' ? 'Entrada' : 'Saída' },
          { label: 'Valor', value: brl(target.movement.amount) },
          { label: 'Descrição', value: target.movement.description },
          { label: 'Caixa', value: account?.name ?? 'Caixa removido' },
        ],
        hint: 'O lançamento sai do caixa e do saldo. Lançamentos com baixa de fatura precisam ser estornados antes.',
      }
    }
    if (target.kind === 'recurring')
      return {
        title: 'Excluir recorrência',
        confirmLabel: 'Excluir recorrência',
        summary: [
          { label: 'Identificação', value: target.recurring.name },
          { label: 'Cliente', value: companyName(target.recurring.partnerId) },
          { label: 'Valor mensal', value: brl(target.recurring.amount) },
        ],
        hint: 'O modelo e os vínculos de mês serão removidos. As faturas já geradas continuam em Faturas.',
      }
    if (target.kind === 'quote')
      return {
        title: 'Excluir orçamento',
        confirmLabel: 'Excluir orçamento',
        summary: [
          { label: 'Orçamento', value: `# ${target.quote.number}` },
          { label: 'Cliente', value: target.quote.partnerId ? companyName(target.quote.partnerId) : 'Sem cliente' },
          { label: 'Total', value: brl(target.quote.total) },
        ],
        hint: 'O orçamento, os itens e as anotações dele serão removidos. Com fatura ou job em produção, ele não pode ser excluído.',
      }
    if (target.kind === 'product') {
      const product = target.product
      return {
        title: 'Excluir produto',
        confirmLabel: 'Excluir produto',
        summary: [
          { label: 'Produto', value: product.name },
          {
            label: 'Versões',
            value: String(productVersions.filter((version) => version.productId === product.id).length),
          },
          { label: 'Preço atual', value: brl(product.sellPrice) },
        ],
        hint: 'O cadastro, o histórico de versões e os cálculos serão removidos. Jobs e orçamentos existentes mantêm os valores já copiados.',
      }
    }
    if (target.kind === 'campaign')
      return {
        title: 'Excluir campanha',
        confirmLabel: 'Excluir campanha',
        summary: [
          { label: 'Campanha', value: target.campaign.name },
          { label: 'Produtos', value: String(target.campaign.productIds.length) },
        ],
        hint: 'Só a campanha é removida. Os produtos continuam no catálogo.',
      }
    if (target.kind === 'material-usage')
      return {
        title: 'Desfazer uso de insumo',
        confirmLabel: 'Desfazer uso',
        summary: [
          { label: 'Insumo', value: target.usage.materialName ?? 'Insumo removido' },
          { label: 'Quantidade', value: `${qty(target.usage.quantity)} ${target.usage.unit ?? ''}` },
          { label: 'Data', value: dateLabel(target.usage.usedAt) },
        ],
        hint: 'A quantidade volta para o estoque e para os mesmos lotes de compra.',
      }
    if (target.kind === 'material')
      return {
        title: 'Excluir material',
        confirmLabel: 'Excluir material',
        summary: [
          { label: 'Material', value: target.material.name },
          {
            label: 'Tipo',
            value: isSupply(target.material)
              ? `Insumo · ${supplyGroupLabel(target.material.supplyGroup)}`
              : target.material.category === 'aggregate'
                ? 'Agregado'
                : 'Filamento',
          },
          {
            label: 'Estoque',
            value: `${qty(target.material.currentStock)} ${target.material.unit}`,
          },
        ],
        hint: 'O material sai do Estoque. Itens usados na ficha técnica de um produto ou em um job não podem ser excluídos.',
      }
    return {
      title: 'Excluir lote de compra',
      confirmLabel: 'Excluir lote',
      summary: [
        { label: 'Lote', value: target.lot.code },
        { label: 'Material', value: target.lot.materialName ?? 'Material removido' },
        { label: 'Restante', value: `${qty(target.lot.remainingQuantity)} ${target.lot.unit}` },
      ],
      hint: 'A quantidade restante sai do estoque do material. Lotes já consumidos por uma produção não podem ser excluídos.',
    }
  }

  const filteredQuotes = useMemo(() => {
    const query = search.trim().toLowerCase()
    if (!query) return quotes
    return quotes.filter(
      (quote) =>
        quote.number.toLowerCase().includes(query) ||
        (quote.partnerId ? companyName(quote.partnerId).toLowerCase().includes(query) : false),
    )
  }, [quotes, search, companies])

  const activeQuote =
    filteredQuotes.find((quote) => quote.id === selectedQuoteId) ?? filteredQuotes[0] ?? null
  const activeQuoteCompany = activeQuote?.partnerId
    ? companies.find((company) => company.id === activeQuote.partnerId) ?? null
    : null
  const activeQuoteItems = activeQuote
    ? quoteItems.filter((item) => item.quoteId === activeQuote.id)
    : []
  const activeQuoteNotes = activeQuote
    ? quoteNotes.filter((note) => note.quoteId === activeQuote.id)
    : []

  // Cada item do orçamento carrega o custo do produto vinculado e o lucro já
  // descontadas as taxas da versão salva. Sem produto, o custo fica zerado.
  const activeQuoteRows = useMemo(
    () =>
      activeQuoteItems.map((item) => {
        const product = item.productId
          ? products.find((entry) => entry.id === item.productId)
          : undefined
        const version = product
          ? productVersions.find(
              (entry) => entry.productId === product.id && entry.version === product.currentVersion,
            )
          : undefined
        const composition = compositionFor(item, product, version)
        const cost = composition
          ? composition.cost
          : product
            ? Math.max(product.costPrice, 0) * Math.max(item.quantity, 1)
            : 0
        return {
          item,
          product,
          cost,
          profit: composition ? composition.profit : item.total - cost,
        }
      }),
    [activeQuoteItems, products, productVersions],
  )

  const activeQuoteFinance = useMemo(() => {
    const sale = activeQuoteRows.reduce((sum, row) => sum + row.item.total, 0)
    const cost = activeQuoteRows.reduce((sum, row) => sum + row.cost, 0)
    const profit = activeQuoteRows.reduce((sum, row) => sum + row.profit, 0)
    return { sale, cost, profit, margin: sale > 0 ? (profit / sale) * 100 : 0 }
  }, [activeQuoteRows])

  // Excluir item da lista: reenvia o orçamento sem ele, e o servidor recalcula
  // subtotal e total a partir dos itens restantes.
  async function removeQuoteItem(item: QuoteItem) {
    if (!activeQuote || busy) return
    const remaining = activeQuoteItems.filter((entry) => entry.id !== item.id)
    if (!remaining.length) {
      setError('O orçamento precisa de pelo menos um item. Exclua o orçamento inteiro para removê-lo.')
      return
    }
    setBusy(true)
    setError('')
    try {
      await request(`/api/quotes/${activeQuote.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: remaining.map((entry) => ({
            product_id: entry.productId ?? '',
            description: entry.description,
            quantity: entry.quantity,
            unit_price: entry.unitPrice,
            from_stock: entry.fromStock ?? 0,
            discount_pct: entry.discountPct ?? 0,
          })),
        }),
      })
      await loadAll()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível excluir o item.')
    } finally {
      setBusy(false)
    }
  }

  // Trocar de card fecha o menu de ações pendente.
  useEffect(() => {
    setQuoteActionsOpen(false)
  }, [activeQuote?.id])
  // Lote único: esgotado sai da lista ativa e fica só no histórico.
  const depletedLots = materialLots.filter((lot) => lot.status === 'depleted')
  const visibleLots = showDepletedLots
    ? materialLots
    : materialLots.filter((lot) => lot.status !== 'depleted')
  const activeLot = materialLots.find((lot) => lot.id === selectedLotId) ?? visibleLots[0] ?? null
  const orderedLots = materialLots.filter((lot) => lot.status === 'ordered')
  const openPayables = payables.filter((payable) => payable.status === 'open')
  const overduePayables = openPayables.filter(
    (payable) => payable.dueDate != null && payable.dueDate < startOfToday(),
  )
  const openBills: OpenBill[] = [
    ...openInvoices.map((invoice) => {
      const part = invoiceInstallments
        .filter((item) => item.invoiceId === invoice.id && item.status !== 'paid')
        .sort((a, b) => a.seq - b.seq)[0]
      return {
        id: invoice.id,
        type: 'in' as const,
        title:
          (invoice.description ?? `Fatura ${invoice.number}`) +
          (part ? (part.isDownPayment ? ' (entrada)' : ` (parcela ${part.seq})`) : ''),
        partyName: clientName(invoice),
        amount: part
          ? Math.max(0, part.amount - receivedOfInstallment(part.id))
          : Math.max(0, invoice.total - receivedOf(invoice.id)),
        dueDate: part?.dueDate ?? invoice.dueDate,
        settle: (preset?: SettlePreset) => settleInvoice(invoice, undefined, preset),
      }
    }),
    ...openPayables.map((payable) => ({
      id: payable.id,
      type: 'out' as const,
      title: payable.description,
      partyName: payable.supplierName ?? 'Sem fornecedor',
      amount: payable.amount,
      dueDate: payable.dueDate,
      settle: (preset?: SettlePreset) => openPayment(payable, preset),
    })),
  ].sort((a, b) => (a.dueDate ?? Infinity) - (b.dueDate ?? Infinity))
  const activePayable =
    payables.find((payable) => payable.id === selectedPayableId) ?? payables[0] ?? null
  const activePayableLot = activePayable?.materialLotId
    ? materialLots.find((lot) => lot.id === activePayable.materialLotId) ?? null
    : null
  // A campanha filtrada pode ter sido excluída: volta a mostrar todos.
  const shownCampaign =
    campaignFilter === 'none' && campaigns?.length
      ? 'none'
      : campaigns?.some((campaign) => campaign.id === campaignFilter)
        ? campaignFilter
        : 'all'
  const listedProducts = productsInCampaign(products, campaigns ?? [], shownCampaign)
  const filteredCampaign = campaigns?.find((campaign) => campaign.id === shownCampaign) ?? null
  const activeProduct =
    products.find((product) => product.id === selectedProductId) ?? listedProducts[0] ?? null
  const activeProductComponents = activeProduct
    ? productComponents.filter((component) => component.productId === activeProduct.id)
    : []
  const activeJobComponents = activeJob
    ? jobComponents.filter((component) => component.printJobId === activeJob.id)
    : []
  const activeJobComponentConsumptions = activeJob
    ? jobComponentConsumptions.filter((row) => row.printJobId === activeJob.id)
    : []
  const calculatorProduct = products.find((product) => product.id === calculatorSeed?.productId) ?? null

  if (!ready)
    return (
      <div className="splash">
        <div className="gate gate-loading">
          <img className="gate-duck" src={patoboiaPato} alt="" />
          <h1 className="gate-title">
            <img src={patoboiaWordmark} alt="PatoBoia Studio · Impressão 3D" />
          </h1>
          <p>Carregando seu workspace…</p>
        </div>
      </div>
    )

  if (!enabled)
    return (
      <div className="splash">
        <div className="gate">
          <img className="gate-duck" src={patoboiaPato} alt="" />
          <h1 className="gate-title">
            <img src={patoboiaWordmark} alt="PatoBoia Studio · Impressão 3D" />
          </h1>
          <p>ERP para impressão 3D — finanças, CRM, produção e estoque em um só lugar.</p>
          {session?.mode === 'freebuff' ? (
            <a className="primary" href="/auth/freebuff/signin?returnTo=%2F">
              Entrar com Freebuff
            </a>
          ) : (
            <p className="notice">
              {session?.mode === 'setup' || !session?.database
                ? 'Esta aplicação ainda está sendo configurada. Tente novamente em instantes.'
                : 'Entre para acessar o ERP.'}
            </p>
          )}
        </div>
      </div>
    )

  // Cada aba do Financeiro cria o que ela mostra.
  const financeAction: { key: CreateKey; label: string } =
    financeView === 'cobrancas'
      ? { key: 'invoices', label: 'Nova conta a receber' }
      : financeView === 'apagar'
        ? { key: 'payable', label: 'Nova conta a pagar' }
        : financeView === 'contas'
          ? { key: 'cash-account', label: 'Novo caixa' }
          : { key: 'movement', label: 'Novo lançamento' }
  const actionKey: CreateKey | null =
    module === 'financeiro' ? financeAction.key : ACTIONS[module]
  const actionLabel =
    module === 'financeiro'
      ? financeAction.label
      : module === 'inventory'
        ? inventoryView === 'aggregates'
          ? 'Novo agregado'
          : inventoryView === 'supplies'
            ? 'Novo insumo'
            : inventoryView === 'finished'
            ? 'Lançar entrada'
            : inventoryView === 'lots'
            ? 'Lançar compra'
            : 'Novo filamento'
        : header.action

  const hasSearch = module === 'financeiro' && (financeView === 'fluxo' || financeView === 'cobrancas')

  return (
    <div className="shell">
      <a
        className="skip-link"
        href="#conteudo"
        onClick={(event) => {
          // O endereço (#/...) guarda a tela atual: só move o foco.
          event.preventDefault()
          titleRef.current?.focus()
        }}
      >
        Pular para o conteúdo
      </a>
      <header className="topbar">
        <div className="brand">
          <img
            className="brand-logo"
            src={patoboiaWordmark}
            alt="PatoBoia Studio · Impressão 3D"
            title="PatoBoia Studio · ERP de Impressão 3D"
          />
        </div>
        <nav className="nav" aria-label="Módulos">
          {MODULES.map((item) => (
            <button
              key={item.id}
              className={module === item.id ? 'active' : undefined}
              aria-current={module === item.id ? 'page' : undefined}
              onClick={() => {
                setModule(item.id)
                setSearch('')
                // Aviso da tela anterior não acompanha a troca de módulo.
                setError('')
                setNotice('')
              }}
            >
              {item.label}
              {item.id === 'inventory' && supplyLowStock.length > 0 && (
                <em
                  className="nav-alert"
                  title={`${plural(supplyLowStock.length, 'insumo', 'insumos')} para repor`}
                  aria-label={`${plural(supplyLowStock.length, 'insumo', 'insumos')} para repor`}
                >
                  {supplyLowStock.length}
                </em>
              )}
            </button>
          ))}
        </nav>
        <div className="top-actions">
          <AlertsBell
            onNavigate={(target) => {
              setModule(target as Module)
              setSearch('')
            }}
            onOpenSettings={() => setModule('settings')}
          />
          <ThemeToggle />
          {hasSearch && (
            <button
              className="icon-btn"
              title="Buscar"
              aria-label="Buscar nesta tela"
              onClick={() => searchRef.current?.focus()}
            >
              <Icon name="search" size={15} />
            </button>
          )}
          <span className="avatar" title={userName}>
            {initials(userName)}
          </span>
          <button
            className={`icon-btn${module === 'settings' ? ' active' : ''}`}
            title="Configurações"
            aria-label="Configurações"
            aria-pressed={module === 'settings'}
            onClick={() => {
              setModule('settings')
              setSearch('')
            }}
          >
            <Icon name="gear" size={15} />
          </button>
        </div>
      </header>

      <main className="page" id="conteudo">
        <div className="page-head">
          <div>
            <h1 ref={titleRef} tabIndex={-1}>
              {header.title}
            </h1>
            <p>{header.subtitle}</p>
          </div>
          {module !== 'dashboard' && module !== 'settings' && (
            <button className="primary" onClick={openActionButton}>
              <Icon name="plus" size={14} />
              {actionLabel}
            </button>
          )}
        </div>

        {/* Fica preso no alto: o aviso aparece mesmo com a página rolada. */}
        <div className="feedback">
          <div role="alert">
            {error && (
              <p className="error">
                <span>{error}</span>
                <button type="button" aria-label="Fechar aviso" onClick={() => setError('')}>
                  <Icon name="close" size={14} />
                </button>
              </p>
            )}
          </div>
          <div role="status">
            {notice && (
              <p className="notice">
                <span>{notice}</span>
                <button type="button" aria-label="Fechar aviso" onClick={() => setNotice('')}>
                  <Icon name="close" size={14} />
                </button>
              </p>
            )}
          </div>
        </div>

        {module === 'dashboard' && (
          <>
            {supplyLowStock.length > 0 && (
              <SupplyAlert
                supplies={supplyLowStock}
                onOpen={() => {
                  setSupplyFilter('all')
                  setSelectedMaterialId(supplyLowStock[0].id)
                  setInventoryView('supplies')
                  setModule('inventory')
                }}
              />
            )}
            <div className="stats">
              <Stat
                label="A receber"
                value={brl(openBalance(openInvoices))}
                note={`${plural(openInvoices.length, 'fatura', 'faturas')} em aberto`}
                icon="coins"
                art
              />
              <Stat
                label="Em atraso"
                value={brl(openBalance(overdueInvoices))}
                note={plural(overdueInvoices.length, 'fatura vencida', 'faturas vencidas')}
                tone={overdueInvoices.length ? 'neg' : undefined}
                icon="warn"
              />
              <Stat
                label="Saldo em caixa"
                value={brl(totalBalance)}
                note={plural(cashAccounts.length, 'caixa', 'caixas')}
                icon="coins"
              />
              <Stat
                label="Em produção"
                value={String(openJobs.length)}
                note={`${plural(recentDone.length, 'concluído', 'concluídos')} em 30 dias`}
                icon="printer"
              />
            </div>

            <div className="dash-grid">
              {sectorCards.map((card) => (
                <SectorCard
                  key={card.id}
                  icon={card.icon}
                  title={card.title}
                  hint={card.hint}
                  kpis={card.kpis}
                  onOpen={() => openSector(card.id)}
                />
              ))}
            </div>
          </>
        )}

        {module === 'settings' && (
          <LazyScreen>
            <SettingsView session={session} userName={userName} />
          </LazyScreen>
        )}

        {module === 'financeiro' && (
          <>
            <div className="segmented subnav" role="tablist" aria-label="Visões financeiras">
              <button
                role="tab"
                aria-selected={financeView === 'fluxo'}
                className={financeView === 'fluxo' ? 'active' : undefined}
                onClick={() => setFinanceView('fluxo')}
              >
                Caixa
                <em>{cashMovements.length}</em>
              </button>
              <button
                role="tab"
                aria-selected={financeView === 'cobrancas'}
                className={financeView === 'cobrancas' ? 'active' : undefined}
                onClick={() => setFinanceView('cobrancas')}
              >
                A receber
                <em>{openInvoices.length}</em>
              </button>
              <button
                role="tab"
                aria-selected={financeView === 'apagar'}
                className={financeView === 'apagar' ? 'active' : undefined}
                onClick={() => setFinanceView('apagar')}
              >
                A pagar
                <em>{openPayables.length}</em>
              </button>
              <button
                role="tab"
                aria-selected={financeView === 'extrato'}
                className={financeView === 'extrato' ? 'active' : undefined}
                onClick={() => setFinanceView('extrato')}
              >
                Conciliação
              </button>
              <button
                role="tab"
                aria-selected={financeView === 'contas'}
                className={financeView === 'contas' ? 'active' : undefined}
                onClick={() => setFinanceView('contas')}
              >
                Contas
                <em>{displayedAccounts.length}</em>
              </button>
            </div>

            {/* ==================== CONCILIAÇÃO COM O EXTRATO ==================== */}
            {financeView === 'extrato' && (
              <LazyScreen>
                <BankImportView
                  cashAccounts={cashAccounts}
                  companies={companies}
                  suppliers={suppliers}
                  categories={Array.from(
                    new Set(
                      cashMovements
                        .map((movement) => movement.category)
                        .filter((category): category is string => Boolean(category)),
                    ),
                  ).sort((a, b) => a.localeCompare(b, 'pt-BR'))}
                  movements={cashMovements}
                  openBills={openBills}
                  onChanged={loadAll}
                  onNotice={setNotice}
                />
              </LazyScreen>
            )}

            {/* ==================== FLUXO DE CAIXA (unificado) ==================== */}
            {financeView === 'fluxo' && (
              <>
                <div className="stats">
                  <Stat
                    label="Saldo total"
                    value={brl(totalBalance)}
                    note={plural(cashAccounts.filter((account) => account.active).length, 'conta ativa', 'contas ativas')}
                    icon="coins"
                    art
                  />
                  <Stat
                    label="Entradas"
                    value={brl(totalIn)}
                    note={plural(cashMovements.filter((movement) => movement.type === 'in').length, 'lançamento', 'lançamentos')}
                    icon="in"
                  >
                    <MiniBars
                      values={cashMovements
                        .filter((movement) => movement.type === 'in')
                        .map((movement) => movement.amount)}
                    />
                  </Stat>
                  <Stat
                    label="Saídas"
                    value={brl(totalOut)}
                    note={plural(cashMovements.filter((movement) => movement.type === 'out').length, 'lançamento', 'lançamentos')}
                    icon="out"
                  >
                    <MiniBars
                      values={cashMovements
                        .filter((movement) => movement.type === 'out')
                        .map((movement) => movement.amount)}
                    />
                  </Stat>
                  <Stat
                    label="A receber"
                    value={brl(openBalance(openInvoices))}
                    note={
                      overdueInvoices.length
                        ? `${plural(overdueInvoices.length, 'conta', 'contas')} em atraso`
                        : `${plural(openInvoices.length, 'conta', 'contas')} em aberto`
                    }
                    tone={overdueInvoices.length ? 'neg' : undefined}
                    icon="coins"
                  />
                  <Stat
                    label="A pagar"
                    value={brl(openPayables.reduce((sum, payable) => sum + payable.amount, 0))}
                    note={
                      overduePayables.length
                        ? plural(overduePayables.length, 'conta vencida', 'contas vencidas')
                        : `${plural(openPayables.length, 'conta', 'contas')} em aberto`
                    }
                    tone={overduePayables.length ? 'neg' : undefined}
                    icon="coins"
                  />
                </div>

                <div className="filters">
                  <ClearFilters
                    count={
                      [
                        movementFilter !== 'all',
                        financeSubtypeFilter !== 'all',
                        accountFilter !== 'all',
                        companyFilter !== 'all',
                        Boolean(search),
                      ].filter(Boolean).length
                    }
                    onClear={() => {
                      setMovementFilter('all')
                      setFinanceSubtypeFilter('all')
                      setAccountFilter('all')
                      setCompanyFilter('all')
                      setSearch('')
                    }}
                  />
                  <select
                    className="filter-pill"
                    value={financeSubtypeFilter}
                    onChange={(event) => setFinanceSubtypeFilter(event.target.value as FinanceSubtypeFilter)}
                    aria-label="Tipo de movimento"
                  >
                    <option value="all">Todos os movimentos</option>
                    <option value="invoice">Baixas de contas a receber</option>
                    <option value="payable">Baixas de contas a pagar</option>
                    <option value="movement">Antigos, sem conta vinculada</option>
                    <option value="reconciled">Conciliados com o extrato</option>
                    <option value="unreconciled">Não conciliados</option>
                  </select>
                  <select
                    className="filter-pill"
                    value={accountFilter}
                    onChange={(event) => setAccountFilter(event.target.value)}
                    aria-label="Conta"
                  >
                    <option value="all">Todas as contas</option>
                    {displayedAccounts.map((account) => (
                      <option key={account.id} value={account.id}>{account.name}</option>
                    ))}
                  </select>
                  <select
                    className="filter-pill"
                    value={companyFilter}
                    onChange={(event) => setCompanyFilter(event.target.value)}
                    aria-label="Contraparte"
                  >
                    <option value="all">Todas as contrapartes</option>
                    {companies.map((company) => (
                      <option key={company.id} value={company.id}>{company.name}</option>
                    ))}
                    {suppliers.map((supplier) => (
                      <option key={supplier.id} value={supplier.id}>{supplier.name}</option>
                    ))}
                  </select>
                  <label className="search">
                    <Icon name="search" size={14} />
                    <input
                      ref={searchRef}
                      value={search}
                      onChange={(event) => setSearch(event.target.value)}
                      placeholder="Buscar lançamento, fatura, cliente ou fornecedor"
                      aria-label="Buscar movimento"
                    />
                  </label>
                </div>

                {openBills.length > 0 && (
                  <section className="settle-card open-bills" aria-label="Contas aguardando baixa">
                    <div className="settle-head">
                      <div>
                        <h3>Aguardando baixa</h3>
                        <p>Contas em aberto. Só entram no saldo do caixa depois da baixa.</p>
                      </div>
                      <div className="open-bills-links">
                        <button className="tiny-btn" onClick={() => setFinanceView('cobrancas')}>
                          A receber ({openInvoices.length})
                        </button>
                        <button className="tiny-btn" onClick={() => setFinanceView('apagar')}>
                          A pagar ({openPayables.length})
                        </button>
                      </div>
                    </div>
                    <ul>
                      {openBills.slice(0, 5).map((bill) => (
                        <li key={bill.id}>
                          <span className={`pill ${bill.type === 'in' ? 'paid' : 'overdue'}`}>
                            {bill.type === 'in' ? 'A receber' : 'A pagar'}
                          </span>
                          <span className="open-bills-main">
                            <strong>{bill.title}</strong>
                            <small>
                              {bill.partyName}
                              {bill.dueDate ? ` · vence ${dateLabel(bill.dueDate)}` : ' · sem vencimento'}
                            </small>
                          </span>
                          <strong>{brl(bill.amount)}</strong>
                          <button className="ghost" disabled={busy} onClick={() => bill.settle()}>
                            Baixar
                          </button>
                        </li>
                      ))}
                    </ul>
                  </section>
                )}

                <div className="tabs-row">
                  <div className="segmented" role="tablist" aria-label="Tipo de lançamento">
                    {movementTabs.map((tab) => (
                      <button
                        key={tab.id}
                        role="tab"
                        aria-selected={movementFilter === tab.id}
                        className={movementFilter === tab.id ? 'active' : undefined}
                        onClick={() => setMovementFilter(tab.id)}
                      >
                        {tab.label}
                        <em>{tab.count}</em>
                      </button>
                    ))}
                  </div>
                  <div className="view-btns">
                    <button className="ghost" onClick={() => openCreate('company')}>
                      + Cliente
                    </button>
                    <button className="ghost" onClick={() => openCreate('supplier')}>
                      + Fornecedor
                    </button>
                  </div>
                </div>

                <div className="board">
                  <section className="list-panel" aria-label="Movimentações financeiras">
                    <div className="list-head">
                      <h3>Movimentações</h3>
                      <span title="Segure Ctrl para marcar vários ou Shift para marcar um intervalo">
                        {checkedFinanceRows.length > 1
                          ? `${checkedFinanceRows.length} selecionados`
                          : filteredFinanceRows.length}
                      </span>
                    </div>
                    {filteredFinanceRows.length ? (
                      <ul className="rows">
                        {filteredFinanceRows.map((row) => (
                          <li key={row.id}>
                            <button
                              className={`row ${
                                (checkedFinanceRows.length > 1
                                  ? checkedFinanceIds.includes(row.id)
                                  : selectedFinanceId === row.id)
                                  ? 'selected'
                                  : ''
                              }`}
                              aria-pressed={checkedFinanceIds.includes(row.id) || undefined}
                              onClick={(event) => clickFinanceRow(event, row.id)}
                            >
                              <span className="ava">{initials(row.partyName ?? '')}</span>
                              <span className="row-main">
                                <strong>{row.title}</strong>
                                <small>
                                  {row.subtitle ?? ''}
                                  {row.date ? ` · ${dateLabel(row.date)}` : ''}
                                </small>
                              </span>
                              <span className={`pill ${row.type === 'in' ? 'paid' : 'overdue'}`}>
                                {row.label}
                              </span>
                              <span className="amount">
                                {row.type === 'in' ? '+' : '−'} {brl(row.amount)}
                              </span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <div className="list-empty">
                        <p>
                          {cashAccounts.length
                            ? 'Nenhum movimento encontrado.'
                            : 'Crie uma conta para começar a registrar movimentos.'}
                        </p>
                        <button
                          className="ghost-light"
                          onClick={() =>
                            openCreate(cashAccounts.length ? 'movement' : 'cash-account')
                          }
                        >
                          {cashAccounts.length ? 'Novo lançamento' : 'Criar conta'}
                        </button>
                      </div>
                    )}
                  </section>

                  <section className="detail" aria-label="Detalhe do movimento">
                    {checkedFinanceRows.length > 1 ? (
                      <>
                        <div className="detail-head">
                          <div>
                            <small className="kicker">Seleção múltipla</small>
                            <h3>{checkedFinanceRows.length} lançamentos selecionados</h3>
                            <span className="pill paid">Ctrl alterna · Shift seleciona o intervalo</span>
                          </div>
                        </div>
                        <div className="tiles">
                          <div className="tile">
                            <span>
                              <small>Entradas</small>
                              <strong>
                                {brl(
                                  checkedFinanceRows
                                    .filter((row) => row.type === 'in')
                                    .reduce((sum, row) => sum + row.amount, 0),
                                )}
                              </strong>
                            </span>
                          </div>
                          <div className="tile">
                            <span>
                              <small>Saídas</small>
                              <strong>
                                {brl(
                                  checkedFinanceRows
                                    .filter((row) => row.type === 'out')
                                    .reduce((sum, row) => sum + row.amount, 0),
                                )}
                              </strong>
                            </span>
                          </div>
                          <div className="tile">
                            <span>
                              <small>Podem ser excluídos</small>
                              <strong>{bulkDeletable.length}</strong>
                            </span>
                          </div>
                        </div>
                        {bulkBlocked > 0 && (
                          <p className="calc-hint">
                            {plural(bulkBlocked, 'lançamento', 'lançamentos')} da seleção não entram na exclusão: baixas usam o estorno e
                            conciliados precisam ser soltos do extrato antes.
                          </p>
                        )}
                        <div className="detail-foot">
                          <div className="foot-values">
                            <span>
                              <small>Saldo da seleção</small>
                              <strong>
                                {brl(
                                  checkedFinanceRows.reduce(
                                    (sum, row) => sum + (row.type === 'in' ? row.amount : -row.amount),
                                    0,
                                  ),
                                )}
                              </strong>
                            </span>
                          </div>
                          <div className="foot-actions">
                            <button className="ghost" onClick={() => setCheckedFinanceIds([])}>
                              Limpar seleção
                            </button>
                            <button
                              className="pay-btn"
                              disabled={busy || !bulkDeletable.length}
                              onClick={() =>
                                setPendingDelete({
                                  kind: 'movements',
                                  movements: bulkDeletable.map((row) => row.movement as CashMovement),
                                })
                              }
                            >
                              Excluir {plural(bulkDeletable.length, 'lançamento', 'lançamentos')}
                            </button>
                          </div>
                        </div>
                      </>
                    ) : activeFinanceRow ? (
                      <>
                        <div className="detail-head">
                          <div>
                            <small className="kicker">
                              {FINANCE_KIND[activeFinanceRow.kind]}
                            </small>
                            <h3>{activeFinanceRow.title}</h3>
                            <span className="chip-light">
                              {activeFinanceRow.type === 'in' ? 'Entrada' : 'Saída'}
                              {activeFinanceRow.category ? ` · ${activeFinanceRow.category}` : ''}
                            </span>
                          </div>
                          <div className="parties">
                            <div className="party">
                              <small>Contraparte</small>
                              <div className="party-row">
                                <span className="party-logo">{initials(activeFinanceRow.partyName ?? '')}</span>
                                <strong>{activeFinanceRow.partyName ?? '—'}</strong>
                              </div>
                            </div>
                            <div className="party">
                              <small>Conta</small>
                              <div className="party-row">
                                <span className="party-avatar">
                                  {initials(activeFinanceRow.accountName ?? '—')}
                                </span>
                                <span>
                                  <strong>{activeFinanceRow.accountName ?? 'Conta removida'}</strong>
                                  <em>Data: {dateLabel(activeFinanceRow.date)}</em>
                                </span>
                              </div>
                            </div>
                          </div>
                        </div>

                        <div className="tiles">
                          <div className="tile">
                            <span>
                              <small>Valor</small>
                              <strong>
                                {activeFinanceRow.type === 'in' ? '+' : '−'}
                                {brl(activeFinanceRow.amount)}
                              </strong>
                            </span>
                          </div>
                          {activeFinanceRow.kind === 'invoice' && (
                            <>
                              <div className="tile">
                                <span>
                                  <small>Fatura</small>
                                  <strong>{activeFinanceRow.invoiceNumber ?? '—'}</strong>
                                </span>
                              </div>
                              <div className="tile">
                                <span>
                                  <small>Status</small>
                                  <strong>{activeFinanceRow.invoiceStatus ?? '—'}</strong>
                                </span>
                              </div>
                              <div className="tile">
                                <span>
                                  <small>Itens</small>
                                  <strong>{activeFinanceRow.itemCount ?? 0}</strong>
                                </span>
                              </div>
                            </>
                          )}
                          <div className="tile">
                            <span>
                              <small>Categoria</small>
                              <strong>{activeFinanceRow.category || 'Sem categoria'}</strong>
                            </span>
                          </div>
                          <div className="tile">
                            <span>
                              <small>Extrato do banco</small>
                              <strong>
                                {activeFinanceRow.movement?.bankLineId ? 'Conciliado' : 'Não conciliado'}
                              </strong>
                            </span>
                          </div>
                        </div>

                        <div className="detail-foot">
                          <div className="foot-values">
                            <span>
                              <small>Saldo da conta</small>
                              <strong>{brl(activeFinanceRow.accountBalance ?? 0)}</strong>
                            </span>
                            <span>
                              <small>Lançamentos na conta</small>
                              <strong>{activeFinanceRow.accountMovementCount ?? 0}</strong>
                            </span>
                          </div>
                          <div className="foot-actions">
                            {activeFinanceRow.movement?.bankLineId && (
                              <button className="ghost" onClick={() => setFinanceView('extrato')}>
                                Ver na conciliação
                              </button>
                            )}
                            {!activeFinanceRow.movement?.bankLineId && activeFinanceRow.payableId && (
                              <button
                                className="pay-btn"
                                disabled={busy}
                                onClick={() => {
                                  const payable = payables.find(
                                    (item) => item.id === activeFinanceRow.payableId,
                                  )
                                  if (payable) void reversePayable(payable)
                                }}
                              >
                                Estornar baixa
                              </button>
                            )}
                            {!activeFinanceRow.movement?.bankLineId &&
                              activeFinanceRow.kind === 'invoice' &&
                              activeFinanceRow.settlementId &&
                              activeFinanceRow.invoiceId && (
                                <button
                                  className="pay-btn"
                                  disabled={busy}
                                  onClick={() =>
                                    void reverseSettlement(
                                      activeFinanceRow.invoiceId as string,
                                      activeFinanceRow.settlementId ?? undefined,
                                    )
                                  }
                                >
                                  Estornar baixa
                                </button>
                              )}
                            {activeFinanceRow.kind === 'movement' &&
                              activeFinanceRow.movement &&
                              !activeFinanceRow.movement.bankLineId &&
                              !payableMovementIds.has(activeFinanceRow.movement.id) && (
                              <button
                                className="pay-btn"
                                disabled={busy}
                                onClick={() =>
                                  setPendingDelete({
                                    kind: 'movement',
                                    movement: activeFinanceRow.movement as CashMovement,
                                  })
                                }
                              >
                                Excluir lançamento
                              </button>
                            )}
                          </div>
                        </div>
                      </>
                    ) : (
                      <div className="empty-detail">
                        <h3>{cashAccounts.length ? 'Nenhum movimento' : 'Nenhuma conta cadastrada'}</h3>
                        <p>
                          {cashAccounts.length
                            ? 'Crie uma conta a receber ou a pagar e dê baixa quando o dinheiro entrar ou sair.'
                            : 'Crie uma conta para começar a registrar movimentos.'}
                        </p>
                        <button
                          className="pay-btn"
                          onClick={() =>
                            openCreate(cashAccounts.length ? 'movement' : 'cash-account')
                          }
                        >
                          {cashAccounts.length ? 'Novo lançamento' : 'Criar conta'}
                        </button>
                      </div>
                    )}
                  </section>
                </div>
              </>
            )}

            {/* ==================== COBRANÇAS (FATURAS) ==================== */}
            {financeView === 'cobrancas' && (
              <>
                <div className="stats">
                  <Stat
                    label="Em atraso"
                    value={brl(openBalance(overdueInvoices))}
                    note={plural(overdueInvoices.length, 'fatura vencida', 'faturas vencidas')}
                    tone={overdueInvoices.length ? 'neg' : undefined}
                    icon="warn"
                    art
                  />
                  <Stat
                    label="A vencer"
                    value={brl(openBalance(upcomingInvoices))}
                    note="em aberto no período"
                    icon="calendar"
                  >
                    <MiniBars values={upcomingInvoices.map((invoice) => invoice.total)} />
                  </Stat>
                  <Stat
                    label="Saldo a receber"
                    value={brl(openBalance(openInvoices))}
                    note="aguardando pagamento"
                    icon="coins"
                  >
                    <div className="mini-tiles">
                      <span className="mini-tile">
                        <small>Pagas</small>
                        <strong>{paidInvoices.length}</strong>
                      </span>
                      <span className="mini-tile accent">
                        <small>Pendentes</small>
                        <strong>{openInvoices.length}</strong>
                      </span>
                      <button className="tiny-btn" onClick={() => setStatusFilter('unpaid')}>
                        Ver em aberto
                      </button>
                    </div>
                  </Stat>
                </div>

                <section className="settle-card recurring-card" aria-label="Faturas recorrentes">
                  <div className="settle-head">
                    <div>
                      <h3>Faturas recorrentes</h3>
                      <p>Cobranças mensais criadas a partir de um modelo.</p>
                    </div>
                    <div className="recurring-controls">
                      <input
                        className="recurring-month"
                        type="month"
                        value={recurringMonth}
                        onChange={(event) => {
                          setRecurringMonth(event.target.value)
                          setRecurringMessage('')
                        }}
                        aria-label="Mês de geração"
                      />
                      <button
                        className="tiny-btn"
                        disabled={
                          busy ||
                          !recurringMonth ||
                          !recurringInvoices.some((model) => model.active)
                        }
                        onClick={() => void generateRecurringInvoices()}
                      >
                        Gerar mês
                      </button>
                      <button className="tiny-btn" onClick={() => openCreate('recurring')}>
                        + Modelo
                      </button>
                    </div>
                  </div>
                  {recurringInvoices.length ? (
                    <ul className="settle-list">
                      {recurringInvoices.map((model) => {
                        const occurrence = recurringOccurrences.find(
                          (item) =>
                            item.recurringInvoiceId === model.id && item.month === recurringMonth,
                        )
                        const statusLabel = !model.active
                          ? 'Inativa'
                          : model.startMonth > recurringMonth
                            ? `Início ${monthLabel(model.startMonth)}`
                            : occurrence
                              ? 'Gerada'
                              : 'Pendente'
                        const statusTone = !model.active ? 'off' : occurrence ? 'done' : 'pending'
                        return (
                          <li key={model.id}>
                            <span className="settle-ava">{initials(companyName(model.partnerId))}</span>
                            <span className="settle-main">
                              <strong>{model.name}</strong>
                              <small>
                                {companyName(model.partnerId)} · dia {model.dueDay} · prefixo {model.code}
                              </small>
                            </span>
                            <span className={`recurring-status ${statusTone}`}>{statusLabel}</span>
                            <span className="settle-amount">{brl(model.amount)}</span>
                            <span className="recurring-actions">
                              <button
                                className="tiny-btn"
                                disabled={busy}
                                onClick={() => openRecurringEditor(model)}
                              >
                                Editar
                              </button>
                              <button
                                className="tiny-btn"
                                disabled={busy}
                                onClick={() => void toggleRecurringInvoice(model)}
                              >
                                {model.active ? 'Desativar' : 'Ativar'}
                              </button>
                              <button
                                className="tiny-btn"
                                disabled={busy}
                                onClick={() =>
                                  setPendingDelete({ kind: 'recurring', recurring: model })
                                }
                              >
                                Excluir
                              </button>
                            </span>
                          </li>
                        )
                      })}
                    </ul>
                  ) : (
                    <p className="settle-empty">
                      Nenhum modelo recorrente. Crie um para gerar a mesma fatura todos os meses.
                    </p>
                  )}
                  {recurringMessage && <p className="modal-hint">{recurringMessage}</p>}
                </section>

                <div className="filters">
                  <ClearFilters
                    count={
                      [statusFilter !== 'all', companyFilter !== 'all', Boolean(search)].filter(Boolean)
                        .length
                    }
                    onClear={() => {
                      setStatusFilter('all')
                      setCompanyFilter('all')
                      setSearch('')
                    }}
                  />
                  <select
                    className="filter-pill"
                    value={statusFilter}
                    onChange={(event) => setStatusFilter(event.target.value as StatusFilter)}
                    aria-label="Status"
                  >
                    <option value="all">Todos os status</option>
                    {invoices.some(isDraft) && <option value="draft">Rascunho</option>}
                    <option value="unpaid">Em aberto</option>
                    <option value="paid">Recebidas</option>
                  </select>
                  <select
                    className="filter-pill"
                    value={companyFilter}
                    onChange={(event) => setCompanyFilter(event.target.value)}
                    aria-label="Cliente"
                  >
                    <option value="all">Todos os clientes</option>
                    {companies.map((company) => (
                      <option key={company.id} value={company.id}>{company.name}</option>
                    ))}
                  </select>
                  <label className="search">
                    <Icon name="search" size={14} />
                    <input
                      ref={searchRef}
                      value={search}
                      onChange={(event) => setSearch(event.target.value)}
                      placeholder="Buscar por número ou cliente"
                      aria-label="Buscar fatura"
                    />
                  </label>
                </div>

                <div className="tabs-row">
                  <div className="segmented" role="tablist" aria-label="Filtro de faturas">
                    {invoiceTabs.map((tab) => (
                      <button
                        key={tab.id}
                        role="tab"
                        aria-selected={statusFilter === tab.id}
                        className={statusFilter === tab.id ? 'active' : undefined}
                        onClick={() => setStatusFilter(tab.id)}
                      >
                        {tab.label}
                        <em>{tab.count}</em>
                      </button>
                    ))}
                  </div>
                </div>

                <div className="board">
                  <section className="list-panel" aria-label="Lista de faturas">
                    <div className="list-head">
                      <h3>Contas a receber</h3>
                      <span>{filteredInvoices.length}</span>
                    </div>
                    {filteredInvoices.length ? (
                      <ul className="rows">
                        {filteredInvoices.map((invoice) => {
                          const status = invoiceStatus(invoice)
                          return (
                            <li key={invoice.id}>
                              <button
                                className={`row ${selectedInvoiceId === invoice.id ? 'selected' : ''}`}
                                onClick={() => setSelectedInvoiceId(invoice.id)}
                              >
                                <span className="ava">{initials(clientName(invoice))}</span>
                                <span className="row-main">
                                  <strong>{invoice.description ?? `# ${invoice.number}`}</strong>
                                  <small>
                                    {clientName(invoice)}
                                    {invoice.dueDate ? ` · vence ${dateLabel(invoice.dueDate)}` : ''}
                                  </small>
                                </span>
                                <span className={`pill ${status.tone}`}>{status.label}</span>
                                <span className="amount">{brl(invoice.total)}</span>
                              </button>
                            </li>
                          )
                        })}
                      </ul>
                    ) : (
                      <div className="list-empty">
                        <p>Nenhuma conta a receber encontrada.</p>
                        <button className="ghost-light" onClick={() => openCreate('invoices')}>
                          Criar fatura
                        </button>
                      </div>
                    )}
                  </section>

                  <section className="detail" aria-label="Detalhes da fatura">
                    {activeInvoice ? (
                      <>
                        <div className="detail-head">
                          <div>
                            <small className="kicker">Detalhes da fatura</small>
                            <h3># {activeInvoice.number}</h3>
                            <span className="chip-light">{invoiceStatus(activeInvoice).label}</span>
                          </div>
                          <div className="parties">
                            <div className="party">
                              <small>Empresa</small>
                              <div className="party-row">
                                <span className="party-logo">{initials(clientName(activeInvoice))}</span>
                                <strong>{clientName(activeInvoice)}</strong>
                              </div>
                            </div>
                            <div className="party">
                              <small>Cliente</small>
                              <div className="party-row">
                                <span className="party-avatar">{initials(clientName(activeInvoice))}</span>
                                <span>
                                  <strong>{clientName(activeInvoice)}</strong>
                                  <em>Contato comercial</em>
                                </span>
                              </div>
                            </div>
                          </div>
                        </div>

                        <div className="tiles">
                          {activeItems.map((item) => (
                            <div className="tile" key={item.id}>
                              <span>
                                <small>{item.description}</small>
                                <strong>{brl(item.total)}</strong>
                              </span>
                              <Icon name="arrow" size={13} />
                            </div>
                          ))}
                          {!activeItems.length && (
                            <div className="tile muted">
                              <span>
                                <small>Itens da fatura</small>
                                <strong>Nenhum item</strong>
                              </span>
                            </div>
                          )}
                          {addingItem ? (
                            <form
                              className="tile-form"
                              onSubmit={(event) => {
                                event.preventDefault()
                                void addInvoiceItem(activeInvoice)
                              }}
                            >
                              <input
                                placeholder="Descrição"
                                value={itemDraft.description}
                                onChange={(event) =>
                                  setItemDraft((previous) => ({
                                    ...previous,
                                    description: event.target.value,
                                  }))
                                }
                                autoFocus
                              />
                              <input
                                placeholder="Valor"
                                value={itemDraft.value}
                                onChange={(event) =>
                                  setItemDraft((previous) => ({
                                    ...previous,
                                    value: event.target.value,
                                  }))
                                }
                              />
                              <button type="submit" className="round-btn" disabled={busy}>
                                <Icon name="check" size={14} />
                              </button>
                            </form>
                          ) : (
                            <button className="tile tile-add" onClick={() => setAddingItem(true)}>
                              <span className="plus">+</span>
                              <span>Adicionar item</span>
                            </button>
                          )}
                        </div>

                        <div className="plan-section">
                          <div className="plan-section-head">
                            <strong>
                              {activeInstallments.length
                                ? `Parcelado em ${activeInstallments.length}x`
                                : 'Recebimento à vista'}
                            </strong>
                            {!isPaid(activeInvoice) && !isCancelled(activeInvoice) && !activeInvoiceSettlement && (
                              <button
                                type="button"
                                className="plan-adjust"
                                disabled={busy}
                                onClick={() => setPlanningInvoice(activeInvoice)}
                              >
                                {activeInstallments.length ? 'Ajustar parcelamento' : 'Parcelar'}
                              </button>
                            )}
                          </div>
                          {activeInstallments.length > 0 && (
                            <InstallmentList
                              parts={activeInstallments}
                              busy={busy}
                              cancelled={isCancelled(activeInvoice)}
                              receivedOf={receivedOfInstallment}
                              onReceive={(part) => settleInvoice(activeInvoice, part)}
                            />
                          )}
                        </div>

                        <div className="detail-foot">
                          <div className="foot-values">
                            <span>
                              <small>Total</small>
                              <strong>{brl(activeInvoice.total)}</strong>
                            </span>
                            <span>
                              <small>Recebido</small>
                              <strong>{brl(activeReceived)}</strong>
                            </span>
                            <span>
                              <small>{isCancelled(activeInvoice) ? 'Cancelado' : 'Saldo devido'}</small>
                              <strong>
                                {isPaid(activeInvoice)
                                  ? brl(0)
                                  : brl(Math.max(0, activeInvoice.total - activeReceived))}
                              </strong>
                            </span>
                          </div>
                          <div className="foot-actions">
                            {!isPaid(activeInvoice) && (
                              <button
                                className="round-btn"
                                title="Excluir fatura"
                                aria-label="Excluir fatura"
                                disabled={busy}
                                onClick={() => setPendingDelete({ kind: 'invoice', invoice: activeInvoice })}
                              >
                                <Icon name="trash" size={14} />
                              </button>
                            )}
                            {!isPaid(activeInvoice) && !isCancelled(activeInvoice) && (
                              <button
                                className="round-btn"
                                title="Cancelar fatura (o que já foi recebido fica no caixa)"
                                aria-label="Cancelar fatura"
                                disabled={busy}
                                onClick={() => void cancelInvoice(activeInvoice)}
                              >
                                <Icon name="close" size={14} />
                              </button>
                            )}
                            {isCancelled(activeInvoice) && (
                              <button
                                className="pay-btn"
                                disabled={busy}
                                onClick={() => void reopenInvoice(activeInvoice)}
                              >
                                Reabrir fatura
                              </button>
                            )}
                            {activeInvoiceSettlement && !isCancelled(activeInvoice) && (
                              <button
                                className={isPaid(activeInvoice) ? 'pay-btn' : 'ghost'}
                                disabled={busy}
                                title="Desfaz a última baixa desta fatura"
                                onClick={() => void reverseSettlement(activeInvoice.id)}
                              >
                                {activeInstallments.length ? 'Estornar última baixa' : 'Estornar baixa'}
                              </button>
                            )}
                            {!isPaid(activeInvoice) && !isCancelled(activeInvoice) && (
                              <button
                                className="pay-btn"
                                disabled={busy}
                                onClick={() => settleInvoice(activeInvoice)}
                              >
                                {nextOpenInstallment
                                  ? nextOpenInstallment.isDownPayment
                                    ? 'Receber entrada'
                                    : `Receber parcela ${nextOpenInstallment.seq}`
                                  : 'Baixar no caixa'}
                              </button>
                            )}
                            {isPaid(activeInvoice) && !activeInvoiceSettlement && (
                              <button className="pay-btn" disabled>
                                Paga
                              </button>
                            )}
                          </div>
                        </div>
                      </>
                    ) : (
                      <div className="empty-detail">
                        <h3>Nenhuma fatura selecionada</h3>
                        <p>
                          Crie sua primeira fatura para acompanhar valores, vencimentos e itens.
                        </p>
                        <button className="pay-btn" onClick={() => openCreate('invoices')}>
                          Criar uma fatura
                        </button>
                      </div>
                    )}
                  </section>
                </div>
              </>
            )}

            {/* ==================== CONTAS ==================== */}
            {/* ==================== CONTAS A PAGAR ==================== */}
            {financeView === 'apagar' && (
              <>
                <div className="stats">
                  <Stat
                    label="Em aberto"
                    value={brl(openPayables.reduce((sum, payable) => sum + payable.amount, 0))}
                    note={`${plural(openPayables.length, 'conta', 'contas')} a pagar`}
                    icon="coins"
                    art
                  />
                  <Stat
                    label="Vencidas"
                    value={brl(overduePayables.reduce((sum, payable) => sum + payable.amount, 0))}
                    note={plural(overduePayables.length, 'conta', 'contas')}
                    tone={overduePayables.length ? 'neg' : 'pos'}
                    icon="warn"
                  />
                  <Stat
                    label="Próximos 7 dias"
                    value={brl(
                      openPayables
                        .filter(
                          (payable) =>
                            payable.dueDate != null &&
                            payable.dueDate >= startOfToday() &&
                            payable.dueDate < startOfToday() + 7 * 86400000,
                        )
                        .reduce((sum, payable) => sum + payable.amount, 0),
                    )}
                    note="a vencer"
                    icon="check"
                  />
                  <Stat
                    label="Pedidos a caminho"
                    value={String(orderedLots.length)}
                    note="compras aguardando chegada"
                    icon="cube"
                  />
                </div>
                <div className="board">
                  <section className="list-panel" aria-label="Contas a pagar">
                    <div className="list-head">
                      <h3>Contas a pagar</h3>
                      <span>{payables.length}</span>
                    </div>
                    {payables.length ? (
                      <ul className="rows">
                        {payables.map((payable) => {
                          const state = payableState(payable)
                          return (
                            <li key={payable.id}>
                              <button
                                className={`row ${activePayable?.id === payable.id ? 'selected' : ''}`}
                                onClick={() => setSelectedPayableId(payable.id)}
                              >
                                <span className="ava">{initials(payable.supplierName ?? payable.description)}</span>
                                <span className="row-main">
                                  <strong>{payable.description}</strong>
                                  <small>
                                    {payable.supplierName ?? 'Sem fornecedor'} ·{' '}
                                    {payable.status === 'paid'
                                      ? `pago em ${dateLabel(payable.paidAt)}`
                                      : `vence ${dateLabel(payable.dueDate)}`}
                                  </small>
                                </span>
                                <span className={`pill ${state.tone}`}>{state.label}</span>
                                <span className="amount">{brl(payable.amount)}</span>
                              </button>
                            </li>
                          )
                        })}
                      </ul>
                    ) : (
                      <div className="list-empty">
                        <p>Nenhuma conta a pagar. Crie uma conta ou lance uma compra do Estoque como "a pagar".</p>
                      </div>
                    )}
                  </section>
                  <section className="detail" aria-label="Detalhes da conta a pagar">
                    {activePayable ? (
                      <>
                        <div className="detail-head">
                          <div>
                            <small className="kicker">Conta a pagar</small>
                            <h3>{activePayable.description}</h3>
                            <span className={`pill ${payableState(activePayable).tone}`}>
                              {payableState(activePayable).label}
                            </span>
                          </div>
                          <div className="parties">
                            <div className="party">
                              <small>Fornecedor</small>
                              <div className="party-row">
                                <span className="party-logo">
                                  {initials(activePayable.supplierName ?? 'Sem fornecedor')}
                                </span>
                                <strong>{activePayable.supplierName ?? 'Sem fornecedor'}</strong>
                              </div>
                            </div>
                            <div className="party">
                              <small>Vencimento</small>
                              <div className="party-row">
                                <span className="party-avatar">{dateLabel(activePayable.dueDate)}</span>
                                <strong>{brl(activePayable.amount)}</strong>
                              </div>
                            </div>
                          </div>
                        </div>
                        <div className="tiles">
                          <div className="tile">
                            <span>
                              <small>Categoria</small>
                              <strong>{activePayable.category ?? '—'}</strong>
                            </span>
                          </div>
                          <div className="tile">
                            <span>
                              <small>Pago em</small>
                              <strong>{activePayable.paidAt ? dateLabel(activePayable.paidAt) : '—'}</strong>
                            </span>
                          </div>
                          <div className="tile">
                            <span>
                              <small>Caixa</small>
                              <strong>
                                {cashAccounts.find((account) => account.id === activePayable.cashAccountId)
                                  ?.name ?? '—'}
                              </strong>
                            </span>
                          </div>
                          <div className="tile">
                            <span>
                              <small>Compra no estoque</small>
                              <strong>
                                {activePayableLot
                                  ? `${activePayableLot.code} · ${LOT_STATUS[activePayableLot.status].label}`
                                  : '—'}
                              </strong>
                            </span>
                          </div>
                        </div>
                        {activePayable.notes && <p className="calc-hint">{activePayable.notes}</p>}
                        <div className="detail-foot">
                          <div className="foot-values">
                            <span>
                              <small>Valor</small>
                              <strong>{brl(activePayable.amount)}</strong>
                            </span>
                          </div>
                          <div className="foot-actions">
                            {activePayableLot && (
                              <button
                                className="ghost"
                                onClick={() => {
                                  setSelectedLotId(activePayableLot.id)
                                  setInventoryView('lots')
                                  setModule('inventory')
                                }}
                              >
                                Ver compra
                              </button>
                            )}
                            {activePayable.status === 'open' && (
                              <button className="pay-btn" onClick={() => openPayment(activePayable)}>
                                Baixar no caixa
                              </button>
                            )}
                            {activePayable.status === 'paid' && (
                              <button
                                className="ghost"
                                disabled={busy || activePayable.reconciled}
                                title={
                                  activePayable.reconciled
                                    ? 'Conciliado com o extrato. Desfaça em Conciliação antes.'
                                    : undefined
                                }
                                onClick={() => void reversePayable(activePayable)}
                              >
                                Estornar baixa
                              </button>
                            )}
                          </div>
                        </div>
                      </>
                    ) : (
                      <div className="empty-detail">
                        <h3>Nada a pagar</h3>
                        <p>Ao registrar uma compra no Estoque, escolha "A pagar" para ela aparecer aqui.</p>
                      </div>
                    )}
                  </section>
                </div>
              </>
            )}

            {financeView === 'contas' && (
              <>
                <div className="accounts">
                  {displayedAccounts.map((account) => (
                    <div
                      className={`account-card ${account.active ? '' : 'inactive'}${
                        selectedAccountId === account.id ? ' selected' : ''
                      }`.trim()}
                      key={account.id}
                      onClick={() =>
                        setSelectedAccountId((id) => (id === account.id ? null : account.id))
                      }
                    >
                      <div className="account-card-top">
                        <span className="account-name">
                          {account.name}
                          {!account.active && <small className="account-badge"> Inativa</small>}
                        </span>
                        <div
                          className="account-card-menu-wrap"
                          onClick={(event) => event.stopPropagation()}
                        >
                          <button
                            type="button"
                            className="tiny-btn account-menu-btn"
                            title="Opções da conta"
                            onClick={() =>
                              setOpenCashMenuId((id) => (id === account.id ? null : account.id))
                            }
                          >
                            ⋮
                          </button>
                          {openCashMenuId === account.id && (
                            <div className="account-card-menu">
                              <button
                                type="button"
                                onClick={() => {
                                  setOpenCashMenuId(null)
                                  setEditingCashAccount(account)
                                }}
                              >
                                Editar
                              </button>
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => {
                                  setOpenCashMenuId(null)
                                  void toggleCashAccountActive(account)
                                }}
                              >
                                {account.active ? 'Inativar' : 'Ativar'}
                              </button>
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => {
                                  setOpenCashMenuId(null)
                                  void exportCashAccountCsv(account)
                                }}
                              >
                                Exportar CSV
                              </button>
                              <label className={busy ? 'disabled' : ''}>
                                {importingCashAccountId === account.id ? 'Importando…' : 'Importar CSV'}
                                <input
                                  type="file"
                                  accept=".csv,text/csv"
                                  hidden
                                  disabled={busy}
                                  onChange={(event) => {
                                    const file = event.target.files?.[0]
                                    event.currentTarget.value = ''
                                    setOpenCashMenuId(null)
                                    if (file) void importCashAccountCsv(account, file)
                                  }}
                                />
                              </label>
                            </div>
                          )}
                        </div>
                      </div>
                      <strong>{brl(account.balance)}</strong>
                      <small>
                        {plural(account.movementCount, 'lançamento', 'lançamentos')} · inicial {brl(account.openingBalance)}
                      </small>
                    </div>
                  ))}
                  <button className="account-card add" onClick={() => openCreate('cash-account')}>
                    <span className="plus">+</span>
                    <span>Nova conta</span>
                  </button>
                </div>

                {selectedAccountId && (
                  <div className="board">
                    <section className="list-panel" aria-label="Movimentações da conta">
                      <div className="list-head">
                        <h3>Movimentações da conta</h3>
                        <span>{accountMovements.length}</span>
                      </div>
                      {accountMovements.length ? (
                        <ul className="rows">
                          {accountMovements.map((movement) => (
                            <li key={movement.id}>
                              <button
                                className={`row ${selectedMovementId === movement.id ? 'selected' : ''}`}
                                onClick={() => setSelectedMovementId(movement.id)}
                              >
                                <span className="ava">{initials(partyName(movement))}</span>
                                <span className="row-main">
                                  <strong>{movement.description}</strong>
                                  <small>
                                    {partyName(movement)} · {dateLabel(movement.date)}
                                  </small>
                                </span>
                                <span className={`pill ${movement.type === 'in' ? 'paid' : 'overdue'}`}>
                                  {movement.type === 'in' ? 'Entrada' : 'Saída'}
                                </span>
                                <span className="amount">
                                  {movement.type === 'in' ? '+' : '−'} {brl(movement.amount)}
                                </span>
                              </button>
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <div className="list-empty">
                          <p>Nenhuma movimentação nesta conta.</p>
                        </div>
                      )}
                    </section>

                    <section className="detail" aria-label="Detalhe do lançamento">
                      {activeMovement ? (
                        <>
                          <div className="detail-head">
                            <div>
                              <small className="kicker">Lançamento de caixa</small>
                              <h3>{activeMovement.description}</h3>
                              <span className="chip-light">
                                {activeMovement.type === 'in' ? 'Entrada' : 'Saída'}
                                {activeMovement.category ? ` · ${activeMovement.category}` : ''}
                              </span>
                            </div>
                            <div className="parties">
                              <div className="party">
                                <small>
                                  {activeMovement.partyType === 'customer' ? 'Cliente' : 'Fornecedor'}
                                </small>
                                <div className="party-row">
                                  <span className="party-logo">{initials(partyName(activeMovement))}</span>
                                  <strong>{partyName(activeMovement)}</strong>
                                </div>
                              </div>
                              <div className="party">
                                <small>Conta</small>
                                <div className="party-row">
                                  <span className="party-avatar">
                                    {initials(activeMovementAccount?.name ?? '—')}
                                  </span>
                                  <span>
                                    <strong>
                                      {activeMovementAccount?.name ?? 'Conta removida'}
                                    </strong>
                                    <em>Data: {dateLabel(activeMovement.date)}</em>
                                  </span>
                                </div>
                              </div>
                            </div>
                          </div>

                          <div className="tiles">
                            <div className="tile">
                              <span>
                                <small>Valor</small>
                                <strong>
                                  {activeMovement.type === 'in' ? '+' : '−'}
                                  {brl(activeMovement.amount)}
                                </strong>
                              </span>
                            </div>
                            <div className="tile">
                              <span>
                                <small>Categoria</small>
                                <strong>{activeMovement.category || 'Sem categoria'}</strong>
                              </span>
                            </div>
                            <div className="tile">
                              <span>
                                <small>Contraparte</small>
                                <strong>
                                  {activeMovement.partyType === 'customer' ? 'Cliente' : 'Fornecedor'}
                                </strong>
                              </span>
                            </div>
                            <div className="tile">
                              <span>
                                <small>Data</small>
                                <strong>{dateLabel(activeMovement.date)}</strong>
                              </span>
                            </div>
                          </div>

                          <div className="detail-foot">
                            <div className="foot-values">
                              <span>
                                <small>Saldo da conta</small>
                                <strong>{brl(activeMovementAccount?.balance ?? 0)}</strong>
                              </span>
                              <span>
                                <small>Lançamentos</small>
                                <strong>{activeMovementAccount?.movementCount ?? 0}</strong>
                              </span>
                            </div>
                            <div className="foot-actions">
                              {activeMovement.bankLineId ? (
                                <button className="ghost" onClick={() => setFinanceView('extrato')}>
                                  Conciliado: ver na conciliação
                                </button>
                              ) : activeMovementPayable ? (
                                <button
                                  className="pay-btn"
                                  disabled={busy || activeMovementPayable.cashMovementId !== activeMovement.id}
                                  onClick={() => void reversePayable(activeMovementPayable)}
                                >
                                  {activeMovementPayable.cashMovementId === activeMovement.id
                                    ? 'Estornar baixa'
                                    : 'Estorno de compra'}
                                </button>
                              ) : activeMovementSettlement ? (
                                <button
                                  className="pay-btn"
                                  disabled={busy}
                                  onClick={() =>
                                    void reverseSettlement(
                                      activeMovementSettlement.invoiceId,
                                      activeMovementSettlement.id,
                                    )
                                  }
                                >
                                  Estornar baixa
                                </button>
                              ) : (
                                <button
                                  className="pay-btn"
                                  disabled={busy}
                                  onClick={() =>
                                    setPendingDelete({ kind: 'movement', movement: activeMovement })
                                  }
                                >
                                  Excluir lançamento
                                </button>
                              )}
                            </div>
                          </div>
                        </>
                      ) : (
                        <div className="empty-detail">
                          <h3>Nenhum lançamento selecionado</h3>
                          <p>Selecione uma movimentação para ver os detalhes.</p>
                        </div>
                      )}
                    </section>
                  </div>
                )}

                {cashAccounts.some((account) => !account.active) && (
                  <label className="accounts-inactive-toggle">
                    <input
                      type="checkbox"
                      checked={!showOnlyActive}
                      onChange={(event) => setShowOnlyActive(!event.target.checked)}
                    />
                    Mostrar inativas ({cashAccounts.filter((account) => !account.active).length})
                  </label>
                )}
              </>
            )}
          </>
        )}

        {module === 'crm' && (
          <>
            <div className="stats">
              <Stat
                label="Orçamentos abertos"
                value={String(openCrmQuotes.length)}
                note="em andamento"
                icon="filter"
              />
              <Stat label="Pipeline" value={brl(pipeline)} note="valor em negociação" icon="coins" />
              <Stat label="Empresas" value={String(companies.length)} note="cadastradas" icon="users" />
            </div>

            <div className="tabs-row">
              <h2 className="section-title">
                Pipeline comercial <em>{quotes.length}</em>
              </h2>
              <div className="view-btns">
                <button className="ghost" onClick={() => openCreate('company')}>
                  + Cliente
                </button>
              </div>
            </div>

            <div className="kanban" aria-label="Kanban comercial">
              {CRM_STAGES.map((stage) => {
                const columnQuotes = quotesByStage(stage.key)
                const total = columnQuotes.length
                return (
                  <section
                    key={stage.key}
                    className={`kanban-col${dragOverCrmStage === stage.key ? ' over' : ''}`}
                    onDragOver={(event) => {
                      event.preventDefault()
                      setDragOverCrmStage(stage.key)
                    }}
                    onDragLeave={() =>
                      setDragOverCrmStage((current) => (current === stage.key ? null : current))
                    }
                    onDrop={(event) => {
                      event.preventDefault()
                      setDragOverCrmStage(null)
                      const quoteId = event.dataTransfer.getData('text/plain') || draggingQuoteId
                      setDraggingQuoteId(null)
                      if (quoteId) void moveQuoteStage(quoteId, stage.key)
                    }}
                  >
                    <header className="kanban-head">
                      <strong style={{ color: `var(--stage-${stage.color}, ${stage.color})` }}>{stage.label}</strong>
                      <em>{total}</em>
                    </header>
                    <div className="kanban-cards">
                      {columnQuotes.map((quote) => {
                        const status = QUOTE_STATUS[quote.status] ?? QUOTE_STATUS.draft
                        const client = quote.partnerId ? companyName(quote.partnerId) : 'Sem cliente'
                        const position = Math.max(1, crmStageIndex(quoteCrmStage(quote)))
                        return (
                          <article
                            key={quote.id}
                            className={`kanban-card${activeQuote?.id === quote.id ? ' selected' : ''}`}
                            draggable
                            onDragStart={(event) => {
                              setDraggingQuoteId(quote.id)
                              event.dataTransfer.setData('text/plain', quote.id)
                              event.dataTransfer.effectAllowed = 'move'
                            }}
                            onDragEnd={() => {
                              setDraggingQuoteId(null)
                              setDragOverCrmStage(null)
                            }}
                            onClick={() => setSelectedQuoteId(quote.id)}
                          >
                            <div className="kanban-card-top">
                              <strong># {quote.number}</strong>
                              <span className="kanban-move">
                                <button
                                  className="icon-btn"
                                  aria-label="Fase anterior"
                                  disabled={busy || position <= 1}
                                  onClick={(event) => {
                                    event.stopPropagation()
                                    void moveQuoteStage(quote.id, CRM_STAGE_KEYS[position - 1])
                                  }}
                                >
                                  {'\u2039'}
                                </button>
                                <button
                                  className="icon-btn"
                                  aria-label="Próxima fase"
                                  disabled={busy || position >= CRM_STAGE_KEYS.length - 1}
                                  onClick={(event) => {
                                    event.stopPropagation()
                                    void moveQuoteStage(quote.id, CRM_STAGE_KEYS[position + 1])
                                  }}
                                >
                                  {'\u203A'}
                                </button>
                              </span>
                            </div>
                            <small>{client}</small>
                            <div className="kanban-meta">
                              <span>{brl(quote.total)}</span>
                              <span className={`pill ${status.tone}`}>{status.label}</span>
                            </div>
                          </article>
                        )
                      })}
                      {!total && <p className="kanban-empty">Nenhum orçamento</p>}
                    </div>
                  </section>
                )
              })}
            </div>

            <section className="detail crm-detail" aria-label="Detalhes do pipeline">
              {activeQuote ? (
                <>
                  <div className="quote-detail">
                    <header className="quote-detail-top">
                      <div className="quote-detail-title">
                        <small className="kicker">Orçamento</small>
                        <h3># {activeQuote.number}</h3>
                        <span className="chip-light">
                          {(QUOTE_STATUS[activeQuote.status] ?? QUOTE_STATUS.draft).label}
                          {activeQuote.convertedInvoiceId ? ' - faturado' : ''}
                        </span>
                      </div>
                      <div className="quote-meta-box">
                        <small>Cliente</small>
                        <div className="quote-meta-value">
                          <span className="quote-meta-avatar">
                            {initials(
                              activeQuote.partnerId
                                ? companyName(activeQuote.partnerId)
                                : 'Sem cliente',
                            )}
                          </span>
                          <strong>
                            {activeQuote.partnerId
                              ? companyName(activeQuote.partnerId)
                              : 'Sem cliente'}
                          </strong>
                        </div>
                        {activeQuoteCompany && (
                          <div className="quote-client-contact">
                            {activeQuoteCompany.phone && <span>{activeQuoteCompany.phone}</span>}
                            {activeQuoteCompany.email && (
                              <a href={`mailto:${activeQuoteCompany.email}`}>
                                {activeQuoteCompany.email}
                              </a>
                            )}
                            <div className="quote-client-actions">
                              {whatsappUrl(activeQuoteCompany.phone) && (
                                <button
                                  type="button"
                                  className="quote-whatsapp"
                                  title="Escolher mensagem e abrir no WhatsApp"
                                  onClick={() => setWhatsappQuoteId(activeQuote.id)}
                                >
                                  WhatsApp
                                </button>
                              )}
                              <button
                                type="button"
                                className="quote-client-edit"
                                onClick={() => openCompanyEditor(activeQuoteCompany)}
                              >
                                {activeQuoteCompany.phone || activeQuoteCompany.email
                                  ? 'Editar contato'
                                  : '+ Telefone e e-mail'}
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                      <div className="quote-meta-box">
                        <small>Validade</small>
                        <strong>{dateLabel(activeQuote.validUntil)}</strong>
                        <em>{activeQuote.convertedInvoiceId ? 'Fatura gerada' : 'Em aberto'}</em>
                      </div>
                    </header>

                    <div className="quote-detail-grid">
                      <section className="quote-panel quote-panel-items">
                        <header className="quote-panel-head">
                          <strong>Lista de itens</strong>
                          <em>{activeQuoteItems.length}</em>
                        </header>
                        <div className="quote-item-legend" aria-hidden="true">
                          <span>Código</span>
                          <span>Produto</span>
                          <span>Custo (R$)</span>
                          <span>Venda (R$)</span>
                          <span>Ações</span>
                        </div>
                        <ul className="quote-item-list">
                          {activeQuoteRows.map(({ item, product, cost }) => (
                            <li className="quote-item-row" key={item.id}>
                              <span className="quote-item-code">{product?.sku || '—'}</span>
                              <span className="quote-item-name">
                                {item.description}
                                {item.discountPct > 0 && (
                                  <span
                                    className="quote-item-discount"
                                    title={`Desconto de ${item.discountPct}% sobre ${brl(item.quantity * item.unitPrice)}`}
                                  >
                                    −{String(item.discountPct).replace('.', ',')}%
                                  </span>
                                )}
                                {item.fromStock > 0 && (
                                  <span
                                    className="quote-item-from-stock"
                                    title="Peças do estoque de prontos: não vão para a produção e saem do estoque ao faturar"
                                  >
                                    {item.fromStock >= item.quantity
                                      ? 'pronta entrega'
                                      : `${qty(item.fromStock)} de ${qty(item.quantity)} pronta entrega`}
                                  </span>
                                )}
                              </span>
                              <span className="quote-item-cost">{brl(cost)}</span>
                              <span className="quote-item-sale">{brl(item.total)}</span>
                              <span className="quote-item-actions">
                                <button
                                  type="button"
                                  className="quote-item-btn"
                                  onClick={() => setQuoteDraft({ quote: activeQuote })}
                                >
                                  Editar
                                </button>
                                <button
                                  type="button"
                                  className="quote-item-btn danger"
                                  disabled={busy}
                                  onClick={() => void removeQuoteItem(item)}
                                >
                                  Excluir
                                </button>
                              </span>
                            </li>
                          ))}
                          {!activeQuoteRows.length && (
                            <li className="quote-item-empty">Nenhum item no orçamento.</li>
                          )}
                        </ul>
                      </section>

                      <div className="quote-detail-side">
                        <section className="quote-panel quote-panel-finance">
                          <header className="quote-panel-head">
                            <strong>Detalhamento financeiro</strong>
                          </header>
                          <dl className="quote-finance">
                            <div>
                              <dt>Custo total</dt>
                              <dd>{brl(activeQuoteFinance.cost)}</dd>
                            </div>
                            <div>
                              <dt>Valor de venda</dt>
                              <dd>{brl(activeQuoteFinance.sale)}</dd>
                            </div>
                            <div>
                              <dt>Lucro (R$)</dt>
                              <dd className={activeQuoteFinance.profit < 0 ? 'negative' : 'positive'}>
                                {brl(activeQuoteFinance.profit)}
                              </dd>
                            </div>
                            <div>
                              <dt>Lucratividade (%)</dt>
                              <dd className={activeQuoteFinance.margin < 0 ? 'negative' : 'positive'}>
                                {percent(activeQuoteFinance.margin)}
                              </dd>
                            </div>
                            <div className="quote-finance-total">
                              <dt>Total do orçamento</dt>
                              <dd>{brl(activeQuote.total)}</dd>
                            </div>
                          </dl>
                        </section>

                        <section className="quote-notes">
                          <header className="quote-notes-head">
                            <strong>Anotações</strong>
                            <em>{activeQuoteNotes.length}</em>
                          </header>
                          <ul className="quote-note-list">
                            {activeQuoteNotes.map((note) => (
                              <li key={note.id}>
                                <div>
                                  <strong>{note.content}</strong>
                                  <small>{dateLabel(note.createdAt)}</small>
                                </div>
                              </li>
                            ))}
                            {!activeQuoteNotes.length && (
                              <li className="quote-note-empty">Nenhuma anotação registrada.</li>
                            )}
                          </ul>
                          <div className="quote-note-form">
                            <input
                              value={quoteNoteText}
                              onChange={(event) => setQuoteNoteText(event.target.value)}
                              placeholder="Escreva uma anotação…"
                              aria-label="Anotação"
                            />
                            <button
                              type="button"
                              className="tiny-btn"
                              disabled={busy}
                              onClick={() => void addQuoteNote(activeQuote)}
                            >
                              Registrar
                            </button>
                          </div>
                        </section>
                      </div>
                    </div>

                    <div className="quote-detail-foot">
                      <div className="quote-foot-cards">
                        <div className="quote-foot-card">
                          <small>Total venda</small>
                          <strong>{brl(activeQuote.total)}</strong>
                        </div>
                        <div className="quote-foot-card">
                          <small>Lucratividade (R$)</small>
                          <strong
                            className={activeQuoteFinance.profit < 0 ? 'negative' : undefined}
                          >
                            {brl(activeQuoteFinance.profit)}
                          </strong>
                        </div>
                      </div>
                      <div className="quote-foot-actions">
                        <div className="quote-actions">
                          <button
                            type="button"
                            className="quote-foot-btn"
                            aria-haspopup="menu"
                            aria-expanded={quoteActionsOpen}
                            onClick={() => setQuoteActionsOpen((open) => !open)}
                          >
                            Ações
                          </button>
                          {quoteActionsOpen && (
                            <>
                              <div
                                className="quote-actions-backdrop"
                                onClick={() => setQuoteActionsOpen(false)}
                              />
                              <ul className="quote-actions-menu" role="menu">
                                <li>
                                  <button
                                    type="button"
                                    role="menuitem"
                                    onClick={() => {
                                      setQuoteActionsOpen(false)
                                      setQuoteDraft({ quote: activeQuote })
                                    }}
                                  >
                                    Editar
                                  </button>
                                </li>
                                <li>
                                  <button
                                    type="button"
                                    role="menuitem"
                                    disabled={busy}
                                    onClick={() => {
                                      setQuoteActionsOpen(false)
                                      void updateQuoteStatus(activeQuote, 'sent')
                                    }}
                                  >
                                    Enviar
                                  </button>
                                </li>
                                <li>
                                  <button
                                    type="button"
                                    role="menuitem"
                                    disabled={busy}
                                    onClick={() => {
                                      setQuoteActionsOpen(false)
                                      void updateQuoteStatus(activeQuote, 'rejected')
                                    }}
                                  >
                                    Recusar
                                  </button>
                                </li>
                                <li>
                                  <button
                                    type="button"
                                    role="menuitem"
                                    disabled={busy || activeQuote.status === 'cancelled'}
                                    onClick={() => {
                                      setQuoteActionsOpen(false)
                                      void updateQuoteStatus(activeQuote, 'cancelled')
                                    }}
                                  >
                                    Cancelar
                                  </button>
                                </li>
                                <li>
                                  <button
                                    type="button"
                                    role="menuitem"
                                    disabled={busy}
                                    onClick={() => {
                                      setQuoteActionsOpen(false)
                                      void duplicateQuote(activeQuote)
                                    }}
                                  >
                                    Duplicar
                                  </button>
                                </li>
                                <li>
                                  <button
                                    type="button"
                                    role="menuitem"
                                    onClick={() => {
                                      setQuoteActionsOpen(false)
                                      setPrintingQuote(activeQuote)
                                    }}
                                  >
                                    Imprimir / PDF
                                  </button>
                                </li>
                                <li className="quote-actions-sep" aria-hidden="true" />
                                <li>
                                  <button
                                    type="button"
                                    role="menuitem"
                                    className="danger"
                                    onClick={() => {
                                      setQuoteActionsOpen(false)
                                      setPendingDelete({ kind: 'quote', quote: activeQuote })
                                    }}
                                  >
                                    Excluir
                                  </button>
                                </li>
                              </ul>
                            </>
                          )}
                        </div>
                        {!activeQuote.convertedInvoiceId && (
                          <button
                            type="button"
                            className="quote-foot-btn"
                            disabled={busy}
                            title="Recebe a entrada agora e cria a fatura, sem finalizar o pedido"
                            onClick={() => {
                              if (!cashAccounts.length)
                                return setError('Crie um caixa no Financeiro antes de receber o sinal.')
                              setDepositQuote(activeQuote)
                            }}
                          >
                            Receber sinal
                          </button>
                        )}
                        <button
                          type="button"
                          className="quote-foot-btn primary"
                          disabled={busy || Boolean(activeQuote.convertedInvoiceId)}
                          onClick={() => void convertQuote(activeQuote)}
                        >
                          {activeQuote.convertedInvoiceId ? 'Faturado' : 'Faturar'}
                        </button>
                      </div>
                    </div>

                    {activeQuote.notes && (
                      <p className="quote-detail-observations">
                        <small>Observações</small>
                        {activeQuote.notes}
                      </p>
                    )}
                  </div>
                </>
              ) : (
                <div className="empty-detail">
                  <h3>Nenhum orçamento selecionado</h3>
                  <p>Crie um orçamento ou selecione um card do pipeline.</p>
                  <button className="pay-btn" onClick={() => openQuote()}>
                    Novo orçamento
                  </button>
                </div>
              )}
            </section>
          </>
        )}


        {module === 'production' && (
          <>
            <div className="segmented subnav" role="tablist" aria-label="Visão de produção">
              <button
                role="tab"
                aria-selected={productionView === 'queue'}
                className={productionView === 'queue' ? 'active' : undefined}
                onClick={() => setProductionView('queue')}
              >
                Fila de impressão
                <em>{printJobs.length}</em>
              </button>
              <button
                role="tab"
                aria-selected={productionView === 'calculator'}
                className={productionView === 'calculator' ? 'active' : undefined}
                onClick={() => setProductionView('calculator')}
              >
                Calculadora de custos
                {calculatorProduct ? (
                  <em className="calc-tab-edit" title={`Editando ${calculatorProduct.name}`}>
                    editando
                  </em>
                ) : (
                  productionView === 'calculator' && <em>novo</em>
                )}
              </button>
              <button
                role="tab"
                aria-selected={productionView === 'products'}
                className={productionView === 'products' ? 'active' : undefined}
                onClick={() => setProductionView('products')}
              >
                Produtos
                <em>{products.length}</em>
              </button>
              <button
                role="tab"
                aria-selected={productionView === 'quality'}
                className={productionView === 'quality' ? 'active' : undefined}
                onClick={() => {
                  setQualityJobId(null)
                  setProductionView('quality')
                }}
              >
                Qualidade
              </button>
            </div>

            {productionView === 'queue' && (
              <>
            <MercadoLivreStrip onSynced={() => void loadAll()} />
            <div className="stats">
              <Stat label="Jobs ativos" value={String(openJobs.length)} note="na fila ou imprimindo" icon="printer" art />
              <Stat label="Concluídos" value={String(liveJobs.length - openJobs.length)} note="finalizados" icon="check" />
              <Stat label="Filamento usado" value={`${decimal(filamentTotal, 0)} g`} note="acumulado" icon="cube">
                <MiniBars values={liveJobs.map((job) => job.filamentUsed)} />
              </Stat>
              <Stat
                label="Receita dos jobs"
                value={brl(liveJobs.reduce((sum, job) => sum + job.sellPrice, 0))}
                note="preço de venda"
                icon="coins"
              />
            </div>
            <div className="kpi-strip">
              <div className="kpi">
                <small>Em aberto (WIP)</small>
                <strong>{openJobs.length}</strong>
                <em>{lateJobs ? `${lateJobs} com prazo vencido` : 'fora da fase final'}</em>
              </div>
              <div className="kpi">
                <small>Lead time médio</small>
                <strong>{avgLeadTime ? durationLabel(avgLeadTime) : '—'}</strong>
                <em>concluídos em 30 dias</em>
              </div>
              <div className="kpi">
                <small>Gargalo</small>
                <strong>{bottleneck.stage ? bottleneck.label : '—'}</strong>
                <em>{bottleneck.ms ? `${durationLabel(bottleneck.ms)} em média` : 'sem histórico'}</em>
              </div>
              <div className="kpi">
                <small>Concluídos (30 dias)</small>
                <strong>{recentDone.length}</strong>
                <em>{liveJobs.filter((job) => job.stage === 'done').length} no total</em>
              </div>
            </div>
            <div className="queue-order">
              <span id="queue-order-label">Ordenar a fila por</span>
              <div className="segmented" role="group" aria-labelledby="queue-order-label">
                {QUEUE_ORDERS.map((item) => (
                  <button
                    key={item.value}
                    type="button"
                    aria-pressed={queueOrder === item.value}
                    className={queueOrder === item.value ? 'active' : undefined}
                    onClick={() => {
                      setQueueOrder(item.value)
                      saveQueueOrder(item.value)
                    }}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>
            <div className="kanban" aria-label="Kanban de produção">
              {JOB_STAGES.map((stage) => {
                const columnJobs = sortQueue(
                  liveJobs.filter((job) => (job.stage || stageForStatus(job.status)) === stage.key),
                  queueOrder,
                )
                return (
                  <section
                    key={stage.key}
                    className={`kanban-col${dragOverStage === stage.key ? ' over' : ''}`}
                    onDragOver={(event) => {
                      event.preventDefault()
                      setDragOverStage(stage.key)
                    }}
                    onDragLeave={() =>
                      setDragOverStage((current) => (current === stage.key ? null : current))
                    }
                    onDrop={(event) => {
                      event.preventDefault()
                      setDragOverStage(null)
                      const jobId = event.dataTransfer.getData('text/plain') || draggingJobId
                      setDraggingJobId(null)
                      const job = printJobs.find((item) => item.id === jobId)
                      if (job) requestStageMove(job, stage.key)
                    }}
                  >
                    <header className="kanban-head">
                      <strong>{stage.label}</strong>
                      <em>{columnJobs.length}</em>
                    </header>
                    <div className="kanban-cards">
                      {columnJobs.map((job) => {
                        const items = jobChecklist.filter((item) => item.printJobId === job.id)
                        const doneItems = items.filter((item) => item.done).length
                        const position = stageIndex(job.stage)
                        const due = dueTag(job)
                        return (
                          <article
                            key={job.id}
                            className={`kanban-card${activeJob?.id === job.id ? ' selected' : ''}`}
                            draggable
                            onDragStart={(event) => {
                              setDraggingJobId(job.id)
                              event.dataTransfer.setData('text/plain', job.id)
                              event.dataTransfer.effectAllowed = 'move'
                            }}
                            onDragEnd={() => {
                              setDraggingJobId(null)
                              setDragOverStage(null)
                            }}
                            onClick={() => setSelectedJobId(job.id)}
                          >
                            <div className="kanban-card-top">
                              <strong>{job.name}</strong>
                              <span className="kanban-move">
                                <button
                                  className="icon-btn"
                                  aria-label="Fase anterior"
                                  disabled={busy || position === 0}
                                  onClick={(event) => {
                                    event.stopPropagation()
                                    requestStageMove(job, JOB_STAGE_KEYS[position - 1])
                                  }}
                                >
                                  ‹
                                </button>
                                <button
                                  className="icon-btn"
                                  aria-label="Próxima fase"
                                  disabled={busy || position === JOB_STAGE_KEYS.length - 1}
                                  onClick={(event) => {
                                    event.stopPropagation()
                                    requestStageMove(job, JOB_STAGE_KEYS[position + 1])
                                  }}
                                >
                                  ›
                                </button>
                              </span>
                            </div>
                            <small>{job.customerName || 'Sem cliente'}</small>
                            {(due || job.printer) && (
                              <div className="kanban-tags">
                                {due && <span className={`pill ${due.tone}`}>{due.label}</span>}
                                {job.printer && <span>{job.printer}</span>}
                              </div>
                            )}
                            <div className="kanban-meta">
                              <span>{brl(job.sellPrice)}</span>
                              {items.length > 0 && (
                                <span className={doneItems === items.length ? 'done' : undefined}>
                                  {doneItems}/{items.length} tarefas
                                </span>
                              )}
                            </div>
                            {canQuickReportFailure(job) && (
                              <button
                                type="button"
                                className="kanban-failure-btn"
                                disabled={busy}
                                draggable={false}
                                onClick={(event) => {
                                  event.stopPropagation()
                                  setFailureJob(job)
                                }}
                              >
                                Refugo / falha
                              </button>
                            )}
                          </article>
                        )
                      })}
                      {!columnJobs.length && <p className="kanban-empty">Nenhum job</p>}
                    </div>
                  </section>
                )
              })}
            </div>
            <div className="board">
              <section className="list-panel" aria-label="Lista de jobs">
                <div className="list-head">
                  <h3>Fila de impressão</h3>
                  <span>{listedJobs.length}</span>
                </div>
                {cancelledJobsCount > 0 && (
                  <label className="list-filter-toggle">
                    <input
                      type="checkbox"
                      checked={showCancelledJobs}
                      onChange={(event) => setShowCancelledJobs(event.target.checked)}
                    />
                    Mostrar cancelados ({cancelledJobsCount})
                  </label>
                )}
                {listedJobs.length ? (
                  <ul className="rows">
                    {queueGroups.flatMap((group) => [
                      group.label && (
                        <li key={group.key} className="queue-group">
                          <strong>{group.label}</strong>
                          <span>
                            {plural(group.jobs.length, 'job', 'jobs')}
                            {group.minutes > 0 && group.key !== 'closed'
                              ? ` · ${decimal(group.minutes / 60, 1)} h de impressão`
                              : ''}
                          </span>
                        </li>
                      ),
                      ...group.jobs.map((job) => {
                      const status = jobStatus(job.status)
                      const due = dueTag(job)
                      return (
                        <li key={job.id}>
                          <button
                            className={`row ${activeJob?.id === job.id ? 'selected' : ''}`}
                            onClick={() => setSelectedJobId(job.id)}
                          >
                            <span className="ava">{initials(job.name)}</span>
                            <span className="row-main">
                              <strong>{job.name}</strong>
                              <small>
                                {[job.printer, job.material || 'Material não definido']
                                  .filter(Boolean)
                                  .join(' · ')}
                              </small>
                            </span>
                            {due && <span className={`pill ${due.tone}`}>{due.label}</span>}
                            {!due && <span className={`pill ${status.tone}`}>{status.label}</span>}
                            <span className="amount">{brl(job.sellPrice)}</span>
                          </button>
                        </li>
                      )
                      }),
                    ])}
                  </ul>
                ) : (
                  <div className="list-empty">
                    <p>Nenhum job de impressão.</p>
                    <button className="ghost-light" onClick={() => openCreate('production')}>
                      Novo job
                    </button>
                  </div>
                )}
              </section>
              <section className="detail" aria-label="Detalhes do job">
                {activeJob ? (
                  <>
                    <div className="detail-head">
                      <div>
                        <small className="kicker">Job de impressão</small>
                        <h3>{activeJob.name}</h3>
                        <span className="stage-chip">{stageLabel(activeJob.stage)}</span>
                        <span className="chip-light">{jobStatus(activeJob.status).label}</span>
                      </div>
                      <div className="parties">
                        <div className="party">
                          <small>Cliente</small>
                          <div className="party-row">
                            <span className="party-avatar">{initials(activeJob.customerName || 'Sem cliente')}</span>
                            <span>
                              <strong>{activeJob.customerName || 'Sem cliente'}</strong>
                              <em>Material: {activeJob.material || '—'}</em>
                            </span>
                          </div>
                        </div>
                      </div>
                    </div>
                    {isCancelledJob(activeJob) && (
                      <div className="job-cancelled-banner" role="status">
                        <strong>Job cancelado</strong>
                        {activeJob.cancelledAt ? ` em ${dateTimeLabel(activeJob.cancelledAt)}` : ''}
                        {activeJob.cancelReason ? `. Motivo: ${activeJob.cancelReason}` : ''}
                      </div>
                    )}
                    <div className="tiles">
                      <div className="tile">
                        <span>
                          <small>Prazo</small>
                          <strong>
                            {activeJob.dueAt != null ? dateLabel(activeJob.dueAt) : 'Sem prazo'}
                          </strong>
                          {dueTag(activeJob)?.late && <em className="tile-note">{dueTag(activeJob)?.label}</em>}
                        </span>
                      </div>
                      <div className="tile">
                        <span>
                          <small>Impressora</small>
                          <strong>{activeJob.printer || 'Não definida'}</strong>
                        </span>
                      </div>
                      <div className="tile">
                        <span>
                          <small>Peças</small>
                          <strong>{activeJob.quantity ?? 1}</strong>
                        </span>
                      </div>
                      <div className="tile">
                        <span>
                          <small>Filamento</small>
                          <strong>{decimal(activeJob.filamentUsed, 0)} g</strong>
                        </span>
                      </div>
                      <div className="tile">
                        <span>
                          <small>Tempo de impressão</small>
                          <strong>{Math.round(activeJob.printTime)} min</strong>
                        </span>
                      </div>
                      <div className="tile">
                        <span>
                          <small>Volume</small>
                          <strong>{decimal(activeJob.volumeUsed, 0)} cm³</strong>
                        </span>
                      </div>
                      <div className="tile">
                        <span>
                          <small>Custo</small>
                          <strong>{brl(activeJob.costPrice)}</strong>
                        </span>
                      </div>
                    </div>
                    <div className="job-kpi">
                      <div className="job-kpi-grid">
                        <div>
                          <small>Lead time</small>
                          <strong>
                            {durationLabel(
                              (activeJob.completedAt ?? Date.now()) - activeJob.createdAt,
                            )}
                          </strong>
                        </div>
                        <div>
                          <small>Nesta fase</small>
                          <strong>
                            {durationLabel(activeJobTimeline[activeJobTimeline.length - 1]?.ms ?? 0)}
                          </strong>
                        </div>
                        <div>
                          <small>Checklist</small>
                          <strong>
                            {activeJobChecklist.filter((item) => item.done).length}/
                            {activeJobChecklist.length}
                          </strong>
                        </div>
                        <div>
                          <small>Margem</small>
                          <strong>{brl(activeJob.sellPrice - activeJob.costPrice)}</strong>
                        </div>
                      </div>
                      {activeJobTimeline.length > 0 && (
                        <ul className="job-kpi-bars">
                          {activeJobTimeline.map((slice) => (
                            <li key={`${slice.stage}-${slice.at}`}>
                              <span>{stageLabel(slice.stage)}</span>
                              <span className="bar">
                                <i
                                  style={{
                                    width: `${Math.max(
                                      4,
                                      (slice.ms /
                                        Math.max(
                                          1,
                                          ...activeJobTimeline.map((item) => item.ms),
                                        )) *
                                        100,
                                    )}%`,
                                  }}
                                />
                              </span>
                              <em>{durationLabel(slice.ms)}</em>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                    <div className="checklist-block">
                      <div className="calc-lines-head">
                        <span>Checklist da produção</span>
                        <em>
                          {activeJobChecklist.length
                            ? `${activeJobChecklist.filter((item) => item.done).length}/${activeJobChecklist.length}`
                            : 'sem itens'}
                        </em>
                      </div>
                      {activeJobChecklist.length ? (
                        JOB_STAGES.map((stage) => {
                          const items = activeJobChecklist.filter((item) => item.stage === stage.key)
                          if (!items.length) return null
                          return (
                            <div className="checklist-group" key={stage.key}>
                              <small>{stage.label}</small>
                              {items.map((item) => (
                                <label
                                  className={`checklist-row${item.done ? ' done' : ''}`}
                                  key={item.id}
                                >
                                  <input
                                    type="checkbox"
                                    checked={item.done}
                                    onChange={() => void toggleJobChecklist(item)}
                                  />
                                  <span>{item.label}</span>
                                </label>
                              ))}
                            </div>
                          )
                        })
                      ) : (
                        <p className="calc-hint">
                          Sem checklist neste job. Crie as tarefas no cadastro do produto para que elas
                          venham junto na próxima produção.
                        </p>
                      )}
                    </div>
                    <div className="checklist-block">
                      <div className="calc-lines-head">
                        <span>Agregados da ficha técnica</span>
                        <em>
                          {activeJobComponents.length
                            ? `${activeJobComponents.length} item(ns)`
                            : 'sem itens'}
                        </em>
                      </div>
                      {activeJobComponents.length ? (
                        <div className="tiles">
                          {activeJobComponents.map((component) => {
                            const rows = activeJobComponentConsumptions.filter(
                              (row) => row.jobComponentId === component.id,
                            )
                            const short = rows
                              .filter((row) => row.source === 'shortfall')
                              .reduce((sum, row) => sum + row.quantity, 0)
                            const consumed = rows
                              .filter((row) => row.source !== 'shortfall')
                              .reduce((sum, row) => sum + row.quantity, 0)
                            return (
                              <div className="tile" key={component.id}>
                                <span>
                                  <small>{component.materialName}</small>
                                  <strong>
                                    {qty(component.quantity)} {component.unit} · {brl(component.total)}
                                  </strong>
                                  <em>
                                    {short > 0
                                      ? `Faltam ${short} ${component.unit}`
                                      : consumed > 0
                                        ? 'Baixado do estoque'
                                        : 'Aguardando conclusão'}
                                  </em>
                                </span>
                              </div>
                            )
                          })}
                        </div>
                      ) : (
                        <p className="calc-hint">
                          Este job não tem agregados vinculados. A ficha técnica é copiada do produto
                          ao criar o job.
                        </p>
                      )}
                    </div>
                    <div className="stage-history">
                      <div className="calc-lines-head">
                        <span>Histórico de etapas</span>
                        <em>{plural(activeJobTimeline.length, 'registro', 'registros')}</em>
                      </div>
                      <ul>
                        {[...activeJobTimeline].reverse().map((slice) => (
                          <li key={`${slice.stage}-${slice.at}`}>
                            <span className="stage-history-dot" aria-hidden="true" />
                            <span className="stage-history-main">
                              <strong>{stageLabel(slice.stage)}</strong>
                              <small>
                                {slice.from ? `de ${stageLabel(slice.from)} · ` : 'início · '}
                                {dateTimeLabel(slice.at)}
                              </small>
                            </span>
                            <em>{durationLabel(slice.ms)}</em>
                          </li>
                        ))}
                      </ul>
                    </div>
                    <JobChangeLog jobId={activeJob.id} version={jobLogVersion + activeJob.updatedAt} />
                    <div className="detail-foot">
                      <div className="foot-values">
                        <span>
                          <small>Preço de venda</small>
                          <strong>{brl(activeJob.sellPrice)}</strong>
                        </span>
                        <span>
                          <small>Margem</small>
                          <strong>{brl(activeJob.sellPrice - activeJob.costPrice)}</strong>
                        </span>
                      </div>
                      <div className="foot-actions">
                        {isCancelledJob(activeJob) ? (
                          <button
                            className="pay-btn"
                            disabled={busy}
                            onClick={() => setJobStatusChange({ job: activeJob, mode: 'reactivate' })}
                          >
                            Reativar job
                          </button>
                        ) : (
                          <>
                            <button
                              className="tiny-btn"
                              disabled={busy}
                              onClick={() => setEditingJob(activeJob)}
                            >
                              Editar
                            </button>
                            <button
                              className="tiny-btn"
                              disabled={busy}
                              onClick={() => setJobStatusChange({ job: activeJob, mode: 'cancel' })}
                            >
                              Cancelar job
                            </button>
                            <button
                              className="tiny-btn"
                              disabled={busy}
                              onClick={() => {
                                if (canQuickReportFailure(activeJob)) {
                                  setFailureJob(activeJob)
                                  return
                                }
                                setQualityJobId(activeJob.id)
                                setProductionView('quality')
                              }}
                            >
                              {canQuickReportFailure(activeJob) ? 'Refugo / falha' : 'Registrar falha'}
                            </button>
                            <button
                              className="tiny-btn"
                              disabled={busy || activeJob.stage === 'done'}
                              onClick={() =>
                                requestStageMove(activeJob, JOB_STAGE_KEYS[stageIndex(activeJob.stage) + 1])
                              }
                            >
                              Avançar fase
                            </button>
                            <button
                              className="pay-btn"
                              disabled={busy || jobStatus(activeJob.status).tone === 'paid'}
                              onClick={() => void completeJob(activeJob)}
                            >
                              {jobStatus(activeJob.status).tone === 'paid' ? 'Concluído' : 'Concluir job'}
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  </>
                ) : (
                  <div className="empty-detail">
                    <h3>Nenhum job</h3>
                    <p>Crie um job para acompanhar filamento, tempo e margem.</p>
                    <button className="pay-btn" onClick={() => openCreate('production')}>
                      Novo job
                    </button>
                  </div>
                )}
              </section>
            </div>
              </>
            )}

            {productionView === 'calculator' && (
              <PricingWorkspace
                key={calculatorSeed?.token ?? 0}
                materials={materials}
                product={calculatorProduct}
                initialInputs={calculatorSeed?.inputs}
                onSave={saveCalculatorProduct}
                onCancelEdit={cancelProductEdit}
                onNewCalculation={startNewCalculation}
              />
            )}

            {productionView === 'quality' && (
              <QualityPanel
                jobs={printJobs}
                materials={materials}
                initialJobId={qualityJobId}
                onChanged={loadAll}
              />
            )}

            {productionView === 'products' && (
              <div className="board">
                <section className="list-panel" aria-label="Lista de produtos">
                  <div className="list-head">
                    <h3>Produtos</h3>
                    <div className="kit-head-actions">
                      {products.length > 0 && (
                        <button
                          className="ghost-light kit-new"
                          title="Agrupa produtos do catálogo em um produto novo"
                          onClick={() => openKitEditor(null)}
                        >
                          Criar kit
                        </button>
                      )}
                      <span>{products.length}</span>
                    </div>
                  </div>
                  {campaigns && (
                    <CampaignBar
                      products={products}
                      campaigns={campaigns}
                      filter={shownCampaign}
                      onFilter={filterByCampaign}
                      onCreate={() => setCampaignEditor({ campaign: null })}
                      onEdit={(campaign) => setCampaignEditor({ campaign })}
                      onDelete={(campaign) => setPendingDelete({ kind: 'campaign', campaign })}
                    />
                  )}
                  {products.length > 0 && !listedProducts.length ? (
                    <div className="list-empty">
                      <p>
                        {filteredCampaign
                          ? 'Nenhum produto nesta campanha ainda.'
                          : 'Todos os produtos já estão em alguma campanha.'}
                      </p>
                      {filteredCampaign && (
                        <button
                          className="ghost-light"
                          onClick={() => setCampaignEditor({ campaign: filteredCampaign })}
                        >
                          Escolher produtos
                        </button>
                      )}
                    </div>
                  ) : products.length ? (
                    <ul className="rows">
                      {listedProducts.map((product) => (
                        <li key={product.id}>
                          <button
                            className={`row ${activeProduct?.id === product.id ? 'selected' : ''}`}
                            onClick={() => setSelectedProductId(product.id)}
                          >
                            <ProductAvatar
                              productId={product.id}
                              label={initials(product.sku || product.name)}
                            />
                            <span className="row-main">
                              <strong>{product.name}</strong>
                              <small>
                                {product.isKit ? `Kit de ${product.kit?.items.length ?? 0} · ` : ''}v
                                {product.currentVersion} · {product.sku || 'sem SKU'}
                                {product.active ? '' : ' · inativo'}
                              </small>
                            </span>
                            {product.kit?.stale && (
                              <span className="pill kit-stale" title="Há produto com preço desatualizado neste kit">
                                ⚠
                              </span>
                            )}
                            <span className="pill paid">{brl(product.sellPrice)}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <div className="list-empty">
                      <p>Nenhum produto precificado ainda.</p>
                      <button
                        className="ghost-light"
                        onClick={() => {
                          setCalculatorSeed(null)
                          setProductionView('calculator')
                        }}
                      >
                        Abrir calculadora
                      </button>
                    </div>
                  )}
                </section>
                <section className="detail" aria-label="Detalhes do produto">
                  {activeProduct ? (
                    <ProductPanel
                      product={activeProduct}
                      versions={productVersions}
                      checklist={productChecklist}
                      components={activeProductComponents}
                      onActivate={activateProductVersion}
                      onLoad={loadVersionIntoCalculator}
                      onEdit={editProduct}
                      onSheetSaved={loadAll}
                      onDeleteVersion={deleteProductVersion}
                      onDeleteProduct={(product) => setPendingDelete({ kind: 'product', product })}
                      onToggleActive={toggleProductActive}
                      onAddChecklist={addProductChecklist}
                      onUpdateChecklist={updateProductChecklist}
                      onDeleteChecklist={deleteProductChecklist}
                      onRefreshKit={(product, items) => setKitRefresh({ product, items })}
                      onOpenProduct={setSelectedProductId}
                      campaigns={
                        campaigns && (
                          <ProductCampaigns
                            product={activeProduct}
                            campaigns={campaigns}
                            disabled={busy}
                            onChange={(product, ids) => void setProductCampaigns(product, ids)}
                            onCreate={() => setCampaignEditor({ campaign: null })}
                          />
                        )
                      }
                    />
                  ) : (
                    <div className="empty-detail">
                      <h3>Nenhum produto</h3>
                      <p>
                        {!products.length
                          ? 'Use a calculadora para precificar e cadastrar o primeiro produto.'
                          : filteredCampaign?.current
                            ? 'Cadastre um produto na calculadora: ele já entra nesta campanha.'
                            : 'Escolha outra campanha na lista ou cadastre um produto na calculadora.'}
                      </p>
                      <button
                        className="pay-btn"
                        onClick={() => {
                          setCalculatorSeed(null)
                          setProductionView('calculator')
                        }}
                      >
                        Abrir calculadora
                      </button>
                    </div>
                  )}
                </section>
              </div>
            )}
          </>
        )}

        {module === 'inventory' && (
          <>
            <div className="segmented subnav" role="tablist" aria-label="Visão de estoque">
              <button
                role="tab"
                aria-selected={inventoryView === 'filaments'}
                className={inventoryView === 'filaments' ? 'active' : undefined}
                onClick={() => setInventoryView('filaments')}
              >
                Filamentos
                <em>{filamentMaterials.length}</em>
              </button>
              <button
                role="tab"
                aria-selected={inventoryView === 'aggregates'}
                className={inventoryView === 'aggregates' ? 'active' : undefined}
                onClick={() => setInventoryView('aggregates')}
              >
                Agregados
                <em>{aggregateMaterials.length}</em>
              </button>
              <button
                role="tab"
                aria-selected={inventoryView === 'supplies'}
                className={inventoryView === 'supplies' ? 'active' : undefined}
                onClick={() => setInventoryView('supplies')}
              >
                Insumos
                <em className={supplyLowStock.length ? 'alert' : undefined}>
                  {supplyLowStock.length ? `${supplyLowStock.length} repor` : supplyMaterials.length}
                </em>
              </button>
              <button
                role="tab"
                aria-selected={inventoryView === 'finished'}
                className={inventoryView === 'finished' ? 'active' : undefined}
                onClick={() => setInventoryView('finished')}
                title="Produtos prontos para pronta entrega"
              >
                Prontos
                <em>{finishedStock.filter((item) => item.onHand > 0).length}</em>
              </button>
              <button
                role="tab"
                aria-selected={inventoryView === 'lots'}
                className={inventoryView === 'lots' ? 'active' : undefined}
                onClick={() => setInventoryView('lots')}
              >
                Lotes
                <em>{materialLots.length}</em>
              </button>
            </div>

            {inventoryView === 'filaments' && (
              <>
            <div className="stats">
              <Stat label="Filamentos" value={String(filamentMaterials.length)} note="no inventário" icon="cube" art />
              <Stat
                label="Abaixo do mínimo"
                value={String(filamentLowStock.length)}
                {...stockStatus(filamentMaterials)}
                icon="warn"
              />
              <Stat label="Fornecedores" value={String(suppliers.length)} note="cadastrados" icon="users" />
              <Stat label="Valor em estoque" value={brl(filamentStockValue)} note="custo dos filamentos" icon="coins" />
            </div>
            <div className="board">
              <section className="list-panel" aria-label="Lista de filamentos">
                <div className="list-head">
                  <h3>Filamentos</h3>
                  <span>{filamentMaterials.length}</span>
                </div>
                {filamentMaterials.length ? (
                  <ul className="rows">
                    {filamentMaterials.map((material) => (
                      <li key={material.id}>
                        <button
                          className={`row ${activeMaterial?.id === material.id ? 'selected' : ''}`}
                          onClick={() => setSelectedMaterialId(material.id)}
                        >
                          <span
                            className="filament-swatch"
                            style={{ background: material.colorHex ?? '#D9D9D4' }}
                            aria-hidden="true"
                          />
                          <span className="row-main">
                            <strong>{material.name}</strong>
                            <small>
                              {[material.brand, material.filamentType, material.finish, material.colorName]
                                .filter(Boolean)
                                .join(' · ') || 'Sem classificação'}{' '}
                              · {qty(material.currentStock)} {material.unit}
                            </small>
                            <span className="gauge" aria-hidden="true">
                              <span
                                style={{
                                  width: `${filamentStockRatio(material)}%`,
                                  background: material.colorHex ?? undefined,
                                }}
                              />
                            </span>
                          </span>
                          <span className={`pill ${stockTag(material).tone}`}>{stockTag(material).label}</span>
                          <span className="amount">{brl(material.currentStock * material.costPerUnit)}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <div className="list-empty">
                    <p>Nenhum filamento cadastrado.</p>
                    <button className="ghost-light" onClick={() => openCreate('inventory')}>
                      Novo filamento
                    </button>
                  </div>
                )}
              </section>
              <section className="detail" aria-label="Detalhes do material">
                {activeMaterial ? (
                  <>
                    <div className="detail-head">
                      <div>
                        <small className="kicker">Material</small>
                        <h3>{activeMaterial.name}</h3>
                        <span className="chip-light">
                          {STOCK_CHIP[stockLevel(activeMaterial)]}
                        </span>
                        <p className="filament-meta">
                          {[activeMaterial.brand, activeMaterial.filamentType, activeMaterial.finish, activeMaterial.colorName]
                            .filter(Boolean)
                            .join(' · ') || 'Sem classificação de filamento'}
                        </p>
                      </div>
                      <div className="parties">
                        <div className="party">
                          <small>Fornecedor</small>
                          <div className="party-row">
                            <span className="party-logo">{initials(activeMaterial.supplier || 'Fornecedor')}</span>
                            <strong>{activeMaterial.supplier || 'Não informado'}</strong>
                          </div>
                        </div>
                      </div>
                    </div>
                    <div className="tiles">
                      <div className="tile">
                        <span>
                          <small>Estoque atual</small>
                          <strong>
                            {qty(activeMaterial.currentStock)} {activeMaterial.unit}
                          </strong>
                        </span>
                      </div>
                      <div className="tile">
                        <span>
                          <small>Mínimo</small>
                          <strong>
                            {qty(activeMaterial.minimumStock)} {activeMaterial.unit}
                          </strong>
                        </span>
                      </div>
                      <div className="tile">
                        <span>
                          <small>Custo por grama</small>
                          <strong>{brl(activeMaterial.costPerUnit)}/g</strong>
                        </span>
                      </div>
                      {activeMaterial.spoolPrice ? (
                        <div className="tile">
                          <span>
                            <small>Preço do rolo</small>
                            <strong>
                              {brl(activeMaterial.spoolPrice)}
                              {activeMaterial.spoolWeightG
                                ? ` · ${qty(activeMaterial.spoolWeightG)} g`
                                : ''}
                            </strong>
                          </span>
                        </div>
                      ) : null}
                      <div className="tile">
                        <span>
                          <small>Cor</small>
                          <strong className="tile-color">
                            <span
                              className="swatch"
                              style={{ background: activeMaterial.colorHex ?? '#D9D9D4' }}
                              aria-hidden="true"
                            />
                            {activeMaterial.colorHex || '—'}
                          </strong>
                        </span>
                      </div>
                    </div>
                    <StockNote material={activeMaterial} />
                    <StockAdjustmentLog materialId={activeMaterial.id} version={adjustVersion} />
                    <div className="detail-foot">
                      <div className="foot-values">
                        <span>
                          <small>Valor em estoque</small>
                          <strong>{brl(activeMaterial.currentStock * activeMaterial.costPerUnit)}</strong>
                        </span>
                        <span>
                          <small>Ponto de pedido</small>
                          <strong>
                            {activeMaterial.reorderPoint
                              ? `${qty(activeMaterial.reorderPoint)} ${activeMaterial.unit}`
                              : 'Não definido'}
                          </strong>
                        </span>
                      </div>
                      <div className="foot-actions">
                        <button
                          className="tiny-btn"
                          onClick={() => openCreate('material-lot', { material_id: activeMaterial.id })}
                        >
                          Lançar compra
                        </button>
                        <button
                          className="tiny-btn"
                          onClick={() =>
                            setAdjusting({ kind: 'material', material: activeMaterial, lots: materialLots })
                          }
                        >
                          Ajustar saldo
                        </button>
                        <button className="tiny-btn" onClick={() => setLimitsOf(activeMaterial)}>
                          Limites
                        </button>
                        <button className="pay-btn" onClick={() => openCreate('inventory')}>
                          Novo filamento
                        </button>
                      </div>
                    </div>
                  </>
                ) : (
                  <div className="empty-detail">
                    <h3>Estoque de filamentos vazio</h3>
                    <p>Cadastre filamentos para acompanhar reposição e custos por grama.</p>
                    <button className="pay-btn" onClick={() => openCreate('inventory')}>
                      Novo filamento
                    </button>
                  </div>
                )}
              </section>
            </div>
              </>
            )}

            {inventoryView === 'lots' && (
              <>
                <div className="stats">
                  <Stat
                    label="Lotes de compra"
                    value={String(materialLots.length)}
                    note={orderedLots.length ? `${orderedLots.length} aguardando chegada` : 'registrados'}
                    icon="cube"
                    art
                  />
                  <Stat
                    label="Investido"
                    value={brl(
                      materialLots
                        .filter((lot) => lot.status !== 'cancelled')
                        .reduce((sum, lot) => sum + lot.totalCost, 0),
                    )}
                    note="custo total das compras"
                    icon="coins"
                  />
                  <Stat
                    label="Saldo em lote"
                    value={brl(materialLots.reduce((sum, lot) => sum + lot.remainingQuantity * lot.unitCost, 0))}
                    note="custo do que ainda resta"
                    icon="check"
                  />
                  <Stat
                    label="Fornecedores"
                    value={String(new Set(materialLots.map((lot) => lot.supplierId).filter(Boolean)).size)}
                    note="presentes nos lotes"
                    icon="users"
                  />
                </div>
                <div className="board">
                  <section className="list-panel" aria-label="Lotes de compra">
                    <div className="list-head">
                      <h3>Lotes de compra</h3>
                      <span>{visibleLots.length}</span>
                      {depletedLots.length > 0 && (
                        <button
                          className="ghost-light lot-filter-toggle"
                          onClick={() => setShowDepletedLots((value) => !value)}
                        >
                          {showDepletedLots
                            ? 'Ocultar esgotados'
                            : `Mostrar esgotados (${depletedLots.length})`}
                        </button>
                      )}
                    </div>
                    {visibleLots.length ? (
                      <ul className="rows">
                        {visibleLots.map((lot) => (
                          <li key={lot.id}>
                            <button
                              className={`row ${activeLot?.id === lot.id ? 'selected' : ''}`}
                              onClick={() => setSelectedLotId(lot.id)}
                            >
                              <span className="ava">{initials(lot.materialName ?? lot.code)}</span>
                              <span className="row-main">
                                <strong>{lot.code}</strong>
                                <small>
                                  {lot.materialName ?? 'Material removido'} ·{' '}
                                  {lot.status === 'received'
                                    ? `${qty(lot.remainingQuantity)} de ${qty(lot.quantity)} ${lot.unit}`
                                    : lot.status === 'ordered'
                                      ? `${qty(lot.quantity)} ${lot.unit} · chega ${dateLabel(lot.expectedAt)}`
                                      : lot.status === 'depleted'
                                        ? `${qty(lot.quantity)} ${lot.unit} · esgotado ${dateLabel(lot.depletedAt ?? lot.updatedAt)}`
                                        : `${qty(lot.quantity)} ${lot.unit} · cancelado`}
                                </small>
                              </span>
                              {lot.blockedAt != null && lot.status === 'received' ? (
                                <span className="pill overdue">Bloqueado</span>
                              ) : lot.status === 'received' ? (
                                <span className={`pill ${lot.remainingQuantity <= 0 ? 'overdue' : 'paid'}`}>
                                  {brl(lot.unitCost)}/{lot.unit}
                                </span>
                              ) : (
                                <span className={`pill ${LOT_STATUS[lot.status].tone}`}>
                                  {LOT_STATUS[lot.status].label}
                                </span>
                              )}
                              <span className="amount">{brl(lot.totalCost)}</span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <div className="list-empty">
                        <p>Nenhum lote de compra.</p>
                        <button className="ghost-light" onClick={() => openCreate('material-lot')}>
                          Novo lote
                        </button>
                      </div>
                    )}
                  </section>
                  <section className="detail" aria-label="Detalhes do lote de compra">
                    {activeLot ? (
                      <>
                        <div className="detail-head">
                          <div>
                            <small className="kicker">
                              {activeLot.status === 'ordered' ? 'Pedido de compra' : 'Lote de compra'}
                            </small>
                            <h3>{activeLot.code}</h3>
                            <span className="chip-light">
                              {activeLot.materialName ?? 'Material removido'}
                            </span>{' '}
                            <span className={`pill ${LOT_STATUS[activeLot.status].tone}`}>
                              {LOT_STATUS[activeLot.status].label}
                            </span>{' '}
                            {activeLot.blockedAt != null && (
                              <span className="pill overdue">Bloqueado</span>
                            )}
                          </div>
                          <div className="parties">
                            <div className="party">
                              <small>Fornecedor</small>
                              <div className="party-row">
                                <span className="party-logo">
                                  {initials(activeLot.supplierName ?? 'Sem fornecedor')}
                                </span>
                                <strong>{activeLot.supplierName ?? 'Sem fornecedor'}</strong>
                              </div>
                            </div>
                            <div className="party">
                              <small>Data da compra</small>
                              <div className="party-row">
                                <strong>{dateLabel(activeLot.purchasedAt)}</strong>
                              </div>
                            </div>
                          </div>
                        </div>
                        <div className="tiles">
                          <div className="tile">
                            <span>
                              <small>Comprado</small>
                              <strong>
                                {qty(activeLot.quantity)} {activeLot.unit}
                              </strong>
                            </span>
                          </div>
                          <div className="tile">
                            <span>
                              <small>Restante</small>
                              <strong>
                                {qty(activeLot.remainingQuantity)} {activeLot.unit}
                              </strong>
                            </span>
                          </div>
                          <div className="tile">
                            <span>
                              <small>Custo real por unidade</small>
                              <strong>{brl(activeLot.unitCost)}</strong>
                            </span>
                          </div>
                          <div className="tile">
                            <span>
                              <small>Saldo do lote</small>
                              <strong>{brl(activeLot.remainingQuantity * activeLot.unitCost)}</strong>
                            </span>
                          </div>
                        </div>
                        <p className="lot-status-note">
                          {activeLot.status === 'ordered'
                            ? `Aguardando chegada${activeLot.expectedAt ? ` (previsão ${dateLabel(activeLot.expectedAt)})` : ''}: ainda não soma no estoque. `
                            : activeLot.status === 'cancelled'
                              ? 'Pedido cancelado: não entrou no estoque. '
                              : activeLot.status === 'depleted'
                                ? `Esgotado em ${dateLabel(activeLot.depletedAt ?? activeLot.updatedAt)}: lote encerrado, não volta a ser usado e fica só no histórico de compras e impressões. `
                              : activeLot.receivedAt
                                ? `Recebido em ${dateLabel(activeLot.receivedAt)}. `
                                : ''}
                          Financeiro: {lotFinanceLabel(activeLot)}.
                        </p>
                        {activeLot.blockedAt != null && activeLot.status === 'received' && (
                          <div className="lot-blocked-banner" role="status">
                            <strong>Lote bloqueado</strong> em {dateTimeLabel(activeLot.blockedAt)}:{' '}
                            {activeLot.blockReasonLabel}
                            {activeLot.blockNotes ? ` (${activeLot.blockNotes})` : ''}. Não será consumido
                            até você liberar.
                          </div>
                        )}
                        {activeLot.notes && <p className="calc-hint">{activeLot.notes}</p>}
                        <LotBlockLog lotId={activeLot.id} version={adjustVersion} />
                        <StockAdjustmentLog lotId={activeLot.id} version={adjustVersion} />
                        <div className="detail-foot">
                          <div className="foot-values">
                            <span>
                              <small>Consumido em</small>
                              <strong>
                                {plural(
                                  jobComponentConsumptions.filter(
                                    (row) => row.materialLotId === activeLot.id,
                                  ).length,
                                  'registro',
                                  'registros',
                                )}
                              </strong>
                            </span>
                            <span>
                              <small>Custo total</small>
                              <strong>{brl(activeLot.totalCost)}</strong>
                            </span>
                          </div>
                          <div className="foot-actions">
                            {activeLot.status === 'ordered' ? (
                              <>
                                <button className="ghost" onClick={() => setCancellingLot(activeLot)}>
                                  Cancelar pedido
                                </button>
                                <button className="pay-btn" onClick={() => setReceivingLot(activeLot)}>
                                  Marcar recebido
                                </button>
                              </>
                            ) : (
                              <>
                                {activeLot.status === 'received' && (
                                  <>
                                    <button
                                      className="tiny-btn"
                                      onClick={() => setBlockingLot(activeLot)}
                                    >
                                      {activeLot.blockedAt != null ? 'Liberar lote' : 'Bloquear lote'}
                                    </button>
                                    <button
                                      className="tiny-btn"
                                      onClick={() => setAdjusting({ kind: 'lot', lot: activeLot })}
                                    >
                                      Ajustar saldo
                                    </button>
                                    <button
                                      className="ghost"
                                      title="O rolo acabou: zera o lote, que fica esgotado no histórico"
                                      onClick={() =>
                                        setAdjusting({ kind: 'lot', lot: activeLot, close: true })
                                      }
                                    >
                                      Encerrar lote
                                    </button>
                                  </>
                                )}
                                <button className="pay-btn" onClick={() => openCreate('material-lot')}>
                                  Nova compra
                                </button>
                              </>
                            )}
                            {activeLot.payableId && (
                              <button
                                className="ghost"
                                onClick={() => {
                                  setSelectedPayableId(activeLot.payableId)
                                  setFinanceView('apagar')
                                  setModule('financeiro')
                                }}
                              >
                                Ver no financeiro
                              </button>
                            )}
                            <button
                              className="round-btn"
                              title="Excluir lote"
                              onClick={() => setPendingDelete({ kind: 'material-lot', lot: activeLot })}
                            >
                              <Icon name="trash" size={14} />
                            </button>
                          </div>
                        </div>
                      </>
                    ) : (
                      <div className="empty-detail">
                        <h3>Nenhum lote de compra</h3>
                        <p>Registre a compra de filamento para saber o custo real por unidade.</p>
                        <button className="pay-btn" onClick={() => openCreate('material-lot')}>
                          Novo lote
                        </button>
                      </div>
                    )}
                  </section>
                </div>
              </>
            )}

            {inventoryView === 'filaments' && (
              <>
                <div className="stats">
                  <Stat
                    label="Filamentos"
                    value={String(filamentMaterials.length)}
                    note="com tipo e cor"
                    icon="cube"
                    art
                  />
                  <Stat
                    label="Tipos"
                    value={String(filamentTypes.length)}
                    note="PLA, PETG, ABS…"
                    icon="list"
                  />
                  <Stat
                    label="Em estoque"
                    value={`${qty(Math.round(totalFilamentStock))} g`}
                    note="soma dos filamentos"
                    icon="coins"
                  />
                  <Stat
                    label="Consumido 30d"
                    value={`${qty(Math.round(consumedLast30))} g`}
                    note="saída pelos jobs"
                    icon="out"
                  />
                </div>
                <div className="by-type-layout">
                <section className="board chart-board">
                  <div className="chart-head">
                    <div>
                      <h3>Filamentos por tipo e cor</h3>
                      <p className="calc-hint">
                        Cada barra é uma cor/acabamento; a altura é a quantidade em gramas.
                      </p>
                    </div>
                    <div className="chart-controls">
                      <select
                        className="filter-pill"
                        value={filamentFilter}
                        onChange={(event) => setFilamentFilter(event.target.value)}
                        aria-label="Filtrar por tipo de filamento"
                      >
                        <option value="all">Todos os tipos</option>
                        {filamentTypes.map((type) => (
                          <option key={type} value={type}>
                            {type}
                          </option>
                        ))}
                      </select>
                      <div className="segmented" role="tablist" aria-label="Métrica do gráfico">
                        <button
                          role="tab"
                          aria-selected={filamentMode === 'stock'}
                          className={filamentMode === 'stock' ? 'active' : undefined}
                          onClick={() => setFilamentMode('stock')}
                        >
                          Estoque
                        </button>
                        <button
                          role="tab"
                          aria-selected={filamentMode === 'used'}
                          className={filamentMode === 'used' ? 'active' : undefined}
                          onClick={() => setFilamentMode('used')}
                        >
                          Consumido 30d
                        </button>
                      </div>
                    </div>
                  </div>
                  <FilamentChart
                    materials={chartMaterials}
                    logs={productionLogs}
                    mode={filamentMode}
                  />
                </section>
                <div className="filament-grid">
                  {chartMaterials.map((material) => (
                    <button
                      key={material.id}
                      className="filament-card"
                      onClick={() => {
                        setSelectedMaterialId(material.id)
                        setInventoryView('filaments')
                      }}
                    >
                      <span
                        className="filament-swatch"
                        style={{ background: material.colorHex ?? '#D9D9D4' }}
                        aria-hidden="true"
                      />
                      <span className="filament-card-body">
                        <strong>
                          {[material.brand, material.filamentType].filter(Boolean).join(' ') ||
                            material.name}
                        </strong>
                        <small>
                          {[material.finish, material.colorName].filter(Boolean).join(' · ') ||
                            'Sem classificação'}
                        </small>
                        <span className="gauge" aria-hidden="true">
                          <span
                            style={{
                              width: `${filamentStockRatio(material)}%`,
                              background: material.colorHex ?? undefined,
                            }}
                          />
                        </span>
                        <small className="filament-card-stock">
                          {qty(Math.round(material.currentStock))} g
                          {material.minimumStock
                            ? ` · mín. ${qty(Math.round(material.minimumStock))} g`
                            : ''}
                        </small>
                      </span>
                      {stockLevel(material) !== 'ok' && (
                        <span className={`pill ${stockTag(material).tone}`}>{stockTag(material).label}</span>
                      )}
                    </button>
                  ))}
                </div>
                </div>
              </>
            )}

            {inventoryView === 'supplies' && (
              <>
                {supplyLowStock.length > 0 && (
                  <SupplyAlert supplies={supplyLowStock} />
                )}
                <div className="stats">
                  <Stat
                    label="Insumos"
                    value={String(supplyMaterials.length)}
                    note="acabamento, montagem e embalagem"
                    icon="cube"
                    art
                  />
                  <Stat
                    label="Para repor"
                    value={String(supplyLowStock.length)}
                    note={supplyLowStock.length ? 'no mínimo ou abaixo' : 'nada no mínimo'}
                    tone={supplyLowStock.length ? 'neg' : 'pos'}
                    icon="warn"
                  />
                  <Stat
                    label="Valor em estoque"
                    value={brl(supplyStockValue)}
                    note="custo dos insumos"
                    icon="coins"
                  />
                  <Stat
                    label="Gasto no mês"
                    value={brl(supplySpentThisMonth)}
                    note="usos registrados"
                    icon="coins"
                  />
                </div>
                <div className="segmented supply-filter" role="tablist" aria-label="Uso do insumo">
                  {([{ value: 'all', label: 'Todos' }, ...SUPPLY_GROUPS] as { value: SupplyFilter; label: string }[]).map(
                    (group) => {
                      const items =
                        group.value === 'all'
                          ? supplyMaterials
                          : supplyMaterials.filter((material) => material.supplyGroup === group.value)
                      return (
                        <button
                          key={group.value}
                          role="tab"
                          aria-selected={supplyFilter === group.value}
                          className={supplyFilter === group.value ? 'active' : undefined}
                          onClick={() => setSupplyFilter(group.value)}
                        >
                          {group.label}
                          <em>{items.length}</em>
                        </button>
                      )
                    },
                  )}
                </div>
                <div className="board">
                  <section className="list-panel" aria-label="Lista de insumos">
                    <div className="list-head">
                      <h3>Insumos</h3>
                      <span>{visibleSupplies.length}</span>
                    </div>
                    {visibleSupplies.length ? (
                      <ul className="rows">
                        {visibleSupplies.map((material) => {
                          const status = supplyStatus(material)
                          return (
                            <li key={material.id}>
                              <button
                                className={`row ${activeSupply?.id === material.id ? 'selected' : ''}`}
                                onClick={() => setSelectedMaterialId(material.id)}
                              >
                                <span className="ava">{initials(material.name)}</span>
                                <span className="row-main">
                                  <strong>{material.name}</strong>
                                  <small>
                                    {supplyDetails(material) || supplyGroupLabel(material.supplyGroup)}
                                    {' · mín. '}
                                    {qty(material.minimumStock)} {material.unit}
                                  </small>
                                </span>
                                <span className={`pill ${status.pill}`}>{status.label}</span>
                                <span className="amount">
                                  {qty(material.currentStock)} {material.unit}
                                </span>
                              </button>
                            </li>
                          )
                        })}
                      </ul>
                    ) : (
                      <div className="list-empty">
                        <p>Nenhum insumo cadastrado{supplyFilter === 'all' ? '' : ' neste grupo'}.</p>
                        <button
                          className="ghost-light"
                          onClick={() =>
                            openCreate('supply', supplyFilter === 'all' ? undefined : { supply_group: supplyFilter })
                          }
                        >
                          Novo insumo
                        </button>
                      </div>
                    )}
                  </section>
                  <section className="detail" aria-label="Detalhes do insumo">
                    {activeSupply ? (
                      <>
                        <div className="detail-head">
                          <div>
                            <small className="kicker">{supplyGroupLabel(activeSupply.supplyGroup)}</small>
                            <h3>{activeSupply.name}</h3>
                            <span className="chip-light">{supplyStatus(activeSupply).label}</span>
                            <p className="filament-meta">
                              {[supplyDetails(activeSupply), activeSupply.location]
                                .filter(Boolean)
                                .join(' · ') || 'Sem cor, marca ou localização'}
                            </p>
                          </div>
                          <div className="parties">
                            <div className="party">
                              <small>Onde comprar</small>
                              <div className="party-row">
                                <span className="party-logo">
                                  {initials(activeSupply.supplier || 'Loja')}
                                </span>
                                <strong>{activeSupply.supplier || 'Não informado'}</strong>
                              </div>
                            </div>
                          </div>
                        </div>
                        <div className="tiles">
                          <div className="tile">
                            <span>
                              <small>Estoque atual</small>
                              <strong>
                                {qty(activeSupply.currentStock)} {activeSupply.unit}
                              </strong>
                            </span>
                          </div>
                          <div className="tile">
                            <span>
                              <small>Avisar em</small>
                              <strong>
                                {qty(activeSupply.minimumStock)} {activeSupply.unit}
                              </strong>
                            </span>
                          </div>
                          <div className="tile">
                            <span>
                              <small>Custo por unidade</small>
                              <strong>
                                {brl(activeSupply.costPerUnit)}/{activeSupply.unit}
                              </strong>
                            </span>
                          </div>
                          <div className="tile">
                            <span>
                              <small>Usado em 30 dias</small>
                              <strong>
                                {qty(
                                  activeSupplyUsages
                                    .filter((usage) => usage.usedAt >= Date.now() - 30 * 86_400_000)
                                    .reduce((sum, usage) => sum + usage.quantity, 0),
                                )}{' '}
                                {activeSupply.unit}
                              </strong>
                            </span>
                          </div>
                        </div>
                        <StockAdjustmentLog materialId={activeSupply.id} version={adjustVersion} />
                        <div className="supply-usages">
                          <h4>Últimos usos</h4>
                          {activeSupplyUsages.length ? (
                            <ul>
                              {activeSupplyUsages.slice(0, 8).map((usage) => (
                                <li key={usage.id}>
                                  <span>{dateLabel(usage.usedAt)}</span>
                                  <strong>
                                    −{qty(usage.quantity)} {activeSupply.unit}
                                  </strong>
                                  <small>{usage.notes || 'Sem observação'}</small>
                                  <em>{brl(usage.totalCost)}</em>
                                  <button
                                    className="round-btn"
                                    title="Desfazer este uso"
                                    onClick={() => setPendingDelete({ kind: 'material-usage', usage })}
                                  >
                                    <Icon name="close" size={12} />
                                  </button>
                                </li>
                              ))}
                            </ul>
                          ) : (
                            <p className="calc-hint">
                              Nenhum uso registrado. Use “Registrar uso” quando abrir ou gastar um item,
                              para o estoque baixar e o aviso de reposição funcionar.
                            </p>
                          )}
                        </div>
                        <div className="detail-foot">
                          <div className="foot-values">
                            <span>
                              <small>Valor em estoque</small>
                              <strong>{brl(activeSupply.currentStock * activeSupply.costPerUnit)}</strong>
                            </span>
                          </div>
                          <div className="foot-actions">
                            <button
                              className="tiny-btn"
                              onClick={() => openCreate('material-lot', { material_id: activeSupply.id })}
                            >
                              Lançar compra
                            </button>
                            <button className="tiny-btn" onClick={() => editSupply(activeSupply)}>
                              Editar
                            </button>
                            <button
                              className="tiny-btn"
                              onClick={() =>
                                setAdjusting({ kind: 'material', material: activeSupply, lots: materialLots })
                              }
                            >
                              Ajustar saldo
                            </button>
                            <button
                              className="pay-btn"
                              disabled={activeSupply.currentStock <= 0}
                              title={
                                activeSupply.currentStock <= 0
                                  ? 'Sem estoque: lance a compra primeiro'
                                  : undefined
                              }
                              onClick={() =>
                                openCreate('supply-usage', { material_id: activeSupply.id, used_at: today() })
                              }
                            >
                              Registrar uso
                            </button>
                            <button
                              className="round-btn"
                              title="Excluir insumo"
                              onClick={() => setPendingDelete({ kind: 'material', material: activeSupply })}
                            >
                              <Icon name="trash" size={14} />
                            </button>
                          </div>
                        </div>
                      </>
                    ) : (
                      <div className="empty-detail">
                        <h3>Nenhum insumo</h3>
                        <p>
                          Cadastre primer, tinta spray, verniz, lixa, pincel, cola e outros materiais de
                          acabamento e montagem. Quando um deles chegar ao mínimo, o ERP avisa aqui e no Painel.
                        </p>
                        <button
                          className="pay-btn"
                          onClick={() =>
                            openCreate('supply', supplyFilter === 'all' ? undefined : { supply_group: supplyFilter })
                          }
                        >
                          Novo insumo
                        </button>
                      </div>
                    )}
                  </section>
                </div>
              </>
            )}

            {inventoryView === 'finished' && (
              <>
                <div className="stats">
                  <Stat
                    label="Produtos prontos"
                    value={String(finishedStock.filter((item) => item.onHand > 0).length)}
                    note={`${plural(finishedStock.reduce((sum, item) => sum + Math.max(item.onHand, 0), 0), 'peça', 'peças')} em estoque`}
                    icon="cube"
                    art
                  />
                  <Stat
                    label="Reservado"
                    value={qty(finishedStock.reduce((sum, item) => sum + item.reserved, 0))}
                    note="peças prometidas em orçamentos"
                    icon="warn"
                  />
                  <Stat
                    label="Valor em estoque"
                    value={brl(finishedStock.reduce((sum, item) => sum + item.stockValue, 0))}
                    note="pelo custo médio"
                    icon="coins"
                  />
                  <Stat
                    label="Valor de venda"
                    value={brl(
                      finishedStock.reduce((sum, item) => sum + Math.max(item.onHand, 0) * item.sellPrice, 0),
                    )}
                    note="pelo preço do catálogo"
                    icon="coins"
                  />
                </div>
                <FinishedStockBoard
                  stock={finishedStock}
                  moves={finishedStockMoves}
                  products={products}
                  printJobs={printJobs}
                  request={request}
                  onChanged={loadFinishedStock}
                  entryOpen={finishedEntryOpen}
                  setEntryOpen={setFinishedEntryOpen}
                />
              </>
            )}

            {inventoryView === 'aggregates' && (
              <>
                <div className="stats">
                  <Stat
                    label="Agregados"
                    value={String(aggregateMaterials.length)}
                    note="itens comprados"
                    icon="cube"
                    art
                  />
                  <Stat
                    label="Abaixo do mínimo"
                    value={String(aggregateLowStock.length)}
                    {...stockStatus(aggregateMaterials)}
                    icon="warn"
                  />
                  <Stat
                    label="Valor em estoque"
                    value={brl(aggregateStockValue)}
                    note="custo dos agregados"
                    icon="coins"
                  />
                  <Stat
                    label="Fornecedores"
                    value={String(
                      new Set(aggregateMaterials.map((material) => material.supplier).filter(Boolean)).size,
                    )}
                    note="nos agregados"
                    icon="users"
                  />
                </div>
                <div className="board">
                  <section className="list-panel" aria-label="Lista de itens agregados">
                    <div className="list-head">
                      <h3>Itens agregados</h3>
                      <span>{aggregateMaterials.length}</span>
                    </div>
                    {aggregateMaterials.length ? (
                      <ul className="rows">
                        {aggregateMaterials.map((material) => (
                          <li key={material.id}>
                            <button
                              className={`row ${activeAggregate?.id === material.id ? 'selected' : ''}`}
                              onClick={() => setSelectedMaterialId(material.id)}
                            >
                              <span className="ava">{initials(material.name)}</span>
                              <span className="row-main">
                                <strong>{material.name}</strong>
                                <small>
                                  {[material.supplier, material.location].filter(Boolean).join(' · ') ||
                                    'Sem fornecedor ou localização'}{' '}
                                  · {qty(material.currentStock)} {material.unit}
                                </small>
                              </span>
                              <span className={`pill ${stockTag(material).tone}`}>
                                {stockTag(material).label}
                              </span>
                              <span className="amount">
                                {brl(material.currentStock * material.costPerUnit)}
                              </span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <div className="list-empty">
                        <p>Nenhum item agregado cadastrado.</p>
                        <button className="ghost-light" onClick={() => openCreate('aggregate')}>
                          Novo agregado
                        </button>
                      </div>
                    )}
                  </section>
                  <section className="detail" aria-label="Detalhes do item agregado">
                    {activeAggregate ? (
                      <>
                        <div className="detail-head">
                          <div>
                            <small className="kicker">Item agregado</small>
                            <h3>{activeAggregate.name}</h3>
                            <span className="chip-light">
                              {STOCK_CHIP[stockLevel(activeAggregate)]}
                            </span>
                            <p className="filament-meta">
                              {activeAggregate.location || 'Sem localização definida'}
                            </p>
                          </div>
                          <div className="parties">
                            <div className="party">
                              <small>Fornecedor</small>
                              <div className="party-row">
                                <span className="party-logo">
                                  {initials(activeAggregate.supplier || 'Fornecedor')}
                                </span>
                                <strong>{activeAggregate.supplier || 'Não informado'}</strong>
                              </div>
                            </div>
                          </div>
                        </div>
                        <div className="tiles">
                          <div className="tile">
                            <span>
                              <small>Estoque atual</small>
                              <strong>
                                {qty(activeAggregate.currentStock)} {activeAggregate.unit}
                              </strong>
                            </span>
                          </div>
                          <div className="tile">
                            <span>
                              <small>Mínimo</small>
                              <strong>
                                {qty(activeAggregate.minimumStock)} {activeAggregate.unit}
                              </strong>
                            </span>
                          </div>
                          <div className="tile">
                            <span>
                              <small>Máximo</small>
                              <strong>
                                {activeAggregate.maximumStock ?? '—'}{' '}
                                {activeAggregate.maximumStock ? activeAggregate.unit : ''}
                              </strong>
                            </span>
                          </div>
                          <div className="tile">
                            <span>
                              <small>Custo por unidade</small>
                              <strong>
                                {brl(activeAggregate.costPerUnit)}/{activeAggregate.unit}
                              </strong>
                            </span>
                          </div>
                        </div>
                        <StockNote material={activeAggregate} />
                        <div className="detail-foot">
                          <div className="foot-values">
                            <span>
                              <small>Valor em estoque</small>
                              <strong>
                                {brl(activeAggregate.currentStock * activeAggregate.costPerUnit)}
                              </strong>
                            </span>
                            <span>
                              <small>Ponto de pedido</small>
                              <strong>
                                {activeAggregate.reorderPoint
                                  ? `${qty(activeAggregate.reorderPoint)} ${activeAggregate.unit}`
                                  : 'Não definido'}
                              </strong>
                            </span>
                            <span>
                              <small>Repor até</small>
                              <strong>
                                {activeAggregate.maximumStock ?? '—'}{' '}
                                {activeAggregate.maximumStock ? activeAggregate.unit : ''}
                              </strong>
                            </span>
                          </div>
                          <div className="foot-actions">
                            <button
                              className="tiny-btn"
                              onClick={() =>
                                openCreate('material-lot', { material_id: activeAggregate.id })
                              }
                            >
                              Lançar compra
                            </button>
                            <button
                              className="tiny-btn"
                              onClick={() =>
                                setAdjusting({ kind: 'material', material: activeAggregate, lots: materialLots })
                              }
                            >
                              Ajustar saldo
                            </button>
                            <button className="tiny-btn" onClick={() => setLimitsOf(activeAggregate)}>
                              Limites
                            </button>
                            <button className="pay-btn" onClick={() => openCreate('aggregate')}>
                              Novo agregado
                            </button>
                            <button
                              className="round-btn"
                              title="Excluir item agregado"
                              onClick={() =>
                                setPendingDelete({ kind: 'material', material: activeAggregate })
                              }
                            >
                              <Icon name="trash" size={14} />
                            </button>
                          </div>
                        </div>
                      </>
                    ) : (
                      <div className="empty-detail">
                        <h3>Nenhum item agregado</h3>
                        <p>Cadastre argolas, ímãs, switches e outros itens comprados para o produto.</p>
                        <button className="pay-btn" onClick={() => openCreate('aggregate')}>
                          Novo agregado
                        </button>
                      </div>
                    )}
                  </section>
                </div>
              </>
            )}
          </>
        )}
      </main>

      {campaignEditor && campaigns && (
        <CampaignModal
          campaign={campaignEditor.campaign}
          campaigns={campaigns}
          products={products}
          onClose={() => setCampaignEditor(null)}
          onSave={(payload) => saveCampaign(campaignEditor.campaign, payload)}
        />
      )}

      {kitEditor && (
        <KitEditorModal
          product={kitEditor.product}
          products={products}
          stock={materials.filter((material) => material.category === 'aggregate')}
          onClose={() => setKitEditor(null)}
          onSave={(payload) => saveKit(kitEditor.product, payload)}
        />
      )}

      {kitQuestion && <KitImpactModal kits={kitQuestion.kits} onChoose={kitQuestion.resolve} />}

      {kitRefresh && (
        <ConfirmDeleteModal
          title={`Atualizar ${kitRefresh.product.name}`}
          confirmLabel="Atualizar kit"
          busyLabel="Atualizando…"
          word="atualizar"
          tone="primary"
          summary={kitRefreshSummary(kitRefresh)}
          hint={
            kitRefresh.product.kit?.manualPrice != null
              ? 'O kit passa a usar os valores atuais dos produtos, em uma nova versão. O preço específico dele não muda.'
              : 'O kit passa a usar os valores atuais dos produtos, em uma nova versão.'
          }
          onClose={() => setKitRefresh(null)}
          onConfirm={(confirmation) => confirmKitRefresh(kitRefresh, confirmation)}
        />
      )}

      {pendingDelete && (
        <ConfirmDeleteModal
          {...deleteDescription(pendingDelete)}
          onClose={() => setPendingDelete(null)}
          onConfirm={(confirmation) => confirmDelete(pendingDelete, confirmation)}
        />
      )}

      {stageMove && (
        <ConfirmDeleteModal
          title="Voltar uma fase"
          confirmLabel="Mover de fase"
          busyLabel="Movendo…"
          tone="primary"
          word={BACKWARD_STAGE_CONFIRMATION}
          summary={[
            { label: 'Job', value: stageMove.job.name },
            { label: 'De', value: stageLabel(stageMove.job.stage) },
            { label: 'Para', value: stageLabel(stageMove.stage) },
          ]}
          hint={`Retroceder apaga o andamento registrado desta etapa. Escreva "${BACKWARD_STAGE_CONFIRMATION}" para confirmar.`}
          onClose={() => setStageMove(null)}
          onConfirm={() => moveJob(stageMove.job, stageMove.stage, BACKWARD_STAGE_CONFIRMATION)}
        />
      )}

      {adjusting && (
        <StockAdjustModal
          target={adjusting}
          onClose={() => setAdjusting(null)}
          onSaved={async (message) => {
            setNotice(message)
            setAdjustVersion((value) => value + 1)
            await loadAll()
          }}
        />
      )}

      {blockingLot && (
        <LotBlockModal
          lot={blockingLot}
          onClose={() => setBlockingLot(null)}
          onSaved={async (message) => {
            setNotice(message)
            setAdjustVersion((value) => value + 1)
            await loadAll()
          }}
        />
      )}

      {limitsOf && (
        <StockLimitsModal
          material={limitsOf}
          onClose={() => setLimitsOf(null)}
          onSave={async (limits) => {
            await request(`/api/materials/${limitsOf.id}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(limits),
            })
            setNotice(`Limites de ${limitsOf.name} salvos.`)
            await loadAll()
          }}
        />
      )}

      {receivingLot && (
        <ReceiveLotModal
          lot={receivingLot}
          onClose={() => setReceivingLot(null)}
          onConfirm={(values) => receiveLot(receivingLot, values)}
        />
      )}

      {cancellingLot && (
        <CancelLotModal
          lot={cancellingLot}
          onClose={() => setCancellingLot(null)}
          onConfirm={() => cancelLot(cancellingLot)}
        />
      )}

      {editingJob && (
        <JobEditModal
          job={editingJob}
          products={products}
          materials={materials}
          printers={printers}
          onClose={() => setEditingJob(null)}
          onSaved={async (message) => {
            setNotice(message)
            setJobLogVersion((value) => value + 1)
            await loadAll()
          }}
        />
      )}

      {jobStatusChange && (
        <JobCancelModal
          job={jobStatusChange.job}
          mode={jobStatusChange.mode}
          onClose={() => setJobStatusChange(null)}
          onDone={async (message) => {
            setNotice(message)
            setJobLogVersion((value) => value + 1)
            if (jobStatusChange.mode === 'cancel') setShowCancelledJobs(true)
            await loadAll()
          }}
        />
      )}

      {failureJob && (
        <QuickFailureModal
          job={failureJob}
          materials={materials}
          stageLabel={stageLabel(failureJob.stage)}
          onClose={() => setFailureJob(null)}
          onSaved={async ({ requeued }) => {
            setNotice(
              requeued
                ? `Refugo registrado em "${failureJob.name}". O job voltou para Pendentes.`
                : `Registro salvo em "${failureJob.name}". Detalhes em Produção › Qualidade.`,
            )
            await loadAll()
          }}
        />
      )}

      {payingPayable && (
        <PayPayableModal
          payable={payingPayable}
          preset={settlePreset}
          accounts={cashAccounts.filter((account) => account.active)}
          onClose={() => setPayingPayable(null)}
          onConfirm={(accountId, date) => payPayable(payingPayable, accountId, date)}
        />
      )}

      {settlingInvoice && (
        <SettleModal
          invoice={settlingInvoice}
          preset={settlePreset}
          clientName={clientName(settlingInvoice)}
          accounts={displayedAccounts}
          installment={settlingInstallment}
          installmentCount={
            invoiceInstallments.filter((part) => part.invoiceId === settlingInvoice.id).length
          }
          onClose={() => {
            setSettlingInvoice(null)
            setSettlingInstallment(null)
          }}
          balance={
            settlingInstallment
              ? Math.max(0, settlingInstallment.amount - receivedOfInstallment(settlingInstallment.id))
              : Math.max(0, settlingInvoice.total - receivedOf(settlingInvoice.id))
          }
          onConfirm={(accountId, date, amount) => confirmSettlement(settlingInvoice, accountId, date, amount)}
        />
      )}

      {depositQuote && (
        <DepositModal
          quoteNumber={depositQuote.number}
          total={depositQuote.total}
          accounts={cashAccounts.filter((account) => account.active)}
          onClose={() => setDepositQuote(null)}
          onConfirm={(payload) => receiveDeposit(depositQuote, payload)}
        />
      )}

      {planningInvoice && (
        <InstallmentPlanModal
          number={planningInvoice.number}
          total={planningInvoice.total}
          initial={planFromInstallments(
            invoiceInstallments.filter((part) => part.invoiceId === planningInvoice.id),
            planningInvoice.dueDate,
          )}
          onClose={() => setPlanningInvoice(null)}
          onSave={(plan) => saveInstallmentPlan(planningInvoice, plan)}
        />
      )}

      {editingCashAccount && (
        <CashAccountEditModal
          account={editingCashAccount}
          busy={busy}
          onClose={() => setEditingCashAccount(null)}
          onSave={(patch) => void saveCashAccount(editingCashAccount, patch)}
        />
      )}

      {modalKey && (
        <CreateModal
          configKey={modalKey}
          partyOptions={{
            customer: companies.map((company) => ({ value: company.id, label: company.name })),
            supplier: suppliers.map((supplier) => ({ value: supplier.id, label: supplier.name })),
          }}
          accountOptions={displayedAccounts.map((account) => ({ value: account.id, label: account.name }))}
          companyOptions={companies.map((company) => ({ value: company.id, label: company.name }))}
          materialOptions={materials.map((material) => ({
            value: material.id,
            label: `${material.name} (${material.unit})`,
            unit: material.unit,
            category: material.category,
            supply: isSupply(material),
          }))}
          filamentOptions={materials
            .filter((material) => material.category !== 'aggregate')
            .map((material) => ({
              value: material.id,
              label:
                [material.brand, material.filamentType, material.finish, material.colorName]
                  .filter(Boolean)
                  .join(' · ') || material.name,
            }))}
          productOptions={products
            .filter((product) => product.active && !product.isKit)
            .map((product) => ({
              value: product.id,
              label: `${product.name} · ${brl(product.sellPrice)}`,
            }))}
          products={products}
          printers={printers}
          title={
            modalKey === 'supply' && editingSupply
              ? 'Editar insumo'
              : modalKey === 'recurring' && editingRecurring
              ? 'Editar fatura recorrente'
              : modalKey === 'company' && editingCompany
                ? 'Editar cliente'
                : undefined
          }
          initialValues={
            modalKey === 'supply' && editingSupply
              ? {
                  name: editingSupply.name,
                  supply_group: editingSupply.supplyGroup ?? 'finishing',
                  color_name: editingSupply.colorName ?? '',
                  brand: editingSupply.brand ?? '',
                  spec: editingSupply.spec ?? '',
                  unit: editingSupply.unit,
                  // Saldo não se edita aqui: use "Ajustar saldo" (fica registrado com motivo).
                  __hide: 'current_stock',
                  minimum_stock: numberText(editingSupply.minimumStock),
                  reorder_point: numberText(editingSupply.reorderPoint || null),
                  cost_per_unit: numberText(editingSupply.costPerUnit),
                  supplier: editingSupply.supplier ?? '',
                  location: editingSupply.location ?? '',
                }
              : modalKey === 'company' && editingCompany
              ? {
                  name: editingCompany.name,
                  phone: editingCompany.phone ?? '',
                  email: editingCompany.email ?? '',
                  address: editingCompany.address ?? '',
                  description: editingCompany.description ?? '',
                }
              : modalKey === 'recurring' && editingRecurring
              ? {
                  name: editingRecurring.name,
                  partner_id: editingRecurring.partnerId,
                  code: editingRecurring.code,
                  amount: numberText(editingRecurring.amount),
                  due_day: String(editingRecurring.dueDay),
                  start_month: editingRecurring.startMonth,
                }
              : modalInitialValues
          }
          onClose={() => {
            setModalKey(null)
            setModalInitialValues(undefined)
            setEditingRecurring(null)
            setEditingCompany(null)
            setEditingSupply(null)
          }}
          onCreate={
            modalKey === 'supply' && editingSupply
              ? updateSupply
              : modalKey === 'recurring' && editingRecurring
              ? updateRecurring
              : modalKey === 'company' && editingCompany
                ? updateCompany
                : createEntity
          }
        />
      )}

      {whatsappQuoteId &&
        (() => {
          const quote = quotes.find((item) => item.id === whatsappQuoteId)
          const company = quote?.partnerId
            ? companies.find((item) => item.id === quote.partnerId)
            : undefined
          if (!quote || !company?.phone) return null
          return (
            <ErrorBoundary
              onFail={() => {
                setWhatsappQuoteId(null)
                setError('A janela do WhatsApp não abriu. Recarregue a página e tente de novo.')
              }}
            >
              <Suspense fallback={null}>
                <WhatsAppComposer
                  phone={company.phone}
                  quoteId={quote.id}
                  companyId={company.id}
                  values={{
                    cliente: company.name,
                    orcamento: quote.number,
                    total: brl(quote.total),
                    validade: quote.validUntil ? dateLabel(quote.validUntil) : 'sem data',
                  }}
                  onClose={() => setWhatsappQuoteId(null)}
                />
              </Suspense>
            </ErrorBoundary>
          )
        })()}

      {quoteDraft && (
        <QuoteModal
          quote={quoteDraft.quote}
          initialItems={
            quoteDraft.quote
              ? quoteItems.filter((item) => item.quoteId === quoteDraft.quote?.id)
              : []
          }
          companyOptions={companies.map((company) => ({ value: company.id, label: company.name }))}
          initialPartnerId={quoteDraft.partnerId ?? quoteDraft.quote?.partnerId ?? ''}
          products={products}
          finishedStock={finishedStock}
          onClose={() => setQuoteDraft(null)}
          onSave={saveQuote}
        />
      )}

      {printingQuote && (
        <QuoteDocument
          quote={printingQuote}
          items={quoteItems.filter((item) => item.quoteId === printingQuote?.id)}
          company={companies.find((company) => company.id === printingQuote?.partnerId) ?? null}
          contact={contacts.find((contact) => contact.id === printingQuote?.contactId) ?? null}
          products={products}
          versions={productVersions}
          onClose={() => setPrintingQuote(null)}
        />
      )}

      <AssistantDock enabled={enabled} />
    </div>
  )
}

// Página aberta desde antes de uma atualização: a parte que ela tenta baixar já não
// existe no servidor. Recarrega uma vez para pegar a versão nova.
window.addEventListener('vite:preloadError', (event) => {
  const last = Number(sessionStorage.getItem('erp-recarregou') ?? 0)
  if (Date.now() - last < 60_000) return
  event.preventDefault()
  sessionStorage.setItem('erp-recarregou', String(Date.now()))
  window.location.reload()
})

createRoot(document.getElementById('root')!).render(
  <ErrorBoundary>
    <App />
  </ErrorBoundary>,
)
