// Parcelamento da fatura: entrada + parcelas com vencimento próprio.
// A conta espelha build_schedule do backend (Python e Worker), que é quem grava.
import { useState, type FormEvent } from 'react'
import type { InvoiceInstallment } from '../shared/types'

const DAY_MS = 86_400_000
export const MAX_INSTALLMENTS = 24

export type PlanDraft = {
  mode: 'single' | 'split'
  count: string
  down: string
  interval: string
  firstDue: string
}

export type PlanPayload = {
  count: number
  down_payment: number
  interval_days: number
  first_due_date: number
}

export type PreviewPart = { seq: number; amount: number; dueDate: number; isDownPayment: boolean }

const todayIso = () => {
  const now = new Date()
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
}

const isoFrom = (ms: number | null | undefined) => {
  if (!ms) return todayIso()
  const date = new Date(ms)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

export const emptyPlan = (): PlanDraft => ({
  mode: 'single',
  count: '2',
  down: '',
  interval: '30',
  firstDue: todayIso(),
})

// Plano atual de uma fatura já parcelada (para reabrir o ajuste com os mesmos valores).
export function planFromInstallments(parts: InvoiceInstallment[], dueDate: number | null): PlanDraft {
  if (parts.length < 2) return { ...emptyPlan(), firstDue: isoFrom(dueDate) }
  const sorted = [...parts].sort((a, b) => a.seq - b.seq)
  const interval =
    sorted[1].dueDate && sorted[0].dueDate
      ? Math.max(1, Math.round((sorted[1].dueDate - sorted[0].dueDate) / DAY_MS))
      : 30
  return {
    mode: 'split',
    count: String(sorted.length),
    down: sorted[0].isDownPayment ? String(sorted[0].amount).replace('.', ',') : '0',
    interval: String(interval),
    firstDue: isoFrom(sorted[0].dueDate),
  }
}

const parseNumber = (raw: string) => {
  const cleaned = raw.includes(',') ? raw.replace(/\./g, '').replace(',', '.') : raw
  const parsed = Number(cleaned.trim())
  return Number.isFinite(parsed) ? parsed : NaN
}

const brl = (value: number) =>
  new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(
    Number.isFinite(value) ? value : 0,
  )

export const shortDate = (value: number | null | undefined) =>
  value ? new Date(value).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric' }) : '—'

// Entrada em branco = uma parcela igual às outras (ex.: 2x = metade agora, metade em 30 dias).
export const autoDown = (total: number, count: number) =>
  total > 0 && count >= 2 ? Math.floor((total * 100) / count) / 100 : 0

export function planPayload(draft: PlanDraft, total: number): PlanPayload | { error: string } {
  if (draft.mode === 'single')
    return { count: 1, down_payment: 0, interval_days: 30, first_due_date: dayStart(draft.firstDue) }
  const count = parseNumber(draft.count)
  if (!Number.isInteger(count) || count < 2 || count > MAX_INSTALLMENTS)
    return { error: `Parcelado: informe de 2 a ${MAX_INSTALLMENTS} parcelas.` }
  const interval = parseNumber(draft.interval || '30')
  if (!Number.isInteger(interval) || interval < 1 || interval > 365)
    return { error: 'O intervalo entre parcelas deve ser de 1 a 365 dias.' }
  const down = draft.down.trim() === '' ? autoDown(total, count) : parseNumber(draft.down)
  if (!Number.isFinite(down) || down < 0) return { error: 'Entrada inválida.' }
  return { count, down_payment: down, interval_days: interval, first_due_date: dayStart(draft.firstDue) }
}

const dayStart = (iso: string) => new Date(`${iso || todayIso()}T00:00:00`).getTime()

export function previewSchedule(total: number, plan: PlanPayload): PreviewPart[] | { error: string } {
  if (plan.count === 1) return []
  const totalCents = Math.round(total * 100)
  if (totalCents <= 0) return { error: 'Informe o valor total para ver as parcelas.' }
  const downCents = Math.round(plan.down_payment * 100)
  if (downCents >= totalCents) return { error: 'A entrada deve ser menor que o valor total.' }
  const amounts = downCents > 0 ? [downCents] : []
  const restCount = plan.count - amounts.length
  const rest = totalCents - downCents
  const base = Math.floor(rest / restCount)
  if (base <= 0) return { error: 'Valor pequeno demais para tantas parcelas.' }
  for (let index = 0; index < restCount; index++) amounts.push(base)
  amounts[amounts.length - 1] += rest - base * restCount
  return amounts.map((cents, index) => ({
    seq: index + 1,
    amount: cents / 100,
    dueDate: plan.first_due_date + index * plan.interval_days * DAY_MS,
    isDownPayment: index === 0 && downCents > 0,
  }))
}

export function InstallmentPlanFields({
  total,
  draft,
  onChange,
}: {
  total: number
  draft: PlanDraft
  onChange: (draft: PlanDraft) => void
}) {
  const set = (patch: Partial<PlanDraft>) => onChange({ ...draft, ...patch })
  const payload = planPayload(draft, total)
  const preview = 'error' in payload ? payload : previewSchedule(total, payload)
  const count = parseNumber(draft.count)
  return (
    <div className="plan-box">
      <div className="plan-mode" role="radiogroup" aria-label="Forma de recebimento">
        <button
          type="button"
          role="radio"
          aria-checked={draft.mode === 'single'}
          className={draft.mode === 'single' ? 'on' : ''}
          onClick={() => set({ mode: 'single' })}
        >
          À vista
        </button>
        <button
          type="button"
          role="radio"
          aria-checked={draft.mode === 'split'}
          className={draft.mode === 'split' ? 'on' : ''}
          onClick={() => set({ mode: 'split' })}
        >
          Parcelado
        </button>
      </div>
      {draft.mode === 'split' && (
        <>
          <div className="plan-grid">
            <label className="field">
              <span>Parcelas (com a entrada)</span>
              <input
                inputMode="numeric"
                value={draft.count}
                onChange={(event) => set({ count: event.target.value })}
              />
            </label>
            <label className="field">
              <span>Entrada (R$)</span>
              <input
                inputMode="decimal"
                placeholder={
                  Number.isInteger(count) && count >= 2
                    ? autoDown(total, count).toFixed(2).replace('.', ',')
                    : '0,00'
                }
                value={draft.down}
                onChange={(event) => set({ down: event.target.value })}
              />
            </label>
            <label className="field">
              <span>A cada (dias)</span>
              <input
                inputMode="numeric"
                value={draft.interval}
                onChange={(event) => set({ interval: event.target.value })}
              />
            </label>
            <label className="field">
              <span>1º vencimento</span>
              <input
                type="date"
                value={draft.firstDue}
                onChange={(event) => set({ firstDue: event.target.value })}
              />
            </label>
          </div>
          <p className="modal-hint">
            Entrada em branco divide igual. Use 0 para parcelas iguais sem entrada.
          </p>
          {'error' in preview ? (
            <p className="modal-hint plan-warn">{preview.error}</p>
          ) : (
            <ol className="plan-preview">
              {preview.map((part) => (
                <li key={part.seq}>
                  <span>{part.isDownPayment ? 'Entrada' : `Parcela ${part.seq}`}</span>
                  <span>{shortDate(part.dueDate)}</span>
                  <strong>{brl(part.amount)}</strong>
                </li>
              ))}
            </ol>
          )}
        </>
      )}
    </div>
  )
}

// Ajuste do parcelamento de uma fatura existente (ex.: gerada a partir de um orçamento).
export function InstallmentPlanModal({
  number,
  total,
  initial,
  onClose,
  onSave,
}: {
  number: string
  total: number
  initial: PlanDraft
  onClose: () => void
  onSave: (plan: PlanPayload) => Promise<void>
}) {
  const [draft, setDraft] = useState(initial)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy) return
    const payload = planPayload(draft, total)
    if ('error' in payload) return setError(payload.error)
    setBusy(true)
    setError('')
    try {
      await onSave(payload)
      onClose()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível salvar o parcelamento.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="overlay" role="presentation" onClick={onClose}>
      <form className="modal" onClick={(event) => event.stopPropagation()} onSubmit={submit}>
        <div className="modal-head">
          <h2>Parcelamento da fatura</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Fechar">
            ×
          </button>
        </div>
        <div className="settle-summary">
          <span>
            <small>Fatura</small>
            <strong># {number}</strong>
          </span>
          <span>
            <small>Valor total</small>
            <strong>{brl(total)}</strong>
          </span>
        </div>
        <InstallmentPlanFields total={total} draft={draft} onChange={setDraft} />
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
            {busy ? 'Salvando…' : 'Salvar parcelamento'}
          </button>
        </div>
      </form>
    </div>
  )
}

