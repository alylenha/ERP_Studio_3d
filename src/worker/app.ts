import { isSameOriginRequest } from '@freebuff/auth'
import { Hono, type Handler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { registerAiRoutes, type AppContext, type Authenticate } from './ai'
import { registerPricingRoutes } from './pricing'
import {
  amountStatements,
  cancelStatements,
  getPayable,
  insertPayable,
  mapPayable,
  movementLockedByPayable,
  payStatements,
  registerPayableRoutes,
} from './payables'
import { appOrigin, currentUser, isLocalPreview } from './auth'
import {
  BACKWARD_STAGE_CONFIRMATION,
  isBackwardMove,
  isJobStage,
  stageForStatus,
  stageLabel,
  statusForStage,
} from '../shared/stages'
import {
  ensureSchema,
  mapPartner,
  mapContact,
  mapDeal,
  mapInvoice,
  mapInvoiceItem,
  mapExpense,
  mapPrintJob,
  mapProductionLog,
  mapMaterial,
  mapSupplier,
  mapCustomer,
  mapCashAccount,
  mapCashMovement,
  mapInvoiceSettlement,
  mapRecurringInvoice,
  mapRecurringInvoiceOccurrence,
  mapMaterialLot,
  mapProductionLot,
  mapProductionLotMaterial,
  mapProduct,
  mapProductVersion,
  mapQuote,
  mapQuoteItem,
  mapQuoteNote,
  mapJobStageEvent,
  mapJobChecklistItem,
  mapProductChecklistItem,
  mapProductComponent,
  mapJobComponent,
  mapJobComponentConsumption,
  type JobChecklistItemRow,
  type JobComponentConsumptionRow,
  type JobComponentRow,
  type JobStageEventRow,
  type ProductChecklistItemRow,
  type ProductComponentRow,
  type MaterialLotRow,
  type ProductionLotRow,
  type ProductionLotMaterialRow,
  type ProductRow,
  type ProductVersionRow,
  type QuoteRow,
  type QuoteItemRow,
  type QuoteNoteRow,
  type PartnerRow,
  type ContactRow,
  type DealRow,
  type InvoiceRow,
  type InvoiceItemRow,
  type ExpenseRow,
  type PrintJobRow,
  type ProductionLogRow,
  type MaterialRow,
  type SupplierRow,
  type CustomerRow,
  type CashAccountRow,
  type CashMovementRow,
  type InvoiceSettlementRow,
  type RecurringInvoiceRow,
  type RecurringInvoiceOccurrenceRow,
} from './db'

type Company = {
  id: string
  name: string
  description: string | null
  ownerSub: string
  createdAt: number
  updatedAt: number
}

type Contact = {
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

type Deal = {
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

type Invoice = {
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

type InvoiceItem = {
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

type Expense = {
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

type PrintJob = {
  id: string
  name: string
  description: string | null
  status: string
  priority: string
  material: string | null
  filamentUsed: number
  printTime: number
  volumeUsed: number
  finalWeight: number
  sellPrice: number
  costPrice: number
  customerName: string | null
  partnerId: string | null
  startedAt: number | null
  completedAt: number | null
  ownerSub: string
  createdAt: number
  updatedAt: number
}

type ProductionLog = {
  id: string
  printJobId: string | null
  materialId: string | null
  weightUsed: number
  durationMinutes: number
  success: number
  notes: string | null
  ownerSub: string
  createdAt: number
  updatedAt: number
}

type Material = {
  id: string
  name: string
  category?: string | null
  unit: string
  currentStock: number
  minimumStock: number
  maximumStock: number | null
  costPerUnit: number
  supplier: string | null
  reorderPoint: number
  location: string | null
  ownerSub: string
  createdAt: number
  updatedAt: number
}

type Customer = {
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

type Supplier = {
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

/** Número finito ou o valor padrão (texto, NaN, Infinity e objetos viram o padrão). */
function finiteOr(value: unknown, fallback: number): number {
  if (value === null || value === undefined || value === '') return fallback
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN
  return Number.isFinite(parsed) ? parsed : fallback
}

export function createApp(authenticate: Authenticate = currentUser) {
  const app = new Hono<AppContext>()
  app.get('/api/health', (c) => c.json({ ok: true }))
  app.use('/api/*', async (c, next) => {
    c.header('Cache-Control', 'private, no-store')
    await next()
  })
  const smallBody = bodyLimit({
    maxSize: 8 * 1024,
    onError: (c) => c.json({ error: 'Request is too large.' }, 413),
  })
  // The AI chat carries conversation history and sets its own larger limit.
  app.use('/api/*', (c, next) =>
    c.req.path.startsWith('/api/ai/') ? next() : smallBody(c, next),
  )
  app.get('/api/session', async (c) => {
    return c.json({
      user: await authenticate(c.req.raw, c.env),
      mode: isLocalPreview(c.req.raw, c.env)
        ? 'local'
        : c.env.FREEBUFF_CLIENT_ID && c.env.APP_ORIGIN
          ? 'freebuff'
          : 'setup',
      database: Boolean(c.env.DB),
    })
  })

  // CRM Routes
  app.use('/api/companies/*', async (c, next) => {
    const user = await authenticate(c.req.raw, c.env)
    if (!user) return c.json({ error: 'Sign in required.' }, 401)
    if (!['GET', 'HEAD'].includes(c.req.method)) {
      const origin = appOrigin(c.req.raw, c.env)
      if (!origin || !isSameOriginRequest(c.req.raw, origin))
        return c.json({ error: 'Cross-origin request refused.' }, 403)
    }
    if (!c.env.DB)
      return c.json(
        { error: 'This app is still being set up. Please try again later.' },
        503,
      )
    await ensureSchema(c.env.DB)
    c.set('user', user)
    c.set('db', c.env.DB)
    await next()
  })

  app.use('/api/contacts/*', async (c, next) => {
    const user = await authenticate(c.req.raw, c.env)
    if (!user) return c.json({ error: 'Sign in required.' }, 401)
    if (!['GET', 'HEAD'].includes(c.req.method)) {
      const origin = appOrigin(c.req.raw, c.env)
      if (!origin || !isSameOriginRequest(c.req.raw, origin))
        return c.json({ error: 'Cross-origin request refused.' }, 403)
    }
    if (!c.env.DB)
      return c.json(
        { error: 'This app is still being set up. Please try again later.' },
        503,
      )
    await ensureSchema(c.env.DB)
    c.set('user', user)
    c.set('db', c.env.DB)
    await next()
  })

  app.use('/api/deals/*', async (c, next) => {
    const user = await authenticate(c.req.raw, c.env)
    if (!user) return c.json({ error: 'Sign in required.' }, 401)
    if (!['GET', 'HEAD'].includes(c.req.method)) {
      const origin = appOrigin(c.req.raw, c.env)
      if (!origin || !isSameOriginRequest(c.req.raw, origin))
        return c.json({ error: 'Cross-origin request refused.' }, 403)
    }
    if (!c.env.DB)
      return c.json(
        { error: 'This app is still being set up. Please try again later.' },
        503,
      )
    await ensureSchema(c.env.DB)
    c.set('user', user)
    c.set('db', c.env.DB)
    await next()
  })

  // Financial Routes
  app.use('/api/invoices/*', async (c, next) => {
    const user = await authenticate(c.req.raw, c.env)
    if (!user) return c.json({ error: 'Sign in required.' }, 401)
    if (!['GET', 'HEAD'].includes(c.req.method)) {
      const origin = appOrigin(c.req.raw, c.env)
      if (!origin || !isSameOriginRequest(c.req.raw, origin))
        return c.json({ error: 'Cross-origin request refused.' }, 403)
    }
    if (!c.env.DB)
      return c.json(
        { error: 'This app is still being set up. Please try again later.' },
        503,
      )
    await ensureSchema(c.env.DB)
    c.set('user', user)
    c.set('db', c.env.DB)
    await next()
  })

  app.use('/api/invoice-items/*', async (c, next) => {
    const user = await authenticate(c.req.raw, c.env)
    if (!user) return c.json({ error: 'Sign in required.' }, 401)
    if (!['GET', 'HEAD'].includes(c.req.method)) {
      const origin = appOrigin(c.req.raw, c.env)
      if (!origin || !isSameOriginRequest(c.req.raw, origin))
        return c.json({ error: 'Cross-origin request refused.' }, 403)
    }
    if (!c.env.DB)
      return c.json(
        { error: 'This app is still being set up. Please try again later.' },
        503,
      )
    await ensureSchema(c.env.DB)
    c.set('user', user)
    c.set('db', c.env.DB)
    await next()
  })

  app.use('/api/expenses/*', async (c, next) => {
    const user = await authenticate(c.req.raw, c.env)
    if (!user) return c.json({ error: 'Sign in required.' }, 401)
    if (!['GET', 'HEAD'].includes(c.req.method)) {
      const origin = appOrigin(c.req.raw, c.env)
      if (!origin || !isSameOriginRequest(c.req.raw, origin))
        return c.json({ error: 'Cross-origin request refused.' }, 403)
    }
    if (!c.env.DB)
      return c.json(
        { error: 'This app is still being set up. Please try again later.' },
        503,
      )
    await ensureSchema(c.env.DB)
    c.set('user', user)
    c.set('db', c.env.DB)
    await next()
  })

  // Production Routes
  app.use('/api/print-jobs/*', async (c, next) => {
    const user = await authenticate(c.req.raw, c.env)
    if (!user) return c.json({ error: 'Sign in required.' }, 401)
    if (!['GET', 'HEAD'].includes(c.req.method)) {
      const origin = appOrigin(c.req.raw, c.env)
      if (!origin || !isSameOriginRequest(c.req.raw, origin))
        return c.json({ error: 'Cross-origin request refused.' }, 403)
    }
    if (!c.env.DB)
      return c.json(
        { error: 'This app is still being set up. Please try again later.' },
        503,
      )
    await ensureSchema(c.env.DB)
    c.set('user', user)
    c.set('db', c.env.DB)
    await next()
  })

  app.use('/api/production-logs/*', async (c, next) => {
    const user = await authenticate(c.req.raw, c.env)
    if (!user) return c.json({ error: 'Sign in required.' }, 401)
    if (!['GET', 'HEAD'].includes(c.req.method)) {
      const origin = appOrigin(c.req.raw, c.env)
      if (!origin || !isSameOriginRequest(c.req.raw, origin))
        return c.json({ error: 'Cross-origin request refused.' }, 403)
    }
    if (!c.env.DB)
      return c.json(
        { error: 'This app is still being set up. Please try again later.' },
        503,
      )
    await ensureSchema(c.env.DB)
    c.set('user', user)
    c.set('db', c.env.DB)
    await next()
  })

  // Inventory Routes
  app.use('/api/materials/*', async (c, next) => {
    const user = await authenticate(c.req.raw, c.env)
    if (!user) return c.json({ error: 'Sign in required.' }, 401)
    if (!['GET', 'HEAD'].includes(c.req.method)) {
      const origin = appOrigin(c.req.raw, c.env)
      if (!origin || !isSameOriginRequest(c.req.raw, origin))
        return c.json({ error: 'Cross-origin request refused.' }, 403)
    }
    if (!c.env.DB)
      return c.json(
        { error: 'This app is still being set up. Please try again later.' },
        503,
      )
    await ensureSchema(c.env.DB)
    c.set('user', user)
    c.set('db', c.env.DB)
    await next()
  })

  app.use('/api/suppliers/*', async (c, next) => {
    const user = await authenticate(c.req.raw, c.env)
    if (!user) return c.json({ error: 'Sign in required.' }, 401)
    if (!['GET', 'HEAD'].includes(c.req.method)) {
      const origin = appOrigin(c.req.raw, c.env)
      if (!origin || !isSameOriginRequest(c.req.raw, origin))
        return c.json({ error: 'Cross-origin request refused.' }, 403)
    }
    if (!c.env.DB)
      return c.json(
        { error: 'This app is still being set up. Please try again later.' },
        503,
      )
    await ensureSchema(c.env.DB)
    c.set('user', user)
    c.set('db', c.env.DB)
    await next()
  })

  app.use('/api/customers/*', async (c, next) => {
    const user = await authenticate(c.req.raw, c.env)
    if (!user) return c.json({ error: 'Sign in required.' }, 401)
    if (!['GET', 'HEAD'].includes(c.req.method)) {
      const origin = appOrigin(c.req.raw, c.env)
      if (!origin || !isSameOriginRequest(c.req.raw, origin))
        return c.json({ error: 'Cross-origin request refused.' }, 403)
    }
    if (!c.env.DB)
      return c.json(
        { error: 'This app is still being set up. Please try again later.' },
        503,
      )
    await ensureSchema(c.env.DB)
    c.set('user', user)
    c.set('db', c.env.DB)
    await next()
  })

  app.use('/api/cash-accounts/*', async (c, next) => {
    const user = await authenticate(c.req.raw, c.env)
    if (!user) return c.json({ error: 'Sign in required.' }, 401)
    if (!['GET', 'HEAD'].includes(c.req.method)) {
      const origin = appOrigin(c.req.raw, c.env)
      if (!origin || !isSameOriginRequest(c.req.raw, origin))
        return c.json({ error: 'Cross-origin request refused.' }, 403)
    }
    if (!c.env.DB)
      return c.json(
        { error: 'This app is still being set up. Please try again later.' },
        503,
      )
    await ensureSchema(c.env.DB)
    c.set('user', user)
    c.set('db', c.env.DB)
    await next()
  })

  app.use('/api/cash-movements/*', async (c, next) => {
    const user = await authenticate(c.req.raw, c.env)
    if (!user) return c.json({ error: 'Sign in required.' }, 401)
    if (!['GET', 'HEAD'].includes(c.req.method)) {
      const origin = appOrigin(c.req.raw, c.env)
      if (!origin || !isSameOriginRequest(c.req.raw, origin))
        return c.json({ error: 'Cross-origin request refused.' }, 403)
    }
    if (!c.env.DB)
      return c.json(
        { error: 'This app is still being set up. Please try again later.' },
        503,
      )
    await ensureSchema(c.env.DB)
    c.set('user', user)
    c.set('db', c.env.DB)
    await next()
  })

  app.use('/api/invoice-settlements/*', async (c, next) => {
    const user = await authenticate(c.req.raw, c.env)
    if (!user) return c.json({ error: 'Sign in required.' }, 401)
    if (!['GET', 'HEAD'].includes(c.req.method)) {
      const origin = appOrigin(c.req.raw, c.env)
      if (!origin || !isSameOriginRequest(c.req.raw, origin))
        return c.json({ error: 'Cross-origin request refused.' }, 403)
    }
    if (!c.env.DB)
      return c.json(
        { error: 'This app is still being set up. Please try again later.' },
        503,
      )
    await ensureSchema(c.env.DB)
    c.set('user', user)
    c.set('db', c.env.DB)
    await next()
  })

  app.use('/api/recurring-invoices/*', async (c, next) => {
    const user = await authenticate(c.req.raw, c.env)
    if (!user) return c.json({ error: 'Sign in required.' }, 401)
    if (!['GET', 'HEAD'].includes(c.req.method)) {
      const origin = appOrigin(c.req.raw, c.env)
      if (!origin || !isSameOriginRequest(c.req.raw, origin))
        return c.json({ error: 'Cross-origin request refused.' }, 403)
    }
    if (!c.env.DB)
      return c.json(
        { error: 'This app is still being set up. Please try again later.' },
        503,
      )
    await ensureSchema(c.env.DB)
    c.set('user', user)
    c.set('db', c.env.DB)
    await next()
  })

  // Note routes (existing)
  app.use('/api/notes/*', async (c, next) => {
    const user = await authenticate(c.req.raw, c.env)
    if (!user) return c.json({ error: 'Sign in required.' }, 401)
    if (!['GET', 'HEAD'].includes(c.req.method)) {
      const origin = appOrigin(c.req.raw, c.env)
      if (!origin || !isSameOriginRequest(c.req.raw, origin))
        return c.json({ error: 'Cross-origin request refused.' }, 403)
    }
    if (!c.env.DB)
      return c.json(
        { error: 'This app is still being set up. Please try again later.' },
        503,
      )
    await ensureSchema(c.env.DB)
    c.set('user', user)
    c.set('db', c.env.DB)
    await next()
  })

  // Inventory lots, products, versions and quotes share one guard.
  const ownerGuard: Handler<AppContext> = async (c, next) => {
    const user = await authenticate(c.req.raw, c.env)
    if (!user) return c.json({ error: 'Sign in required.' }, 401)
    if (!['GET', 'HEAD'].includes(c.req.method)) {
      const origin = appOrigin(c.req.raw, c.env)
      if (!origin || !isSameOriginRequest(c.req.raw, origin))
        return c.json({ error: 'Cross-origin request refused.' }, 403)
    }
    if (!c.env.DB)
      return c.json(
        { error: 'This app is still being set up. Please try again later.' },
        503,
      )
    await ensureSchema(c.env.DB)
    c.set('user', user)
    c.set('db', c.env.DB)
    await next()
  }
  for (const path of [
    '/api/material-lots/*',
    '/api/payables/*',
    '/api/production-lots/*',
    '/api/production-lot-materials/*',
    '/api/products/*',
    '/api/product-components',
    '/api/product-versions/*',
    '/api/job-components',
    '/api/job-component-consumptions',
    '/api/quotes/*',
    '/api/quote-items/*',
    '/api/quote-notes/*',
    '/api/product-checklist/*',
    '/api/job-checklist/*',
    '/api/job-stage-events/*',
  ]) {
    app.use(path, ownerGuard)
  }

  // GET list routes - using body: any pattern with .results casting
    app.get('/api/companies', async (c) => {
    const companies = (await c.get('db')
      .prepare('SELECT id, name, description, owner_sub, created_at, updated_at FROM partners WHERE owner_sub = ? ORDER BY created_at DESC, id DESC')
      .bind(c.get('user').sub)
      .all<PartnerRow>()).results.map(mapPartner)
    return c.json({ companies })
  })

  app.get('/api/contacts', async (c) => {
    const contacts = (await c.get('db')
      .prepare('SELECT id, first_name, last_name, email, phone, role, partner_id, owner_sub, created_at, updated_at FROM contacts WHERE owner_sub = ? ORDER BY created_at DESC, id DESC')
      .bind(c.get('user').sub)
      .all<ContactRow>()).results.map(mapContact)
    return c.json({ contacts })
  })

  app.get('/api/deals', async (c) => {
    const deals = (await c.get('db')
      .prepare('SELECT id, title, value, stage, probability, closing_date, owner_sub, created_at, updated_at FROM deals WHERE owner_sub = ? ORDER BY created_at DESC, id DESC')
      .bind(c.get('user').sub)
      .all<DealRow>()).results.map(mapDeal)
    return c.json({ deals })
  })

  // Invoices
  app.get('/api/invoices', async (c) => {
    const invoices = (await c.get('db')
      .prepare('SELECT id, number, partner_id, subtotal, tax_rate, total, status, issue_date, due_date, paid_date, owner_sub, created_at, updated_at FROM invoices WHERE owner_sub = ? ORDER BY created_at DESC, id DESC')
      .bind(c.get('user').sub)
      .all<InvoiceRow>()).results.map(mapInvoice)
    return c.json({ invoices })
  })

  // Invoice items
  app.get('/api/invoice-items', async (c) => {
    const invoice_items = (await c.get('db')
      .prepare('SELECT id, invoice_id, description, quantity, unit_price, total, owner_sub, created_at, updated_at FROM invoice_items WHERE owner_sub = ? ORDER BY created_at DESC, id DESC')
      .bind(c.get('user').sub)
      .all<InvoiceItemRow>()).results.map(mapInvoiceItem)
    return c.json({ invoice_items })
  })
  app.get('/api/print-jobs', async (c) => {
    const print_jobs = (await c.get('db')
      .prepare('SELECT id, name, description, status, stage, priority, material, material_id, filament_used, print_time, volume_used, final_weight, sell_price, cost_price, customer_name, product_id, partner_id, started_at, completed_at, owner_sub, created_at, updated_at FROM print_jobs WHERE owner_sub = ? ORDER BY created_at DESC, id DESC')
      .bind(c.get('user').sub)
      .all<PrintJobRow>()).results.map(mapPrintJob)
    return c.json({ print_jobs })
  })

  // Expenses
  app.get('/api/expenses', async (c) => {
    const expenses = (await c.get('db')
      .prepare('SELECT id, description, amount, category, date, receipt_url, owner_sub, created_at, updated_at FROM expenses WHERE owner_sub = ? ORDER BY created_at DESC, id DESC')
      .bind(c.get('user').sub)
      .all<ExpenseRow>()).results.map(mapExpense)
    return c.json({ expenses })
  })

  // Print jobs
  app.get('/api/print-jobs', async (c) => {
    const print_jobs = (await c.get('db')
      .prepare('SELECT id, name, description, status, stage, priority, material, material_id, filament_used, print_time, volume_used, final_weight, sell_price, cost_price, customer_name, product_id, partner_id, started_at, completed_at, owner_sub, created_at, updated_at FROM print_jobs WHERE owner_sub = ? ORDER BY created_at DESC, id DESC')
      .bind(c.get('user').sub)
      .all<PrintJobRow>()).results.map(mapPrintJob)
    return c.json({ print_jobs });
  })

  // Production logs
  app.get('/api/production-logs', async (c) => {
    const production_logs = (await c.get('db')
      .prepare('SELECT id, print_job_id, material_id, material_lot_id, weight_used, duration_minutes, success, notes, owner_sub, created_at, updated_at FROM production_logs WHERE owner_sub = ? ORDER BY created_at DESC, id DESC')
      .bind(c.get('user').sub)
      .all<ProductionLogRow>()).results.map(mapProductionLog)
    return c.json({ production_logs })
  })

  // Materials
  app.get('/api/materials', async (c) => {
    const filamentType = c.req.query('filament_type')
    const category = c.req.query('category')
    const db = c.get('db')
    const owner = c.get('user').sub
    const conditions = ['owner_sub = ?']
    const params: unknown[] = [owner]
    if (filamentType) {
      conditions.push('filament_type = ?')
      params.push(filamentType.toUpperCase())
    }
    if (category === 'filament' || category === 'aggregate') {
      conditions.push('category = ?')
      params.push(category)
    }
    const statement = db
      .prepare(
        `SELECT id, name, category, unit, current_stock, minimum_stock, maximum_stock, cost_per_unit, brand, filament_type, finish, color_name, color_hex, spool_weight_g, spool_price, supplier, reorder_point, location, owner_sub, created_at, updated_at FROM materials WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC, id DESC`,
      )
      .bind(...params)
    const materials = (await statement.all<MaterialRow>()).results.map(mapMaterial)
    return c.json({ materials })
  })

  // Suppliers
  app.get('/api/suppliers', async (c) => {
    const suppliers = (await c.get('db')
      .prepare('SELECT id, name, contact_person, email, phone, address, payment_terms, owner_sub, created_at, updated_at FROM suppliers WHERE owner_sub = ? ORDER BY created_at DESC, id DESC')
      .bind(c.get('user').sub)
      .all<SupplierRow>()).results.map(mapSupplier)
    return c.json({ suppliers })
  })

  // Customers
  app.get('/api/customers', async (c) => {
    const customers = (await c.get('db')
      .prepare('SELECT id, partner_id, contact_id, name, email, phone, address, owner_sub, created_at, updated_at FROM customers WHERE owner_sub = ? ORDER BY created_at DESC, id DESC')
      .bind(c.get('user').sub)
      .all<CustomerRow>()).results.map(mapCustomer)
    return c.json({ customers })
  })

  // POST routes using body: any pattern
  app.post('/api/companies', async (c) => {
    const body: any = (await c.req.json().catch(() => null))
    if (!body || typeof body !== 'object' || Array.isArray(body) || !('name' in body) || typeof body.name !== 'string' || !body.name.trim())
      return c.json({ error: 'Company name is required.' }, 400)
    const name = body.name.trim()
    const now = Date.now()
    const owner = c.get('user').sub
    const db = c.get('db')
    const id = crypto.randomUUID()
    await db.prepare('INSERT INTO partners (id, owner_sub, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(id, owner, name, body.description || null, now, now)
      .run()
    return c.json({ company: mapPartner({ id, name, description: body.description || null, owner_sub: owner, created_at: now, updated_at: now }) }, 201)
  })

  app.post('/api/contacts', async (c) => {
    const body: any = (await c.req.json().catch(() => null))
    if (!body || typeof body !== 'object' || Array.isArray(body) || !('first_name' in body))
      return c.json({ error: 'First name is required.' }, 400)
    const now = Date.now()
    const owner = c.get('user').sub
    const db = c.get('db')
    await db.prepare('INSERT INTO contacts (id, owner_sub, partner_id, first_name, last_name, email, phone, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(crypto.randomUUID(), owner, body.partner_id || null, body.first_name, body.last_name || null, body.email || null, body.phone || null, body.role || null, now, now)
      .run()
    return c.json({ contact: mapContact({ id: crypto.randomUUID(), first_name: body.first_name, last_name: body.last_name || null, email: body.email || null, phone: body.phone || null, role: body.role || null, partner_id: body.partner_id || null, owner_sub: owner, created_at: now, updated_at: now }) }, 201)
  })

  app.post('/api/deals', async (c) => {
    const body: any = (await c.req.json().catch(() => null))
    if (!body || typeof body !== 'object' || Array.isArray(body) || !('title' in body) || !('value' in body) || !('stage' in body))
      return c.json({ error: 'Title, value and stage are required.' }, 400)
    const now = Date.now()
    const owner = c.get('user').sub
    const db = c.get('db')
    await db.prepare('INSERT INTO deals (id, owner_sub, title, value, stage, probability, closing_date, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(crypto.randomUUID(), owner, body.title, body.value, body.stage, body.probability ?? 0, body.closing_date ?? null, now, now)
      .run()
    return c.json({ deal: mapDeal({ id: crypto.randomUUID(), title: body.title, value: body.value, stage: body.stage, probability: body.probability ?? 0, closing_date: body.closing_date ?? null, owner_sub: owner, created_at: now, updated_at: now }) }, 201)
  })

  app.post('/api/invoices', async (c) => {
    const body: any = (await c.req.json().catch(() => null))
    if (!body || typeof body !== 'object' || Array.isArray(body) || !('number' in body) || !('partner_id' in body))
      return c.json({ error: 'Invoice number and partner_id are required.' }, 400)
    const now = Date.now()
    const owner = c.get('user').sub
    const db = c.get('db')
    const number = body.number
    const partner_id = body.partner_id
    const tax_rate = body.tax_rate ?? 0
    const subtotal = body.subtotal ?? 0
    const total = body.total ?? 0
    const status = body.status ?? 'draft'
    const issue_date = body.issue_date ?? now
    // D1 refuses undefined bindings, so an omitted due date must be null.
    const due_date = body.due_date ?? null
    const invoiceId = crypto.randomUUID()
    await db.prepare('INSERT INTO invoices (id, number, partner_id, subtotal, tax_rate, total, status, issue_date, due_date, paid_date, owner_sub, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(invoiceId, number, partner_id, subtotal, tax_rate, total, status, issue_date, due_date, null, owner, now, now)
      .run()
    // Create invoice items if provided
    if (body.items && Array.isArray(body.items)) {
      for (const item of body.items) {
        const itemTotal = (item.quantity * item.unit_price)
        await db.prepare('INSERT INTO invoice_items (id, invoice_id, description, quantity, unit_price, total, owner_sub, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .bind(crypto.randomUUID(), invoiceId, item.description || '', item.quantity, item.unit_price, itemTotal, owner, now, now)
          .run()
      }
    }
    return c.json({ invoice: mapInvoice({ id: invoiceId, number, partner_id, subtotal, tax_rate, total, status, issue_date, due_date, paid_date: null, owner_sub: owner, created_at: now, updated_at: now }) }, 201)
  })

  app.post('/api/expenses', async (c) => {
    const body: any = (await c.req.json().catch(() => null))
    if (!body || typeof body !== 'object' || Array.isArray(body) || !('description' in body) || !('amount' in body) || !('category' in body) || !('date' in body))
      return c.json({ error: 'Description, amount, category and date are required.' }, 400)
    const amount = finiteOr(body.amount, NaN)
    const date = finiteOr(body.date, NaN)
    if (!Number.isFinite(amount) || amount < 0 || !Number.isFinite(date))
      return c.json({ error: 'Valor e data da despesa precisam ser números válidos.' }, 400)
    const now = Date.now()
    const owner = c.get('user').sub
    const db = c.get('db')
    // O mesmo id vai para o banco e para a resposta (antes eram dois UUIDs diferentes).
    const expenseId = crypto.randomUUID()
    await db.prepare('INSERT INTO expenses (id, owner_sub, description, amount, category, date, receipt_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(expenseId, owner, body.description, amount, body.category, date, body.receipt_url || null, now, now)
      .run()
    return c.json({ expense: mapExpense({ id: expenseId, description: body.description, amount, category: body.category, date, receipt_url: body.receipt_url || null, owner_sub: owner, created_at: now, updated_at: now }) }, 201)
  })

  app.post('/api/print-jobs', async (c) => {
    const body: any = (await c.req.json().catch(() => null))
    if (!body || typeof body !== 'object' || Array.isArray(body) || !('name' in body))
      return c.json({ error: 'Job name is required.' }, 400)
    const now = Date.now()
    const owner = c.get('user').sub
    const db = c.get('db')
    const name = body.name
    const description = body.description || null
    const status = body.status ?? 'pending'
    const stage = isJobStage(body.stage) ? body.stage : stageForStatus(status)
    const priority = body.priority ?? 'normal'
    const print_time = finiteOr(body.print_time, 0)
    const volume_used = finiteOr(body.volume_used, 0)
    const final_weight = finiteOr(body.final_weight, 0)
    const sell_price = finiteOr(body.sell_price, 0)
    const cost_price = finiteOr(body.cost_price, 0)
    const customer_name = body.customer_name || null
    const product_id = body.product_id || null
    const partner_id = body.partner_id || null
    let material_id = body.material_id || null
    let filament_used = finiteOr(body.filament_used, 0)
    let material = body.material || null
    // O produto já traz o filamento e o peso da peça.
    if (product_id) {
      const product = await db
        .prepare('SELECT material_id, weight_g FROM products WHERE id = ? AND owner_sub = ?')
        .bind(product_id, owner)
        .first<{ material_id: string | null; weight_g: number }>()
      if (product) {
        if (!material_id && product.material_id) material_id = product.material_id
        if (!filament_used && product.weight_g) filament_used = product.weight_g
      }
    }
    if (material_id) material = (await materialLabel(db, owner, material_id)) ?? material
    const id = crypto.randomUUID()
    await db.prepare('INSERT INTO print_jobs (id, owner_sub, name, description, status, stage, priority, material, material_id, filament_used, print_time, volume_used, final_weight, sell_price, cost_price, customer_name, product_id, partner_id, started_at, completed_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(id, owner, name, description, status, stage, priority, material, material_id, filament_used, print_time, volume_used, final_weight, sell_price, cost_price, customer_name, product_id, partner_id, null, null, now, now)
      .run()
    // The product's checklist and aggregate BOM become the job's snapshot.
    if (product_id) {
      await copyProductChecklist(db, owner, product_id, id, now)
      await copyProductComponents(db, owner, product_id, id, now)
    }
    await db
      .prepare('INSERT INTO job_stage_events (id, owner_sub, print_job_id, from_stage, to_stage, entered_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(crypto.randomUUID(), owner, id, null, stage, now, now)
      .run()
    // Creating a job already in "done" also withdraws filament and aggregates.
    if (stage === 'done') {
      await syncJobUsage(db, owner, id, now)
      await syncJobComponentUsage(db, owner, id, now)
    }
    return c.json({ print_job: mapPrintJob({ id, name, description, status, stage, priority, material, material_id, filament_used, print_time, volume_used, final_weight, sell_price, cost_price, customer_name, product_id, partner_id, started_at: null, completed_at: null, owner_sub: owner, created_at: now, updated_at: now }) }, 201)
  })

  // History of every stage a job went through
  app.get('/api/job-stage-events', async (c) => {
    const jobId = c.req.query('print_job_id')
    const db = c.get('db')
    const owner = c.get('user').sub
    const job_stage_events = jobId
      ? (await db
          .prepare('SELECT id, print_job_id, from_stage, to_stage, entered_at, owner_sub, created_at FROM job_stage_events WHERE owner_sub = ? AND print_job_id = ? ORDER BY entered_at ASC, created_at ASC')
          .bind(owner, jobId)
          .all<JobStageEventRow>()).results.map(mapJobStageEvent)
      : (await db
          .prepare('SELECT id, print_job_id, from_stage, to_stage, entered_at, owner_sub, created_at FROM job_stage_events WHERE owner_sub = ? ORDER BY entered_at ASC, created_at ASC')
          .bind(owner)
          .all<JobStageEventRow>()).results.map(mapJobStageEvent)
    return c.json({ job_stage_events })
  })

  app.get('/api/job-components', async (c) => {
    const owner = c.get('user').sub
    const jobId = c.req.query('print_job_id')
    const select =
      'SELECT id, print_job_id, material_id, material_name, unit, quantity, unit_cost, position, owner_sub, created_at, updated_at FROM job_components WHERE owner_sub = ?'
    const statement = jobId
      ? c
          .get('db')
          .prepare(`${select} AND print_job_id = ? ORDER BY position ASC, created_at ASC`)
          .bind(owner, jobId)
      : c
          .get('db')
          .prepare(`${select} ORDER BY print_job_id, position ASC, created_at ASC`)
          .bind(owner)
    const job_components = (await statement.all<JobComponentRow>()).results.map(mapJobComponent)
    return c.json({ job_components })
  })

  app.get('/api/job-component-consumptions', async (c) => {
    const owner = c.get('user').sub
    const jobId = c.req.query('print_job_id')
    const select =
      'SELECT id, print_job_id, job_component_id, material_id, material_lot_id, quantity, unit_cost, source, owner_sub, created_at FROM job_component_consumptions WHERE owner_sub = ?'
    const statement = jobId
      ? c
          .get('db')
          .prepare(`${select} AND print_job_id = ? ORDER BY created_at ASC, id ASC`)
          .bind(owner, jobId)
      : c.get('db').prepare(`${select} ORDER BY created_at ASC, id ASC`).bind(owner)
    const job_component_consumptions = (
      await statement.all<JobComponentConsumptionRow>()
    ).results.map(mapJobComponentConsumption)
    return c.json({ job_component_consumptions })
  })

  // PATCH routes
  app.patch('/api/companies/:id', async (c) => {
    const id = c.req.param('id')
    const body: any = (await c.req.json().catch(() => null))
    if (!body || typeof body !== 'object' || Array.isArray(body) || !('name' in body))
      return c.json({ error: 'Company name is required.' }, 400)
    const now = Date.now()
    const owner = c.get('user').sub
    const db = c.get('db')
    await db.prepare('UPDATE partners SET name = ?, description = ?, updated_at = ? WHERE id = ? AND owner_sub = ?')
      .bind(body.name, body.description, now, owner, id)
      .run()
    return c.json({ ok: true })
  })

  app.patch('/api/contacts/:id', async (c) => {
    const id = c.req.param('id')
    const body: any = (await c.req.json().catch(() => null))
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return c.json({ error: 'Invalid data.' }, 400)
    const now = Date.now()
    const owner = c.get('user').sub
    const db = c.get('db')
    await db.prepare('UPDATE contacts SET first_name = ?, last_name = ?, email = ?, phone = ?, role = ?, partner_id = ?, updated_at = ? WHERE id = ? AND owner_sub = ?')
      .bind(body.first_name, body.last_name, body.email, body.phone, body.role, body.partner_id, now, owner, id)
      .run()
    return c.json({ ok: true })
  })

  app.patch('/api/deals/:id', async (c) => {
    const id = c.req.param('id')
    const body: any = (await c.req.json().catch(() => null))
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return c.json({ error: 'Invalid data.' }, 400)
    const now = Date.now()
    const owner = c.get('user').sub
    const db = c.get('db')
    await db.prepare('UPDATE deals SET title = ?, value = ?, stage = ?, probability = ?, closing_date = ?, updated_at = ? WHERE id = ? AND owner_sub = ?')
      .bind(body.title, body.value, body.stage, body.probability, body.closing_date, now, owner, id)
      .run()
    return c.json({ ok: true })
  })

  app.patch('/api/invoices/:id', async (c) => {
    const id = c.req.param('id')
    const body: any = (await c.req.json().catch(() => null))
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return c.json({ error: 'Invalid data.' }, 400)
    const now = Date.now()
    const owner = c.get('user').sub
    const db = c.get('db')
    await db.prepare('UPDATE invoices SET number = ?, partner_id = ?, subtotal = ?, tax_rate = ?, total = ?, status = ?, issue_date = ?, due_date = ?, paid_date = ? WHERE id = ? AND owner_sub = ?')
      .bind(body.number, body.partner_id, body.subtotal, body.tax_rate, body.total, body.status, body.issue_date, body.due_date, body.paid_date, owner, id)
      .run()
    return c.json({ ok: true })
  })

  app.patch('/api/invoice-items/:id', async (c) => {
    const id = c.req.param('id')
    const body: any = (await c.req.json().catch(() => null))
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return c.json({ error: 'Invalid data.' }, 400)
    const now = Date.now()
    const owner = c.get('user').sub
    const db = c.get('db')
    await db.prepare('UPDATE invoice_items SET description = ?, quantity = ?, unit_price = ?, total = ? WHERE id = ? AND owner_sub = ?')
      .bind(body.description, body.quantity, body.unit_price, body.total, owner, id)
      .run()
    return c.json({ ok: true })
  })

  app.patch('/api/expenses/:id', async (c) => {
    const id = c.req.param('id')
    const body: any = (await c.req.json().catch(() => null))
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return c.json({ error: 'Invalid data.' }, 400)
    const now = Date.now()
    const owner = c.get('user').sub
    const db = c.get('db')
    await db.prepare('UPDATE expenses SET description = ?, amount = ?, category = ?, date = ?, receipt_url = ? WHERE id = ? AND owner_sub = ?')
      .bind(body.description, body.amount, body.category, body.date, body.receipt_url, owner, id)
      .run()
    return c.json({ ok: true })
  })

  app.patch('/api/print-jobs/:id', async (c) => {
    const id = c.req.param('id')
    const body: any = (await c.req.json().catch(() => null))
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return c.json({ error: 'Invalid data.' }, 400)
    const now = Date.now()
    const owner = c.get('user').sub
    const db = c.get('db')
    // Stage follows the status unless the payload says otherwise.
    const nextStage = isJobStage(body.stage)
      ? body.stage
      : body.status
        ? stageForStatus(body.status)
        : null
    const current = await db
      .prepare(
        'SELECT stage, status, material_id, product_id FROM print_jobs WHERE id = ? AND owner_sub = ?',
      )
      .bind(id, owner)
      .first<{
        stage: string | null
        status: string
        material_id: string | null
        product_id: string | null
      }>()
    const currentStage = current?.stage ?? (current ? stageForStatus(current.status) : null)
    // Payload sem product_id mantém o produto ligado ao job.
    const newProductId =
      'product_id' in body
        ? typeof body.product_id === 'string' && body.product_id
          ? body.product_id
          : null
        : (current?.product_id ?? null)
    await db.prepare('UPDATE print_jobs SET name = ?, description = ?, status = ?, stage = COALESCE(?, stage), priority = ?, material = ?, material_id = ?, filament_used = ?, print_time = ?, volume_used = ?, final_weight = ?, sell_price = ?, cost_price = ?, customer_name = ?, product_id = ?, partner_id = ?, started_at = ?, completed_at = ?, updated_at = ? WHERE id = ? AND owner_sub = ?')
      .bind(body.name, body.description, body.status, nextStage, body.priority, body.material, 'material_id' in body ? body.material_id || null : (current?.material_id ?? null), finiteOr(body.filament_used, 0), finiteOr(body.print_time, 0), finiteOr(body.volume_used, 0), finiteOr(body.final_weight, 0), finiteOr(body.sell_price, 0), finiteOr(body.cost_price, 0), body.customer_name, newProductId, body.partner_id, body.started_at, body.completed_at, now, owner, id)
      .run()
    if (nextStage && currentStage !== nextStage) {
      await db
        .prepare('INSERT INTO job_stage_events (id, owner_sub, print_job_id, from_stage, to_stage, entered_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .bind(crypto.randomUUID(), owner, id, currentStage, nextStage, now, now)
        .run()
    }
    // Linking a product to a job without checklist brings its tasks along.
    if (body.product_id) {
      const existing = await db
        .prepare('SELECT COUNT(*) AS total FROM job_checklist_items WHERE owner_sub = ? AND print_job_id = ?')
        .bind(owner, id)
        .first<{ total: number }>()
      if (!existing?.total) await copyProductChecklist(db, owner, String(body.product_id), id, now)
    }
    // Trocar o produto troca a foto dos agregados; jobs antigos ganham a ficha
    // na primeira edição em que o produto aparece.
    if (newProductId !== (current?.product_id ?? null)) {
      if (newProductId) await replaceJobComponents(db, owner, id, newProductId, now)
      else {
        await releaseJobComponentUsage(db, owner, id, now)
        await db
          .prepare('DELETE FROM job_components WHERE owner_sub = ? AND print_job_id = ?')
          .bind(owner, id)
          .run()
      }
    } else if (newProductId) {
      const hasComponents = await db
        .prepare('SELECT 1 FROM job_components WHERE owner_sub = ? AND print_job_id = ? LIMIT 1')
        .bind(owner, id)
        .first()
      if (!hasComponents) await copyProductComponents(db, owner, newProductId, id, now)
    }
    // Concluir (ou editar um job concluído) recalcula filamento e agregados.
    if (nextStage === 'done' || currentStage === 'done') {
      await syncJobUsage(db, owner, id, now)
      await syncJobComponentUsage(db, owner, id, now)
    }
    return c.json({ ok: true })
  })

  // Kanban: move a job between production stages
  app.patch('/api/print-jobs/:id/stage', async (c) => {
    const id = c.req.param('id')
    const body: any = await c.req.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return c.json({ error: 'Dados inválidos.' }, 400)
    const stage = body.stage
    if (!isJobStage(stage)) return c.json({ error: 'Fase inválida.' }, 400)
    const owner = c.get('user').sub
    const db = c.get('db')
    const job = await db
      .prepare('SELECT id, stage, status, completed_at FROM print_jobs WHERE id = ? AND owner_sub = ?')
      .bind(id, owner)
      .first<{ id: string; stage: string | null; status: string; completed_at: number | null }>()
    if (!job) return c.json({ error: 'Job não encontrado.' }, 404)
    const current = job.stage ?? stageForStatus(job.status)
    if (current === stage) return c.json({ ok: true, stage, moved: false })
    if (isBackwardMove(current, stage)) {
      const confirmation =
        typeof body.confirmation === 'string' ? body.confirmation.trim().toLowerCase() : ''
      if (confirmation !== BACKWARD_STAGE_CONFIRMATION)
        return c.json(
          {
            error: `Voltar para ${stageLabel(stage)} exige digitar "${BACKWARD_STAGE_CONFIRMATION}".`,
          },
          400,
        )
    }
    const now = Date.now()
    const status = statusForStage(stage)
    const completedAt = stage === 'done' ? (job.completed_at ?? now) : null
    await db.batch([
      db
        .prepare('UPDATE print_jobs SET stage = ?, status = ?, completed_at = ?, updated_at = ? WHERE id = ? AND owner_sub = ?')
        .bind(stage, status, completedAt, now, id, owner),
      db
        .prepare('INSERT INTO job_stage_events (id, owner_sub, print_job_id, from_stage, to_stage, entered_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .bind(crypto.randomUUID(), owner, id, current, stage, now, now),
    ])
    if (stage === 'done') {
      await syncJobUsage(db, owner, id, now)
      await syncJobComponentUsage(db, owner, id, now)
    } else if (current === 'done') {
      await releaseJobUsage(db, owner, id, now)
      await releaseJobComponentUsage(db, owner, id, now)
    }
    return c.json({ ok: true, stage, status, completedAt, moved: true })
  })

  app.post('/api/materials', async (c) => {
    const body: any = await c.req.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return c.json({ error: 'Informe o nome do material.' }, 400)
    const str = (value: unknown) =>
      typeof value === 'string' && value.trim() ? value.trim() : null
    const number = (value: unknown) => (Number.isFinite(Number(value)) ? Number(value) : 0)
    let colorHex = str(body.color_hex)
    if (colorHex) {
      colorHex = colorHex.toUpperCase()
      if (!/^#[0-9A-F]{6}$/.test(colorHex))
        return c.json({ error: 'Informe a cor em hexadecimal, como #1C1C1C.' }, 400)
    }
    const filamentType = str(body.filament_type)?.toUpperCase() ?? null
    const category =
      body.category === 'aggregate' || body.category === 'filament'
        ? body.category
        : filamentType
          ? 'filament'
          : 'aggregate'
    const isFilament = category === 'filament'
    // Nome em branco: monta "marca tipo acabamento cor" (sem partes vazias nem "comum").
    const finishLabels: Record<string, string> = {
      matte: 'Matte',
      silk: 'Silk',
      texturizado: 'Texturizado',
      marmore: 'Mármore',
      madeira: 'Madeira',
    }
    const finishKey = str(body.finish)?.toLowerCase() ?? ''
    const name =
      str(body.name) ??
      (isFilament
        ? [
            str(body.brand),
            filamentType,
            finishKey && finishKey !== 'comum' ? (finishLabels[finishKey] ?? str(body.finish)) : null,
            str(body.color_name),
          ]
            .filter(Boolean)
            .join(' ') || null
        : null)
    if (!name) return c.json({ error: 'Informe o nome do material.' }, 400)
    const optional = (value: unknown) =>
      value === undefined || value === '' || value === null ? null : number(value)
    const spoolWeight = isFilament ? optional(body.spool_weight_g) : null
    const spoolPrice = isFilament ? optional(body.spool_price) : null
    if ((spoolPrice ?? 0) < 0 || (spoolWeight ?? 0) < 0)
      return c.json({ error: 'Preço e peso do rolo não podem ser negativos.' }, 400)
    // Custo por grama do filamento: preço do rolo ÷ peso do rolo em gramas.
    const derivedCost =
      spoolPrice && spoolWeight && spoolPrice > 0 && spoolWeight > 0
        ? spoolPrice / spoolWeight
        : null
    const now = Date.now()
    const owner = c.get('user').sub
    const id = crypto.randomUUID()
    const material: MaterialRow = {
      id,
      name,
      category,
      unit: isFilament ? 'g' : (str(body.unit) ?? 'un'),
      current_stock: number(body.current_stock),
      minimum_stock: number(body.minimum_stock),
      maximum_stock:
        body.maximum_stock === undefined || body.maximum_stock === '' || body.maximum_stock === null
          ? null
          : number(body.maximum_stock),
      cost_per_unit: derivedCost ?? number(body.cost_per_unit),
      brand: isFilament ? str(body.brand) : null,
      filament_type: isFilament ? filamentType : null,
      finish: isFilament ? (str(body.finish)?.toLowerCase() ?? null) : null,
      color_name: isFilament ? str(body.color_name) : null,
      color_hex: isFilament ? colorHex : null,
      spool_weight_g: spoolWeight,
      spool_price: spoolPrice,
      supplier: str(body.supplier),
      reorder_point: number(body.reorder_point),
      location: str(body.location),
      owner_sub: owner,
      created_at: now,
      updated_at: now,
    }
    await c
      .get('db')
      .prepare('INSERT INTO materials (id, owner_sub, name, category, unit, current_stock, minimum_stock, maximum_stock, cost_per_unit, brand, filament_type, finish, color_name, color_hex, spool_weight_g, spool_price, supplier, reorder_point, location, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(material.id, owner, material.name, material.category, material.unit, material.current_stock, material.minimum_stock, material.maximum_stock, material.cost_per_unit, material.brand, material.filament_type, material.finish, material.color_name, material.color_hex, material.spool_weight_g, material.spool_price, material.supplier, material.reorder_point, material.location, now, now)
      .run()
    return c.json({ material: mapMaterial(material) }, 201)
  })

  app.patch('/api/materials/:id', async (c) => {
    const id = c.req.param('id')
    const body: any = (await c.req.json().catch(() => null))
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return c.json({ error: 'Invalid data.' }, 400)
    const now = Date.now()
    const owner = c.get('user').sub
    const db = c.get('db')
    const str = (value: unknown) =>
      typeof value === 'string' && value.trim() ? value.trim() : null
    const parseNumber = (value: unknown, fallback: number | null = null) => {
      if (value === null || value === undefined) return fallback
      if (typeof value === 'string' && !value.trim()) return fallback
      const parsed = Number(value)
      return Number.isFinite(parsed) ? parsed : fallback
    }
    const existing = await db
      .prepare(
        'SELECT name, category, unit, current_stock, minimum_stock, maximum_stock, cost_per_unit, brand, filament_type, finish, color_name, color_hex, spool_weight_g, spool_price, supplier, reorder_point, location FROM materials WHERE id = ? AND owner_sub = ?',
      )
      .bind(id, owner)
      .first<Record<string, unknown>>()
    if (!existing) return c.json({ error: 'Material não encontrado.' }, 404)

    const rawCategory = (str(body.category) ?? String(existing.category ?? 'filament')).toLowerCase()
    const category =
      rawCategory === 'filament' || rawCategory === 'aggregate'
        ? rawCategory
        : String(existing.category ?? 'filament')
    const isFilament = category === 'filament'
    // Campo ausente mantém o que já estava salvo; string vazia limpa.
    const kept = (key: string, column: string) => (key in body ? body[key] : existing[column])
    const number = (key: string, column: string, fallback: number | null = null) =>
      key in body ? parseNumber(body[key], fallback) : (existing[column] as number | null)

    let colorHex = isFilament ? str(kept('color_hex', 'color_hex')) : null
    if (colorHex) {
      colorHex = colorHex.toUpperCase()
      if (!/^#[0-9A-F]{6}$/.test(colorHex))
        return c.json({ error: 'Informe a cor em hexadecimal, como #1C1C1C.' }, 400)
    }
    const filamentType = isFilament ? str(kept('filament_type', 'filament_type')) : null
    const spoolWeight = isFilament ? number('spool_weight_g', 'spool_weight_g') : null
    const spoolPrice = isFilament ? number('spool_price', 'spool_price') : null
    if ((spoolPrice ?? 0) < 0 || (spoolWeight ?? 0) < 0)
      return c.json({ error: 'Preço e peso do rolo não podem ser negativos.' }, 400)
    // Com preço e peso do rolo, o custo por grama é sempre recalculado.
    const derivedCost =
      spoolPrice && spoolWeight && spoolPrice > 0 && spoolWeight > 0
        ? spoolPrice / spoolWeight
        : null
    let unit: string
    if (isFilament) unit = 'g'
    else if ('unit' in body) unit = str(body.unit) || String(existing.unit || 'un')
    // Ao converter filamento em agregado, a unidade antiga (g) não serve.
    else unit = existing.category === 'aggregate' ? String(existing.unit || 'un') : 'un'

    await db
      .prepare(
        'UPDATE materials SET name = ?, category = ?, unit = ?, current_stock = ?, minimum_stock = ?, maximum_stock = ?, cost_per_unit = ?, brand = ?, filament_type = ?, finish = ?, color_name = ?, color_hex = ?, spool_weight_g = ?, spool_price = ?, supplier = ?, reorder_point = ?, location = ?, updated_at = ? WHERE id = ? AND owner_sub = ?',
      )
      .bind(
        str(body.name) || String(existing.name),
        category,
        unit,
        number('current_stock', 'current_stock', 0),
        number('minimum_stock', 'minimum_stock', 0),
        number('maximum_stock', 'maximum_stock'),
        derivedCost ?? number('cost_per_unit', 'cost_per_unit', 0),
        isFilament ? str(kept('brand', 'brand')) : null,
        filamentType ? filamentType.toUpperCase() : null,
        isFilament ? (str(kept('finish', 'finish'))?.toLowerCase() ?? null) : null,
        isFilament ? str(kept('color_name', 'color_name')) : null,
        colorHex,
        spoolWeight,
        spoolPrice,
        str(kept('supplier', 'supplier')),
        number('reorder_point', 'reorder_point', 0),
        str(kept('location', 'location')),
        now,
        id,
        owner,
      )
      .run()
    return c.json({ ok: true })
  })

  app.patch('/api/suppliers/:id', async (c) => {
    const id = c.req.param('id')
    const body: any = (await c.req.json().catch(() => null))
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return c.json({ error: 'Invalid data.' }, 400)
    const now = Date.now()
    const owner = c.get('user').sub
    const db = c.get('db')
    await db.prepare('UPDATE suppliers SET name = ?, contact_person = ?, email = ?, phone = ?, address = ?, payment_terms = ? WHERE id = ? AND owner_sub = ?')
      .bind(body.name, body.contact_person, body.email, body.phone, body.address, body.payment_terms, owner, id)
      .run()
    return c.json({ ok: true })
  })

  app.patch('/api/customers/:id', async (c) => {
    const id = c.req.param('id')
    const body: any = (await c.req.json().catch(() => null))
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return c.json({ error: 'Invalid data.' }, 400)
    const now = Date.now()
    const owner = c.get('user').sub
    const db = c.get('db')
    await db.prepare('UPDATE customers SET partner_id = ?, contact_id = ?, name = ?, email = ?, phone = ?, address = ? WHERE id = ? AND owner_sub = ?')
      .bind(body.partner_id, body.contact_id, body.name, body.email, body.phone, body.address, owner, id)
      .run()
    return c.json({ ok: true })
  })

  // DELETE routes
  app.delete('/api/companies/:id', async (c) => {
    await c.get('db').prepare('DELETE FROM partners WHERE id = ? AND owner_sub = ?').bind(c.req.param('id'), c.get('user').sub).run()
    return c.json({ ok: true })
  })

  app.delete('/api/contacts/:id', async (c) => {
    await c.get('db').prepare('DELETE FROM contacts WHERE id = ? AND owner_sub = ?').bind(c.req.param('id'), c.get('user').sub).run()
    return c.json({ ok: true })
  })

  app.delete('/api/deals/:id', async (c) => {
    await c.get('db').prepare('DELETE FROM deals WHERE id = ? AND owner_sub = ?').bind(c.req.param('id'), c.get('user').sub).run()
    return c.json({ ok: true })
  })

  app.delete('/api/invoices/:id', async (c) => {
    const owner = c.get('user').sub
    const body: any = await c.req.json().catch(() => null)
    const confirmation =
      typeof body?.confirmation === 'string' ? body.confirmation.trim().toLowerCase() : ''
    if (confirmation !== 'apagar')
      return c.json({ error: 'Digite "apagar" para confirmar a exclusão.' }, 400)
    const db = c.get('db')
    const invoice = (await db
      .prepare('SELECT id, status FROM invoices WHERE id = ? AND owner_sub = ?')
      .bind(c.req.param('id'), owner)
      .first()) as { id: string; status: string } | null
    if (!invoice) return c.json({ error: 'Fatura não encontrada.' }, 404)
    if (['paid', 'paga', 'pago'].includes(String(invoice.status).toLowerCase()))
      return c.json(
        { error: 'Faturas pagas não podem ser excluídas. Estorne a baixa primeiro.' },
        409,
      )
    const settlement = await db
      .prepare('SELECT id FROM invoice_settlements WHERE invoice_id = ? AND owner_sub = ? LIMIT 1')
      .bind(invoice.id, owner)
      .first()
    if (settlement)
      return c.json({ error: 'Estorne a baixa desta fatura antes de excluí-la.' }, 409)
    await db.batch([
      db
        .prepare('DELETE FROM invoice_items WHERE invoice_id = ? AND owner_sub = ?')
        .bind(invoice.id, owner),
      // Free the recurring month so it can be generated again.
      db
        .prepare('DELETE FROM recurring_invoice_occurrences WHERE invoice_id = ? AND owner_sub = ?')
        .bind(invoice.id, owner),
      db.prepare('DELETE FROM invoices WHERE id = ? AND owner_sub = ?').bind(invoice.id, owner),
    ])
    return c.json({ ok: true })
  })

  app.delete('/api/invoice-items/:id', async (c) => {
    await c.get('db').prepare('DELETE FROM invoice_items WHERE id = ? AND owner_sub = ?').bind(c.req.param('id'), c.get('user').sub).run()
    return c.json({ ok: true })
  })

  app.delete('/api/expenses/:id', async (c) => {
    await c.get('db').prepare('DELETE FROM expenses WHERE id = ? AND owner_sub = ?').bind(c.req.param('id'), c.get('user').sub).run()
    return c.json({ ok: true })
  })

  app.delete('/api/print-jobs/:id', async (c) => {
    const db = c.get('db')
    const owner = c.get('user').sub
    const id = c.req.param('id')
    await removeJob(db, owner, id, Date.now())
    return c.json({ ok: true })
  })

  // Apaga o job: devolve filamento e agregados antes de apagar. O job é dono
  // da ficha de agregados, do checklist e do histórico de fases.
  async function removeJob(db: D1Database, owner: string, id: string, now: number) {
    await releaseJobUsage(db, owner, id, now)
    await releaseJobComponentUsage(db, owner, id, now)
    await db.batch([
      db.prepare('DELETE FROM job_components WHERE print_job_id = ? AND owner_sub = ?').bind(id, owner),
      db.prepare('DELETE FROM job_checklist_items WHERE print_job_id = ? AND owner_sub = ?').bind(id, owner),
      db.prepare('DELETE FROM job_stage_events WHERE print_job_id = ? AND owner_sub = ?').bind(id, owner),
      db.prepare('DELETE FROM print_jobs WHERE id = ? AND owner_sub = ?').bind(id, owner),
    ])
  }

  app.delete('/api/production-logs/:id', async (c) => {
    await c.get('db').prepare('DELETE FROM production_logs WHERE id = ? AND owner_sub = ?').bind(c.req.param('id'), c.get('user').sub).run()
    return c.json({ ok: true })
  })

  app.delete('/api/materials/:id', async (c) => {
    const owner = c.get('user').sub
    const db = c.get('db')
    const id = c.req.param('id')
    const inUse = await db
      .prepare(
        'SELECT 1 FROM product_components WHERE material_id = ? AND owner_sub = ? UNION ALL SELECT 1 FROM job_components WHERE material_id = ? AND owner_sub = ? LIMIT 1',
      )
      .bind(id, owner, id, owner)
      .first()
    if (inUse)
      return c.json(
        {
          error:
            'Este material está na ficha técnica de um produto ou job. Remova o vínculo antes de excluí-lo.',
        },
        409,
      )
    await db.prepare('DELETE FROM materials WHERE id = ? AND owner_sub = ?').bind(id, owner).run()
    return c.json({ ok: true })
  })

  app.delete('/api/suppliers/:id', async (c) => {
    await c.get('db').prepare('DELETE FROM suppliers WHERE id = ? AND owner_sub = ?').bind(c.req.param('id'), c.get('user').sub).run()
    return c.json({ ok: true })
  })

  app.delete('/api/customers/:id', async (c) => {
    await c.get('db').prepare('DELETE FROM customers WHERE id = ? AND owner_sub = ?').bind(c.req.param('id'), c.get('user').sub).run()
    return c.json({ ok: true })
  })

  app.post('/api/invoices/:id/settle', async (c) => {
    const body: any = await c.req.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body) || !body.cash_account_id)
      return c.json({ error: 'Selecione um caixa para baixar a fatura.' }, 400)
    const owner = c.get('user').sub
    const db = c.get('db')
    const invoice = (await db
      .prepare(
        'SELECT id, number, partner_id, total, status FROM invoices WHERE id = ? AND owner_sub = ?',
      )
      .bind(c.req.param('id'), owner)
      .first()) as
      | { id: string; number: string; partner_id: string | null; total: number; status: string }
      | null
    if (!invoice) return c.json({ error: 'Fatura não encontrada.' }, 404)
    if (['paid', 'paga', 'pago'].includes(String(invoice.status).toLowerCase()))
      return c.json({ error: 'Esta fatura já está baixada.' }, 409)
    const account = await db
      .prepare('SELECT id FROM cash_accounts WHERE id = ? AND owner_sub = ?')
      .bind(body.cash_account_id, owner)
      .first()
    if (!account) return c.json({ error: 'Caixa não encontrado.' }, 400)
    const customer = await db
      .prepare('SELECT id FROM partners WHERE id = ? AND owner_sub = ?')
      .bind(invoice.partner_id, owner)
      .first()
    if (!customer)
      return c.json(
        {
          error:
            'A fatura não está vinculada a um cliente cadastrado. Edite a fatura antes de baixar.',
        },
        400,
      )
    const now = Date.now()
    const date = Number(body.date)
    const movementId = crypto.randomUUID()
    const settlementId = crypto.randomUUID()
    await db.batch([
      db
        .prepare(
          'INSERT INTO cash_movements (id, owner_sub, cash_account_id, type, amount, description, category, party_type, party_id, date, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(
          movementId,
          owner,
          body.cash_account_id,
          'in',
          Number(invoice.total),
          `Baixa da fatura #${invoice.number}`,
          'Recebimento de fatura',
          'customer',
          invoice.partner_id,
          Number.isFinite(date) ? date : now,
          now,
          now,
        ),
      db
        .prepare(
          'UPDATE invoices SET status = ?, paid_date = ?, updated_at = ? WHERE id = ? AND owner_sub = ?',
        )
        .bind('paid', now, now, invoice.id, owner),
      db
        .prepare(
          'INSERT INTO invoice_settlements (id, owner_sub, invoice_id, cash_movement_id, amount, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .bind(settlementId, owner, invoice.id, movementId, Number(invoice.total), now),
    ])
    return c.json({ ok: true, movement_id: movementId, settlement_id: settlementId }, 201)
  })

  // Cash accounts (multi-cash)
  app.get('/api/cash-accounts', async (c) => {
    const result = await c
      .get('db')
      .prepare(
        `SELECT a.id, a.name, a.description, a.opening_balance, a.active, a.created_at, a.updated_at,
           COALESCE(SUM(CASE WHEN m.type = 'in' THEN m.amount WHEN m.type = 'out' THEN -m.amount ELSE 0 END), 0) AS movement_total,
           COUNT(m.id) AS movement_count
         FROM cash_accounts a
         LEFT JOIN cash_movements m ON m.cash_account_id = a.id AND m.owner_sub = a.owner_sub
         WHERE a.owner_sub = ?
         GROUP BY a.id
         ORDER BY a.created_at ASC, a.id ASC`,
      )
      .bind(c.get('user').sub)
      .all<CashAccountRow>()
    const cash_accounts = ((result as any).results as any[]).map((row) => {
      const base = mapCashAccount(row)
      return {
        ...base,
        balance: base.openingBalance + (Number(row.movement_total) || 0),
        movementCount: Number(row.movement_count) || 0,
      }
    })
    return c.json({ cash_accounts })
  })

  app.post('/api/cash-accounts', async (c) => {
    const body: any = (await c.req.json().catch(() => null))
    if (
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      typeof body.name !== 'string' ||
      !body.name.trim()
    )
      return c.json({ error: 'Informe o nome do caixa.' }, 400)
    const now = Date.now()
    const owner = c.get('user').sub
    const opening = Number(body.opening_balance ?? 0)
    const openingBalance = Number.isFinite(opening) ? opening : 0
    const id = crypto.randomUUID()
    await c
      .get('db')
      .prepare(
        'INSERT INTO cash_accounts (id, owner_sub, name, description, opening_balance, active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .bind(id, owner, body.name.trim(), body.description || null, openingBalance, 1, now, now)
      .run()
    return c.json(
      {
        cash_account: {
          ...mapCashAccount({
            id,
            name: body.name.trim(),
            description: body.description || null,
            opening_balance: openingBalance,
            active: 1,
            created_at: now,
            updated_at: now,
          }),
          balance: openingBalance,
        },
      },
      201,
    )
  })

  app.patch('/api/cash-accounts/:id', async (c) => {
    const body: any = await c.req.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return c.json({ error: 'Dados inválidos.' }, 400)

    const sets: string[] = []
    const values: unknown[] = []

    if (body.name !== undefined) {
      const name = typeof body.name === 'string' ? body.name.trim() : ''
      if (!name) return c.json({ error: 'Informe o nome do caixa.' }, 400)
      sets.push('name = ?')
      values.push(name)
    }
    if (body.description !== undefined) {
      const description = typeof body.description === 'string' ? body.description.trim() : ''
      sets.push('description = ?')
      values.push(description ? description : null)
    }
    const opening = body.opening_balance ?? body.openingBalance
    if (opening !== undefined) {
      const parsed = Number(opening)
      if (!Number.isFinite(parsed)) return c.json({ error: 'Saldo inicial inválido.' }, 400)
      sets.push('opening_balance = ?')
      values.push(parsed)
    }
    if (body.active !== undefined) {
      sets.push('active = ?')
      values.push(body.active === false || body.active === 0 ? 0 : 1)
    }
    if (!sets.length) return c.json({ error: 'Nada para atualizar.' }, 400)

    sets.push('updated_at = ?')
    values.push(Date.now(), c.req.param('id'), c.get('user').sub)

    const result = await c
      .get('db')
      .prepare(`UPDATE cash_accounts SET ${sets.join(', ')} WHERE id = ? AND owner_sub = ?`)
      .bind(...values)
      .run()

    if (!result.meta.changes) return c.json({ error: 'Caixa não encontrado.' }, 404)
    return c.json({ ok: true })
  })

  app.delete('/api/cash-accounts/:id', async (c) => {
    const owner = c.get('user').sub
    const used = await c
      .get('db')
      .prepare('SELECT id FROM cash_movements WHERE cash_account_id = ? AND owner_sub = ? LIMIT 1')
      .bind(c.req.param('id'), owner)
      .first()
    if (used)
      return c.json(
        { error: 'Remova os lançamentos deste caixa antes de excluí-lo.' },
        409,
      )
    const removed = await c
      .get('db')
      .prepare('DELETE FROM cash_accounts WHERE id = ? AND owner_sub = ? RETURNING id')
      .bind(c.req.param('id'), owner)
      .first()
    return removed ? c.json({ ok: true }) : c.json({ error: 'Caixa não encontrado.' }, 404)
  })

  // Cash movements (inflow / outflow)
  app.get('/api/cash-movements', async (c) => {
    const owner = c.get('user').sub
    const accountId = c.req.query('account_id')
    const statement = accountId
      ? c
          .get('db')
          .prepare(
            'SELECT id, cash_account_id, type, amount, description, category, party_type, party_id, date, created_at, updated_at FROM cash_movements WHERE owner_sub = ? AND cash_account_id = ? ORDER BY date DESC, created_at DESC, id DESC',
          )
          .bind(owner, accountId)
      : c
          .get('db')
          .prepare(
            'SELECT id, cash_account_id, type, amount, description, category, party_type, party_id, date, created_at, updated_at FROM cash_movements WHERE owner_sub = ? ORDER BY date DESC, created_at DESC, id DESC',
          )
          .bind(owner)
    const result = await statement.all<CashMovementRow>()
    const cash_movements = ((result as any).results as any[]).map(mapCashMovement)
    return c.json({ cash_movements })
  })

  app.post('/api/cash-movements', async (c) => {
    const body: any = (await c.req.json().catch(() => null))
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return c.json({ error: 'Dados inválidos.' }, 400)
    const movementType = body.type === 'out' ? 'out' : body.type === 'in' ? 'in' : null
    if (!movementType)
      return c.json({ error: 'O tipo deve ser entrada ou saída.' }, 400)
    const amount = Number(body.amount)
    if (!Number.isFinite(amount) || amount <= 0)
      return c.json({ error: 'O valor deve ser maior que zero.' }, 400)
    const description = typeof body.description === 'string' ? body.description.trim() : ''
    if (!description) return c.json({ error: 'Informe uma descrição.' }, 400)
    if (!body.cash_account_id) return c.json({ error: 'Selecione um caixa.' }, 400)
    const owner = c.get('user').sub
    const account = await c
      .get('db')
      .prepare('SELECT id FROM cash_accounts WHERE id = ? AND owner_sub = ?')
      .bind(body.cash_account_id, owner)
      .first()
    if (!account) return c.json({ error: 'Caixa não encontrado.' }, 400)
    if (body.party_type !== 'customer' && body.party_type !== 'supplier')
      return c.json({ error: 'Vincule a movimentação a um cliente ou fornecedor.' }, 400)
    const partyTable = body.party_type === 'customer' ? 'partners' : 'suppliers'
    const party = await c
      .get('db')
      .prepare(`SELECT id FROM ${partyTable} WHERE id = ? AND owner_sub = ?`)
      .bind(body.party_id, owner)
      .first()
    if (!party) return c.json({ error: 'Cliente ou fornecedor não encontrado.' }, 400)
    const now = Date.now()
    const date = Number(body.date)
    const id = crypto.randomUUID()
    await c
      .get('db')
      .prepare(
        'INSERT INTO cash_movements (id, owner_sub, cash_account_id, type, amount, description, category, party_type, party_id, date, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .bind(
        id,
        owner,
        body.cash_account_id,
        movementType,
        amount,
        description,
        body.category || null,
        body.party_type,
        body.party_id,
        Number.isFinite(date) ? date : now,
        now,
        now,
      )
      .run()
    return c.json(
      {
        cash_movement: mapCashMovement({
          id,
          cash_account_id: body.cash_account_id,
          type: movementType,
          amount,
          description,
          category: body.category || null,
          party_type: body.party_type,
          party_id: body.party_id,
          date: Number.isFinite(date) ? date : now,
          created_at: now,
          updated_at: now,
        }),
      },
      201,
    )
  })

  app.patch('/api/cash-movements/:id', async (c) => {
    const body: any = (await c.req.json().catch(() => null))
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return c.json({ error: 'Dados inválidos.' }, 400)
    const movementType = body.type === 'out' ? 'out' : body.type === 'in' ? 'in' : null
    if (!movementType)
      return c.json({ error: 'O tipo deve ser entrada ou saída.' }, 400)
    const amount = Number(body.amount)
    if (!Number.isFinite(amount) || amount <= 0)
      return c.json({ error: 'O valor deve ser maior que zero.' }, 400)
    const owner = c.get('user').sub
    const account = await c
      .get('db')
      .prepare('SELECT id FROM cash_accounts WHERE id = ? AND owner_sub = ?')
      .bind(body.cash_account_id, owner)
      .first()
    if (!account) return c.json({ error: 'Caixa não encontrado.' }, 400)
    if (body.party_type !== 'customer' && body.party_type !== 'supplier')
      return c.json({ error: 'Vincule a movimentação a um cliente ou fornecedor.' }, 400)
    const partyTable = body.party_type === 'customer' ? 'partners' : 'suppliers'
    const party = await c
      .get('db')
      .prepare(`SELECT id FROM ${partyTable} WHERE id = ? AND owner_sub = ?`)
      .bind(body.party_id, owner)
      .first()
    if (!party) return c.json({ error: 'Cliente ou fornecedor não encontrado.' }, 400)
    const date = Number(body.date)
    await c
      .get('db')
      .prepare(
        'UPDATE cash_movements SET cash_account_id = ?, type = ?, amount = ?, description = ?, category = ?, party_type = ?, party_id = ?, date = ?, updated_at = ? WHERE id = ? AND owner_sub = ?',
      )
      .bind(
        body.cash_account_id,
        movementType,
        amount,
        body.description,
        body.category || null,
        body.party_type,
        body.party_id,
        Number.isFinite(date) ? date : Date.now(),
        Date.now(),
        c.req.param('id'),
        owner,
      )
      .run()
    // Pagamento de conta a pagar: o valor da conta (e da compra) acompanha.
    const db = c.get('db')
    await db.batch([
      db
        .prepare('UPDATE payables SET amount = ? WHERE cash_movement_id = ? AND owner_sub = ?')
        .bind(amount, c.req.param('id'), owner),
      db
        .prepare(
          'UPDATE material_lots SET total_cost = ? WHERE owner_sub = ? AND id IN (SELECT material_lot_id FROM payables WHERE cash_movement_id = ? AND owner_sub = ?)',
        )
        .bind(amount, owner, c.req.param('id'), owner),
    ])
    return c.json({ ok: true })
  })

  app.delete('/api/cash-movements/:id', async (c) => {
    const owner = c.get('user').sub
    const body: any = await c.req.json().catch(() => null)
    const confirmation =
      typeof body?.confirmation === 'string' ? body.confirmation.trim().toLowerCase() : ''
    if (confirmation !== 'apagar')
      return c.json({ error: 'Digite "apagar" para confirmar a exclusão.' }, 400)
    const settlement = await c
      .get('db')
      .prepare('SELECT id FROM invoice_settlements WHERE cash_movement_id = ? AND owner_sub = ? LIMIT 1')
      .bind(c.req.param('id'), owner)
      .first()
    if (settlement)
      return c.json(
        { error: 'Este lançamento é uma baixa de fatura. Use o estorno da baixa.' },
        409,
      )
    if (await movementLockedByPayable(c.get('db'), owner, c.req.param('id')))
      return c.json(
        {
          error:
            'Este lançamento é o pagamento (ou estorno) de uma conta a pagar. Use o estorno na aba A pagar.',
        },
        409,
      )
    const removed = await c
      .get('db')
      .prepare('DELETE FROM cash_movements WHERE id = ? AND owner_sub = ? RETURNING id')
      .bind(c.req.param('id'), owner)
      .first()
    return removed
      ? c.json({ ok: true })
      : c.json({ error: 'Lançamento não encontrado.' }, 404)
  })

  // Recurring invoices (monthly billing templates)
  app.get('/api/recurring-invoices', async (c) => {
    const recurring_invoices = (await c
      .get('db')
      .prepare(
        'SELECT id, partner_id, name, code, amount, due_day, start_month, active, created_at, updated_at FROM recurring_invoices WHERE owner_sub = ? ORDER BY active DESC, name COLLATE NOCASE',
      )
      .bind(c.get('user').sub)
      .all<RecurringInvoiceRow>()).results.map(mapRecurringInvoice)
    return c.json({ recurring_invoices })
  })

  app.get('/api/recurring-invoices/occurrences', async (c) => {
    const month = c.req.query('month')
    const db = c.get('db')
    const owner = c.get('user').sub
    const statement = month
      ? db
          .prepare(
            'SELECT id, recurring_invoice_id, month, invoice_id, created_at FROM recurring_invoice_occurrences WHERE owner_sub = ? AND month = ? ORDER BY created_at DESC',
          )
          .bind(owner, month)
      : db
          .prepare(
            'SELECT id, recurring_invoice_id, month, invoice_id, created_at FROM recurring_invoice_occurrences WHERE owner_sub = ? ORDER BY month DESC, created_at DESC',
          )
          .bind(owner)
    const recurring_invoice_occurrences = (await statement.all<RecurringInvoiceOccurrenceRow>()).results.map(
      mapRecurringInvoiceOccurrence,
    )
    return c.json({ recurring_invoice_occurrences })
  })

  app.post('/api/recurring-invoices', async (c) => {
    const body: any = await c.req.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return c.json({ error: 'Dados inválidos.' }, 400)
    const owner = c.get('user').sub
    const db = c.get('db')
    const name = typeof body.name === 'string' ? body.name.trim() : ''
    const companyId = typeof body.partner_id === 'string' ? body.partner_id : ''
    const amount = Number(body.amount)
    const dueDay = Number(body.due_day ?? 10)
    const startMonth = typeof body.start_month === 'string' ? body.start_month.trim() : ''
    const code = (typeof body.code === 'string' && body.code.trim() ? body.code.trim().toUpperCase() : 'REC').slice(0, 12)
    if (!name) return c.json({ error: 'Informe a identificação da recorrência.' }, 400)
    if (!Number.isFinite(amount) || amount <= 0)
      return c.json({ error: 'O valor mensal deve ser maior que zero.' }, 400)
    if (!Number.isInteger(dueDay) || dueDay < 1 || dueDay > 28)
      return c.json({ error: 'O dia de vencimento deve ficar entre 1 e 28.' }, 400)
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(startMonth))
      return c.json({ error: 'Informe o mês inicial no formato AAAA-MM.' }, 400)
    const company = await db
      .prepare('SELECT id FROM partners WHERE id = ? AND owner_sub = ?')
      .bind(companyId, owner)
      .first()
    if (!company) return c.json({ error: 'Selecione um cliente cadastrado.' }, 400)
    const now = Date.now()
    const id = crypto.randomUUID()
    await db
      .prepare(
        'INSERT INTO recurring_invoices (id, owner_sub, partner_id, name, code, amount, due_day, start_month, active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .bind(id, owner, companyId, name, code, amount, dueDay, startMonth, 1, now, now)
      .run()
    return c.json(
      {
        recurring_invoice: mapRecurringInvoice({
          id,
          partner_id: companyId,
          name,
          code,
          amount,
          due_day: dueDay,
          start_month: startMonth,
          active: 1,
          created_at: now,
          updated_at: now,
        }),
      },
      201,
    )
  })

  app.post('/api/recurring-invoices/generate', async (c) => {
    const body: any = await c.req.json().catch(() => null)
    const month = body?.month
    if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month))
      return c.json({ error: 'Informe o mês no formato AAAA-MM.' }, 400)
    const owner = c.get('user').sub
    const db = c.get('db')
    const [yearStr, monthStr] = month.split('-')
    const year = Number(yearStr)
    const monthIndex = Number(monthStr) - 1
    const lastDay = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate()
    const models = (await db
      .prepare(
        'SELECT id, partner_id, name, code, amount, due_day, start_month, active, created_at, updated_at FROM recurring_invoices WHERE owner_sub = ? AND active = 1 ORDER BY name COLLATE NOCASE',
      )
      .bind(owner)
      .all<RecurringInvoiceRow>()).results
    const existing = (await db
      .prepare('SELECT recurring_invoice_id FROM recurring_invoice_occurrences WHERE owner_sub = ? AND month = ?')
      .bind(owner, month)
      .all<{ recurring_invoice_id: string }>()).results
    const alreadyGenerated = new Set(existing.map((row) => row.recurring_invoice_id))
    const now = Date.now()
    const issueDate = Date.UTC(year, monthIndex, 1, 12)
    const createdIds: string[] = []
    let skipped = 0
    for (const model of models) {
      if (model.start_month > month || alreadyGenerated.has(model.id)) {
        skipped += 1
        continue
      }
      const dueDay = Math.min(Math.max(model.due_day, 1), lastDay)
      const baseNumber = `${model.code}-${month.replace('-', '')}`
      let number = baseNumber
      let suffix = 2
      while (
        await db
          .prepare('SELECT id FROM invoices WHERE owner_sub = ? AND number = ? LIMIT 1')
          .bind(owner, number)
          .first()
      ) {
        number = `${baseNumber}-${suffix}`
        suffix += 1
        if (suffix > 99) break
      }
      const invoiceId = crypto.randomUUID()
      const occurrenceId = crypto.randomUUID()
      const dueDate = Date.UTC(year, monthIndex, dueDay, 12)
      await db.batch([
        db
          .prepare(
            'INSERT INTO invoices (id, number, partner_id, subtotal, tax_rate, total, status, issue_date, due_date, paid_date, owner_sub, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .bind(
            invoiceId,
            number,
            model.partner_id,
            model.amount,
            0,
            model.amount,
            'unpaid',
            issueDate,
            dueDate,
            null,
            owner,
            now,
            now,
          ),
        db
          .prepare(
            'INSERT INTO recurring_invoice_occurrences (id, owner_sub, recurring_invoice_id, month, invoice_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .bind(occurrenceId, owner, model.id, month, invoiceId, now),
      ])
      createdIds.push(invoiceId)
    }
    return c.json({
      ok: true,
      month,
      created: createdIds.length,
      skipped,
      invoice_ids: createdIds,
    })
  })

  app.patch('/api/recurring-invoices/:id', async (c) => {
    const body: any = await c.req.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return c.json({ error: 'Dados inválidos.' }, 400)
    const owner = c.get('user').sub
    const db = c.get('db')
    const existing = await db
      .prepare('SELECT id FROM recurring_invoices WHERE id = ? AND owner_sub = ?')
      .bind(c.req.param('id'), owner)
      .first()
    if (!existing) return c.json({ error: 'Recorrência não encontrada.' }, 404)
    const updates: string[] = []
    const values: any[] = []
    if (body.name !== undefined) {
      const name = typeof body.name === 'string' ? body.name.trim() : ''
      if (!name) return c.json({ error: 'Informe a identificação da recorrência.' }, 400)
      updates.push('name = ?')
      values.push(name)
    }
    if (body.partner_id !== undefined) {
      const companyId = String(body.partner_id)
      const company = await db
        .prepare('SELECT id FROM partners WHERE id = ? AND owner_sub = ?')
        .bind(companyId, owner)
        .first()
      if (!company) return c.json({ error: 'Selecione um cliente cadastrado.' }, 400)
      updates.push('partner_id = ?')
      values.push(companyId)
    }
    if (body.amount !== undefined) {
      const amount = Number(body.amount)
      if (!Number.isFinite(amount) || amount <= 0)
        return c.json({ error: 'O valor mensal deve ser maior que zero.' }, 400)
      updates.push('amount = ?')
      values.push(amount)
    }
    if (body.due_day !== undefined) {
      const dueDay = Number(body.due_day)
      if (!Number.isInteger(dueDay) || dueDay < 1 || dueDay > 28)
        return c.json({ error: 'O dia de vencimento deve ficar entre 1 e 28.' }, 400)
      updates.push('due_day = ?')
      values.push(dueDay)
    }
    if (body.start_month !== undefined) {
      const startMonth = String(body.start_month)
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(startMonth))
        return c.json({ error: 'Informe o mês inicial no formato AAAA-MM.' }, 400)
      updates.push('start_month = ?')
      values.push(startMonth)
    }
    if (body.code !== undefined) {
      const raw = typeof body.code === 'string' ? body.code.trim().toUpperCase() : ''
      updates.push('code = ?')
      values.push((raw || 'REC').slice(0, 12))
    }
    if (body.active !== undefined) {
      updates.push('active = ?')
      values.push(body.active ? 1 : 0)
    }
    if (!updates.length) return c.json({ error: 'Nenhuma alteração informada.' }, 400)
    updates.push('updated_at = ?')
    values.push(Date.now(), c.req.param('id'), owner)
    await db
      .prepare(`UPDATE recurring_invoices SET ${updates.join(', ')} WHERE id = ? AND owner_sub = ?`)
      .bind(...values)
      .run()
    const row = (await db
      .prepare(
        'SELECT id, partner_id, name, code, amount, due_day, start_month, active, created_at, updated_at FROM recurring_invoices WHERE id = ? AND owner_sub = ?',
      )
      .bind(c.req.param('id'), owner)
      .first()) as RecurringInvoiceRow
    return c.json({ recurring_invoice: mapRecurringInvoice(row) })
  })

  app.delete('/api/recurring-invoices/:id', async (c) => {
    const owner = c.get('user').sub
    const body: any = await c.req.json().catch(() => null)
    const confirmation =
      typeof body?.confirmation === 'string' ? body.confirmation.trim().toLowerCase() : ''
    if (confirmation !== 'apagar')
      return c.json({ error: 'Digite "apagar" para confirmar a exclusão.' }, 400)
    const db = c.get('db')
    const id = c.req.param('id')
    const existing = await db
      .prepare('SELECT id FROM recurring_invoices WHERE id = ? AND owner_sub = ?')
      .bind(id, owner)
      .first()
    if (!existing) return c.json({ error: 'Recorrência não encontrada.' }, 404)
    // The template and its month links go away; invoices already generated stay in Faturas.
    await db.batch([
      db
        .prepare('DELETE FROM recurring_invoice_occurrences WHERE recurring_invoice_id = ? AND owner_sub = ?')
        .bind(id, owner),
      db.prepare('DELETE FROM recurring_invoices WHERE id = ? AND owner_sub = ?').bind(id, owner),
    ])
    return c.json({ ok: true })
  })

  // Invoice settlements (baixa ↔ cash movement)
  app.get('/api/invoice-settlements', async (c) => {
    const result = await c
      .get('db')
      .prepare(
        'SELECT id, invoice_id, cash_movement_id, amount, created_at FROM invoice_settlements WHERE owner_sub = ? ORDER BY created_at DESC, id DESC',
      )
      .bind(c.get('user').sub)
      .all<InvoiceSettlementRow>()
    const invoice_settlements = ((result as any).results as any[]).map(mapInvoiceSettlement)
    return c.json({ invoice_settlements })
  })

  app.post('/api/invoices/:id/reverse', async (c) => {
    const owner = c.get('user').sub
    const db = c.get('db')
    const invoice = await db
      .prepare('SELECT id FROM invoices WHERE id = ? AND owner_sub = ?')
      .bind(c.req.param('id'), owner)
      .first()
    if (!invoice) return c.json({ error: 'Fatura não encontrada.' }, 404)
    const settlement = (await db
      .prepare(
        'SELECT id, cash_movement_id FROM invoice_settlements WHERE invoice_id = ? AND owner_sub = ? ORDER BY created_at DESC LIMIT 1',
      )
      .bind(c.req.param('id'), owner)
      .first()) as { id: string; cash_movement_id: string } | null
    if (!settlement)
      return c.json(
        { error: 'Esta fatura não possui baixa vinculada a um caixa.' },
        409,
      )
    const now = Date.now()
    await db.batch([
      db
        .prepare('DELETE FROM cash_movements WHERE id = ? AND owner_sub = ?')
        .bind(settlement.cash_movement_id, owner),
      db
        .prepare('DELETE FROM invoice_settlements WHERE id = ? AND owner_sub = ?')
        .bind(settlement.id, owner),
      db
        .prepare(
          "UPDATE invoices SET status = 'unpaid', paid_date = NULL, updated_at = ? WHERE id = ? AND owner_sub = ?",
        )
        .bind(now, c.req.param('id'), owner),
    ])
    return c.json({ ok: true })
  })

  // ---------- Lotes de compra ----------
  // Pedido (ordered) fica fora do estoque até ser recebido; a compra pode gerar
  // uma conta a pagar, paga na hora ou com vencimento (paridade com o Python).
  const materialLotSelect = `SELECT l.id, l.material_id, l.supplier_id, l.code, l.quantity, l.remaining_quantity, l.unit, l.total_cost, l.purchased_at, l.notes, l.owner_sub, l.created_at, l.updated_at,
      l.status, l.expected_at, l.received_at, l.payable_id,
      m.name AS material_name, s.name AS supplier_name,
      p.status AS payable_status, p.due_date AS payable_due_date
    FROM material_lots l
    LEFT JOIN materials m ON m.id = l.material_id AND m.owner_sub = l.owner_sub
    LEFT JOIN suppliers s ON s.id = l.supplier_id AND s.owner_sub = l.owner_sub
    LEFT JOIN payables p ON p.id = l.payable_id AND p.owner_sub = l.owner_sub
    WHERE l.owner_sub = ?`

  const loadLot = async (db: D1Database, owner: string, id: string) =>
    (await db.prepare(`${materialLotSelect} AND l.id = ?`).bind(owner, id).first()) as MaterialLotRow

  app.get('/api/material-lots', async (c) => {
    const material_lots = (
      await c
        .get('db')
        .prepare(`${materialLotSelect} ORDER BY l.purchased_at DESC, l.created_at DESC, l.id DESC`)
        .bind(c.get('user').sub)
        .all<MaterialLotRow>()
    ).results.map(mapMaterialLot)
    return c.json({ material_lots })
  })

  app.post('/api/material-lots', async (c) => {
    const body: any = await c.req.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return c.json({ error: 'Dados inválidos.' }, 400)
    const owner = c.get('user').sub
    const db = c.get('db')
    const materialId = typeof body.material_id === 'string' ? body.material_id : ''
    const material = await db
      .prepare('SELECT id, name, unit, category FROM materials WHERE id = ? AND owner_sub = ?')
      .bind(materialId, owner)
      .first<{ id: string; name: string; unit: string; category: string | null }>()
    if (!material) return c.json({ error: 'Selecione um material cadastrado.' }, 400)
    const quantity = Number(body.quantity)
    if (!Number.isFinite(quantity) || quantity <= 0)
      return c.json({ error: 'Informe a quantidade comprada.' }, 400)
    const totalCost = Number(body.total_cost ?? 0)
    if (!Number.isFinite(totalCost) || totalCost < 0)
      return c.json({ error: 'O custo total não pode ser negativo.' }, 400)
    const supplierId =
      typeof body.supplier_id === 'string' && body.supplier_id ? body.supplier_id : null
    if (supplierId) {
      const supplier = await db
        .prepare('SELECT id FROM suppliers WHERE id = ? AND owner_sub = ?')
        .bind(supplierId, owner)
        .first()
      if (!supplier) return c.json({ error: 'Fornecedor não encontrado.' }, 400)
    }
    const status = body.status || 'received'
    if (status !== 'ordered' && status !== 'received')
      return c.json({ error: 'Status da compra inválido.' }, 400)
    const payment: any =
      body.payment && typeof body.payment === 'object' && !Array.isArray(body.payment) ? body.payment : {}
    const paymentMode = payment.mode || 'none'
    if (!['none', 'paid', 'pending'].includes(paymentMode))
      return c.json({ error: 'Forma de lançamento no financeiro inválida.' }, 400)
    if (paymentMode !== 'none') {
      if (!supplierId)
        return c.json({ error: 'Selecione o fornecedor para lançar a compra no financeiro.' }, 400)
      if (totalCost <= 0)
        return c.json({ error: 'Informe o valor da compra para lançar no financeiro.' }, 400)
    }
    const accountId = typeof payment.cash_account_id === 'string' ? payment.cash_account_id : ''
    if (paymentMode === 'paid') {
      const account = accountId
        ? await db
            .prepare('SELECT 1 FROM cash_accounts WHERE id = ? AND owner_sub = ?')
            .bind(accountId, owner)
            .first()
        : null
      if (!account) return c.json({ error: 'Selecione o caixa de onde saiu o pagamento.' }, 400)
    }
    const dueDate = Number(payment.due_date)
    const hasDue = payment.due_date != null && payment.due_date !== '' && Number.isFinite(dueDate)
    if (paymentMode === 'pending' && !hasDue)
      return c.json({ error: 'Informe o vencimento da conta a pagar.' }, 400)
    const code = (typeof body.code === 'string' && body.code.trim()
      ? body.code.trim()
      : material.name
    ).slice(0, 40)
    // O lote sempre usa a unidade do cadastro: filamento em gramas, agregado
    // em unidades (ou kg, m...). Estoque e compra falam a mesma língua.
    const unit = material.unit || (material.category === 'filament' ? 'g' : 'un')
    const purchasedAtRaw = Number(body.purchased_at)
    const now = Date.now()
    const purchasedAt = Number.isFinite(purchasedAtRaw) ? purchasedAtRaw : now
    const received = status === 'received'
    const expectedRaw = Number(body.expected_at)
    const expectedAt =
      !received && body.expected_at != null && Number.isFinite(expectedRaw) ? expectedRaw : null
    const id = crypto.randomUUID()
    const payableId = paymentMode !== 'none' ? crypto.randomUUID() : null
    const notes = typeof body.notes === 'string' && body.notes.trim() ? body.notes.trim() : null
    const statements: D1PreparedStatement[] = [
      db
        .prepare(
          'INSERT INTO material_lots (id, owner_sub, material_id, supplier_id, code, quantity, remaining_quantity, unit, total_cost, purchased_at, notes, status, expected_at, received_at, payable_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(
          id,
          owner,
          material.id,
          supplierId,
          code,
          quantity,
          // Pedido ainda não chegou: nada disponível para consumo.
          received ? quantity : 0,
          unit,
          totalCost,
          purchasedAt,
          notes,
          status,
          expectedAt,
          received ? now : null,
          payableId,
          now,
          now,
        ),
    ]
    if (received)
      statements.push(
        db
          .prepare(
            'UPDATE materials SET current_stock = current_stock + ?, updated_at = ? WHERE id = ? AND owner_sub = ?',
          )
          .bind(quantity, now, material.id, owner),
      )
    if (payableId && supplierId) {
      const kind = (material.category ?? 'filament') === 'filament' ? 'filamento' : 'material'
      const label = code === material.name ? material.name : `${material.name} (${code})`
      const description = `Compra de ${kind}: ${label}`.slice(0, 200)
      const category = (material.category ?? 'filament') === 'filament' ? 'Filamento' : 'Materiais'
      statements.push(
        insertPayable(db, owner, {
          id: payableId,
          description,
          amount: totalCost,
          supplierId,
          dueDate: hasDue ? dueDate : purchasedAt,
          category,
          materialLotId: id,
        }),
      )
      if (paymentMode === 'paid')
        statements.push(
          ...payStatements(
            db,
            owner,
            { id: payableId, amount: totalCost, description, category, supplierId },
            accountId,
            purchasedAt,
          ),
        )
    }
    await db.batch(statements)
    return c.json({ material_lot: mapMaterialLot(await loadLot(db, owner, id)) }, 201)
  })

  app.patch('/api/material-lots/:id', async (c) => {
    const body: any = await c.req.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return c.json({ error: 'Dados inválidos.' }, 400)
    const owner = c.get('user').sub
    const db = c.get('db')
    const id = c.req.param('id')
    const existing = await db
      .prepare('SELECT id, payable_id FROM material_lots WHERE id = ? AND owner_sub = ?')
      .bind(id, owner)
      .first<{ id: string; payable_id: string | null }>()
    if (!existing) return c.json({ error: 'Lote não encontrado.' }, 404)
    const updates: string[] = []
    const values: any[] = []
    if (body.expected_at !== undefined) {
      const expected = Number(body.expected_at)
      updates.push('expected_at = ?')
      values.push(body.expected_at != null && Number.isFinite(expected) ? expected : null)
    }
    if (body.code !== undefined) {
      updates.push('code = ?')
      values.push(String(body.code).trim().slice(0, 40) || 'Lote')
    }
    let newCost: number | null = null
    if (body.total_cost !== undefined) {
      const totalCost = Number(body.total_cost)
      if (!Number.isFinite(totalCost) || totalCost < 0)
        return c.json({ error: 'O custo total não pode ser negativo.' }, 400)
      updates.push('total_cost = ?')
      values.push(totalCost)
      newCost = totalCost
    }
    if (body.supplier_id !== undefined) {
      const supplierId = body.supplier_id ? String(body.supplier_id) : null
      if (supplierId) {
        const supplier = await db
          .prepare('SELECT id FROM suppliers WHERE id = ? AND owner_sub = ?')
          .bind(supplierId, owner)
          .first()
        if (!supplier) return c.json({ error: 'Fornecedor não encontrado.' }, 400)
      }
      updates.push('supplier_id = ?')
      values.push(supplierId)
    }
    if (body.notes !== undefined) {
      updates.push('notes = ?')
      values.push(body.notes ? String(body.notes) : null)
    }
    if (body.purchased_at !== undefined) {
      const purchasedAt = Number(body.purchased_at)
      if (!Number.isFinite(purchasedAt)) return c.json({ error: 'Data inválida.' }, 400)
      updates.push('purchased_at = ?')
      values.push(purchasedAt)
    }
    if (!updates.length) return c.json({ error: 'Nenhuma alteração informada.' }, 400)
    updates.push('updated_at = ?')
    values.push(Date.now(), id, owner)
    const statements: D1PreparedStatement[] = [
      db
        .prepare(`UPDATE material_lots SET ${updates.join(', ')} WHERE id = ? AND owner_sub = ?`)
        .bind(...values),
    ]
    if (newCost !== null && existing.payable_id) {
      // O financeiro acompanha o valor da compra.
      const payable = await getPayable(db, owner, existing.payable_id)
      if (payable) statements.push(...amountStatements(db, owner, payable, newCost))
    }
    await db.batch(statements)
    return c.json({ material_lot: mapMaterialLot(await loadLot(db, owner, id)) })
  })

  app.post('/api/material-lots/:id/receive', async (c) => {
    const body: any = (await c.req.json().catch(() => null)) ?? {}
    if (typeof body !== 'object' || Array.isArray(body))
      return c.json({ error: 'Dados inválidos.' }, 400)
    const owner = c.get('user').sub
    const db = c.get('db')
    const id = c.req.param('id')
    const lot = await db
      .prepare(
        'SELECT id, material_id, quantity, total_cost, status, payable_id FROM material_lots WHERE id = ? AND owner_sub = ?',
      )
      .bind(id, owner)
      .first<{
        id: string
        material_id: string | null
        quantity: number
        total_cost: number
        status: string | null
        payable_id: string | null
      }>()
    if (!lot) return c.json({ error: 'Lote não encontrado.' }, 404)
    if (lot.status !== 'ordered')
      return c.json({ error: 'Só um pedido aguardando chegada pode ser recebido.' }, 409)
    const quantity = body.quantity == null ? lot.quantity : Number(body.quantity)
    if (!Number.isFinite(quantity) || quantity <= 0)
      return c.json({ error: 'Informe a quantidade que chegou.' }, 400)
    const totalCost = body.total_cost == null ? lot.total_cost : Number(body.total_cost)
    if (!Number.isFinite(totalCost) || totalCost < 0)
      return c.json({ error: 'O custo total não pode ser negativo.' }, 400)
    const now = Date.now()
    const receivedRaw = Number(body.received_at)
    const statements: D1PreparedStatement[] = [
      db
        .prepare(
          "UPDATE material_lots SET status = 'received', quantity = ?, remaining_quantity = ?, total_cost = ?, received_at = ?, updated_at = ? WHERE id = ? AND owner_sub = ?",
        )
        .bind(
          quantity,
          quantity,
          totalCost,
          body.received_at != null && Number.isFinite(receivedRaw) ? receivedRaw : now,
          now,
          id,
          owner,
        ),
    ]
    if (lot.material_id)
      statements.push(
        db
          .prepare(
            'UPDATE materials SET current_stock = current_stock + ?, updated_at = ? WHERE id = ? AND owner_sub = ?',
          )
          .bind(quantity, now, lot.material_id, owner),
      )
    if (lot.payable_id && Math.abs(totalCost - lot.total_cost) > 1e-9) {
      const payable = await getPayable(db, owner, lot.payable_id)
      if (payable) statements.push(...amountStatements(db, owner, payable, totalCost))
    }
    await db.batch(statements)
    return c.json({ material_lot: mapMaterialLot(await loadLot(db, owner, id)) })
  })

  app.post('/api/material-lots/:id/cancel', async (c) => {
    const owner = c.get('user').sub
    const db = c.get('db')
    const id = c.req.param('id')
    const lot = await db
      .prepare('SELECT id, status, payable_id FROM material_lots WHERE id = ? AND owner_sub = ?')
      .bind(id, owner)
      .first<{ id: string; status: string | null; payable_id: string | null }>()
    if (!lot) return c.json({ error: 'Lote não encontrado.' }, 404)
    if (lot.status !== 'ordered')
      return c.json({ error: 'Só um pedido aguardando chegada pode ser cancelado.' }, 409)
    const statements: D1PreparedStatement[] = [
      db
        .prepare(
          "UPDATE material_lots SET status = 'cancelled', remaining_quantity = 0, updated_at = ? WHERE id = ? AND owner_sub = ?",
        )
        .bind(Date.now(), id, owner),
    ]
    if (lot.payable_id) {
      const payable = await getPayable(db, owner, lot.payable_id)
      if (payable) statements.push(...cancelStatements(db, owner, payable))
    }
    await db.batch(statements)
    const payable = lot.payable_id ? await getPayable(db, owner, lot.payable_id) : null
    return c.json({
      material_lot: mapMaterialLot(await loadLot(db, owner, id)),
      payable: payable ? mapPayable(payable) : null,
    })
  })

  app.delete('/api/material-lots/:id', async (c) => {
    const owner = c.get('user').sub
    const db = c.get('db')
    const id = c.req.param('id')
    const body: any = await c.req.json().catch(() => null)
    const confirmation =
      typeof body?.confirmation === 'string' ? body.confirmation.trim().toLowerCase() : ''
    if (confirmation !== 'apagar')
      return c.json({ error: 'Digite "apagar" para confirmar a exclusão.' }, 400)
    const lot = await db
      .prepare(
        'SELECT id, material_id, remaining_quantity, status, payable_id FROM material_lots WHERE id = ? AND owner_sub = ?',
      )
      .bind(id, owner)
      .first<{
        id: string
        material_id: string | null
        remaining_quantity: number
        status: string | null
        payable_id: string | null
      }>()
    if (!lot) return c.json({ error: 'Lote não encontrado.' }, 404)
    const payable = lot.payable_id ? await getPayable(db, owner, lot.payable_id) : null
    if (payable && payable.status === 'paid' && lot.status === 'ordered')
      return c.json(
        { error: 'Este pedido já foi pago. Cancele o pedido (gera o estorno) antes de excluí-lo.' },
        409,
      )
    const consumed = await db
      .prepare(
        // production_logs: filamento baixado por job concluído (mesma regra do backend Python).
        'SELECT 1 FROM production_lot_materials WHERE material_lot_id = ? AND owner_sub = ? UNION ALL SELECT 1 FROM job_component_consumptions WHERE material_lot_id = ? AND owner_sub = ? UNION ALL SELECT 1 FROM production_logs WHERE material_lot_id = ? AND owner_sub = ? LIMIT 1',
      )
      .bind(id, owner, id, owner, id, owner)
      .first()
    if (consumed)
      return c.json(
        {
          error:
            'Este lote já foi consumido por uma produção ou job. Remova o consumo antes de excluí-lo.',
        },
        409,
      )
    const statements: D1PreparedStatement[] = [
      db.prepare('DELETE FROM material_lots WHERE id = ? AND owner_sub = ?').bind(id, owner),
    ]
    if (lot.material_id) {
      statements.push(
        db
          .prepare(
            'UPDATE materials SET current_stock = CASE WHEN current_stock - ? < 0 THEN 0 ELSE current_stock - ? END, updated_at = ? WHERE id = ? AND owner_sub = ?',
          )
          .bind(lot.remaining_quantity, lot.remaining_quantity, Date.now(), lot.material_id, owner),
      )
    }
    if (payable) {
      statements.push(
        payable.status === 'open'
          ? // Compromisso de uma compra que deixou de existir.
            db.prepare('DELETE FROM payables WHERE id = ? AND owner_sub = ?').bind(payable.id, owner)
          : // Pagamento real: fica no financeiro, só perde o vínculo com o lote.
            db
              .prepare('UPDATE payables SET material_lot_id = NULL WHERE id = ? AND owner_sub = ?')
              .bind(payable.id, owner),
      )
    }
    await db.batch(statements)
    return c.json({ ok: true })
  })

  // ---------- Lotes de produção e consumo ----------
  app.get('/api/production-lots', async (c) => {
    const production_lots = (
      await c
        .get('db')
        .prepare(
          'SELECT id, code, name, quantity_pieces, piece_weight_g, status, notes, owner_sub, created_at, updated_at FROM production_lots WHERE owner_sub = ? ORDER BY created_at DESC, id DESC',
        )
        .bind(c.get('user').sub)
        .all<ProductionLotRow>()
    ).results.map(mapProductionLot)
    return c.json({ production_lots })
  })

  app.post('/api/production-lots', async (c) => {
    const body: any = await c.req.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return c.json({ error: 'Dados inválidos.' }, 400)
    const name = typeof body.name === 'string' ? body.name.trim() : ''
    if (!name) return c.json({ error: 'Informe o nome do lote de produção.' }, 400)
    const pieces = Number(body.quantity_pieces ?? 1)
    if (!Number.isFinite(pieces) || pieces <= 0)
      return c.json({ error: 'A quantidade de peças deve ser maior que zero.' }, 400)
    const pieceWeight = Number(body.piece_weight_g ?? 0)
    if (!Number.isFinite(pieceWeight) || pieceWeight < 0)
      return c.json({ error: 'Peso por peça inválido.' }, 400)
    const status = ['planned', 'printing', 'done'].includes(body.status) ? body.status : 'planned'
    const code = (typeof body.code === 'string' && body.code.trim() ? body.code.trim() : name).slice(0, 40)
    const owner = c.get('user').sub
    const now = Date.now()
    const id = crypto.randomUUID()
    const notes = typeof body.notes === 'string' && body.notes.trim() ? body.notes.trim() : null
    await c
      .get('db')
      .prepare(
        'INSERT INTO production_lots (id, owner_sub, code, name, quantity_pieces, piece_weight_g, status, notes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .bind(id, owner, code, name, pieces, pieceWeight, status, notes, now, now)
      .run()
    return c.json(
      {
        production_lot: mapProductionLot({
          id,
          code,
          name,
          quantity_pieces: pieces,
          piece_weight_g: pieceWeight,
          status,
          notes,
          owner_sub: owner,
          created_at: now,
          updated_at: now,
        }),
      },
      201,
    )
  })

  app.patch('/api/production-lots/:id', async (c) => {
    const body: any = await c.req.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return c.json({ error: 'Dados inválidos.' }, 400)
    const owner = c.get('user').sub
    const db = c.get('db')
    const id = c.req.param('id')
    const existing = await db
      .prepare('SELECT id FROM production_lots WHERE id = ? AND owner_sub = ?')
      .bind(id, owner)
      .first()
    if (!existing) return c.json({ error: 'Lote de produção não encontrado.' }, 404)
    const updates: string[] = []
    const values: any[] = []
    if (body.name !== undefined) {
      const name = String(body.name).trim()
      if (!name) return c.json({ error: 'Informe o nome do lote de produção.' }, 400)
      updates.push('name = ?')
      values.push(name)
    }
    if (body.code !== undefined) {
      updates.push('code = ?')
      values.push(String(body.code).trim().slice(0, 40) || 'Lote')
    }
    if (body.quantity_pieces !== undefined) {
      const pieces = Number(body.quantity_pieces)
      if (!Number.isFinite(pieces) || pieces <= 0)
        return c.json({ error: 'A quantidade de peças deve ser maior que zero.' }, 400)
      updates.push('quantity_pieces = ?')
      values.push(pieces)
    }
    if (body.piece_weight_g !== undefined) {
      const weight = Number(body.piece_weight_g)
      if (!Number.isFinite(weight) || weight < 0)
        return c.json({ error: 'Peso por peça inválido.' }, 400)
      updates.push('piece_weight_g = ?')
      values.push(weight)
    }
    if (body.status !== undefined) {
      if (!['planned', 'printing', 'done'].includes(body.status))
        return c.json({ error: 'Status inválido.' }, 400)
      updates.push('status = ?')
      values.push(body.status)
    }
    if (body.notes !== undefined) {
      updates.push('notes = ?')
      values.push(body.notes ? String(body.notes) : null)
    }
    if (!updates.length) return c.json({ error: 'Nenhuma alteração informada.' }, 400)
    updates.push('updated_at = ?')
    values.push(Date.now(), id, owner)
    await db
      .prepare(`UPDATE production_lots SET ${updates.join(', ')} WHERE id = ? AND owner_sub = ?`)
      .bind(...values)
      .run()
    const row = (await db
      .prepare(
        'SELECT id, code, name, quantity_pieces, piece_weight_g, status, notes, owner_sub, created_at, updated_at FROM production_lots WHERE id = ? AND owner_sub = ?',
      )
      .bind(id, owner)
      .first()) as ProductionLotRow
    return c.json({ production_lot: mapProductionLot(row) })
  })

  app.delete('/api/production-lots/:id', async (c) => {
    const owner = c.get('user').sub
    const db = c.get('db')
    const id = c.req.param('id')
    const body: any = await c.req.json().catch(() => null)
    const confirmation =
      typeof body?.confirmation === 'string' ? body.confirmation.trim().toLowerCase() : ''
    if (confirmation !== 'apagar')
      return c.json({ error: 'Digite "apagar" para confirmar a exclusão.' }, 400)
    const existing = await db
      .prepare('SELECT id FROM production_lots WHERE id = ? AND owner_sub = ?')
      .bind(id, owner)
      .first()
    if (!existing) return c.json({ error: 'Lote de produção não encontrado.' }, 404)
    const consumed = await db
      .prepare('SELECT id FROM production_lot_materials WHERE production_lot_id = ? AND owner_sub = ? LIMIT 1')
      .bind(id, owner)
      .first()
    if (consumed)
      return c.json(
        { error: 'Remova os consumos de material deste lote antes de excluí-lo.' },
        409,
      )
    await db.prepare('DELETE FROM production_lots WHERE id = ? AND owner_sub = ?').bind(id, owner).run()
    return c.json({ ok: true })
  })

  app.get('/api/production-lot-materials', async (c) => {
    const production_lot_materials = (
      await c
        .get('db')
        .prepare(
          'SELECT id, production_lot_id, material_lot_id, material_id, quantity, unit_cost, owner_sub, created_at FROM production_lot_materials WHERE owner_sub = ? ORDER BY created_at DESC, id DESC',
        )
        .bind(c.get('user').sub)
        .all<ProductionLotMaterialRow>()
    ).results.map(mapProductionLotMaterial)
    return c.json({ production_lot_materials })
  })

  app.post('/api/production-lots/:id/materials', async (c) => {
    const body: any = await c.req.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return c.json({ error: 'Dados inválidos.' }, 400)
    const owner = c.get('user').sub
    const db = c.get('db')
    const productionLotId = c.req.param('id')
    const productionLot = await db
      .prepare('SELECT id FROM production_lots WHERE id = ? AND owner_sub = ?')
      .bind(productionLotId, owner)
      .first()
    if (!productionLot) return c.json({ error: 'Lote de produção não encontrado.' }, 404)
    const materialLot = await db
      .prepare(
        'SELECT id, material_id, quantity, remaining_quantity, total_cost, status FROM material_lots WHERE id = ? AND owner_sub = ?',
      )
      .bind(body.material_lot_id, owner)
      .first<{
        id: string
        material_id: string | null
        quantity: number
        remaining_quantity: number
        total_cost: number
        status: string | null
      }>()
    if (!materialLot) return c.json({ error: 'Selecione um lote de compra.' }, 400)
    if ((materialLot.status ?? 'received') !== 'received')
      return c.json(
        { error: 'Este lote ainda não chegou (ou foi cancelado): não pode ser consumido.' },
        409,
      )
    const quantity = Number(body.quantity)
    if (!Number.isFinite(quantity) || quantity <= 0)
      return c.json({ error: 'Informe a quantidade consumida.' }, 400)
    if (quantity > materialLot.remaining_quantity + 1e-6)
      return c.json(
        { error: `O lote tem apenas ${materialLot.remaining_quantity} disponível.` },
        409,
      )
    // Cost snapshot: changing the purchase price later never rewrites history.
    const unitCost = materialLot.quantity > 0 ? materialLot.total_cost / materialLot.quantity : 0
    const now = Date.now()
    const id = crypto.randomUUID()
    const statements: D1PreparedStatement[] = [
      db
        .prepare(
          'INSERT INTO production_lot_materials (id, owner_sub, production_lot_id, material_lot_id, material_id, quantity, unit_cost, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(id, owner, productionLotId, materialLot.id, materialLot.material_id, quantity, unitCost, now),
      db
        .prepare(
          'UPDATE material_lots SET remaining_quantity = remaining_quantity - ?, updated_at = ? WHERE id = ? AND owner_sub = ?',
        )
        .bind(quantity, now, materialLot.id, owner),
    ]
    if (materialLot.material_id) {
      statements.push(
        db
          .prepare(
            'UPDATE materials SET current_stock = CASE WHEN current_stock - ? < 0 THEN 0 ELSE current_stock - ? END, updated_at = ? WHERE id = ? AND owner_sub = ?',
          )
          .bind(quantity, quantity, now, materialLot.material_id, owner),
      )
    }
    await db.batch(statements)
    return c.json(
      {
        production_lot_material: mapProductionLotMaterial({
          id,
          production_lot_id: productionLotId,
          material_lot_id: materialLot.id,
          material_id: materialLot.material_id,
          quantity,
          unit_cost: unitCost,
          owner_sub: owner,
          created_at: now,
        }),
      },
      201,
    )
  })

  app.delete('/api/production-lot-materials/:id', async (c) => {
    const owner = c.get('user').sub
    const db = c.get('db')
    const id = c.req.param('id')
    const body: any = await c.req.json().catch(() => null)
    const confirmation =
      typeof body?.confirmation === 'string' ? body.confirmation.trim().toLowerCase() : ''
    if (confirmation !== 'apagar')
      return c.json({ error: 'Digite "apagar" para confirmar a exclusão.' }, 400)
    const row = await db
      .prepare(
        'SELECT id, production_lot_id, material_lot_id, material_id, quantity, unit_cost, owner_sub, created_at FROM production_lot_materials WHERE id = ? AND owner_sub = ?',
      )
      .bind(id, owner)
      .first<ProductionLotMaterialRow>()
    if (!row) return c.json({ error: 'Consumo não encontrado.' }, 404)
    const now = Date.now()
    const statements: D1PreparedStatement[] = [
      db.prepare('DELETE FROM production_lot_materials WHERE id = ? AND owner_sub = ?').bind(id, owner),
      db
        .prepare(
          'UPDATE material_lots SET remaining_quantity = remaining_quantity + ?, updated_at = ? WHERE id = ? AND owner_sub = ?',
        )
        .bind(row.quantity, now, row.material_lot_id, owner),
    ]
    if (row.material_id) {
      statements.push(
        db
          .prepare(
            'UPDATE materials SET current_stock = current_stock + ?, updated_at = ? WHERE id = ? AND owner_sub = ?',
          )
          .bind(row.quantity, now, row.material_id, owner),
      )
    }
    await db.batch(statements)
    return c.json({ ok: true })
  })

  // ---------- Checklists de produção (produto e job) ----------
  // The job keeps its own copy so later edits to the product never rewrite
  // the checklist of a production already in progress.
  async function copyProductChecklist(
    db: D1Database,
    owner: string,
    productId: string,
    jobId: string,
    now: number,
  ) {
    const items =
      (
        await db
          .prepare(
            'SELECT stage, label, position FROM product_checklist_items WHERE owner_sub = ? AND product_id = ? ORDER BY position ASC, created_at ASC',
          )
          .bind(owner, productId)
          .all<{ stage: string; label: string; position: number }>()
      ).results ?? []
    if (!items.length) return 0
    await db.batch(
      items.map((item) =>
        db
          .prepare(
            'INSERT INTO job_checklist_items (id, owner_sub, print_job_id, stage, label, done, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)',
          )
          .bind(crypto.randomUUID(), owner, jobId, item.stage, item.label, item.position, now, now),
      ),
    )
    return items.length
  }

  // ---------- Agregados: ficha do produto e baixa no job ----------
  function parseInputs(raw: unknown): Record<string, unknown> {
    if (raw && typeof raw === 'object' && !Array.isArray(raw))
      return raw as Record<string, unknown>
    if (typeof raw === 'string') {
      try {
        const parsed = JSON.parse(raw)
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {}
      } catch {
        return {}
      }
    }
    return {}
  }

  // A ficha guarda só itens agregados ligados ao estoque; filamento já é baixado pelo job.
  async function syncProductComponents(
    db: D1Database,
    owner: string,
    productId: string,
    inputs: unknown,
    now: number,
  ) {
    const data = parseInputs(inputs)
    // Agregados e acabamento/embalagem ligados ao estoque; item livre só conta no custo.
    const aggregates = [
      ...(Array.isArray(data.aggregates) ? data.aggregates : []),
      ...(Array.isArray(data.finishing) ? data.finishing : []),
    ]
    const statements: D1PreparedStatement[] = [
      db
        .prepare('DELETE FROM product_components WHERE owner_sub = ? AND product_id = ?')
        .bind(owner, productId),
    ]
    let position = 0
    for (const item of aggregates) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const aggregate = item as Record<string, unknown>
      const materialId = typeof aggregate.materialId === 'string' ? aggregate.materialId : ''
      const quantity = Number(aggregate.quantity) || 0
      if (!materialId || quantity <= 0) continue
      const material = await db
        .prepare(
          "SELECT id FROM materials WHERE id = ? AND owner_sub = ? AND category = 'aggregate'",
        )
        .bind(materialId, owner)
        .first()
      if (!material) continue
      statements.push(
        db
          .prepare(
            'INSERT INTO product_components (id, owner_sub, product_id, material_id, quantity, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .bind(crypto.randomUUID(), owner, productId, materialId, quantity, position, now, now),
      )
      position += 1
    }
    await db.batch(statements)
    return position
  }

  async function copyProductComponents(
    db: D1Database,
    owner: string,
    productId: string,
    jobId: string,
    now: number,
    pieces = 1,
  ) {
    // Ficha é por peça; o job do orçamento faz N peças.
    const factor = pieces > 0 ? pieces : 1
    const rows =
      (
        await db
          .prepare(
            'SELECT pc.material_id, pc.quantity, pc.position, m.name, m.unit, m.cost_per_unit FROM product_components pc JOIN materials m ON m.id = pc.material_id AND m.owner_sub = pc.owner_sub WHERE pc.owner_sub = ? AND pc.product_id = ? ORDER BY pc.position ASC, pc.created_at ASC',
          )
          .bind(owner, productId)
          .all<{
            material_id: string
            quantity: number
            position: number
            name: string
            unit: string | null
            cost_per_unit: number | null
          }>()
      ).results ?? []
    if (!rows.length) return 0
    await db.batch(
      rows.map((row) =>
        db
          .prepare(
            'INSERT INTO job_components (id, owner_sub, print_job_id, material_id, material_name, unit, quantity, unit_cost, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .bind(
            crypto.randomUUID(),
            owner,
            jobId,
            row.material_id,
            row.name,
            row.unit || 'un',
            (row.quantity || 0) * factor,
            row.cost_per_unit || 0,
            row.position || 0,
            now,
            now,
          ),
      ),
    )
    return rows.length
  }

  // Desfaz a baixa dos agregados e devolve lote + estoque.
  async function releaseJobComponentUsage(
    db: D1Database,
    owner: string,
    jobId: string,
    now: number,
  ) {
    const rows =
      (
        await db
          .prepare(
            'SELECT id, material_id, material_lot_id, quantity, source FROM job_component_consumptions WHERE owner_sub = ? AND print_job_id = ?',
          )
          .bind(owner, jobId)
          .all<{
            id: string
            material_id: string
            material_lot_id: string | null
            quantity: number
            source: string
          }>()
      ).results ?? []
    const statements: D1PreparedStatement[] = []
    for (const row of rows) {
      const quantity = Number(row.quantity) || 0
      if (quantity <= 0) continue
      if (row.material_lot_id)
        statements.push(
          db
            .prepare(
              'UPDATE material_lots SET remaining_quantity = MIN(quantity, remaining_quantity + ?), updated_at = ? WHERE id = ? AND owner_sub = ?',
            )
            .bind(quantity, now, row.material_lot_id, owner),
        )
      if ((row.source === 'lot' || row.source === 'stock') && row.material_id)
        statements.push(
          db
            .prepare(
              'UPDATE materials SET current_stock = current_stock + ?, updated_at = ? WHERE id = ? AND owner_sub = ?',
            )
            .bind(quantity, now, row.material_id, owner),
        )
    }
    statements.push(
      db
        .prepare(
          'DELETE FROM job_component_consumptions WHERE owner_sub = ? AND print_job_id = ?',
        )
        .bind(owner, jobId),
    )
    await db.batch(statements)
    return rows.length
  }

  // Troca a foto do job quando o produto vinculado muda.
  async function replaceJobComponents(
    db: D1Database,
    owner: string,
    jobId: string,
    productId: string,
    now: number,
  ) {
    await releaseJobComponentUsage(db, owner, jobId, now)
    await db
      .prepare('DELETE FROM job_components WHERE owner_sub = ? AND print_job_id = ?')
      .bind(owner, jobId)
      .run()
    return copyProductComponents(db, owner, productId, jobId, now)
  }

  // Recalcula a saída dos agregados: solta o que havia e consome se concluído.
  // Lotes primeiro (FIFO), depois o estoque sem lote; o que faltar vira
  // "shortfall" e não trava o job.
  async function syncJobComponentUsage(
    db: D1Database,
    owner: string,
    jobId: string,
    now: number,
  ) {
    await releaseJobComponentUsage(db, owner, jobId, now)
    const job = await db
      .prepare('SELECT product_id, stage, status FROM print_jobs WHERE id = ? AND owner_sub = ?')
      .bind(jobId, owner)
      .first<{ product_id: string | null; stage: string | null; status: string }>()
    if (!job) return
    const stage = job.stage ?? stageForStatus(job.status)
    if (stage !== 'done') return

    const loadComponents = async () =>
      (
        await db
          .prepare(
            'SELECT id, material_id, material_name, unit, quantity FROM job_components WHERE owner_sub = ? AND print_job_id = ? ORDER BY position ASC, created_at ASC',
          )
          .bind(owner, jobId)
          .all<{
            id: string
            material_id: string
            material_name: string
            unit: string
            quantity: number
          }>()
      ).results ?? []
    let components = await loadComponents()
    // Jobs antigos (ou criados antes da ficha existir) ganham a foto agora.
    if (!components.length && job.product_id) {
      await copyProductComponents(db, owner, job.product_id, jobId, now)
      components = await loadComponents()
    }

    const statements: D1PreparedStatement[] = []
    for (const component of components) {
      let remaining = Number(component.quantity) || 0
      if (remaining <= 0) continue
      const materialId = component.material_id
      const material = await db
        .prepare(
          'SELECT current_stock, cost_per_unit FROM materials WHERE id = ? AND owner_sub = ?',
        )
        .bind(materialId, owner)
        .first<{ current_stock: number; cost_per_unit: number }>()
      const currentStock = Number(material?.current_stock) || 0
      const lots =
        (
          await db
            .prepare(
              'SELECT id, quantity, remaining_quantity, total_cost FROM material_lots WHERE owner_sub = ? AND material_id = ? AND remaining_quantity > 0 ORDER BY purchased_at ASC, created_at ASC, id ASC',
            )
            .bind(owner, materialId)
            .all<{
              id: string
              quantity: number
              remaining_quantity: number
              total_cost: number
            }>()
        ).results ?? []
      const tracked = lots.reduce((sum, lot) => sum + (Number(lot.remaining_quantity) || 0), 0)
      // Estoque sem lote é o que sobra depois de descontar os lotes abertos.
      const untracked = Math.max(0, currentStock - tracked)
      let consumedLots = 0
      let consumedStock = 0

      const record = (
        materialLotId: string | null,
        quantity: number,
        unitCost: number,
        source: 'lot' | 'stock' | 'shortfall',
      ) =>
        db
          .prepare(
            'INSERT INTO job_component_consumptions (id, owner_sub, print_job_id, job_component_id, material_id, material_lot_id, quantity, unit_cost, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .bind(
            crypto.randomUUID(),
            owner,
            jobId,
            component.id,
            materialId,
            materialLotId,
            quantity,
            unitCost,
            source,
            now,
          )

      for (const lot of lots) {
        if (remaining <= 1e-6) break
        const available = Number(lot.remaining_quantity) || 0
        const take = Math.min(remaining, available)
        if (take <= 0) continue
        const bought = Number(lot.quantity) || 0
        const unitCost = bought > 0 ? (Number(lot.total_cost) || 0) / bought : 0
        statements.push(record(lot.id, take, unitCost, 'lot'))
        statements.push(
          db
            .prepare(
              'UPDATE material_lots SET remaining_quantity = remaining_quantity - ?, updated_at = ? WHERE id = ? AND owner_sub = ?',
            )
            .bind(take, now, lot.id, owner),
        )
        remaining -= take
        consumedLots += take
      }

      if (remaining > 1e-6 && untracked > 1e-6) {
        const take = Math.min(remaining, untracked)
        const unitCost = Number(material?.cost_per_unit) || 0
        statements.push(record(null, take, unitCost, 'stock'))
        remaining -= take
        consumedStock += take
      }

      const totalOut = consumedLots + consumedStock
      if (totalOut > 0)
        statements.push(
          db
            .prepare(
              'UPDATE materials SET current_stock = MAX(0, current_stock - ?), updated_at = ? WHERE id = ? AND owner_sub = ?',
            )
            .bind(totalOut, now, materialId, owner),
        )
      if (remaining > 1e-6) statements.push(record(null, remaining, 0, 'shortfall'))
    }
    if (statements.length) await db.batch(statements)
  }

  // Rótulo do filamento guardado no job (marca · tipo · acabamento · cor).
  async function materialLabel(db: D1Database, owner: string, materialId: string | null) {
    if (!materialId) return null
    const row = await db
      .prepare(
        'SELECT name, brand, filament_type, finish, color_name FROM materials WHERE id = ? AND owner_sub = ?',
      )
      .bind(materialId, owner)
      .first<{
        name: string
        brand: string | null
        filament_type: string | null
        finish: string | null
        color_name: string | null
      }>()
    if (!row) return null
    const label = [row.brand, row.filament_type, row.finish, row.color_name]
      .filter(Boolean)
      .join(' ')
    return label || row.name
  }

  // Saída de filamento: uma linha por lote consumido, do mais antigo ao mais
  // novo. Sair de "Concluído" devolve lote e estoque, então voltar o card não
  // perde o histórico.
  async function releaseJobUsage(db: D1Database, owner: string, jobId: string, now: number) {
    const rows =
      (
        await db
          .prepare(
            'SELECT id, material_lot_id, material_id, weight_used FROM production_logs WHERE owner_sub = ? AND print_job_id = ?',
          )
          .bind(owner, jobId)
          .all<{
            id: string
            material_lot_id: string | null
            material_id: string | null
            weight_used: number
          }>()
      ).results ?? []
    const statements: D1PreparedStatement[] = []
    for (const row of rows) {
      const weight = Number(row.weight_used) || 0
      if (!row.material_lot_id || weight <= 0) continue
      statements.push(
        db
          .prepare(
            'UPDATE material_lots SET remaining_quantity = MIN(quantity, remaining_quantity + ?), updated_at = ? WHERE id = ? AND owner_sub = ?',
          )
          .bind(weight, now, row.material_lot_id, owner),
      )
      if (row.material_id)
        statements.push(
          db
            .prepare(
              'UPDATE materials SET current_stock = current_stock + ?, updated_at = ? WHERE id = ? AND owner_sub = ?',
            )
            .bind(weight, now, row.material_id, owner),
        )
    }
    statements.push(
      db
        .prepare('DELETE FROM production_logs WHERE owner_sub = ? AND print_job_id = ?')
        .bind(owner, jobId),
    )
    await db.batch(statements)
    return rows.length
  }

  async function syncJobUsage(db: D1Database, owner: string, jobId: string, now: number) {
    await releaseJobUsage(db, owner, jobId, now)
    const job = await db
      .prepare(
        'SELECT material_id, filament_used, stage, status FROM print_jobs WHERE id = ? AND owner_sub = ?',
      )
      .bind(jobId, owner)
      .first<{
        material_id: string | null
        filament_used: number
        stage: string | null
        status: string
      }>()
    if (!job) return
    const stage = job.stage ?? stageForStatus(job.status)
    const grams = Number(job.filament_used) || 0
    if (stage !== 'done' || !job.material_id || grams <= 0) return
    const lots =
      (
        await db
          .prepare(
            'SELECT id, code, quantity, remaining_quantity, total_cost FROM material_lots WHERE owner_sub = ? AND material_id = ? AND remaining_quantity > 0 ORDER BY purchased_at ASC, created_at ASC, id ASC',
          )
          .bind(owner, job.material_id)
          .all<{
            id: string
            code: string
            quantity: number
            remaining_quantity: number
            total_cost: number
          }>()
      ).results ?? []
    let remaining = grams
    let consumed = 0
    const statements: D1PreparedStatement[] = []
    for (const lot of lots) {
      if (remaining <= 1e-6) break
      const take = Math.min(remaining, Number(lot.remaining_quantity) || 0)
      if (take <= 0) continue
      const unitCost = Number(lot.quantity) > 0 ? Number(lot.total_cost) / Number(lot.quantity) : 0
      statements.push(
        db
          .prepare(
            'INSERT INTO production_logs (id, owner_sub, print_job_id, material_id, material_lot_id, weight_used, duration_minutes, success, notes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, 1, ?, ?, ?)',
          )
          .bind(
            crypto.randomUUID(),
            owner,
            jobId,
            job.material_id,
            lot.id,
            take,
            `${lot.code} · R$ ${unitCost.toFixed(4)}/g`,
            now,
            now,
          ),
        db
          .prepare(
            'UPDATE material_lots SET remaining_quantity = remaining_quantity - ?, updated_at = ? WHERE id = ? AND owner_sub = ?',
          )
          .bind(take, now, lot.id, owner),
      )
      remaining -= take
      consumed += take
    }
    if (consumed > 0)
      statements.push(
        db
          .prepare(
            'UPDATE materials SET current_stock = MAX(0, current_stock - ?), updated_at = ? WHERE id = ? AND owner_sub = ?',
          )
          .bind(consumed, now, job.material_id, owner),
      )
    if (remaining > 1e-6)
      statements.push(
        db
          .prepare(
            'INSERT INTO production_logs (id, owner_sub, print_job_id, material_id, material_lot_id, weight_used, duration_minutes, success, notes, created_at, updated_at) VALUES (?, ?, ?, ?, NULL, ?, 0, 1, ?, ?, ?)',
          )
          .bind(
            crypto.randomUUID(),
            owner,
            jobId,
            job.material_id,
            remaining,
            `Faltaram ${Math.round(remaining)} g em estoque`,
            now,
            now,
          ),
      )
    if (statements.length) await db.batch(statements)
  }

  // Fases do CRM em que o orçamento tem job na produção, e fases anteriores
  // (ou "Perdido") que tiram o job da fila.
  const productionCrmStages = ['producing', 'billed']
  const preProductionCrmStages = ['contact', 'budget', 'negotiation', 'closed', 'lost']

  // Texto da confirmação: o que se perde ao tirar jobs já iniciados.
  async function jobRemovalWarning(
    db: D1Database,
    owner: string,
    quoteNumber: string,
    jobs: { id: string; name: string; stage: string | null }[],
  ) {
    const lines = jobs.map((job) => `O job "${job.name}" já está em ${stageLabel(job.stage || 'pending')}.`)
    const marks = jobs.map(() => '?').join(', ')
    const ids = jobs.map((job) => job.id)
    const grams =
      (
        await db
          .prepare(
            `SELECT COALESCE(SUM(weight_used), 0) AS total FROM production_logs WHERE owner_sub = ? AND material_lot_id IS NOT NULL AND print_job_id IN (${marks})`,
          )
          .bind(owner, ...ids)
          .first<{ total: number }>()
      )?.total ?? 0
    const components =
      (
        await db
          .prepare(
            `SELECT COUNT(*) AS total FROM job_component_consumptions WHERE owner_sub = ? AND material_lot_id IS NOT NULL AND print_job_id IN (${marks})`,
          )
          .bind(owner, ...ids)
          .first<{ total: number }>()
      )?.total ?? 0
    lines.push(
      '',
      `Voltar o orçamento ${quoteNumber} tira o job da produção e apaga o checklist e o histórico de fases dele.`,
    )
    if (grams > 0 || components > 0) {
      const returned: string[] = []
      if (grams > 0) returned.push(`${Number(grams)} g de filamento`)
      if (components > 0) returned.push('os agregados baixados')
      lines.push(
        `A baixa de estoque é desfeita: ${returned.join(' e ')} voltam ao estoque. Se o material foi mesmo gasto, registre uma falha.`,
      )
    }
    lines.push('', 'Deseja continuar?')
    return lines.join('\n')
  }

  // Orçamento que entra em produção abre um job por item na primeira fase.
  // Cada item vira um card em "Pendentes" com o próprio produto, filamento,
  // gramas (peso × peças), tempo (horas × peças, em minutos), ficha de
  // agregados (× peças) e checklist. Se o negócio voltar para uma fase
  // anterior, os cards saem da produção; ao voltar para "Produzindo", nascem de novo.
  async function openProductionCard(db: D1Database, owner: string, quote: QuoteRow, now: number) {
    const existing = await db
      .prepare('SELECT id FROM print_jobs WHERE owner_sub = ? AND quote_id = ? LIMIT 1')
      .bind(owner, quote.id)
      .first<{ id: string }>()
    if (existing) return
    type Item = { description: string; quantity: number; total: number; product_id: string | null }
    const rows =
      (
        await db
          .prepare(
            'SELECT description, quantity, total, product_id FROM quote_items WHERE owner_sub = ? AND quote_id = ? ORDER BY created_at ASC',
          )
          .bind(owner, quote.id)
          .all<Item>()
      ).results ?? []
    const partner = quote.partner_id
      ? await db
          .prepare('SELECT name FROM partners WHERE id = ? AND owner_sub = ?')
          .bind(quote.partner_id, owner)
          .first<{ name: string }>()
      : null
    const customerName = partner?.name ?? null
    const baseName = customerName ? `${quote.number} · ${customerName}` : quote.number
    // Orçamento sem itens (rascunho): um card vazio, como antes.
    const items: (Item | null)[] = rows.length ? rows : [null]
    for (const item of items) {
      const quantity = Number(item?.quantity) || 0
      const pieces = quantity > 0 ? quantity : 1
      const description = item ? `${item.description} ×${pieces}`.slice(0, 400) : null
      const name = (items.length === 1 || !item ? baseName : `${baseName} · ${item.description}`).slice(0, 200)
      const sellPrice = item ? Number(item.total || 0) : Number(quote.total || 0)
      const product = item?.product_id
        ? await db
            .prepare(
              'SELECT id, material_id, weight_g, print_hours, cost_price FROM products WHERE id = ? AND owner_sub = ?',
            )
            .bind(item.product_id, owner)
            .first<{
              id: string
              material_id: string | null
              weight_g: number | null
              print_hours: number | null
              cost_price: number | null
            }>()
        : null
      const productId = product?.id ?? null
      const materialId = product?.material_id ?? null
      const material = materialId ? await materialLabel(db, owner, materialId) : null
      const grams = product ? Number(product.weight_g || 0) * pieces : 0
      const minutes = product ? Number(product.print_hours || 0) * 60 * pieces : 0
      const costPrice = product ? Number(product.cost_price || 0) * pieces : 0
      const jobId = crypto.randomUUID()
      await db
        .prepare(
          'INSERT INTO print_jobs (id, owner_sub, name, description, status, stage, priority, material, material_id, filament_used, print_time, volume_used, final_weight, sell_price, cost_price, customer_name, product_id, partner_id, quote_id, started_at, completed_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(
          jobId,
          owner,
          name,
          description,
          'pending',
          'pending',
          'normal',
          material,
          materialId,
          grams,
          minutes,
          0,
          0,
          sellPrice,
          costPrice,
          customerName,
          productId,
          quote.partner_id,
          quote.id,
          null,
          null,
          now,
          now,
        )
        .run()
      if (productId) {
        await copyProductChecklist(db, owner, productId, jobId, now)
        await copyProductComponents(db, owner, productId, jobId, now, pieces)
      }
      await db
        .prepare(
          'INSERT INTO job_stage_events (id, owner_sub, print_job_id, from_stage, to_stage, entered_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(crypto.randomUUID(), owner, jobId, null, 'pending', now, now)
        .run()
    }
  }

  const productChecklistSelect =
    'SELECT id, product_id, stage, label, position, owner_sub, created_at, updated_at FROM product_checklist_items'
  const jobChecklistSelect =
    'SELECT id, print_job_id, stage, label, done, position, owner_sub, created_at, updated_at FROM job_checklist_items'

  app.get('/api/product-checklist', async (c) => {
    const productId = c.req.query('product_id')
    const db = c.get('db')
    const owner = c.get('user').sub
    const rows = productId
      ? await db
          .prepare(`${productChecklistSelect} WHERE owner_sub = ? AND product_id = ? ORDER BY position ASC, created_at ASC`)
          .bind(owner, productId)
          .all<ProductChecklistItemRow>()
      : await db
          .prepare(`${productChecklistSelect} WHERE owner_sub = ? ORDER BY position ASC, created_at ASC`)
          .bind(owner)
          .all<ProductChecklistItemRow>()
    return c.json({
      product_checklist_items: (rows.results ?? []).map(mapProductChecklistItem),
    })
  })

  app.post('/api/product-checklist', async (c) => {
    const body: any = await c.req.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return c.json({ error: 'Dados inválidos.' }, 400)
    const productId = typeof body.product_id === 'string' ? body.product_id : ''
    const label = typeof body.label === 'string' ? body.label.trim().slice(0, 120) : ''
    if (!productId) return c.json({ error: 'Informe o produto.' }, 400)
    if (!label) return c.json({ error: 'Descreva a tarefa do checklist.' }, 400)
    const db = c.get('db')
    const owner = c.get('user').sub
    const product = await db
      .prepare('SELECT id FROM products WHERE id = ? AND owner_sub = ?')
      .bind(productId, owner)
      .first()
    if (!product) return c.json({ error: 'Produto não encontrado.' }, 404)
    const stage = isJobStage(body.stage) ? body.stage : 'pending'
    const position = Number(body.position ?? 0) || 0
    const now = Date.now()
    const id = crypto.randomUUID()
    await db
      .prepare(
        'INSERT INTO product_checklist_items (id, owner_sub, product_id, stage, label, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .bind(id, owner, productId, stage, label, position, now, now)
      .run()
    return c.json(
      {
        product_checklist_item: mapProductChecklistItem({
          id,
          product_id: productId,
          stage,
          label,
          position,
          owner_sub: owner,
          created_at: now,
          updated_at: now,
        }),
      },
      201,
    )
  })

  app.patch('/api/product-checklist/:id', async (c) => {
    const id = c.req.param('id')
    const body: any = await c.req.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return c.json({ error: 'Dados inválidos.' }, 400)
    const db = c.get('db')
    const owner = c.get('user').sub
    const row = await db
      .prepare(`${productChecklistSelect} WHERE id = ? AND owner_sub = ?`)
      .bind(id, owner)
      .first<ProductChecklistItemRow>()
    if (!row) return c.json({ error: 'Item de checklist não encontrado.' }, 404)
    const label =
      body.label !== undefined ? String(body.label).trim().slice(0, 120) : row.label
    if (!label) return c.json({ error: 'Descreva a tarefa do checklist.' }, 400)
    const stage = isJobStage(body.stage) ? body.stage : row.stage
    const position = body.position !== undefined ? Number(body.position) || 0 : row.position
    await db
      .prepare('UPDATE product_checklist_items SET stage = ?, label = ?, position = ?, updated_at = ? WHERE id = ? AND owner_sub = ?')
      .bind(stage, label, position, Date.now(), id, owner)
      .run()
    return c.json({
      product_checklist_item: mapProductChecklistItem({
        ...row,
        stage,
        label,
        position,
        updated_at: Date.now(),
      }),
    })
  })

  app.delete('/api/product-checklist/:id', async (c) => {
    const id = c.req.param('id')
    const body: any = await c.req.json().catch(() => null)
    const confirmation =
      typeof body?.confirmation === 'string' ? body.confirmation.trim().toLowerCase() : ''
    if (confirmation !== 'apagar')
      return c.json({ error: 'Digite "apagar" para confirmar a exclusão.' }, 400)
    const db = c.get('db')
    await db
      .prepare('DELETE FROM product_checklist_items WHERE id = ? AND owner_sub = ?')
      .bind(id, c.get('user').sub)
      .run()
    return c.json({ ok: true })
  })

  app.get('/api/job-checklist', async (c) => {
    const jobId = c.req.query('print_job_id')
    const db = c.get('db')
    const owner = c.get('user').sub
    const rows = jobId
      ? await db
          .prepare(`${jobChecklistSelect} WHERE owner_sub = ? AND print_job_id = ? ORDER BY position ASC, created_at ASC`)
          .bind(owner, jobId)
          .all<JobChecklistItemRow>()
      : await db
          .prepare(`${jobChecklistSelect} WHERE owner_sub = ? ORDER BY position ASC, created_at ASC`)
          .bind(owner)
          .all<JobChecklistItemRow>()
    return c.json({ job_checklist_items: (rows.results ?? []).map(mapJobChecklistItem) })
  })

  app.patch('/api/job-checklist/:id', async (c) => {
    const id = c.req.param('id')
    const body: any = await c.req.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return c.json({ error: 'Dados inválidos.' }, 400)
    const db = c.get('db')
    const owner = c.get('user').sub
    const row = await db
      .prepare(`${jobChecklistSelect} WHERE id = ? AND owner_sub = ?`)
      .bind(id, owner)
      .first<JobChecklistItemRow>()
    if (!row) return c.json({ error: 'Item de checklist não encontrado.' }, 404)
    const done = body.done !== undefined ? Boolean(body.done) : Boolean(row.done)
    const label =
      body.label !== undefined ? String(body.label).trim().slice(0, 120) || row.label : row.label
    const stage = isJobStage(body.stage) ? body.stage : row.stage
    await db
      .prepare('UPDATE job_checklist_items SET done = ?, label = ?, stage = ?, updated_at = ? WHERE id = ? AND owner_sub = ?')
      .bind(done ? 1 : 0, label, stage, Date.now(), id, owner)
      .run()
    return c.json({ ok: true, done })
  })

  app.delete('/api/job-checklist/:id', async (c) => {
    const id = c.req.param('id')
    const body: any = await c.req.json().catch(() => null)
    const confirmation =
      typeof body?.confirmation === 'string' ? body.confirmation.trim().toLowerCase() : ''
    if (confirmation !== 'apagar')
      return c.json({ error: 'Digite "apagar" para confirmar a exclusão.' }, 400)
    const db = c.get('db')
    await db
      .prepare('DELETE FROM job_checklist_items WHERE id = ? AND owner_sub = ?')
      .bind(id, c.get('user').sub)
      .run()
    return c.json({ ok: true })
  })

  // ---------- Produtos e versões de precificação ----------
  const productSelect =
    'SELECT id, name, sku, description, material_id, production_lot_id, weight_g, print_hours, cost_price, sell_price, margin_pct, current_version, cost_breakdown, active, owner_sub, created_at, updated_at FROM products'

  app.get('/api/products', async (c) => {
    const products = (
      await c
        .get('db')
        .prepare(`${productSelect} WHERE owner_sub = ? ORDER BY active DESC, name COLLATE NOCASE`)
        .bind(c.get('user').sub)
        .all<ProductRow>()
    ).results.map(mapProduct)
    return c.json({ products })
  })

  app.get('/api/product-components', async (c) => {
    const owner = c.get('user').sub
    const productId = c.req.query('product_id')
    const select =
      'SELECT pc.id, pc.product_id, pc.material_id, pc.quantity, pc.position, pc.created_at, pc.updated_at, m.name AS material_name, m.unit AS unit, m.cost_per_unit AS unit_cost FROM product_components pc LEFT JOIN materials m ON m.id = pc.material_id AND m.owner_sub = pc.owner_sub WHERE pc.owner_sub = ?'
    const statement = productId
      ? c
          .get('db')
          .prepare(`${select} AND pc.product_id = ? ORDER BY pc.position ASC, pc.created_at ASC`)
          .bind(owner, productId)
      : c
          .get('db')
          .prepare(`${select} ORDER BY pc.product_id, pc.position ASC, pc.created_at ASC`)
          .bind(owner)
    const product_components = (await statement.all<ProductComponentRow>()).results.map(
      mapProductComponent,
    )
    return c.json({ product_components })
  })

  app.post('/api/products', async (c) => {
    const body: any = await c.req.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return c.json({ error: 'Dados inválidos.' }, 400)
    const name = typeof body.name === 'string' ? body.name.trim() : ''
    if (!name) return c.json({ error: 'Informe o nome do produto.' }, 400)
    const owner = c.get('user').sub
    const db = c.get('db')
    const now = Date.now()
    const id = crypto.randomUUID()
    const versionId = crypto.randomUUID()
    const sku = typeof body.sku === 'string' && body.sku.trim() ? body.sku.trim().slice(0, 40) : null
    const description =
      typeof body.description === 'string' && body.description.trim()
        ? body.description.trim()
        : null
    const materialId =
      typeof body.material_id === 'string' && body.material_id ? body.material_id : null
    const productionLotId =
      typeof body.production_lot_id === 'string' && body.production_lot_id
        ? body.production_lot_id
        : null
    const weightG = Number(body.weight_g ?? 0) || 0
    const printHours = Number(body.print_hours ?? 0) || 0
    const costPrice = Number(body.cost_price ?? 0) || 0
    const sellPrice = Number(body.sell_price ?? 0) || 0
    const marginPct = Number(body.margin_pct ?? 0) || 0
    const inputs = typeof body.inputs === 'string' ? body.inputs : JSON.stringify(body.inputs ?? {})
    const breakdown =
      typeof body.cost_breakdown === 'string'
        ? body.cost_breakdown
        : JSON.stringify(body.cost_breakdown ?? [])
    const label =
      typeof body.version_label === 'string' && body.version_label.trim()
        ? body.version_label.trim()
        : null
    const versionNotes =
      typeof body.version_notes === 'string' && body.version_notes.trim()
        ? body.version_notes.trim()
        : null
    await db.batch([
      db
        .prepare(
          'INSERT INTO products (id, owner_sub, name, sku, description, material_id, production_lot_id, weight_g, print_hours, cost_price, sell_price, margin_pct, current_version, cost_breakdown, active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(
          id,
          owner,
          name,
          sku,
          description,
          materialId,
          productionLotId,
          weightG,
          printHours,
          costPrice,
          sellPrice,
          marginPct,
          1,
          breakdown,
          1,
          now,
          now,
        ),
      db
        .prepare(
          'INSERT INTO product_versions (id, owner_sub, product_id, version, label, notes, inputs, cost_breakdown, cost_price, sell_price, margin_pct, production_lot_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(
          versionId,
          owner,
          id,
          1,
          label,
          versionNotes,
          inputs,
          breakdown,
          costPrice,
          sellPrice,
          marginPct,
          productionLotId,
          now,
        ),
    ])
    await syncProductComponents(db, owner, id, inputs, now)
    return c.json(
      {
        product: mapProduct({
          id,
          name,
          sku,
          description,
          material_id: materialId,
          production_lot_id: productionLotId,
          weight_g: weightG,
          print_hours: printHours,
          cost_price: costPrice,
          sell_price: sellPrice,
          margin_pct: marginPct,
          current_version: 1,
          cost_breakdown: breakdown,
          active: 1,
          owner_sub: owner,
          created_at: now,
          updated_at: now,
        }),
      },
      201,
    )
  })

  app.patch('/api/products/:id', async (c) => {
    const body: any = await c.req.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return c.json({ error: 'Dados inválidos.' }, 400)
    const owner = c.get('user').sub
    const db = c.get('db')
    const id = c.req.param('id')
    const existing = await db
      .prepare('SELECT id FROM products WHERE id = ? AND owner_sub = ?')
      .bind(id, owner)
      .first()
    if (!existing) return c.json({ error: 'Produto não encontrado.' }, 404)
    const updates: string[] = []
    const values: any[] = []
    if (body.name !== undefined) {
      const name = String(body.name).trim()
      if (!name) return c.json({ error: 'Informe o nome do produto.' }, 400)
      updates.push('name = ?')
      values.push(name)
    }
    if (body.sku !== undefined) {
      updates.push('sku = ?')
      values.push(body.sku ? String(body.sku).trim().slice(0, 40) : null)
    }
    if (body.description !== undefined) {
      updates.push('description = ?')
      values.push(body.description ? String(body.description).trim() : null)
    }
    if (body.active !== undefined) {
      updates.push('active = ?')
      values.push(body.active ? 1 : 0)
    }
    if (!updates.length) return c.json({ error: 'Nenhuma alteração informada.' }, 400)
    updates.push('updated_at = ?')
    values.push(Date.now(), id, owner)
    await db
      .prepare(`UPDATE products SET ${updates.join(', ')} WHERE id = ? AND owner_sub = ?`)
      .bind(...values)
      .run()
    const row = (await db.prepare(`${productSelect} WHERE id = ? AND owner_sub = ?`).bind(id, owner).first()) as ProductRow
    return c.json({ product: mapProduct(row) })
  })

  app.delete('/api/products/:id', async (c) => {
    const owner = c.get('user').sub
    const db = c.get('db')
    const id = c.req.param('id')
    const body: any = await c.req.json().catch(() => null)
    const confirmation =
      typeof body?.confirmation === 'string' ? body.confirmation.trim().toLowerCase() : ''
    if (confirmation !== 'apagar')
      return c.json({ error: 'Digite "apagar" para confirmar a exclusão.' }, 400)
    const existing = await db
      .prepare('SELECT id FROM products WHERE id = ? AND owner_sub = ?')
      .bind(id, owner)
      .first()
    if (!existing) return c.json({ error: 'Produto não encontrado.' }, 404)
    await db.batch([
      db.prepare('DELETE FROM product_versions WHERE product_id = ? AND owner_sub = ?').bind(id, owner),
      db.prepare('DELETE FROM product_checklist_items WHERE product_id = ? AND owner_sub = ?').bind(id, owner),
      db.prepare('DELETE FROM product_components WHERE product_id = ? AND owner_sub = ?').bind(id, owner),
      db.prepare('DELETE FROM products WHERE id = ? AND owner_sub = ?').bind(id, owner),
    ])
    return c.json({ ok: true })
  })

  app.get('/api/product-versions', async (c) => {
    const owner = c.get('user').sub
    const productId = c.req.query('product_id')
    const statement = productId
      ? c
          .get('db')
          .prepare(
            'SELECT id, product_id, version, label, notes, inputs, cost_breakdown, cost_price, sell_price, margin_pct, production_lot_id, owner_sub, created_at FROM product_versions WHERE owner_sub = ? AND product_id = ? ORDER BY version DESC',
          )
          .bind(owner, productId)
      : c
          .get('db')
          .prepare(
            'SELECT id, product_id, version, label, notes, inputs, cost_breakdown, cost_price, sell_price, margin_pct, production_lot_id, owner_sub, created_at FROM product_versions WHERE owner_sub = ? ORDER BY created_at DESC',
          )
          .bind(owner)
    const product_versions = (await statement.all<ProductVersionRow>()).results.map(mapProductVersion)
    return c.json({ product_versions })
  })

  app.post('/api/products/:id/versions', async (c) => {
    const body: any = await c.req.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return c.json({ error: 'Dados inválidos.' }, 400)
    const owner = c.get('user').sub
    const db = c.get('db')
    const productId = c.req.param('id')
    const product = await db
      .prepare('SELECT id, current_version FROM products WHERE id = ? AND owner_sub = ?')
      .bind(productId, owner)
      .first<{ id: string; current_version: number }>()
    if (!product) return c.json({ error: 'Produto não encontrado.' }, 404)
    const maxRow = await db
      .prepare('SELECT MAX(version) AS version FROM product_versions WHERE product_id = ? AND owner_sub = ?')
      .bind(productId, owner)
      .first<{ version: number | null }>()
    const nextVersion = Math.max(Number(maxRow?.version ?? 0), product.current_version) + 1
    const weightG = Number(body.weight_g ?? 0) || 0
    const printHours = Number(body.print_hours ?? 0) || 0
    const costPrice = Number(body.cost_price ?? 0) || 0
    const sellPrice = Number(body.sell_price ?? 0) || 0
    const marginPct = Number(body.margin_pct ?? 0) || 0
    const inputs = typeof body.inputs === 'string' ? body.inputs : JSON.stringify(body.inputs ?? {})
    const breakdown =
      typeof body.cost_breakdown === 'string'
        ? body.cost_breakdown
        : JSON.stringify(body.cost_breakdown ?? [])
    const productionLotId =
      typeof body.production_lot_id === 'string' && body.production_lot_id
        ? body.production_lot_id
        : null
    const label =
      typeof body.version_label === 'string' && body.version_label.trim()
        ? body.version_label.trim()
        : null
    const versionNotes =
      typeof body.version_notes === 'string' && body.version_notes.trim()
        ? body.version_notes.trim()
        : null
    // Editar a precificação mantém o filamento do produto quando ele não vem.
    const materialId =
      typeof body.material_id === 'string' && body.material_id ? body.material_id : null
    const now = Date.now()
    const id = crypto.randomUUID()
    await db.batch([
      db
        .prepare(
          'INSERT INTO product_versions (id, owner_sub, product_id, version, label, notes, inputs, cost_breakdown, cost_price, sell_price, margin_pct, production_lot_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(
          id,
          owner,
          productId,
          nextVersion,
          label,
          versionNotes,
          inputs,
          breakdown,
          costPrice,
          sellPrice,
          marginPct,
          productionLotId,
          now,
        ),
      // A new version immediately becomes the price used by jobs and quotes.
      db
        .prepare(
          'UPDATE products SET weight_g = ?, print_hours = ?, cost_price = ?, sell_price = ?, margin_pct = ?, current_version = ?, cost_breakdown = ?, production_lot_id = ?, material_id = COALESCE(?, material_id), updated_at = ? WHERE id = ? AND owner_sub = ?',
        )
        .bind(
          weightG,
          printHours,
          costPrice,
          sellPrice,
          marginPct,
          nextVersion,
          breakdown,
          productionLotId,
          materialId,
          now,
          productId,
          owner,
        ),
    ])
    await syncProductComponents(db, owner, productId, inputs, now)
    return c.json(
      {
        product_version: mapProductVersion({
          id,
          product_id: productId,
          version: nextVersion,
          label,
          notes: versionNotes,
          inputs,
          cost_breakdown: breakdown,
          cost_price: costPrice,
          sell_price: sellPrice,
          margin_pct: marginPct,
          production_lot_id: productionLotId,
          owner_sub: owner,
          created_at: now,
        }),
      },
      201,
    )
  })

  app.post('/api/products/:id/versions/:versionId/activate', async (c) => {
    const owner = c.get('user').sub
    const db = c.get('db')
    const productId = c.req.param('id')
    const version = await db
      .prepare(
        'SELECT id, product_id, version, label, notes, inputs, cost_breakdown, cost_price, sell_price, margin_pct, production_lot_id, owner_sub, created_at FROM product_versions WHERE id = ? AND product_id = ? AND owner_sub = ?',
      )
      .bind(c.req.param('versionId'), productId, owner)
      .first<ProductVersionRow>()
    if (!version) return c.json({ error: 'Versão não encontrada.' }, 404)
    await db
      .prepare(
        'UPDATE products SET cost_price = ?, sell_price = ?, margin_pct = ?, current_version = ?, cost_breakdown = ?, production_lot_id = ?, updated_at = ? WHERE id = ? AND owner_sub = ?',
      )
      .bind(
        version.cost_price,
        version.sell_price,
        version.margin_pct,
        version.version,
        version.cost_breakdown,
        version.production_lot_id,
        Date.now(),
        productId,
        owner,
      )
      .run()
    await syncProductComponents(db, owner, productId, version.inputs, Date.now())
    return c.json({ ok: true })
  })

  app.delete('/api/product-versions/:id', async (c) => {
    const owner = c.get('user').sub
    const db = c.get('db')
    const id = c.req.param('id')
    const body: any = await c.req.json().catch(() => null)
    const confirmation =
      typeof body?.confirmation === 'string' ? body.confirmation.trim().toLowerCase() : ''
    if (confirmation !== 'apagar')
      return c.json({ error: 'Digite "apagar" para confirmar a exclusão.' }, 400)
    const version = await db
      .prepare('SELECT id, product_id, version FROM product_versions WHERE id = ? AND owner_sub = ?')
      .bind(id, owner)
      .first<{ id: string; product_id: string; version: number }>()
    if (!version) return c.json({ error: 'Versão não encontrada.' }, 404)
    const product = await db
      .prepare('SELECT current_version FROM products WHERE id = ? AND owner_sub = ?')
      .bind(version.product_id, owner)
      .first<{ current_version: number }>()
    if (product && product.current_version === version.version)
      return c.json(
        { error: 'A versão vigente não pode ser excluída. Torne outra versão vigente primeiro.' },
        409,
      )
    const total = await db
      .prepare('SELECT COUNT(*) AS total FROM product_versions WHERE product_id = ? AND owner_sub = ?')
      .bind(version.product_id, owner)
      .first<{ total: number }>()
    if (Number(total?.total ?? 0) <= 1)
      return c.json({ error: 'O produto precisa manter pelo menos uma versão.' }, 409)
    await db.prepare('DELETE FROM product_versions WHERE id = ? AND owner_sub = ?').bind(id, owner).run()
    return c.json({ ok: true })
  })

  // ---------- Orçamentos (documento próprio, separado de faturas) ----------
  const quoteStatuses = ['draft', 'sent', 'rejected', 'expired', 'cancelled']
  const quoteCrmStages = ['contact', 'budget', 'negotiation', 'closed', 'producing', 'billed', 'lost']

  app.get('/api/quotes', async (c) => {
    const quotes = (
      await c
        .get('db')
        .prepare(
          'SELECT id, number, partner_id, contact_id, status, crm_stage, issue_date, valid_until, notes, subtotal, total, converted_invoice_id, owner_sub, created_at, updated_at FROM quotes WHERE owner_sub = ? ORDER BY created_at DESC, id DESC',
        )
        .bind(c.get('user').sub)
        .all<QuoteRow>()
    ).results.map(mapQuote)
    return c.json({ quotes })
  })

  app.get('/api/quote-items', async (c) => {
    const owner = c.get('user').sub
    const quoteId = c.req.query('quote_id')
    const statement = quoteId
      ? c
          .get('db')
          .prepare(
            'SELECT id, quote_id, product_id, description, quantity, unit_price, total, owner_sub, created_at, updated_at FROM quote_items WHERE owner_sub = ? AND quote_id = ? ORDER BY created_at ASC',
          )
          .bind(owner, quoteId)
      : c
          .get('db')
          .prepare(
            'SELECT id, quote_id, product_id, description, quantity, unit_price, total, owner_sub, created_at, updated_at FROM quote_items WHERE owner_sub = ? ORDER BY created_at ASC',
          )
          .bind(owner)
    const result = await statement.all<QuoteItemRow>()
    const quote_items = ((result as any).results as any[]).map(mapQuoteItem)
    return c.json({ quote_items })
  })

  // ---------- Anotações do orçamento ----------
  app.get('/api/quote-notes', async (c) => {
    const owner = c.get('user').sub
    const quoteId = c.req.query('quote_id')
    const db = c.get('db')
    const statement = quoteId
      ? db
          .prepare(
            'SELECT id, quote_id, kind, content, owner_sub, created_at FROM quote_notes WHERE owner_sub = ? AND quote_id = ? ORDER BY created_at DESC',
          )
          .bind(owner, quoteId)
      : db
          .prepare(
            'SELECT id, quote_id, kind, content, owner_sub, created_at FROM quote_notes WHERE owner_sub = ? ORDER BY created_at DESC',
          )
          .bind(owner)
    const result = await statement.all<QuoteNoteRow>()
    const quote_notes = ((result as any).results as QuoteNoteRow[]).map(mapQuoteNote)
    return c.json({ quote_notes })
  })

  app.post('/api/quote-notes', async (c) => {
    const body: any = await c.req.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return c.json({ error: 'Dados inválidos.' }, 400)
    const owner = c.get('user').sub
    const db = c.get('db')
    const quoteId = typeof body.quote_id === 'string' ? body.quote_id : ''
    const content = typeof body.content === 'string' ? body.content.trim() : ''
    if (!content) return c.json({ error: 'Escreva a anotação.' }, 400)
    const quote = await db
      .prepare('SELECT id FROM quotes WHERE id = ? AND owner_sub = ?')
      .bind(quoteId, owner)
      .first<{ id: string }>()
    if (!quote) return c.json({ error: 'Orçamento não encontrado.' }, 404)
    const now = Date.now()
    const noteId = crypto.randomUUID()
    // Anotação livre: registra o texto sem mexer na coluna do card.
    await db
      .prepare(
        'INSERT INTO quote_notes (id, owner_sub, quote_id, kind, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .bind(noteId, owner, quoteId, 'note', content, now)
      .run()
    return c.json(
      {
        quote_note: {
          id: noteId,
          quoteId,
          kind: 'note',
          content,
          ownerSub: owner,
          createdAt: now,
        },
      },
      201,
    )
  })

  app.post('/api/quotes', async (c) => {
    const body: any = await c.req.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return c.json({ error: 'Dados inválidos.' }, 400)
    const owner = c.get('user').sub
    const db = c.get('db')
    const companyId = typeof body.partner_id === 'string' && body.partner_id ? body.partner_id : null
    if (companyId) {
      const company = await db
        .prepare('SELECT id FROM partners WHERE id = ? AND owner_sub = ?')
        .bind(companyId, owner)
        .first()
      if (!company) return c.json({ error: 'Cliente não encontrado.' }, 400)
    }
    const rows = (Array.isArray(body.items) ? body.items : [])
      .map((item: any) => {
        const description =
          typeof item?.description === 'string' ? item.description.trim() : ''
        const quantityRaw = Number(item?.quantity ?? 1)
        const unitPriceRaw = Number(item?.unit_price ?? 0)
        return {
          productId:
            typeof item?.product_id === 'string' && item.product_id ? item.product_id : null,
          description,
          quantity: Number.isFinite(quantityRaw) && quantityRaw > 0 ? quantityRaw : 1,
          unitPrice: Number.isFinite(unitPriceRaw) ? unitPriceRaw : 0,
        }
      })
      .filter((item: { description: string }) => item.description)
    const status = quoteStatuses.includes(body.status) ? body.status : 'draft'
    // Rascunho pode nascer vazio: a proposta começa na prospecção.
    if (!rows.length && status !== 'draft')
      return c.json({ error: 'Adicione pelo menos um item ao orçamento.' }, 400)
    const subtotal = rows.reduce(
      (sum: number, item: { quantity: number; unitPrice: number }) =>
        sum + item.quantity * item.unitPrice,
      0,
    )
    const now = Date.now()
    let number =
      typeof body.number === 'string' && body.number.trim()
        ? body.number.trim().toUpperCase().slice(0, 40)
        : ''
    if (!number) {
      const countRow = await db
        .prepare('SELECT COUNT(*) AS total FROM quotes WHERE owner_sub = ?')
        .bind(owner)
        .first<{ total: number }>()
      let seed = Number(countRow?.total ?? 0) + 1
      number = `ORC-${String(seed).padStart(4, '0')}`
      while (
        await db
          .prepare('SELECT id FROM quotes WHERE owner_sub = ? AND number = ? LIMIT 1')
          .bind(owner, number)
          .first()
      ) {
        seed += 1
        number = `ORC-${String(seed).padStart(4, '0')}`
      }
    }
    const validUntil = Number(body.valid_until)
    // Orçamento novo nasce na primeira coluna do pipeline ("Orçamentos").
    const crmStage = quoteCrmStages.includes(body.crm_stage) ? body.crm_stage : 'contact'
    const id = crypto.randomUUID()
    const statements: D1PreparedStatement[] = [
      db
        .prepare(
          'INSERT INTO quotes (id, owner_sub, number, partner_id, contact_id, status, crm_stage, issue_date, valid_until, notes, subtotal, total, converted_invoice_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(
          id,
          owner,
          number,
          companyId,
          typeof body.contact_id === 'string' && body.contact_id ? body.contact_id : null,
          status,
          crmStage,
          now,
          Number.isFinite(validUntil) ? validUntil : null,
          typeof body.notes === 'string' && body.notes.trim() ? body.notes.trim() : null,
          subtotal,
          subtotal,
          null,
          now,
          now,
        ),
    ]
    for (const item of rows) {
      statements.push(
        db
          .prepare(
            'INSERT INTO quote_items (id, owner_sub, quote_id, product_id, description, quantity, unit_price, total, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .bind(
            crypto.randomUUID(),
            owner,
            id,
            item.productId,
            item.description,
            item.quantity,
            item.unitPrice,
            item.quantity * item.unitPrice,
            now,
            now,
          ),
      )
    }
    await db.batch(statements)
    return c.json(
      {
        quote: mapQuote({
          id,
          number,
          partner_id: companyId,
          contact_id: typeof body.contact_id === 'string' && body.contact_id ? body.contact_id : null,
          status,
          crm_stage: crmStage,
          issue_date: now,
          valid_until: Number.isFinite(validUntil) ? validUntil : null,
          notes: typeof body.notes === 'string' && body.notes.trim() ? body.notes.trim() : null,
          subtotal,
          total: subtotal,
          converted_invoice_id: null,
          owner_sub: owner,
          created_at: now,
          updated_at: now,
        }),
      },
      201,
    )
  })

  app.patch('/api/quotes/:id', async (c) => {
    const body: any = await c.req.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return c.json({ error: 'Dados inválidos.' }, 400)
    const owner = c.get('user').sub
    const db = c.get('db')
    const id = c.req.param('id')
    const quote = await db
      .prepare(
        'SELECT id, number, status, crm_stage, partner_id FROM quotes WHERE id = ? AND owner_sub = ?',
      )
      .bind(id, owner)
      .first<{
        id: string
        number: string
        status: string
        crm_stage: string
        partner_id: string | null
      }>()
    if (!quote) return c.json({ error: 'Orçamento não encontrado.' }, 404)
    const updates: string[] = []
    const values: any[] = []
    const now = Date.now()
    if (body.status !== undefined) {
      if (!quoteStatuses.includes(body.status))
        return c.json({ error: 'Status inválido.' }, 400)
      updates.push('status = ?')
      values.push(body.status)
    }
    if (body.crm_stage !== undefined) {
      // Movimentação livre entre colunas (tirar job iniciado da produção pede confirmação).
      if (!quoteCrmStages.includes(body.crm_stage))
        return c.json({ error: 'Fase do CRM inválida.' }, 400)
      updates.push('crm_stage = ?')
      values.push(body.crm_stage)
    } else if (body.status === 'sent' && !['producing', 'billed'].includes(quote.crm_stage)) {
      // Reenviar a proposta de um orçamento em produção não tira o job da fila.
      updates.push('crm_stage = ?')
      values.push('budget')
    } else if (['rejected', 'expired', 'cancelled'].includes(body.status)) {
      updates.push('crm_stage = ?')
      values.push('lost')
    }
    if (body.partner_id !== undefined) {
      const companyId = body.partner_id ? String(body.partner_id) : null
      if (companyId) {
        const company = await db
          .prepare('SELECT id FROM partners WHERE id = ? AND owner_sub = ?')
          .bind(companyId, owner)
          .first()
        if (!company) return c.json({ error: 'Cliente não encontrado.' }, 400)
      }
      updates.push('partner_id = ?')
      values.push(companyId)
    }
    if (body.contact_id !== undefined) {
      const contactId = body.contact_id ? String(body.contact_id) : null
      if (contactId) {
        const contact = await db
          .prepare('SELECT id FROM contacts WHERE id = ? AND owner_sub = ?')
          .bind(contactId, owner)
          .first()
        if (!contact) return c.json({ error: 'Contato não encontrado.' }, 400)
      }
      updates.push('contact_id = ?')
      values.push(contactId)
    }
    if (body.number !== undefined) {
      const number = String(body.number).trim().toUpperCase().slice(0, 40)
      if (!number) return c.json({ error: 'Informe o número do orçamento.' }, 400)
      updates.push('number = ?')
      values.push(number)
    }
    if (body.valid_until !== undefined) {
      const validUntil = Number(body.valid_until)
      updates.push('valid_until = ?')
      values.push(Number.isFinite(validUntil) ? validUntil : null)
    }
    if (body.notes !== undefined) {
      updates.push('notes = ?')
      values.push(body.notes ? String(body.notes).trim() : null)
    }
    const statements: D1PreparedStatement[] = []
    if (Array.isArray(body.items)) {
      const rows = body.items
        .map((item: any) => {
          const description =
            typeof item?.description === 'string' ? item.description.trim() : ''
          const quantityRaw = Number(item?.quantity ?? 1)
          const unitPriceRaw = Number(item?.unit_price ?? 0)
          return {
            productId:
              typeof item?.product_id === 'string' && item.product_id ? item.product_id : null,
            description,
            quantity: Number.isFinite(quantityRaw) && quantityRaw > 0 ? quantityRaw : 1,
            unitPrice: Number.isFinite(unitPriceRaw) ? unitPriceRaw : 0,
          }
        })
        .filter((item: { description: string }) => item.description)
      if (!rows.length && (body.status ?? quote.status) !== 'draft')
        return c.json({ error: 'Adicione pelo menos um item ao orçamento.' }, 400)
      const subtotal = rows.reduce(
        (sum: number, item: { quantity: number; unitPrice: number }) =>
          sum + item.quantity * item.unitPrice,
        0,
      )
      statements.push(db.prepare('DELETE FROM quote_items WHERE quote_id = ? AND owner_sub = ?').bind(id, owner))
      for (const item of rows) {
        statements.push(
          db
            .prepare(
              'INSERT INTO quote_items (id, owner_sub, quote_id, product_id, description, quantity, unit_price, total, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            )
            .bind(
              crypto.randomUUID(),
              owner,
              id,
              item.productId,
              item.description,
              item.quantity,
              item.unitPrice,
              item.quantity * item.unitPrice,
              now,
              now,
            ),
        )
      }
      updates.push('subtotal = ?', 'total = ?')
      values.push(subtotal, subtotal)
    }
    if (!updates.length) return c.json({ error: 'Nenhuma alteração informada.' }, 400)
    // Orçamento que volta de "Produzindo"/"Finalizado" para uma fase anterior
    // (ou é perdido) tira o job da produção. Job ainda em "Pendentes" sai sem
    // perguntar; job já iniciado exige confirmação explícita do usuário.
    const stageIndex = updates.indexOf('crm_stage = ?')
    const nextStage = stageIndex >= 0 ? values[stageIndex] : null
    let jobsToRemove: { id: string; name: string; stage: string | null }[] = []
    if (preProductionCrmStages.includes(nextStage) && productionCrmStages.includes(quote.crm_stage)) {
      jobsToRemove =
        (
          await db
            .prepare(
              'SELECT id, name, stage FROM print_jobs WHERE owner_sub = ? AND quote_id = ? ORDER BY created_at ASC',
            )
            .bind(owner, id)
            .all<{ id: string; name: string; stage: string | null }>()
        ).results ?? []
      const started = jobsToRemove.filter((job) => (job.stage || 'pending') !== 'pending')
      if (started.length && body.remove_production_job !== true)
        return c.json(
          {
            error: 'O job deste orçamento já começou a produção. Confirme para tirá-lo da fila.',
            code: 'production_job_started',
            confirm: await jobRemovalWarning(db, owner, quote.number, started),
          },
          409,
        )
    }
    updates.push('updated_at = ?')
    values.push(now, id, owner)
    statements.push(
      db
        .prepare(`UPDATE quotes SET ${updates.join(', ')} WHERE id = ? AND owner_sub = ?`)
        .bind(...values),
    )
    await db.batch(statements)
    const row = (await db
      .prepare(
        'SELECT id, number, partner_id, contact_id, status, crm_stage, issue_date, valid_until, notes, subtotal, total, converted_invoice_id, owner_sub, created_at, updated_at FROM quotes WHERE id = ? AND owner_sub = ?',
      )
      .bind(id, owner)
      .first()) as QuoteRow
    // Entrar em produção coloca o trabalho na primeira coluna da linha de produção.
    if (row.crm_stage === 'producing' && quote.crm_stage !== 'producing')
      await openProductionCard(db, owner, row, now)
    for (const job of jobsToRemove) await removeJob(db, owner, job.id, now)
    return c.json({ quote: mapQuote(row), removedJobs: jobsToRemove.map((job) => job.id) })
  })

  app.delete('/api/quotes/:id', async (c) => {
    const owner = c.get('user').sub
    const db = c.get('db')
    const id = c.req.param('id')
    const body: any = await c.req.json().catch(() => null)
    const confirmation =
      typeof body?.confirmation === 'string' ? body.confirmation.trim().toLowerCase() : ''
    if (confirmation !== 'apagar')
      return c.json({ error: 'Digite "apagar" para confirmar a exclusão.' }, 400)
    const existing = await db
      .prepare('SELECT id FROM quotes WHERE id = ? AND owner_sub = ?')
      .bind(id, owner)
      .first()
    if (!existing) return c.json({ error: 'Orçamento não encontrado.' }, 404)
    await db.batch([
      db.prepare('DELETE FROM quote_items WHERE quote_id = ? AND owner_sub = ?').bind(id, owner),
      db.prepare('DELETE FROM quotes WHERE id = ? AND owner_sub = ?').bind(id, owner),
    ])
    return c.json({ ok: true })
  })

  app.post('/api/quotes/:id/convert', async (c) => {
    const owner = c.get('user').sub
    const db = c.get('db')
    const id = c.req.param('id')
    const quote = await db
      .prepare(
        'SELECT id, number, partner_id, status, subtotal, total, converted_invoice_id FROM quotes WHERE id = ? AND owner_sub = ?',
      )
      .bind(id, owner)
      .first<{
        id: string
        number: string
        partner_id: string | null
        status: string
        subtotal: number
        total: number
        converted_invoice_id: string | null
      }>()
    if (!quote) return c.json({ error: 'Orçamento não encontrado.' }, 404)
    if (quote.converted_invoice_id)
      return c.json({ error: 'Este orçamento já gerou uma fatura.' }, 409)
    if (!quote.partner_id)
      return c.json(
        { error: 'Vincule o orçamento a um cliente cadastrado antes de gerar a fatura.' },
        400,
      )
    const items = (await db
      .prepare(
        'SELECT id, quote_id, product_id, description, quantity, unit_price, total, owner_sub, created_at, updated_at FROM quote_items WHERE quote_id = ? AND owner_sub = ? ORDER BY created_at ASC',
      )
      .bind(id, owner)
      .all<QuoteItemRow>()).results
    if (!items.length)
      return c.json({ error: 'O orçamento não tem itens para faturar.' }, 400)
    const now = Date.now()
    let number = `FAT-${quote.number}`
    let suffix = 2
    while (
      await db
        .prepare('SELECT id FROM invoices WHERE owner_sub = ? AND number = ? LIMIT 1')
        .bind(owner, number)
        .first()
    ) {
      number = `FAT-${quote.number}-${suffix}`
      suffix += 1
      if (suffix > 99) break
    }
    const invoiceId = crypto.randomUUID()
    const subtotal = items.reduce((sum, item) => sum + Number(item.total), 0)
    const statements: D1PreparedStatement[] = [
      db
        .prepare(
          'INSERT INTO invoices (id, number, partner_id, subtotal, tax_rate, total, status, issue_date, due_date, paid_date, owner_sub, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(
          invoiceId,
          number,
          quote.partner_id,
          subtotal,
          0,
          subtotal,
          'draft',
          now,
          null,
          null,
          owner,
          now,
          now,
        ),
    ]
    for (const item of items) {
      statements.push(
        db
          .prepare(
            'INSERT INTO invoice_items (id, invoice_id, description, quantity, unit_price, total, owner_sub, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .bind(
            crypto.randomUUID(),
            invoiceId,
            item.description,
            item.quantity,
            item.unit_price,
            item.total,
            owner,
            now,
            now,
          ),
      )
    }
    statements.push(
      db
        .prepare("UPDATE quotes SET converted_invoice_id = ?, crm_stage = 'billed', updated_at = ? WHERE id = ? AND owner_sub = ?")
        .bind(invoiceId, now, id, owner),
    )
    await db.batch(statements)
    return c.json({ ok: true, invoice_id: invoiceId, number }, 201)
  })

  // CSV helpers for cash movements (used by per-cash export/import)
  const csvEscape = (value: unknown) => {
    const text = value == null ? '' : String(value)
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
  }
  const exportCashMovementsCsv = (
    movements: {
      id: string
      cashAccountId: string
      type: string
      amount: number
      description: string
      category: string | null
      partyType: string
      partyId: string
      date: number
    }[],
  ) => {
    const header = [
      'ID',
      'Conta',
      'Tipo',
      'Valor',
      'Descrição',
      'Categoria',
      'Tipo Parte',
      'ID Parte',
      'Data',
    ]
    const rows = movements.map((m) =>
      [
        m.id,
        m.cashAccountId,
        m.type,
        m.amount,
        m.description,
        m.category ?? '',
        m.partyType,
        m.partyId,
        m.date,
      ]
        .map(csvEscape)
        .join(','),
    )
    return [header.join(','), ...rows].join('\n')
  }
  const parseCashMovementsCsv = (csvData: string) => {
    const text = csvData.replace(/^﻿/, '')
    const rows: string[][] = []
    let row: string[] = []
    let field = ''
    let quoted = false
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]
      if (quoted) {
        if (ch === '"') {
          if (text[i + 1] === '"') {
            field += '"'
            i++
          } else quoted = false
        } else field += ch
        continue
      }
      if (ch === '"') quoted = true
      else if (ch === ',') {
        row.push(field)
        field = ''
      } else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && text[i + 1] === '\n') i++
        row.push(field)
        field = ''
        rows.push(row)
        row = []
      } else field += ch
    }
    if (field.length || row.length) {
      row.push(field)
      rows.push(row)
    }

    const usable = rows.filter((cells) => cells.some((cell) => cell.trim().length > 0))
    if (usable.length < 2) return [] as any[]

    const header = usable[0].map((h) => h.trim().toLowerCase())
    const idx = (...names: string[]) => header.findIndex((h) => names.includes(h))
    const iId = idx('id')
    const iAccount = idx('conta', 'cash_account_id', 'cashaccountid', 'conta_id', 'id conta')
    const iType = idx('tipo', 'type')
    const iAmount = idx('valor', 'valor (r$)', 'amount')
    const iDesc = idx('descrição', 'descricao', 'description')
    const iCat = idx('categoria', 'category')
    const iPartyType = idx('tipo parte', 'party_type', 'partytype')
    const iPartyId = idx('id parte', 'party_id', 'partyid')
    const iDate = idx('data', 'date')

    const parseAmount = (raw: string) => {
      const cleaned = String(raw).replace(/[R$\s]/g, '')
      if (!cleaned) return Number.NaN
      const lastComma = cleaned.lastIndexOf(',')
      const lastDot = cleaned.lastIndexOf('.')
      const normalized =
        lastComma > lastDot
          ? cleaned.replace(/\./g, '').replace(',', '.')
          : cleaned.replace(/,/g, '')
      return Number(normalized)
    }
    const parseDate = (raw: string) => {
      const value = String(raw).trim()
      if (!value) return Number.NaN
      if (/^\d{10,}$/.test(value)) return Number(value)
      const br = value.match(/^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{4})$/)
      if (br) return new Date(Number(br[3]), Number(br[2]) - 1, Number(br[1]), 12).getTime()
      const iso = value.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/)
      if (iso) return new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]), 12).getTime()
      const parsed = Date.parse(value)
      return Number.isNaN(parsed) ? Number.NaN : parsed
    }
    const parseType = (raw: string) => {
      const value = String(raw).trim().toLowerCase()
      return ['out', 'saida', 'saída', 'despesa', 'debito', 'débito'].includes(value) ? 'out' : 'in'
    }
    const parsePartyType = (raw: string) => {
      const value = String(raw).trim().toLowerCase()
      return ['supplier', 'fornecedor'].includes(value) ? 'supplier' : 'customer'
    }

    return usable.slice(1).map((v) => {
      const pick = (k: number) => (k >= 0 ? (v[k] ?? '').trim() : '')
      return {
        id: pick(iId),
        cashAccountId: pick(iAccount),
        type: parseType(pick(iType)),
        amount: parseAmount(pick(iAmount)),
        description: pick(iDesc),
        category: pick(iCat) || null,
        partyType: parsePartyType(pick(iPartyType)),
        partyId: pick(iPartyId),
        date: parseDate(pick(iDate)),
      }
    })
  }

  // Per-account cash movements export/import (authenticated)
  app.use('/api/export/cash-movements/csv', ownerGuard)
  app.use('/api/import/cash-movements', ownerGuard)

  app.get('/api/export/cash-movements/csv', async (c) => {
    const owner = c.get('user').sub
    const db = c.get('db')
    const accountId = c.req.query('account_id') || c.req.query('cash_account_id')
    let query =
      'SELECT id, cash_account_id, type, amount, description, category, party_type, party_id, date, created_at, updated_at FROM cash_movements WHERE owner_sub = ?'
    const binds: string[] = [owner]
    if (accountId) {
      const account = await db
        .prepare('SELECT id FROM cash_accounts WHERE id = ? AND owner_sub = ?')
        .bind(accountId, owner)
        .first()
      if (!account) return c.json({ error: 'Caixa não encontrado.' }, 404)
      query += ' AND cash_account_id = ?'
      binds.push(accountId)
    }
    query += ' ORDER BY date DESC, created_at DESC, id DESC'
    const movements = (
      await db.prepare(query).bind(...binds).all<CashMovementRow>()
    ).results.map(mapCashMovement)
    const csv = exportCashMovementsCsv(movements)
    const suffix = accountId ? `-conta-${accountId}` : ''
    return c.body(csv, {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="movimentos-caixa${suffix}.csv"`,
      },
    })
  })

  app.post('/api/import/cash-movements', async (c) => {
    const owner = c.get('user').sub
    const db = c.get('db')
    const forcedAccountId = c.req.query('account_id') || c.req.query('cash_account_id')
    if (forcedAccountId) {
      const account = await db
        .prepare('SELECT id FROM cash_accounts WHERE id = ? AND owner_sub = ?')
        .bind(forcedAccountId, owner)
        .first()
      if (!account) return c.json({ error: 'Caixa não encontrado.' }, 404)
    }
    const csvData = await c.req.text()
    const movements = parseCashMovementsCsv(csvData)
    if (!movements.length) return c.json({ error: 'Nenhum lançamento válido encontrado no CSV.' }, 400)

    const fallbackCompany = await db
      .prepare('SELECT id FROM partners WHERE owner_sub = ? ORDER BY created_at ASC, id ASC LIMIT 1')
      .bind(owner)
      .first<{ id: string }>()
    const fallbackSupplier = await db
      .prepare('SELECT id FROM suppliers WHERE owner_sub = ? ORDER BY created_at ASC, id ASC LIMIT 1')
      .bind(owner)
      .first<{ id: string }>()

    const now = Date.now()
    let imported = 0
    let skipped = 0
    const errors: string[] = []
    for (const movement of movements) {
      const cashAccountId = forcedAccountId || String(movement.cashAccountId || '')
      if (!cashAccountId) {
        errors.push('Linha sem caixa (Conta/cash_account_id).')
        continue
      }
      if (!forcedAccountId) {
        const account = await db
          .prepare('SELECT id FROM cash_accounts WHERE id = ? AND owner_sub = ?')
          .bind(cashAccountId, owner)
          .first()
        if (!account) {
          errors.push(`Caixa não encontrado: ${cashAccountId}`)
          continue
        }
      }
      const providedId = String(movement.id || '').trim()
      if (providedId) {
        const existing = await db
          .prepare('SELECT id FROM cash_movements WHERE id = ?')
          .bind(providedId)
          .first()
        if (existing) {
          skipped++
          continue
        }
      }
      const type = movement.type === 'out' ? 'out' : 'in'
      const amount = Number(movement.amount)
      const description = String(movement.description || '').trim()
      if (!description || !Number.isFinite(amount) || amount <= 0) {
        errors.push('Linha inválida (descrição ou valor).')
        continue
      }
      let partyType = movement.partyType === 'supplier' ? 'supplier' : 'customer'
      let partyId = String(movement.partyId || '')
      const partyTable = partyType === 'supplier' ? 'suppliers' : 'partners'
      let party = partyId
        ? await db
            .prepare(`SELECT id FROM ${partyTable} WHERE id = ? AND owner_sub = ?`)
            .bind(partyId, owner)
            .first()
        : null
      if (!party) {
        if (partyType === 'supplier' && fallbackSupplier) {
          partyId = fallbackSupplier.id
          party = fallbackSupplier as any
        } else if (fallbackCompany) {
          partyType = 'customer'
          partyId = fallbackCompany.id
          party = fallbackCompany as any
        } else if (fallbackSupplier) {
          partyType = 'supplier'
          partyId = fallbackSupplier.id
          party = fallbackSupplier as any
        }
      }
      if (!party || !partyId) {
        errors.push('Nenhum cliente/fornecedor disponível para vincular o lançamento.')
        continue
      }
      const date = Number(movement.date)
      const id = providedId || crypto.randomUUID()
      await db
        .prepare(
          'INSERT INTO cash_movements (id, owner_sub, cash_account_id, type, amount, description, category, party_type, party_id, date, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(
          id,
          owner,
          cashAccountId,
          type,
          amount,
          description,
          movement.category || null,
          partyType,
          partyId,
          Number.isFinite(date) ? date : now,
          now,
          now,
        )
        .run()
      imported++
    }
    if (!imported && !skipped)
      return c.json({ error: 'Não foi possível importar lançamentos.', details: errors.slice(0, 10) }, 400)
    return c.json({ imported, skipped, errors: errors.slice(0, 10) })
  })

  registerAiRoutes(app, authenticate)
  registerPricingRoutes(app, authenticate)
  registerPayableRoutes(app)

  app.notFound((c) =>
    c.req.path === '/api' || c.req.path.startsWith('/api/')
      ? c.json({ error: 'Endpoint not found.' }, 404)
      : c.env.ASSETS.fetch(c.req.raw),
  )
  app.onError((error, c) => {
    console.error('[api]', error)
    return c.json({ error: 'Something went wrong. Please try again.' }, 500)
  })
  return app
}

