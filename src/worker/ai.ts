import { isSameOriginRequest } from '@freebuff/auth'
import type { FreebuffUser } from '@freebuff/auth'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { appOrigin, type Env } from './auth'
import { ensureSchema } from './db'

export type Authenticate = (request: Request, env: Env) => Promise<FreebuffUser | null>

export type AppContext = {
  Bindings: Env
  Variables: { user: FreebuffUser; db: D1Database }
}

type Row = Record<string, any>

type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string }

type AiSettings = {
  preset: string
  transport: 'server' | 'browser'
  baseUrl: string
  model: string
  apiKey: string | null
}

export const PRESETS = ['ollama', 'lmstudio', 'openai', 'groq', 'openrouter', 'custom'] as const

const DEFAULT_SETTINGS: AiSettings = {
  preset: 'ollama',
  transport: 'server',
  baseUrl: 'http://localhost:11434/v1',
  model: 'llama3.1',
  apiKey: null,
}

const PAID_STATUS = ['paid', 'paga', 'pago']
const DRAFT_STATUS = ['draft', 'rascunho']

/* ------------------------------------------------------------------ *
 * Small formatting helpers (deterministic, no locale dependency)
 * ------------------------------------------------------------------ */

const pad = (value: number) => String(value).padStart(2, '0')

const day = (value: unknown) => {
  const stamp = Number(value)
  if (!Number.isFinite(stamp) || stamp <= 0) return '—'
  const date = new Date(stamp)
  return `${pad(date.getUTCDate())}/${pad(date.getUTCMonth() + 1)}/${date.getUTCFullYear()}`
}

const money = (value: unknown) => {
  const amount = Number(value) || 0
  const [whole, cents] = Math.abs(amount).toFixed(2).split('.')
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, '.')
  return `R$ ${amount < 0 ? '-' : ''}${grouped},${cents}`
}

const num = (value: unknown) => {
  const amount = Number(value) || 0
  return String(Math.round(amount * 100) / 100)
}

const daysSince = (stamp: number, now: number) =>
  Math.floor((now - stamp) / 86_400_000)

const invoiceIsPaid = (status: unknown) => PAID_STATUS.includes(String(status).toLowerCase())
const invoiceIsDraft = (status: unknown) => DRAFT_STATUS.includes(String(status).toLowerCase())
const invoiceIsOverdue = (invoice: Row, now: number) =>
  !invoiceIsPaid(invoice.status) &&
  !invoiceIsDraft(invoice.status) &&
  Boolean(invoice.due_date) &&
  Number(invoice.due_date) < now

const jobTone = (status: unknown) => {
  const value = String(status).toLowerCase()
  if (['completed', 'concluído', 'concluido', 'done'].includes(value)) return 'done'
  if (['printing', 'imprimindo', 'in_progress'].includes(value)) return 'printing'
  if (['failed', 'falhou', 'error'].includes(value)) return 'failed'
  return 'queued'
}

/* ------------------------------------------------------------------ *
 * Live snapshot of every module for the current owner
 * ------------------------------------------------------------------ */