export const installmentLabel = (part: InvoiceInstallment, count: number) =>
  part.isDownPayment ? `Entrada (1/${count})` : `Parcela ${part.seq}/${count}`

// Lista de parcelas no detalhe da fatura, com o recebimento de cada uma.
export function InstallmentList({
  parts,
  busy,
  cancelled = false,
  receivedOf,
  onReceive,
}: {
  parts: InvoiceInstallment[]
  busy: boolean
  // Fatura cancelada: parcelas em aberto não são mais cobradas.
  cancelled?: boolean
  receivedOf: (installmentId: string) => number
  onReceive: (part: InvoiceInstallment) => void
}) {
  const sorted = [...parts].sort((a, b) => a.seq - b.seq)
  const now = Date.now()
  return (
    <ol className="plan-list">
      {sorted.map((part) => {
        const paid = part.status === 'paid'
        const got = receivedOf(part.id)
        const late = !paid && !cancelled && part.dueDate != null && part.dueDate < now - DAY_MS
        return (
          <li key={part.id} className={paid ? 'paid' : cancelled ? 'paid' : late ? 'late' : ''}>
            <span className="plan-list-name">{installmentLabel(part, sorted.length)}</span>
            <span className="plan-list-date">
              {paid
                ? `Recebida ${shortDate(part.paidDate)}`
                : got > 0
                  ? `Recebido ${brl(got)} · falta ${brl(part.amount - got)}`
                  : `Vence ${shortDate(part.dueDate)}`}
            </span>
            <strong>{brl(part.amount)}</strong>
            {paid ? (
              <span className="pill paid">Recebida</span>
            ) : cancelled ? (
              <span className="pill draft">Cancelada</span>
            ) : (
              <button type="button" className="plan-receive" disabled={busy} onClick={() => onReceive(part)}>
                Receber
              </button>
            )}
          </li>
        )
      })}
    </ol>
  )
}

