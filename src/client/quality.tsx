import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import type { Material, PrintJob } from '../shared/types'
import {
  DEFECT_HINTS,
  DEFECTS,
  DISPOSITIONS,
  PHASES,
  type Nonconformance,
  type QualitySummary,
} from '../shared/quality'

// Registro de não conformidades (falhas de impressão FDM) e indicadores.
// Segue a skill fdm-qualidade-falhas: defeito/fase/decisão em listas fixas,
// refugo baixa o estoque, ação corretiva só fecha com verificação de eficácia.

class Unavailable extends Error {}

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  })
  // A versão Cloudflare (Worker) não tem estas rotas.
  if (response.status === 404 && !init?.method && url.startsWith('/api/'))
    throw new Unavailable('O registro de falhas não está disponível nesta versão do servidor.')
  let body: T & { error?: string }
  try {
    body = (await response.json()) as T & { error?: string }
  } catch {
    body = { error: 'Não foi possível falar com o servidor. Tente novamente.' } as T & { error?: string }
  }
  if (!response.ok) throw new Error(body.error || 'A requisição falhou. Tente novamente.')
  return body
}

const pct = (value: number | null) => (value === null ? '—' : `${(value * 100).toFixed(1)}%`)
const dateLabel = (ms: number) => new Date(ms).toLocaleDateString('pt-BR')

type Tone = 'good' | 'warn' | 'bad' | 'none'

function toneFor(value: number | null, good: (v: number) => boolean, bad: (v: number) => boolean): Tone {
  if (value === null) return 'none'
  if (good(value)) return 'good'
  return bad(value) ? 'bad' : 'warn'
}

type FormState = {
  printJobId: string
  materialId: string
  defect: string
  phase: string
  disposition: string
  quantityAffected: string
  gramsLost: string
  hoursLost: string
  printer: string
  slicerProfile: string
  details: string
  rootCause: string
  correctiveAction: string
  actionOwner: string
  requeue: boolean
}

const emptyForm = (jobId: string | null, jobs: PrintJob[]): FormState => {
  const job = jobs.find((item) => item.id === jobId)
  return {
    printJobId: job?.id ?? '',
    materialId: job?.materialId ?? '',
    defect: 'warping',
    phase: 'printing',
    disposition: 'scrap',
    quantityAffected: '1',
    gramsLost: '',
    hoursLost: '',
    printer: '',
    slicerProfile: '',
    details: '',
    rootCause: '',
    correctiveAction: '',
    actionOwner: '',
    requeue: true,
  }
}

const message = (reason: unknown) => (reason instanceof Error ? reason.message : String(reason))