export async function buildSnapshot(db: D1Database, ownerSub: string): Promise<string> {
  const now = Date.now()
  const query = async (sql: string, ...params: unknown[]): Promise<Row[]> => {
    const result = await db.prepare(sql).bind(...params).all<Row>()
    return (result.results ?? []) as Row[]
  }

  const [companies, contacts, deals, invoices, expenses, materials, jobs, logs, suppliers, accounts, movements, recurring] =
    await Promise.all([
      query('SELECT id, name, description FROM partners WHERE owner_sub = ? ORDER BY name LIMIT 80', ownerSub),
      query(
        'SELECT first_name, last_name, email, role, partner_id FROM contacts WHERE owner_sub = ? ORDER BY created_at DESC LIMIT 80',
        ownerSub,
      ),
      query(
        'SELECT title, value, stage, probability, closing_date FROM deals WHERE owner_sub = ? ORDER BY value DESC LIMIT 80',
        ownerSub,
      ),
      query(
        'SELECT number, partner_id, total, status, issue_date, due_date, paid_date FROM invoices WHERE owner_sub = ? ORDER BY issue_date DESC LIMIT 300',
        ownerSub,
      ),
      query(
        'SELECT description, amount, category, date FROM expenses WHERE owner_sub = ? ORDER BY date DESC LIMIT 120',
        ownerSub,
      ),
      query(
        'SELECT name, unit, current_stock, minimum_stock, maximum_stock, cost_per_unit, supplier, reorder_point, location FROM materials WHERE owner_sub = ? ORDER BY current_stock ASC LIMIT 100',
        ownerSub,
      ),
      query(
        'SELECT name, status, priority, material, filament_used, print_time, final_weight, sell_price, cost_price, customer_name, created_at, completed_at FROM print_jobs WHERE owner_sub = ? ORDER BY created_at DESC LIMIT 120',
        ownerSub,
      ),
      query(
        'SELECT weight_used, duration_minutes, success, notes, created_at FROM production_logs WHERE owner_sub = ? ORDER BY created_at DESC LIMIT 60',
        ownerSub,
      ),
      query(
        'SELECT id, name, contact_person, payment_terms FROM suppliers WHERE owner_sub = ? ORDER BY name LIMIT 60',
        ownerSub,
      ),
      query(
        `SELECT a.id, a.name, a.opening_balance,
           COALESCE(SUM(CASE WHEN m.type = 'in' THEN m.amount WHEN m.type = 'out' THEN -m.amount ELSE 0 END), 0) AS movement_total
         FROM cash_accounts a
         LEFT JOIN cash_movements m ON m.cash_account_id = a.id AND m.owner_sub = a.owner_sub
         WHERE a.owner_sub = ?
         GROUP BY a.id
         ORDER BY a.name`,
        ownerSub,
      ),
      query(
        'SELECT type, amount, description, category, party_type, party_id, cash_account_id, date FROM cash_movements WHERE owner_sub = ? ORDER BY date DESC, created_at DESC LIMIT 40',
        ownerSub,
      ),
      query(
        'SELECT name, partner_id, amount, due_day, start_month, active FROM recurring_invoices WHERE owner_sub = ? ORDER BY name LIMIT 40',
        ownerSub,
      ),
    ])

  const companyName = new Map<string, string>()
  for (const company of companies) companyName.set(String(company.id), String(company.name))
  const supplierName = new Map<string, string>()
  for (const supplier of suppliers) supplierName.set(String(supplier.id), String(supplier.name))
  const accountName = new Map<string, string>()
  for (const account of accounts) accountName.set(String(account.id), String(account.name))

  const nameOf = (id: unknown) => (id ? companyName.get(String(id)) ?? 'cliente removido' : 'sem cliente')

  const lines: string[] = []
  const section = (title: string) => {
    lines.push('', `### ${title}`)
  }
  const item = (text: string) => lines.push(`- ${text}`)

  lines.push(`AGORA: ${day(now)} ${pad(new Date(now).getUTCHours())}:${pad(new Date(now).getUTCMinutes())} UTC`)

  /* ------------------------------ Financeiro ------------------------------ */
  const paid = invoices.filter((invoice) => invoiceIsPaid(invoice.status))
  const drafts = invoices.filter((invoice) => invoiceIsDraft(invoice.status))
  const overdue = invoices.filter((invoice) => invoiceIsOverdue(invoice, now))
  const open = invoices.filter(
    (invoice) => !invoiceIsPaid(invoice.status) && !invoiceIsDraft(invoice.status),
  )
  const upcoming = open
    .filter((invoice) => !invoiceIsOverdue(invoice, now))
    .sort((a, b) => Number(a.due_date ?? 0) - Number(b.due_date ?? 0))
  const sum = (rows: Row[], key: string) => rows.reduce((total, row) => total + (Number(row[key]) || 0), 0)

  section('FINANCEIRO · FATURAS')
  if (!invoices.length) item('Nenhuma fatura cadastrada.')
  else {
    item(
      `Total: ${invoices.length} faturas · ${money(sum(invoices, 'total'))} · ` +
        `pagas ${paid.length} (${money(sum(paid, 'total'))}) · ` +
        `em aberto ${open.length} (${money(sum(open, 'total'))}) · ` +
        `vencidas ${overdue.length} (${money(sum(overdue, 'total'))}) · ` +
        `rascunhos ${drafts.length}`,
    )
    if (paid.length) item(`Ticket médio pago: ${money(sum(paid, 'total') / paid.length)}`)
    if (overdue.length) {
      lines.push('Vencidas:')
      for (const invoice of overdue.sort((a, b) => Number(a.due_date) - Number(b.due_date)).slice(0, 15))
        item(
          `#${invoice.number} · ${nameOf(invoice.partner_id)} · ${money(invoice.total)} · venceu ${day(invoice.due_date)} (${daysSince(Number(invoice.due_date), now)} dias de atraso)`,
        )
    }
    if (upcoming.length) {
      lines.push('A vencer:')
      for (const invoice of upcoming.slice(0, 15))
        item(
          `#${invoice.number} · ${nameOf(invoice.partner_id)} · ${money(invoice.total)} · vence ${day(invoice.due_date)}`,
        )
    }
    const byClient = new Map<string, { total: number; count: number }>()
    for (const invoice of open) {
      const key = nameOf(invoice.partner_id)
      const current = byClient.get(key) ?? { total: 0, count: 0 }
      byClient.set(key, { total: current.total + (Number(invoice.total) || 0), count: current.count + 1 })
    }
    const topClients = [...byClient.entries()].sort((a, b) => b[1].total - a[1].total).slice(0, 6)
    if (topClients.length) {
      lines.push('Maiores saldos a receber:')
      for (const [name, value] of topClients) item(`${name}: ${money(value.total)} em ${value.count} fatura(s)`)
    }
  }

  section('FINANCEIRO · DESPESAS')
  const since90 = now - 90 * 86_400_000
  const recentExpenses = expenses.filter((expense) => Number(expense.date) >= since90)
  if (!expenses.length) item('Nenhuma despesa cadastrada.')
  else {
    item(`Últimos 90 dias: ${money(sum(recentExpenses, 'amount'))} em ${recentExpenses.length} lançamentos`)
    const byCategory = new Map<string, number>()
    for (const expense of recentExpenses)
      byCategory.set(
        String(expense.category || 'sem categoria'),
        (byCategory.get(String(expense.category || 'sem categoria')) ?? 0) + (Number(expense.amount) || 0),
      )
    for (const [category, value] of [...byCategory.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10))
      item(`${category}: ${money(value)}`)
    lines.push('Despesas recentes:')
    for (const expense of expenses.slice(0, 10))
      item(`${day(expense.date)} · ${expense.description} · ${money(expense.amount)} · ${expense.category || 'sem categoria'}`)
  }

  section('FINANCEIRO · CAIXAS E MOVIMENTAÇÕES')
  if (!accounts.length) item('Nenhum caixa cadastrado.')
  else {
    let balance = 0
    for (const account of accounts) {
      const value = (Number(account.opening_balance) || 0) + (Number(account.movement_total) || 0)
      balance += value
      item(`${account.name}: saldo ${money(value)} (inicial ${money(account.opening_balance)})`)
    }
    item(`Saldo consolidado: ${money(balance)}`)
  }
  if (movements.length) {
    const inflow = movements.filter((movement) => movement.type === 'in')
    const outflow = movements.filter((movement) => movement.type === 'out')
    item(
      `Últimas ${movements.length} movimentações: entradas ${money(sum(inflow, 'amount'))}, saídas ${money(sum(outflow, 'amount'))}`,
    )
    lines.push('Movimentações recentes:')
    for (const movement of movements.slice(0, 12))
      item(
        `${day(movement.date)} · ${movement.type === 'in' ? 'entrada' : 'saída'} ${money(movement.amount)} · ${movement.description} · ` +
          `${movement.party_type === 'supplier' ? 'fornecedor' : 'cliente'} ${(movement.party_type === 'supplier' ? supplierName : companyName).get(String(movement.party_id)) ?? 'removido'} · ` +
          `caixa ${accountName.get(String(movement.cash_account_id)) ?? '—'}`,
      )
  }

  section('CRM')
  item(`Empresas/clientes: ${companies.length} · contatos: ${contacts.length} · negócios: ${deals.length}`)
  for (const company of companies.slice(0, 20))
    item(`Empresa: ${company.name}${company.description ? ` — ${company.description}` : ''}`)
  const openDeals = deals.filter(
    (deal) => !['won', 'ganho', 'closed', 'lost', 'perdido'].includes(String(deal.stage).toLowerCase()),
  )
  item(`Pipeline aberto: ${money(sum(openDeals, 'value'))} em ${openDeals.length} negócio(s)`)
  const byStage = new Map<string, { total: number; count: number }>()
  for (const deal of openDeals) {
    const key = String(deal.stage)
    const current = byStage.get(key) ?? { total: 0, count: 0 }
    byStage.set(key, { total: current.total + (Number(deal.value) || 0), count: current.count + 1 })
  }
  for (const [stage, value] of [...byStage.entries()].sort((a, b) => b[1].total - a[1].total))
    item(`Etapa ${stage}: ${value.count} negócio(s) · ${money(value.total)}`)
  for (const deal of deals.slice(0, 12))
    item(
      `Negócio: ${deal.title} · ${money(deal.value)} · etapa ${deal.stage} · ${num(deal.probability)}% · fecha ${day(deal.closing_date)}`,
    )
  for (const contact of contacts.slice(0, 10))
    item(
      `Contato: ${[contact.first_name, contact.last_name].filter(Boolean).join(' ')}` +
        `${contact.role ? ` (${contact.role})` : ''}${contact.email ? ` · ${contact.email}` : ''}` +
        `${contact.partner_id ? ` · ${companyName.get(String(contact.partner_id)) ?? '—'}` : ''}`,
    )

  section('PRODUÇÃO')
  const done = jobs.filter((job) => jobTone(job.status) === 'done')
  const printing = jobs.filter((job) => jobTone(job.status) === 'printing')
  const failed = jobs.filter((job) => jobTone(job.status) === 'failed')
  const queued = jobs.filter((job) => jobTone(job.status) === 'queued')
  item(
    `Jobs: ${jobs.length} · na fila ${queued.length} · imprimindo ${printing.length} · concluídos ${done.length} · falhas ${failed.length}`,
  )
  if (jobs.length) {
    item(
      `Receita dos concluídos: ${money(sum(done, 'sell_price'))} · custo ${money(sum(done, 'cost_price'))} · ` +
        `margem ${money(sum(done, 'sell_price') - sum(done, 'cost_price'))} · filamento total ${num(sum(jobs, 'filament_used'))} g`,
    )
    const active = [...printing, ...queued].slice(0, 15)
    if (active.length) {
      lines.push('Em andamento / fila:')
      for (const job of active)
        item(
          `${job.name} · ${job.status} · prioridade ${job.priority} · ${job.material || 'material não informado'} · ` +
            `${num(job.filament_used)} g · ${job.customer_name ? `cliente ${job.customer_name}` : 'sem cliente'}`,
        )
    }
    if (done.length) {
      lines.push('Concluídos recentes:')
      for (const job of done.slice(0, 10))
        item(
          `${job.name} · ${job.material || 'material não informado'} · ${num(job.final_weight)} g · venda ${money(job.sell_price)} · custo ${money(job.cost_price)} · ${day(job.completed_at ?? job.created_at)}`,
        )
    }
    if (failed.length) {
      lines.push('Falhas:')
      for (const job of failed.slice(0, 8)) item(`${job.name} · ${job.material || '—'} · criado ${day(job.created_at)}`)
    }
  }
  if (logs.length) {
    const successes = logs.filter((log) => Number(log.success) === 1).length
    item(
      `Logs de produção: ${logs.length} registros · ${Math.round((successes / logs.length) * 100)}% de sucesso · ` +
        `${num(sum(logs, 'weight_used'))} g consumidos · ${num(sum(logs, 'duration_minutes'))} minutos`,
    )
  }

  section('ESTOQUE')
  if (!materials.length) item('Nenhum material cadastrado.')
  else {
    const stockValue = materials.reduce(
      (total, material) => total + (Number(material.current_stock) || 0) * (Number(material.cost_per_unit) || 0),
      0,
    )
    item(`Materiais: ${materials.length} · valor imobilizado ${money(stockValue)}`)
    for (const material of materials) {
      const low = Number(material.current_stock) <= Number(material.minimum_stock)
      item(
        `${material.name}: ${num(material.current_stock)} ${material.unit} ` +
          `(mínimo ${num(material.minimum_stock)}, máximo ${material.maximum_stock ? num(material.maximum_stock) : '—'}) · ` +
          `custo ${money(material.cost_per_unit)}/${material.unit} · fornecedor ${material.supplier || '—'} · ` +
          `ponto de pedido ${num(material.reorder_point)}${low ? ' · ABAIXO DO MÍNIMO' : ''}`,
      )
    }
    const low = materials.filter((material) => Number(material.current_stock) <= Number(material.minimum_stock))
    if (low.length) item(`Reposição necessária: ${low.map((material) => material.name).join(', ')}`)
  }
  if (suppliers.length) {
    lines.push('Fornecedores:')
    for (const supplier of suppliers.slice(0, 15))
      item(`${supplier.name}${supplier.contact_person ? ` · ${supplier.contact_person}` : ''}${supplier.payment_terms ? ` · ${supplier.payment_terms}` : ''}`)
  }

  section('FATURAS RECORRENTES')
  if (!recurring.length) item('Nenhum modelo recorrente cadastrado.')
  else
    for (const model of recurring)
      item(
        `${model.name} · ${companyName.get(String(model.partner_id)) ?? 'cliente removido'} · ${money(model.amount)} · ` +
          `vencimento dia ${model.due_day} · início ${model.start_month} · ${Number(model.active) ? 'ativa' : 'inativa'}`,
      )

  if (!invoices.length && !jobs.length && !materials.length && !companies.length)
    lines.push('', 'O workspace ainda está vazio: informe ao usuário que não há dados para analisar e sugira começar pelo cadastro de clientes, faturas e materiais.')

  return lines.join('\n')
}

