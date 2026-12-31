// Editar, cancelar e reativar um job da Produção, com a trilha de auditoria.
// Rotas: /api/print-jobs/:id/{revise,cancel,reactivate,impact,changes}
// (backend/app/routers/job_changes.py e src/worker/job-changes.ts).
import { useEffect, useMemo, useState, type FormEvent } from 'react'
import type { JobChange, JobImpact, Material, PrintJob, Product } from '../shared/types'
import { Overlay } from './overlay'
import { localDate, plural } from './number'
import './job-changes.css'

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  })
  let body: T & { error?: string }
  try {
    body = (await response.json()) as T & { error?: string }
  } catch {
    body = { error: 'Não foi possível falar com o servidor. Tente novamente.' } as T & { error?: string }
  }
  if (!response.ok) throw new Error(body.error || 'A requisição falhou. Tente novamente.')
  return body
}

export const isCancelledJob = (job: Pick<PrintJob, 'status'>) =>
  ['cancelled', 'canceled', 'cancelado'].includes(String(job.status ?? '').toLowerCase())

const PRIORITIES = [
  { value: 'low', label: 'Baixa' },
  { value: 'normal', label: 'Normal' },
  { value: 'high', label: 'Alta' },
  { value: 'urgent', label: 'Urgente' },
]

const ACTION_LABELS: Record<JobChange['action'], string> = {
  edit: 'Job editado',
  cancel: 'Job cancelado',
  reactivate: 'Job reativado',
  delete: 'Job removido',
}

const round = (value: number, digits = 2) => {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

const parse = (value: string) => {
  const parsed = Number(String(value).replace(',', '.'))
  return Number.isFinite(parsed) ? parsed : NaN
}

const brl = (value: number) =>
  value.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })

const when = (ms: number) =>
  new Date(ms).toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })

function useImpact(jobId: string) {
  const [impact, setImpact] = useState<JobImpact | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let alive = true
    call<JobImpact>(`/api/print-jobs/${jobId}/impact`)
      .then((data) => alive && setImpact(data))
      .catch((reason) => alive && setError(reason instanceof Error ? reason.message : String(reason)))
    return () => {
      alive = false
    }
  }, [jobId])
  return { impact, error }
}

type Form = {
  name: string
  productId: string
  quantity: string
  materialId: string
  filamentUsed: string
  printTime: string
  costPrice: string
  sellPrice: string
  priority: string
  dueAt: string
  printer: string
  description: string
  reason: string
}