export function QualityPanel({
  jobs,
  materials,
  initialJobId,
  onChanged,
}: {
  jobs: PrintJob[]
  materials: Material[]
  initialJobId: string | null
  onChanged: () => Promise<void> | void
}) {
  const [items, setItems] = useState<Nonconformance[]>([])
  const [summary, setSummary] = useState<QualitySummary | null>(null)
  const [form, setForm] = useState<FormState>(() => emptyForm(initialJobId, jobs))
  const [showForm, setShowForm] = useState(Boolean(initialJobId))
  const [error, setError] = useState('')
  const [unavailable, setUnavailable] = useState('')
  const [busy, setBusy] = useState(false)
  const [filter, setFilter] = useState<'open' | 'all'>('open')
  const [expanded, setExpanded] = useState<string | null>(null)

  const filaments = useMemo(() => materials.filter((m) => m.category === 'filament'), [materials])

  const load = useCallback(async () => {
    try {
      const [list, stats] = await Promise.all([
        call<{ nonconformances: Nonconformance[] }>('/api/nonconformances'),
        call<QualitySummary>('/api/quality/summary'),
      ])
      setItems(list.nonconformances)
      setSummary(stats)
      setUnavailable('')
    } catch (reason) {
      if (reason instanceof Unavailable) setUnavailable(reason.message)
      else setError(message(reason))
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  // Abrir pela ação "Registrar falha" de um job já preenche o formulário.
  useEffect(() => {
    if (!initialJobId) return
    setForm(emptyForm(initialJobId, jobs))
    setShowForm(true)
    // Só reage quando o job pedido muda, não a cada recarga da lista de jobs.
  }, [initialJobId]) // eslint-disable-line react-hooks/exhaustive-deps

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) =>
    setForm((current) => ({ ...current, [key]: value }))

  function pickJob(jobId: string) {
    const job = jobs.find((item) => item.id === jobId)
    setForm((current) => ({
      ...current,
      printJobId: jobId,
      materialId: job?.materialId ?? current.materialId,
    }))
  }

  async function run(action: () => Promise<unknown>, refreshAll = false) {
    setError('')
    setBusy(true)
    try {
      await action()
      await load()
      if (refreshAll) await onChanged()
      return true
    } catch (reason) {
      setError(message(reason))
      return false
    } finally {
      setBusy(false)
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    const saved = await run(
      () =>
        call('/api/nonconformances', {
          method: 'POST',
          body: JSON.stringify({
            print_job_id: form.printJobId || null,
            material_id: form.materialId || null,
            defect: form.defect,
            phase: form.phase,
            disposition: form.disposition,
            quantity_affected: Number(form.quantityAffected || 1),
            grams_lost: Number(form.gramsLost || 0),
            hours_lost: Number(form.hoursLost || 0),
            printer: form.printer,
            slicer_profile: form.slicerProfile,
            details: form.details,
            root_cause: form.rootCause,
            corrective_action: form.correctiveAction,
            action_owner: form.actionOwner,
            requeue: Boolean(form.printJobId) && form.disposition === 'scrap' && form.requeue,
          }),
        }),
      true,
    )
    if (saved) {
      setForm(emptyForm(null, jobs))
      setShowForm(false)
    }
  }

  const patch = (item: Nonconformance, changes: Record<string, unknown>) =>
    run(() =>
      call(`/api/nonconformances/${item.id}`, { method: 'PATCH', body: JSON.stringify(changes) }),
    )

  async function remove(item: Nonconformance) {
    const typed = window.prompt(
      `Apagar o registro "${item.defectLabel}"? O filamento do refugo volta ao estoque. Digite "apagar" para confirmar.`,
    )
    if (typed === null) return
    await run(
      () =>
        call(`/api/nonconformances/${item.id}`, {
          method: 'DELETE',
          body: JSON.stringify({ confirmation: typed }),
        }),
      true,
    )
  }

  if (unavailable)
    return (
      <div className="empty-detail quality-empty">
        <h3>Qualidade</h3>
        <p>{unavailable}</p>
      </div>
    )

  const visible = filter === 'open' ? items.filter((item) => item.status === 'open') : items
  const success = summary?.successRate ?? null
  const scrap = summary?.scrapRate ?? null
  const complaints = summary?.complaintsPer100 ?? null
  const stale = summary?.staleActions ?? null

  return (
    <div className="quality">
      <div className="kpi-strip">
        <div className={`kpi quality-kpi tone-${toneFor(success, (v) => v > 0.95, (v) => v < 0.9)}`}>
          <small>Taxa de sucesso</small>
          <strong>{pct(success)}</strong>
          <em>
            meta &gt; 95% · {summary?.jobsDone ?? 0} concluídos, {summary?.failures ?? 0} reimpressões
          </em>
        </div>
        <div className={`kpi quality-kpi tone-${toneFor(scrap, (v) => v < 0.05, (v) => v > 0.1)}`}>
          <small>Refugo / consumo</small>
          <strong>{pct(scrap)}</strong>
          <em>meta &lt; 5% · {(summary?.gramsLost ?? 0).toFixed(0)} g perdidos</em>
        </div>
        <div className={`kpi quality-kpi tone-${toneFor(complaints, (v) => v < 1, (v) => v > 3)}`}>
          <small>Reclamações / 100 jobs</small>
          <strong>{complaints === null ? '—' : complaints.toFixed(1)}</strong>
          <em>meta &lt; 1</em>
        </div>
        <div className={`kpi quality-kpi tone-${toneFor(stale, (v) => v === 0, (v) => v > 2)}`}>
          <small>Ações paradas +30 dias</small>
          <strong>{stale ?? 0}</strong>
          <em>{summary?.openCount ?? 0} registros abertos</em>
        </div>
      </div>
      <p className="quality-note">Indicadores dos últimos {summary?.days ?? 30} dias.</p>

      {summary && summary.repeats.length > 0 && (
        <div className="quality-alerts" role="alert">
          {summary.repeats.map((alert) => (
            <div key={`${alert.dimension}-${alert.target}-${alert.defect}`} className="quality-alert">
              <strong>
                {alert.defectLabel}: {alert.count}× em 14 dias · {alert.dimensionLabel} {alert.target}
              </strong>
              <span>{alert.hint}</span>
            </div>
          ))}
        </div>
      )}

      {error && <p className="modal-error">{error}</p>}

      <div className="quality-toolbar">
        <div className="segmented" role="tablist" aria-label="Filtro de registros">
          <button
            role="tab"
            aria-selected={filter === 'open'}
            className={filter === 'open' ? 'active' : undefined}
            onClick={() => setFilter('open')}
          >
            Abertos
          </button>
          <button
            role="tab"
            aria-selected={filter === 'all'}
            className={filter === 'all' ? 'active' : undefined}
            onClick={() => setFilter('all')}
          >
            Todos <em>{items.length}</em>
          </button>
        </div>
        <button className="pay-btn" onClick={() => setShowForm((open) => !open)} disabled={busy}>
          {showForm ? 'Fechar formulário' : 'Registrar falha'}
        </button>
      </div>

      {showForm && (
        <form className="quality-form" onSubmit={submit}>
          <div className="quality-grid">
            <label className="field">
              <span>Job</span>
              <select value={form.printJobId} onChange={(e) => pickJob(e.target.value)}>
                <option value="">Sem job (ex.: reclamação avulsa)</option>
                {jobs.map((job) => (
                  <option key={job.id} value={job.id}>
                    {job.name}
                    {job.customerName ? ` · ${job.customerName}` : ''}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>Filamento</span>
              <select value={form.materialId} onChange={(e) => set('materialId', e.target.value)}>
                <option value="">—</option>
                {filaments.map((material) => (
                  <option key={material.id} value={material.id}>
                    {material.name} ({material.currentStock.toFixed(0)} g)
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>Defeito</span>
              <select value={form.defect} onChange={(e) => set('defect', e.target.value)}>
                {DEFECTS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>Onde apareceu</span>
              <select value={form.phase} onChange={(e) => set('phase', e.target.value)}>
                {PHASES.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>Decisão sobre a peça</span>
              <select value={form.disposition} onChange={(e) => set('disposition', e.target.value)}>
                {DISPOSITIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>Peças afetadas</span>
              <input
                type="number"
                min="0"
                step="1"
                value={form.quantityAffected}
                onChange={(e) => set('quantityAffected', e.target.value)}
              />
            </label>
            <label className="field">
              <span>Filamento perdido (g)</span>
              <input
                type="number"
                min="0"
                step="0.1"
                value={form.gramsLost}
                onChange={(e) => set('gramsLost', e.target.value)}
                placeholder="baixa do estoque"
              />
            </label>
            <label className="field">
              <span>Horas de máquina perdidas</span>
              <input
                type="number"
                min="0"
                step="0.1"
                value={form.hoursLost}
                onChange={(e) => set('hoursLost', e.target.value)}
              />
            </label>
            <label className="field">
              <span>Impressora</span>
              <input value={form.printer} maxLength={80} onChange={(e) => set('printer', e.target.value)} />
            </label>
            <label className="field">
              <span>Perfil do fatiador</span>
              <input
                value={form.slicerProfile}
                maxLength={80}
                onChange={(e) => set('slicerProfile', e.target.value)}
              />
            </label>
          </div>
          {DEFECT_HINTS[form.defect] && (
            <p className="modal-hint">Causas prováveis: {DEFECT_HINTS[form.defect]}</p>
          )}
          <label className="field">
            <span>O que aconteceu</span>
            <textarea rows={2} value={form.details} onChange={(e) => set('details', e.target.value)} />
          </label>
          <div className="quality-grid">
            <label className="field">
              <span>Causa raiz (se já souber)</span>
              <textarea rows={2} value={form.rootCause} onChange={(e) => set('rootCause', e.target.value)} />
            </label>
            <label className="field">
              <span>Ação corretiva</span>
              <textarea
                rows={2}
                value={form.correctiveAction}
                onChange={(e) => set('correctiveAction', e.target.value)}
              />
            </label>
          </div>
          {form.printJobId && form.disposition === 'scrap' && (
            <label className="quality-check">
              <input
                type="checkbox"
                checked={form.requeue}
                onChange={(e) => set('requeue', e.target.checked)}
              />
              Devolver o job para Pendentes (reimprimir)
            </label>
          )}
          <div className="foot-actions">
            <button type="submit" className="pay-btn" disabled={busy}>
              Salvar registro
            </button>
          </div>
        </form>
      )}

      <ul className="quality-list">
        {visible.length === 0 && (
          <li className="quality-empty-row">
            {filter === 'open' ? 'Nenhuma não conformidade aberta.' : 'Nenhum registro ainda.'}
          </li>
        )}
        {visible.map((item) => (
          <QualityRow
            key={item.id}
            item={item}
            open={expanded === item.id}
            busy={busy}
            onToggle={() => setExpanded((current) => (current === item.id ? null : item.id))}
            onPatch={(changes) => patch(item, changes)}
            onDelete={() => remove(item)}
          />
        ))}
      </ul>
    </div>
  )
}

function QualityRow({
  item,
  open,
  busy,
  onToggle,
  onPatch,
  onDelete,
}: {
  item: Nonconformance
  open: boolean
  busy: boolean
  onToggle: () => void
  onPatch: (changes: Record<string, unknown>) => Promise<boolean>
  onDelete: () => Promise<void>
}) {
  const [rootCause, setRootCause] = useState(item.rootCause ?? '')
  const [action, setAction] = useState(item.correctiveAction ?? '')
  const [owner, setOwner] = useState(item.actionOwner ?? '')
  const [check, setCheck] = useState(item.effectivenessCheck ?? '')

  useEffect(() => {
    setRootCause(item.rootCause ?? '')
    setAction(item.correctiveAction ?? '')
    setOwner(item.actionOwner ?? '')
    setCheck(item.effectivenessCheck ?? '')
  }, [item])

  const fields = {
    root_cause: rootCause,
    corrective_action: action,
    action_owner: owner,
    effectiveness_check: check,
  }

  return (
    <li className={`quality-item${item.status === 'closed' ? ' closed' : ''}`}>
      <button type="button" className="quality-item-head" onClick={onToggle} aria-expanded={open}>
        <span className={`pill ${item.status === 'closed' ? 'paid' : 'overdue'}`}>
          {item.status === 'closed' ? 'Fechada' : 'Aberta'}
        </span>
        <strong>{item.defectLabel}</strong>
        <span className="quality-meta">
          {item.jobName ?? 'Sem job'} · {item.phaseLabel} · {item.dispositionLabel}
          {item.gramsLost > 0 ? ` · ${item.gramsLost.toFixed(0)} g` : ''} · {dateLabel(item.occurredAt)}
        </span>
      </button>
      {open && (
        <div className="quality-item-body">
          <dl className="quality-facts">
            <div>
              <dt>Impressora</dt>
              <dd>{item.printer || '—'}</dd>
            </div>
            <div>
              <dt>Perfil</dt>
              <dd>{item.slicerProfile || '—'}</dd>
            </div>
            <div>
              <dt>Filamento</dt>
              <dd>{item.materialName || '—'}</dd>
            </div>
            <div>
              <dt>Lotes do refugo</dt>
              <dd>
                {item.lots.length
                  ? item.lots.map((lot) => `${lot.code}: ${lot.grams.toFixed(0)} g`).join(', ')
                  : '—'}
              </dd>
            </div>
            <div>
              <dt>Peças / horas</dt>
              <dd>
                {item.quantityAffected} / {item.hoursLost} h
              </dd>
            </div>
          </dl>
          {item.details && <p className="quality-details">{item.details}</p>}
          <div className="quality-grid">
            <label className="field">
              <span>Causa raiz (5 porquês)</span>
              <textarea rows={2} value={rootCause} onChange={(e) => setRootCause(e.target.value)} />
            </label>
            <label className="field">
              <span>Ação corretiva</span>
              <textarea rows={2} value={action} onChange={(e) => setAction(e.target.value)} />
            </label>
            <label className="field">
              <span>Responsável</span>
              <input value={owner} maxLength={80} onChange={(e) => setOwner(e.target.value)} />
            </label>
            <label className="field">
              <span>Verificação de eficácia</span>
              <textarea
                rows={2}
                value={check}
                placeholder="ex.: próximas 10 impressões deste perfil sem o defeito"
                onChange={(e) => setCheck(e.target.value)}
              />
            </label>
          </div>
          <div className="foot-actions">
            <button className="tiny-btn danger" disabled={busy} onClick={() => void onDelete()}>
              Apagar
            </button>
            <button className="tiny-btn" disabled={busy} onClick={() => void onPatch(fields)}>
              Salvar
            </button>
            {item.status === 'open' ? (
              <button
                className="pay-btn"
                disabled={busy}
                onClick={() => void onPatch({ ...fields, status: 'closed' })}
              >
                Fechar registro
              </button>
            ) : (
              <button className="tiny-btn" disabled={busy} onClick={() => void onPatch({ status: 'open' })}>
                Reabrir
              </button>
            )}
          </div>
        </div>
      )}
    </li>
  )
}