/* ------------------------------------------------------------------ *
 * Provider call (OpenAI-compatible: Ollama, LM Studio, OpenAI, Groq…)
 * ------------------------------------------------------------------ */

class AiError extends Error {}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '[::1]', '::1', 'host.docker.internal'])

function isLocalBaseUrl(baseUrl: string) {
  try {
    const host = new URL(baseUrl).hostname
    return LOCAL_HOSTS.has(host) || host.endsWith('.local')
  } catch {
    return false
  }
}

function providerError(status: number, raw: string, settings: AiSettings) {
  const detail = raw.replace(/\s+/g, ' ').slice(0, 240)
  if (status === 401 || status === 403)
    return `O provedor recusou a chave de API (${status}). Confira a chave em Configurações.`
  if (status === 404)
    return `Endpoint ou modelo não encontrado (404). Confira a URL base (deve terminar em /v1) e o modelo "${settings.model}".`
  if (status === 429) return 'O provedor limitou as requisições (429). Tente novamente em instantes.'
  if (status === 400) return `O provedor recusou a requisição (400). ${detail}`
  return `O provedor respondeu ${status}. ${detail}`
}

function networkError(settings: AiSettings, error: unknown) {
  const reason = error instanceof Error ? error.message : String(error)
  const timeout = reason.toLowerCase().includes('timeout') || reason.includes('aborted')
  const where = isLocalBaseUrl(settings.baseUrl)
    ? ' Endereços locais só são alcançáveis quando o servidor roda nesta máquina; em um site publicado use a opção "Neste navegador".'
    : ''
  return timeout
    ? `O provedor demorou mais de 2 minutos para responder. Tente um modelo menor ou mais rápido.${where}`
    : `Não foi possível conectar em ${settings.baseUrl}. Verifique se o serviço está no ar e se a URL base termina em /v1.${where}`
}