// Sinal do orçamento: recebe a entrada no caixa e cria a fatura com o restante
// parcelado, sem finalizar o pedido no CRM.
export type DepositPayload = {
  amount: number
  cash_account_id: string
  date: number
  rest_count: number
  interval_days: number
}

export function DepositModal({
  quoteNumber,
  total,
  accounts,
  onClose,
  onConfirm,
}: {
  quoteNumber: string
  total: number
  accounts: { id: string; name: string }[]
  onClose: () => void
  onConfirm: (payload: DepositPayload) => Promise<void>
}) {
  const [amountText, setAmountText] = useState('')
  const [accountId, setAccountId] = useState(accounts[0]?.id ?? '')
  const [date, setDate] = useState(todayIso())
  const [restText, setRestText] = useState('1')
  const [intervalText, setIntervalText] = useState('30')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const suggested = Math.round(total * 50) / 100
  const amount = amountText.trim() ? parseNumber(amountText) : suggested
  const rest = parseNumber(restText)
  const interval = parseNumber(intervalText)
  const plan: PlanPayload = {
    count: Number.isInteger(rest) ? rest + 1 : NaN,
    down_payment: amount,
    interval_days: interval,
    first_due_date: dayStart(date),
  }
  const invalid =
    !(amount > 0)
      ? 'Informe o valor do sinal.'
      : amount >= total
        ? 'O sinal deve ser menor que o total do orçamento. Para receber tudo, use Faturar.'
        : !Number.isInteger(rest) || rest < 1 || rest + 1 > MAX_INSTALLMENTS
          ? `O restante precisa de 1 a ${MAX_INSTALLMENTS - 1} parcelas.`
          : !Number.isInteger(interval) || interval < 1 || interval > 365
            ? 'O intervalo deve ser de 1 a 365 dias.'
            : !accountId
              ? 'Crie um caixa no Financeiro antes de receber o sinal.'
              : ''
  const preview = invalid ? null : previewSchedule(total, plan)

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy) return
    if (invalid) return setError(invalid)
    setBusy(true)
    setError('')
    try {
      await onConfirm({
        amount,
        cash_account_id: accountId,
        date: dayStart(date),
        rest_count: rest,
        interval_days: interval,
      })
      onClose()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível receber o sinal.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="overlay" role="presentation" onClick={onClose}>
      <form className="modal" onClick={(event) => event.stopPropagation()} onSubmit={submit}>
        <div className="modal-head">
          <h2>Receber sinal</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Fechar">
            ×
          </button>
        </div>
        <div className="settle-summary">
          <span>
            <small>Orçamento</small>
            <strong># {quoteNumber}</strong>
          </span>
          <span>
            <small>Total</small>
            <strong>{brl(total)}</strong>
          </span>
        </div>
        <div className="plan-grid">
          <label className="field">
            <span>Valor do sinal (R$)</span>
            <input
              inputMode="decimal"
              placeholder={suggested.toFixed(2).replace('.', ',')}
              value={amountText}
              onChange={(event) => setAmountText(event.target.value)}
            />
          </label>
          <label className="field">
            <span>Data do recebimento</span>
            <input type="date" value={date} onChange={(event) => setDate(event.target.value)} required />
          </label>
          <label className="field">
            <span>Caixa</span>
            <select value={accountId} onChange={(event) => setAccountId(event.target.value)}>
              {accounts.map((account) => (
                <option key={account.id} value={account.id}>
                  {account.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Restante em (parcelas)</span>
            <input inputMode="numeric" value={restText} onChange={(event) => setRestText(event.target.value)} />
          </label>
          <label className="field">
            <span>A cada (dias)</span>
            <input inputMode="numeric" value={intervalText} onChange={(event) => setIntervalText(event.target.value)} />
          </label>
        </div>
        {preview && !('error' in preview) ? (
          <ol className="plan-preview">
            {preview.map((part) => (
              <li key={part.seq}>
                <span>{part.isDownPayment ? 'Sinal (recebido agora)' : `Parcela ${part.seq}`}</span>
                <span>{shortDate(part.dueDate)}</span>
                <strong>{brl(part.amount)}</strong>
              </li>
            ))}
          </ol>
        ) : (
          <p className="modal-hint plan-warn">{invalid || (preview && 'error' in preview ? preview.error : '')}</p>
        )}
        <p className="modal-hint">
          Cria a fatura do orçamento já com o sinal recebido no caixa. O pedido continua na fase atual do CRM.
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
            {busy ? 'Recebendo…' : 'Receber sinal'}
          </button>
        </div>
      </form>
    </div>
  )
}