export function JobEditModal({
  job,
  products,
  materials,
  printers,
  onClose,
  onSaved,
}: {
  job: PrintJob
  products: Product[]
  materials: Material[]
  printers: string[]
  onClose: () => void
  onSaved: (message: string) => Promise<void> | void
}) {
  const startQuantity = job.quantity && job.quantity > 0 ? job.quantity : 1
  const [form, setForm] = useState<Form>({
    name: job.name,
    productId: job.productId ?? '',
    quantity: String(startQuantity),
    materialId: job.materialId ?? '',
    filamentUsed: String(round(job.filamentUsed)),
    printTime: String(Math.round(job.printTime)),
    costPrice: String(round(job.costPrice)),
    sellPrice: String(round(job.sellPrice)),
    priority: PRIORITIES.some((item) => item.value === job.priority) ? job.priority : 'normal',
    dueAt: job.dueAt != null ? localDate(job.dueAt) : '',
    printer: job.printer ?? '',
    description: job.description ?? '',
    reason: '',
  })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const { impact } = useImpact(job.id)
  const filaments = materials.filter((material) => material.category !== 'aggregate')
  const activeProducts = products.filter(
    (product) => (product.active && !product.isKit) || product.id === job.productId,
  )

  // Produto ou quantidade novos recalculam gramas, tempo e custo pela ficha do
  // produto (por peça × quantidade). O preço segue o valor por peça do job.
  function recalc(next: Form, productChanged: boolean): Form {
    const quantity = parse(next.quantity)
    if (!(quantity > 0)) return next
    const product = products.find((item) => item.id === next.productId)
    const unitSell = productChanged && product ? product.sellPrice : job.sellPrice / startQuantity
    const result = { ...next, sellPrice: String(round(unitSell * quantity)) }
    // O job de montagem do kit só tem agregados: escala o que ele já tem.
    if (product && !product.isKit) {
      result.filamentUsed = String(round(product.weightG * quantity))
      result.printTime = String(Math.round(product.printHours * 60 * quantity))
      result.costPrice = String(round(product.costPrice * quantity))
      if (productChanged && product.materialId) result.materialId = product.materialId
    } else {
      const unit = (value: number) => value / startQuantity
      result.filamentUsed = String(round(unit(job.filamentUsed) * quantity))
      result.printTime = String(Math.round(unit(job.printTime) * quantity))
      result.costPrice = String(round(unit(job.costPrice) * quantity))
    }
    return result
  }

  function set<K extends keyof Form>(key: K, value: Form[K]) {
    setForm((current) => {
      const next = { ...current, [key]: value }
      if (key === 'productId') return recalc(next, true)
      if (key === 'quantity') return recalc(next, false)
      return next
    })
  }

  const preview = useMemo(() => {
    const lines: string[] = []
    const productName = (id: string | null) =>
      id ? (products.find((item) => item.id === id)?.name ?? 'Produto removido') : 'sem produto'
    const materialName = (id: string | null) =>
      id ? (materials.find((item) => item.id === id)?.name ?? 'Material removido') : 'sem filamento'
    const numeric = (label: string, before: number, after: number, format = (v: number) => `${v}`) => {
      if (Number.isFinite(after) && Math.abs(before - after) > 1e-9)
        lines.push(`${label}: ${format(round(before))} → ${format(round(after))}`)
    }
    if (form.name.trim() !== job.name) lines.push(`Nome: ${job.name} → ${form.name.trim()}`)
    if ((form.productId || null) !== (job.productId || null))
      lines.push(`Produto: ${productName(job.productId)} → ${productName(form.productId || null)}`)
    numeric('Quantidade', startQuantity, parse(form.quantity), (v) => plural(v, 'peça', 'peças'))
    if ((form.materialId || null) !== (job.materialId || null))
      lines.push(`Filamento: ${materialName(job.materialId)} → ${materialName(form.materialId || null)}`)
    numeric('Filamento', job.filamentUsed, parse(form.filamentUsed), (v) => `${v} g`)
    numeric('Tempo', Math.round(job.printTime), parse(form.printTime), (v) => `${v} min`)
    numeric('Custo', job.costPrice, parse(form.costPrice), brl)
    numeric('Preço de venda', job.sellPrice, parse(form.sellPrice), brl)
    if (form.priority !== job.priority)
      lines.push(
        `Prioridade: ${PRIORITIES.find((p) => p.value === job.priority)?.label ?? job.priority} → ${
          PRIORITIES.find((p) => p.value === form.priority)?.label
        }`,
      )
    const startDue = job.dueAt != null ? localDate(job.dueAt) : ''
    const dueText = (day: string) => (day ? day.split('-').reverse().join('/') : 'sem prazo')
    if (form.dueAt !== startDue) lines.push(`Prazo: ${dueText(startDue)} → ${dueText(form.dueAt)}`)
    if (form.printer.trim() !== (job.printer ?? ''))
      lines.push(
        `Impressora: ${job.printer || 'não definida'} → ${form.printer.trim() || 'não definida'}`,
      )
    if (form.description.trim() !== (job.description ?? '')) lines.push('Descrição alterada')
    return lines
  }, [form, job, products, materials, startQuantity])

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy) return
    if (!preview.length) {
      setError('Nada mudou no job.')
      return
    }
    setBusy(true)
    setError('')
    try {
      const result = await call<{ changed: boolean; restocked?: boolean }>(
        `/api/print-jobs/${job.id}/revise`,
        {
          method: 'POST',
          body: JSON.stringify({
            name: form.name,
            product_id: form.productId || null,
            quantity: parse(form.quantity),
            material_id: form.materialId || null,
            filament_used: parse(form.filamentUsed),
            print_time: parse(form.printTime),
            cost_price: parse(form.costPrice),
            sell_price: parse(form.sellPrice),
            priority: form.priority,
            due_at: form.dueAt ? new Date(`${form.dueAt}T00:00:00`).getTime() : null,
            printer: form.printer,
            description: form.description,
            reason: form.reason,
          }),
        },
      )
      await onSaved(
        result.restocked
          ? `Job "${form.name.trim()}" atualizado. A baixa de estoque foi refeita com os novos valores.`
          : `Job "${form.name.trim()}" atualizado. A alteração ficou no histórico do job.`,
      )
      onClose()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível salvar o job.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Overlay onClose={onClose} busy={busy}>
      <form
        className="modal job-change-modal"
        onSubmit={submit}
        aria-label="Editar job"
      >
        <div className="modal-head">
          <h2>Editar job</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Fechar">
            ×
          </button>
        </div>
        <div className="job-change-grid">
          <label className="field job-change-wide">
            <span>Nome do job</span>
            <input value={form.name} onChange={(e) => set('name', e.target.value)} required />
          </label>
          <label className="field">
            <span>Produto</span>
            <select value={form.productId} onChange={(e) => set('productId', e.target.value)}>
              <option value="">Sem produto</option>
              {activeProducts.map((product) => (
                <option key={product.id} value={product.id}>
                  {product.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Quantidade (peças)</span>
            <input
              type="number"
              min="0"
              step="any"
              inputMode="decimal"
              value={form.quantity}
              onChange={(e) => set('quantity', e.target.value)}
              required
            />
          </label>
          <label className="field">
            <span>Filamento</span>
            <select value={form.materialId} onChange={(e) => set('materialId', e.target.value)}>
              <option value="">Sem filamento</option>
              {filaments.map((material) => (
                <option key={material.id} value={material.id}>
                  {material.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Filamento usado (g)</span>
            <input
              type="number"
              min="0"
              step="any"
              value={form.filamentUsed}
              onChange={(e) => set('filamentUsed', e.target.value)}
            />
          </label>
          <label className="field">
            <span>Tempo de impressão (min)</span>
            <input
              type="number"
              min="0"
              step="any"
              value={form.printTime}
              onChange={(e) => set('printTime', e.target.value)}
            />
          </label>
          <label className="field">
            <span>Prioridade</span>
            <select value={form.priority} onChange={(e) => set('priority', e.target.value)}>
              {PRIORITIES.map((item) => (
                <option key={item.value} value={item.value}>
                  {item.label}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Prazo</span>
            <input type="date" value={form.dueAt} onChange={(e) => set('dueAt', e.target.value)} />
          </label>
          <label className="field">
            <span>Impressora</span>
            <input
              list="job-printers"
              maxLength={80}
              value={form.printer}
              placeholder="Ex.: A1 Mini"
              onChange={(e) => set('printer', e.target.value)}
            />
            <datalist id="job-printers">
              {printers.map((name) => (
                <option key={name} value={name} />
              ))}
            </datalist>
          </label>
          <label className="field">
            <span>Custo de produção (R$)</span>
            <input
              type="number"
              min="0"
              step="any"
              value={form.costPrice}
              onChange={(e) => set('costPrice', e.target.value)}
            />
          </label>
          <label className="field">
            <span>Preço de venda (R$)</span>
            <input
              type="number"
              min="0"
              step="any"
              value={form.sellPrice}
              onChange={(e) => set('sellPrice', e.target.value)}
            />
          </label>
          <label className="field job-change-wide">
            <span>Descrição</span>
            <input value={form.description} onChange={(e) => set('description', e.target.value)} />
          </label>
        </div>
        <p className="modal-hint">
          Trocar o produto ou a quantidade recalcula gramas, tempo, custo e preço (por peça ×
          quantidade). Ajuste à mão se precisar.
        </p>

        {impact && (
          <ul className="job-change-warnings">
            {impact.editWarnings.map((line) => (
              <li key={line} className={impact.done ? 'warn' : undefined}>
                {line}
              </li>
            ))}
          </ul>
        )}

        <div className="job-change-preview">
          <strong>O que vai mudar</strong>
          {preview.length ? (
            <ul>
              {preview.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          ) : (
            <p>Nada ainda.</p>
          )}
        </div>

        <label className="field">
          <span>Motivo da alteração (fica no histórico)</span>
          <textarea
            rows={2}
            maxLength={500}
            value={form.reason}
            placeholder="Ex.: cliente pediu mais 2 peças"
            onChange={(e) => set('reason', e.target.value)}
          />
        </label>

        {error && (
          <p className="modal-error" role="alert">
            {error}
          </p>
        )}
        <div className="modal-foot">
          <button type="button" className="ghost" onClick={onClose}>
            Voltar
          </button>
          <button type="submit" className="pay-btn" disabled={busy || !preview.length}>
            {busy ? 'Salvando…' : 'Salvar alterações'}
          </button>
        </div>
      </form>
    </Overlay>
  )
}

export function JobCancelModal({
  job,
  mode,
  onClose,
  onDone,
}: {
  job: PrintJob
  mode: 'cancel' | 'reactivate'
  onClose: () => void
  onDone: (message: string) => Promise<void> | void
}) {
  const [reason, setReason] = useState('')
  const [word, setWord] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const { impact } = useImpact(job.id)
  const cancelling = mode === 'cancel'
  const blocked = cancelling && impact?.done
  const ready = cancelling
    ? reason.trim().length >= 3 && word.trim().toLowerCase() === 'cancelar' && !blocked
    : true

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy || !ready) return
    setBusy(true)
    setError('')
    try {
      await call(`/api/print-jobs/${job.id}/${cancelling ? 'cancel' : 'reactivate'}`, {
        method: 'POST',
        body: JSON.stringify(
          cancelling ? { reason, confirmation: word } : { reason: reason || null },
        ),
      })
      await onDone(
        cancelling
          ? `Job "${job.name}" cancelado. Ele continua na lista, com o motivo no histórico.`
          : `Job "${job.name}" reativado e de volta ao kanban.`,
      )
      onClose()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível concluir.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Overlay onClose={onClose} busy={busy}>
      <form
        className="modal job-change-modal narrow"
        onSubmit={submit}
        aria-label={cancelling ? 'Cancelar job' : 'Reativar job'}
      >
        <div className="modal-head">
          <h2>{cancelling ? 'Cancelar job' : 'Reativar job'}</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Fechar">
            ×
          </button>
        </div>
        <p className="modal-hint">
          {cancelling
            ? `Job "${job.name}". Confira o que acontece antes de confirmar.`
            : `"${job.name}" volta para a fase em que estava e para o kanban.`}
        </p>
        {cancelling && impact && (
          <ul className="job-change-warnings">
            {blocked ? (
              <li className="warn">
                Este job já está em Finalizados e o material saiu do estoque, então não pode ser
                cancelado. Para peça perdida, use Refugo / falha; para refazer, volte a fase.
              </li>
            ) : (
              impact.cancelWarnings.map((line) => <li key={line}>{line}</li>)
            )}
          </ul>
        )}
        {!blocked && (
          <label className="field">
            <span>{cancelling ? 'Motivo do cancelamento (obrigatório)' : 'Motivo (opcional)'}</span>
            <textarea
              rows={2}
              maxLength={500}
              value={reason}
              placeholder={cancelling ? 'Ex.: cliente desistiu do pedido' : 'Ex.: cliente confirmou de novo'}
              onChange={(e) => setReason(e.target.value)}
              autoFocus
            />
          </label>
        )}
        {cancelling && !blocked && (
          <label className="field">
            <span>Escreva "cancelar" para confirmar</span>
            <input value={word} onChange={(e) => setWord(e.target.value)} autoComplete="off" />
          </label>
        )}
        {error && (
          <p className="modal-error" role="alert">
            {error}
          </p>
        )}
        <div className="modal-foot">
          <button type="button" className="ghost" onClick={onClose}>
            Voltar
          </button>
          {!blocked && (
            <button
              type="submit"
              className={cancelling ? 'danger' : 'pay-btn'}
              disabled={busy || !ready}
            >
              {busy
                ? cancelling
                  ? 'Cancelando…'
                  : 'Reativando…'
                : cancelling
                  ? 'Cancelar job'
                  : 'Reativar job'}
            </button>
          )}
        </div>
      </form>
    </Overlay>
  )
}

export function JobChangeLog({ jobId, version }: { jobId: string; version: number }) {
  const [changes, setChanges] = useState<JobChange[] | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let alive = true
    setError('')
    call<{ job_changes: JobChange[] }>(`/api/print-jobs/${jobId}/changes`)
      .then((data) => alive && setChanges(data.job_changes))
      .catch((reason) => alive && setError(reason instanceof Error ? reason.message : String(reason)))
    return () => {
      alive = false
    }
  }, [jobId, version])

  return (
    <div className="stage-history job-change-log">
      <div className="calc-lines-head">
        <span>Histórico de alterações</span>
        <em>{changes ? plural(changes.length, 'registro', 'registros') : '…'}</em>
      </div>
      {error && <p className="calc-hint">{error}</p>}
      {changes && !changes.length && (
        <p className="calc-hint">Nenhuma edição ou cancelamento neste job.</p>
      )}
      {changes && changes.length > 0 && (
        <ul>
          {changes.map((change) => (
            <li key={change.id} className={`job-change-entry ${change.action}`}>
              <span className="stage-history-dot" aria-hidden="true" />
              <span className="stage-history-main">
                <strong>{ACTION_LABELS[change.action] ?? change.action}</strong>
                <small>
                  {when(change.createdAt)}
                  {change.actor ? ` · ${change.actor}` : ''}
                </small>
                {change.reason && <small className="job-change-reason">Motivo: {change.reason}</small>}
                {change.changes
                  .filter((item) => item.field !== 'status')
                  .map((item) => (
                    <small key={item.field} className="job-change-diff">
                      {item.label}: <s>{item.before ?? '—'}</s> → <b>{item.after ?? '—'}</b>
                    </small>
                  ))}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