async function providerRequest(settings: AiSettings, messages: ChatMessage[], stream: boolean) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (settings.apiKey) headers.Authorization = `Bearer ${settings.apiKey}`
  let response: Response
  try {
    response = await fetch(`${settings.baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: settings.model,
        messages,
        temperature: 0.2,
        max_tokens: 1000,
        stream,
      }),
      // Local models on CPU can take a while to answer a full snapshot.
      signal: AbortSignal.timeout(120_000),
    })
  } catch (error) {
    throw new AiError(networkError(settings, error))
  }
  if (!response.ok) throw new AiError(providerError(response.status, await response.text(), settings))
  return response
}

function messageText(parsed: any): string {
  const content = parsed?.choices?.[0]?.message?.content
  if (typeof content === 'string' && content.trim()) return content.trim()
  if (Array.isArray(content)) {
    const joined = content.map((part: any) => part?.text ?? '').join('').trim()
    if (joined) return joined
  }
  // Ollama's native shape, in case someone points the base URL at the daemon root.
  const native = parsed?.message?.content
  return typeof native === 'string' ? native.trim() : ''
}

/** One `data:` line of an SSE stream, as plain text. */
function deltaFromLine(line: string): string {
  const trimmed = line.trim()
  if (!trimmed.startsWith('data:')) return ''
  const data = trimmed.slice(5).trim()
  if (!data || data === '[DONE]') return ''
  try {
    const parsed = JSON.parse(data)
    const delta =
      parsed?.choices?.[0]?.delta?.content ??
      parsed?.choices?.[0]?.message?.content ??
      parsed?.message?.content ??
      parsed?.response ??
      ''
    if (typeof delta === 'string') return delta
    if (Array.isArray(delta)) return delta.map((part: any) => part?.text ?? '').join('')
  } catch {
    // A partial JSON line; the next chunk completes it.
  }
  return ''
}

function singleChunk(text: string): ReadableStream<Uint8Array> {
  return new Response(text).body as ReadableStream<Uint8Array>
}

async function complete(settings: AiSettings, messages: ChatMessage[]) {
  const response = await providerRequest(settings, messages, false)
  let parsed: any
  try {
    parsed = JSON.parse(await response.text())
  } catch {
    throw new AiError('O provedor respondeu em um formato inesperado. Confira a URL base (deve terminar em /v1).')
  }
  const text = messageText(parsed)
  if (!text) throw new AiError('O provedor não devolveu texto. Confira se o modelo está carregado.')
  return { reply: text, model: typeof parsed?.model === 'string' ? parsed.model : settings.model }
}

/** Streams the provider's deltas as plain text, so the panel fills in as it types. */
async function streamingCompletion(
  settings: AiSettings,
  messages: ChatMessage[],
): Promise<ReadableStream<Uint8Array>> {
  const response = await providerRequest(settings, messages, true)
  const contentType = response.headers.get('content-type') ?? ''
  if (contentType.includes('application/json') || !response.body) {
    // Providers that ignore `stream: true` still answer, just all at once.
    const raw = await response.text()
    let parsed: any
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new AiError('O provedor respondeu em um formato inesperado. Confira a URL base (deve terminar em /v1).')
    }
    const text = messageText(parsed)
    if (!text) throw new AiError('O provedor não devolveu texto. Confira se o modelo está carregado.')
    return singleChunk(text)
  }
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  const reader = response.body.getReader()
  let buffer = ''
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) {
            const tail = deltaFromLine(buffer.trim())
            if (tail) controller.enqueue(encoder.encode(tail))
            controller.close()
            return
          }
          buffer += decoder.decode(value, { stream: true })
          const lines = buffer.split('\n')
          buffer = lines.pop() ?? ''
          let out = ''
          for (const line of lines) out += deltaFromLine(line)
          if (out) {
            controller.enqueue(encoder.encode(out))
            return
          }
        }
      } catch {
        // The connection dropped mid-answer: keep what was already sent.
        controller.close()
      }
    },
    cancel(reason) {
      void reader.cancel(reason)
    },
  })
}

/* ------------------------------------------------------------------ *
 * Prompt assembly
 * ------------------------------------------------------------------ */

const SYSTEM_PROMPT = `Você é o assistente de IA do Filamenta, um ERP para empresas de impressão 3D.
Responda em português do Brasil, com objetividade e foco em decisão.

Regras:
- Use apenas os dados do snapshot abaixo, que é gerado a cada mensagem com o estado atual do sistema.
- Se um dado não estiver no snapshot, diga que não há registro — nunca invente números, clientes ou datas.
- Cite valores em reais, nomes de clientes, números de fatura e prazos exatos.
- Prefira listas curtas (até 6 itens) e frases diretas; use títulos em negrito quando ajudar.
- Termine com ações concretas e priorizadas, citando apenas registros que aparecem no snapshot (nunca invente números de fatura, clientes ou materiais).
- Você é somente leitura: não altera dados, apenas analisa, explica e recomenda.
- Quando o usuário pedir comparações ou tendências, calcule a partir dos registros disponíveis e diga o período considerado.`

function sanitizeHistory(input: unknown): ChatMessage[] {
  if (!Array.isArray(input)) return []
  return input
    .filter(
      (message): message is ChatMessage =>
        Boolean(message) &&
        (message.role === 'user' || message.role === 'assistant') &&
        typeof message.content === 'string',
    )
    .slice(-12)
    .map((message) => ({ role: message.role, content: message.content.slice(0, 4000) }))
}

async function buildMessages(db: D1Database, ownerSub: string, history: unknown) {
  const now = Date.now()
  const snapshot = await buildSnapshot(db, ownerSub)
  const messages: ChatMessage[] = [
    { role: 'system', content: `${SYSTEM_PROMPT}\n\nSNAPSHOT DO SISTEMA\n${snapshot}` },
    ...sanitizeHistory(history),
  ]
  return { messages, snapshotAt: now }
}

/* ------------------------------------------------------------------ *
 * Settings persistence
 * ------------------------------------------------------------------ */

function normalizeBaseUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed) return null
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (url.hostname === '169.254.169.254' || url.hostname === 'metadata.google.internal') return null
  return trimmed
}

async function readSettings(db: D1Database, ownerSub: string): Promise<AiSettings | null> {
  const row = await db
    .prepare('SELECT preset, transport, base_url, model, api_key FROM ai_settings WHERE owner_sub = ?')
    .bind(ownerSub)
    .first<Row>()
  if (!row) return null
  return {
    preset: String(row.preset || 'custom'),
    transport: row.transport === 'browser' ? 'browser' : 'server',
    baseUrl: String(row.base_url || DEFAULT_SETTINGS.baseUrl),
    model: String(row.model || DEFAULT_SETTINGS.model),
    apiKey: row.api_key ? String(row.api_key) : null,
  }
}

const publicSettings = (settings: AiSettings, configured: boolean) => ({
  preset: settings.preset,
  transport: settings.transport,
  baseUrl: settings.baseUrl,
  model: settings.model,
  hasKey: Boolean(settings.apiKey),
  configured,
})

/* ------------------------------------------------------------------ *
 * Routes
 * ------------------------------------------------------------------ */

export function registerAiRoutes(app: Hono<AppContext>, authenticate: Authenticate) {
  // Chat payloads carry conversation history, so they get their own limit.
  app.use(
    '/api/ai/*',
    bodyLimit({
      maxSize: 128 * 1024,
      onError: (c) => c.json({ error: 'A conversa é grande demais. Envie uma pergunta menor.' }, 413),
    }),
  )

  app.use('/api/ai/*', async (c, next) => {
    const user = await authenticate(c.req.raw, c.env)
    if (!user) return c.json({ error: 'Sign in required.' }, 401)
    if (!['GET', 'HEAD'].includes(c.req.method)) {
      const origin = appOrigin(c.req.raw, c.env)
      if (!origin || !isSameOriginRequest(c.req.raw, origin))
        return c.json({ error: 'Cross-origin request refused.' }, 403)
    }
    if (!c.env.DB)
      return c.json({ error: 'This app is still being set up. Please try again later.' }, 503)
    await ensureSchema(c.env.DB)
    c.set('user', user)
    c.set('db', c.env.DB)
    await next()
  })

  app.get('/api/ai/settings', async (c) => {
    const settings = await readSettings(c.get('db'), c.get('user').sub)
    return c.json({ settings: publicSettings(settings ?? DEFAULT_SETTINGS, Boolean(settings)) })
  })

  app.put('/api/ai/settings', async (c) => {
    const body: any = await c.req.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return c.json({ error: 'Dados inválidos.' }, 400)
    const baseUrl = normalizeBaseUrl(body.baseUrl)
    if (!baseUrl)
      return c.json({ error: 'Informe uma URL base http(s) válida, terminando em /v1.' }, 400)
    const model = typeof body.model === 'string' ? body.model.trim() : ''
    if (!model) return c.json({ error: 'Informe o nome do modelo.' }, 400)
    if (model.length > 120) return c.json({ error: 'O nome do modelo é longo demais.' }, 400)
    const preset = PRESETS.includes(body.preset) ? body.preset : 'custom'
    const transport = body.transport === 'browser' ? 'browser' : 'server'
    const owner = c.get('user').sub
    const db = c.get('db')
    const existing = await readSettings(db, owner)
    let apiKey = existing?.apiKey ?? null
    if (typeof body.apiKey === 'string' && body.apiKey.trim()) apiKey = body.apiKey.trim().slice(0, 500)
    else if (body.clearKey === true) apiKey = null
    const now = Date.now()
    await db
      .prepare(
        `INSERT INTO ai_settings (owner_sub, preset, transport, base_url, model, api_key, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner_sub) DO UPDATE SET
           preset = excluded.preset,
           transport = excluded.transport,
           base_url = excluded.base_url,
           model = excluded.model,
           api_key = excluded.api_key,
           updated_at = excluded.updated_at`,
      )
      .bind(owner, preset, transport, baseUrl, model, apiKey, now)
      .run()
    const settings = await readSettings(db, owner)
    return c.json({ settings: publicSettings(settings ?? DEFAULT_SETTINGS, true) })
  })

  // The snapshot that powers the answer, so a browser-side call uses identical context.
  app.post('/api/ai/context', async (c) => {
    const body: any = await c.req.json().catch(() => null)
    const { messages, snapshotAt } = await buildMessages(
      c.get('db'),
      c.get('user').sub,
      body?.messages,
    )
    return c.json({ messages, snapshotAt })
  })

  app.post('/api/ai/chat', async (c) => {
    const body: any = await c.req.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return c.json({ error: 'Dados inválidos.' }, 400)
    const history = sanitizeHistory(body.messages)
    if (!history.length || history[history.length - 1]!.role !== 'user')
      return c.json({ error: 'Envie uma pergunta para o assistente.' }, 400)
    const settings = await readSettings(c.get('db'), c.get('user').sub)
    if (!settings)
      return c.json(
        { error: 'Conecte uma LLM em Configurações antes de conversar com o assistente.' },
        409,
      )
    const { messages } = await buildMessages(c.get('db'), c.get('user').sub, history)
    try {
      const stream = await streamingCompletion(settings, messages)
      return new Response(stream, {
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'private, no-store',
          'X-Accel-Buffering': 'no',
        },
      })
    } catch (error) {
      if (error instanceof AiError) return c.json({ error: error.message }, 502)
      throw error
    }
  })

  app.post('/api/ai/test', async (c) => {
    const settings = await readSettings(c.get('db'), c.get('user').sub)
    if (!settings) return c.json({ error: 'Salve a conexão antes de testar.' }, 409)
    const startedAt = Date.now()
    try {
      const answer = await complete(settings, [
        { role: 'user', content: 'Responda apenas com a palavra: ok' },
      ])
      return c.json({
        ok: true,
        model: answer.model,
        latencyMs: Date.now() - startedAt,
        sample: answer.reply.slice(0, 200),
      })
    } catch (error) {
      if (error instanceof AiError) return c.json({ error: error.message }, 502)
      throw error
    }
  })
}
