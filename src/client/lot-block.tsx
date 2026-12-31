// Bloquear um lote com defeito (ele fica no estoque, mas não é consumido) e liberar.
// Rotas: /api/material-lots/:id/{block,unblock,blocks} (backend/app/routers/inventory.py).
import { useEffect, useState, type FormEvent } from 'react'
import type { MaterialLot, MaterialLotBlock } from '../shared/types'
import { plural, qty } from './number'
import { Overlay } from './overlay'
import './stock-adjust.css'

const BLOCK_REASONS = [
  { value: 'humidity', label: 'Úmido (bolhas, stringing)' },
  { value: 'diameter', label: 'Diâmetro irregular' },
  { value: 'contamination', label: 'Contaminado / entope o bico' },
  { value: 'brittle', label: 'Quebradiço' },
  { value: 'color', label: 'Cor fora do padrão' },
  { value: 'damaged', label: 'Avariado' },
  { value: 'testing', label: 'Suspeito, em teste' },
  { value: 'other', label: 'Outro' },
]

async function call<T>(url: string, body?: unknown): Promise<T> {
  const response = await fetch(
    url,
    body === undefined
      ? undefined
      : {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
  )
  const data = (await response.json().catch(() => ({
    error: 'Não foi possível falar com o servidor. Tente novamente.',
  }))) as T & { error?: string }
  if (!response.ok) throw new Error(data.error || 'A requisição falhou. Tente novamente.')
  return data
}

const when = (ms: number) =>
  new Date(ms).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })

export function LotBlockModal({
  lot,
  onClose,
  onSaved,
}: {
  lot: MaterialLot
  onClose: () => void
  onSaved: (message: string) => Promise<void> | void
}) {
  const releasing = lot.blockedAt != null
  const [reason, setReason] = useState('humidity')
  const [notes, setNotes] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const needsNotes = releasing || reason === 'other'
  const ready = !needsNotes || Boolean(notes.trim())

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy || !ready) return
    setBusy(true)
    setError('')
    try {
      await call(`/api/material-lots/${lot.id}/${releasing ? 'unblock' : 'block'}`, {
        ...(releasing ? {} : { reason }),
        notes: notes.trim() || null,
      })
      await onSaved(
        releasing
          ? `Lote ${lot.code} liberado: volta a ser consumido.`
          : `Lote ${lot.code} bloqueado: não será consumido até você liberar.`,
      )
      onClose()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Não foi possível salvar.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Overlay onClose={onClose} busy={busy}>
      <form className="modal stock-adjust-modal" onSubmit={submit}>
        <div className="modal-head">
          <h2>{releasing ? 'Liberar lote' : 'Bloquear lote'}</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Fechar">
            ×
          </button>
        </div>
        <p className="modal-hint">
          {lot.code} · {lot.materialName ?? 'Material removido'}, {qty(lot.remainingQuantity)}{' '}
          {lot.unit}.{' '}
          {releasing
            ? `Bloqueado por: ${lot.blockReasonLabel}${lot.blockNotes ? ` (${lot.blockNotes})` : ''}.`
            : 'O saldo continua no estoque, mas nenhum job, refugo ou uso tira deste lote.'}
        </p>
        {!releasing && (
          <label className="field">
            <span>Defeito</span>
            <select value={reason} onChange={(event) => setReason(event.target.value)}>
              {BLOCK_REASONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="field">
          <span>
            {releasing ? 'Por que pode voltar a ser usado' : `Observação${needsNotes ? '' : ' (opcional)'}`}
          </span>
          <input
            type="text"
            maxLength={300}
            required={needsNotes}
            value={notes}
            placeholder={releasing ? 'Ex.: sequei 6 h e o teste saiu limpo' : 'Ex.: estala no bico'}
            onChange={(event) => setNotes(event.target.value)}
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
          <button type="submit" className="primary" disabled={busy || !ready}>
            {busy ? 'Salvando…' : releasing ? 'Liberar lote' : 'Bloquear lote'}
          </button>
        </div>
      </form>
    </Overlay>
  )
}

export function LotBlockLog({ lotId, version }: { lotId: string; version: number }) {
  const [items, setItems] = useState<MaterialLotBlock[]>([])
  const [error, setError] = useState('')
  useEffect(() => {
    let alive = true
    setError('')
    setItems([])
    call<{ material_lot_blocks: MaterialLotBlock[] }>(`/api/material-lots/${lotId}/blocks`)
      .then((data) => alive && setItems(data.material_lot_blocks))
      .catch((reason) => alive && setError(reason instanceof Error ? reason.message : String(reason)))
    return () => {
      alive = false
    }
  }, [lotId, version])

  if (error) return <p className="calc-hint">{error}</p>
  if (!items.length) return null
  return (
    <div className="stock-adjust-log lot-block-log">
      <div className="calc-lines-head">
        <span>Bloqueios por defeito</span>
        <em>{plural(items.length, 'registro', 'registros')}</em>
      </div>
      <ul>
        {items.map((item) => (
          <li key={item.id}>
            <strong>{item.reasonLabel}</strong>
            <small>
              {item.notes ? `${item.notes}. ` : ''}
              Bloqueado em {when(item.blockedAt)}
              {item.blockedBy ? ` por ${item.blockedBy}` : ''}.
              {item.releasedAt
                ? ` Liberado em ${when(item.releasedAt)}${item.releasedBy ? ` por ${item.releasedBy}` : ''}: ${item.releaseNotes}.`
                : ''}
            </small>
          </li>
        ))}
      </ul>
    </div>
  )
}
