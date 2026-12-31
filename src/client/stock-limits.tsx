// Limites de um item do estoque: mínimo e ponto de pedido (os dois geram alerta).
import { useState, type FormEvent } from 'react'
import type { Material } from '../shared/types'
import { numberText, parseNumber, qty } from './number'
import { Overlay } from './overlay'

const read = (raw: string) => (raw.trim() ? parseNumber(raw) : 0)

export function StockLimitsModal({
  material,
  onClose,
  onSave,
}: {
  material: Material
  onClose: () => void
  onSave: (limits: { minimum_stock: number; reorder_point: number }) => Promise<void>
}) {
  const [minimum, setMinimum] = useState(numberText(material.minimumStock || null))
  const [reorder, setReorder] = useState(numberText(material.reorderPoint || null))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const min = read(minimum)
  const point = read(reorder)
  let problem = ''
  if (!(min >= 0) || !(point >= 0)) problem = 'Use números de zero para cima.'
  else if (point > 0 && point <= min)
    problem = 'O ponto de pedido precisa ser maior que o mínimo: ele avisa antes.'

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy || problem) return
    setBusy(true)
    setError('')
    try {
      await onSave({ minimum_stock: min, reorder_point: point })
      onClose()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível salvar os limites.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Overlay onClose={onClose} busy={busy}>
      <form className="modal stock-adjust-modal" onSubmit={submit}>
        <div className="modal-head">
          <h2>Limites de estoque</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Fechar">
            ×
          </button>
        </div>
        <p className="modal-hint">
          {material.name}: {qty(material.currentStock)} {material.unit} no estoque.
        </p>
        <label className="field">
          <span>Ponto de pedido ({material.unit})</span>
          <input
            type="text"
            inputMode="decimal"
            value={reorder}
            placeholder="0 = sem aviso"
            onChange={(event) => setReorder(event.target.value)}
          />
          <p className="modal-hint">
            Hora de comprar. Reserve o que você gasta até a compra chegar, mais o mínimo. O que já
            foi pedido entra na conta.
          </p>
        </label>
        <label className="field">
          <span>Estoque mínimo ({material.unit})</span>
          <input
            type="text"
            inputMode="decimal"
            value={minimum}
            placeholder="0"
            onChange={(event) => setMinimum(event.target.value)}
          />
          <p className="modal-hint">Reserva de segurança. Chegou aqui, o item aparece como “Repor”.</p>
        </label>
        {(error || problem) && (
          <p className="modal-error" role="alert">
            {error || problem}
          </p>
        )}
        <div className="modal-foot">
          <button type="button" className="ghost" onClick={onClose}>
            Cancelar
          </button>
          <button type="submit" className="primary" disabled={busy || Boolean(problem)}>
            {busy ? 'Salvando…' : 'Salvar limites'}
          </button>
        </div>
      </form>
    </Overlay>
  )
}
