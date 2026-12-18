// Ajuste de saldo do estoque, com motivo, e histórico dos ajustes.
// Rotas: POST /api/material-lots/:id/adjust, POST /api/materials/:id/adjust,
// GET /api/stock-adjustments (backend/app/routers/inventory.py).
//
// Regra do lote único: cada compra (rolo/lote) nasce na compra e morre ao
// zerar. Lote esgotado não é reaberto: entrada nova é sempre uma compra nova.
import { useEffect, useState, type FormEvent } from 'react'
import type { Material, MaterialLot, StockAdjustment } from '../shared/types'
import './stock-adjust.css'

export type AdjustTarget =
  | { kind: 'lot'; lot: MaterialLot; close?: boolean }
  | { kind: 'material'; material: Material; lots: MaterialLot[] }

export const ADJUST_REASONS = [
  { value: 'count', label: 'Contagem / pesagem' },
  { value: 'spool_end', label: 'Fim do rolo / lote encerrado' },
  { value: 'loss', label: 'Perda ou dano' },
  { value: 'found', label: 'Encontrado / sobra' },
  { value: 'correction', label: 'Correção de lançamento' },
  { value: 'other', label: 'Outro' },
]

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

// Mesmo critério do resto do ERP: com vírgula, ponto é milhar; sem vírgula,
// ponto é decimal.
const parse = (raw: string) => {
  const text = String(raw).trim()
  const cleaned = text.includes(',') ? text.replace(/\./g, '').replace(',', '.') : text
  const parsed = Number(cleaned)
  return text && Number.isFinite(parsed) ? parsed : NaN
}

const fmt = (value: number) =>
  value.toLocaleString('pt-BR', { maximumFractionDigits: 2 })

const when = (ms: number) =>
  new Date(ms).toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })

/** Saldo que está em lotes ativos (recebidos e não esgotados) do material. */
export function stockInLots(materialId: string, lots: MaterialLot[]) {
  return lots
    .filter((lot) => lot.materialId === materialId && lot.status === 'received')
    .reduce((sum, lot) => sum + lot.remainingQuantity, 0)
}

export function StockAdjustModal({
  target,
  onClose,
  onSaved,
}: {
  target: AdjustTarget
  onClose: () => void
  onSaved: (message: string) => Promise<void> | void
}) {
  const isLot = target.kind === 'lot'
  const closing = target.kind === 'lot' && Boolean(target.close)
  const unit = isLot ? target.lot.unit : target.material.unit
  const current = isLot ? target.lot.remainingQuantity : target.material.currentStock
  const inLots = isLot ? 0 : stockInLots(target.material.id, target.lots)
  const isFilament = !isLot && target.material.category === 'filament'
  const [quantity, setQuantity] = useState(closing ? '0' : String(current).replace('.', ','))
  const [reason, setReason] = useState(closing ? 'spool_end' : 'count')
  const [notes, setNotes] = useState('')
  const [touched, setTouched] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const next = parse(quantity)
  const delta = Number.isFinite(next) ? next - current : NaN
  const max = isLot ? target.lot.quantity : isFilament ? current : Infinity
  const min = isLot ? 0 : inLots
  let problem = ''
  if (!Number.isFinite(next) || next < 0) problem = 'Informe o saldo correto (zero ou mais).'
  else if (Math.abs(delta) < 1e-6) problem = 'O saldo informado é igual ao atual.'
  else if (next > max + 1e-6)
    problem = isLot
      ? `O lote só tem ${fmt(target.lot.quantity)} ${unit} comprados. Entrada a mais é uma compra nova.`
      : 'Filamento só entra no estoque por compra (cada rolo é um lote único).'
  else if (next < min - 1e-6)
    problem = `${fmt(inLots)} ${unit} estão em lotes ativos. Para baixar abaixo disso, ajuste o lote na aba Lotes.`
  else if (reason === 'other' && !notes.trim()) problem = 'Descreva o motivo do ajuste.'

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy || problem) return
    setBusy(true)
    setError('')
    try {
      const url =
        target.kind === 'lot'
          ? `/api/material-lots/${target.lot.id}/adjust`
          : `/api/materials/${target.material.id}/adjust`
      await call(url, {
        method: 'POST',
        body: JSON.stringify({ new_quantity: next, reason, notes: notes.trim() || null }),
      })
      await onSaved(
        next <= 1e-6 && isLot
          ? `Lote ${target.lot.code} encerrado: ficou esgotado no histórico.`
          : `Saldo ajustado para ${fmt(next)} ${unit}.`,
      )
      onClose()
    } catch (reasonError) {
      setError(reasonError instanceof Error ? reasonError.message : 'Não foi possível ajustar o saldo.')
    } finally {
      setBusy(false)
    }
  }

  const name =
    target.kind === 'lot'
      ? `${target.lot.code} · ${target.lot.materialName ?? 'Material removido'}`
      : target.material.name

  return (
    <div className="overlay" role="presentation" onClick={onClose}>
      <form
        className="modal stock-adjust-modal"
        onClick={(event) => event.stopPropagation()}
        onSubmit={submit}
      >
        <div className="modal-head">
          <h2>{closing ? 'Encerrar lote' : 'Ajustar saldo'}</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Fechar">
            ×
          </button>
        </div>
        <div className="settle-summary">
          <span>
            <small>{isLot ? 'Lote' : 'Material'}</small>
            <strong>{name}</strong>
          </span>
          <span>
            <small>Saldo atual</small>
            <strong>
              {fmt(current)} {unit}
            </strong>
          </span>
          {isLot ? (
            <span>
              <small>Comprado</small>
              <strong>
                {fmt(target.lot.quantity)} {unit}
              </strong>
            </span>
          ) : (
            <span>
              <small>Em lotes ativos</small>
              <strong>
                {fmt(inLots)} {unit}
              </strong>
            </span>
          )}
        </div>
        <label className="field">
          <span>Saldo correto ({unit})</span>
          <input
            type="text"
            inputMode="decimal"
            required
            autoFocus={!closing}
            value={quantity}
            onChange={(event) => {
              setQuantity(event.target.value)
              setTouched(true)
            }}
          />
        </label>
        <label className="field">
          <span>Motivo</span>
          <select value={reason} onChange={(event) => setReason(event.target.value)}>
            {ADJUST_REASONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Observação{reason === 'other' ? '' : ' (opcional)'}</span>
          <input
            type="text"
            maxLength={300}
            value={notes}
            placeholder="Ex.: pesei o rolo, sobrou só o resto no carretel"
            onChange={(event) => setNotes(event.target.value)}
          />
        </label>
        {Number.isFinite(delta) && Math.abs(delta) > 1e-6 && (
          <p className={`stock-adjust-delta ${delta < 0 ? 'out' : 'in'}`}>
            {delta > 0 ? '+' : '−'}
            {fmt(Math.abs(delta))} {unit}
          </p>
        )}
        <p className="modal-hint">
          {isLot
            ? next <= 1e-6
              ? 'Com saldo zero o lote fica esgotado: sai do estoque ativo, não volta a ser usado e fica só no histórico de compras e impressões.'
              : 'O ajuste fica registrado com o motivo. O lote nunca passa do que foi comprado.'
            : isFilament
              ? 'Aqui só se corrige o estoque de filamento sem lote (para baixo). Filamento entra sempre por compra, e cada rolo é um lote único.'
              : 'Aqui se corrige o estoque sem lote do item. O saldo dos lotes ativos se ajusta na aba Lotes.'}
        </p>
        {(error || (problem && touched)) && (
          <p className="modal-error" role="alert">
            {error || problem}
          </p>
        )}
        <div className="modal-foot">
          <button type="button" className="ghost" onClick={onClose}>
            Cancelar
          </button>
          <button type="submit" className="primary" disabled={busy || Boolean(problem)}>
            {busy ? 'Salvando…' : closing ? 'Encerrar lote' : 'Ajustar saldo'}
          </button>
        </div>
      </form>
    </div>
  )
}

export function StockAdjustmentLog({
  materialId,
  lotId,
  version,
}: {
  materialId?: string
  lotId?: string
  version: number
}) {
  const [items, setItems] = useState<StockAdjustment[] | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let alive = true
    setError('')
    const query = lotId
      ? `material_lot_id=${encodeURIComponent(lotId)}`
      : `material_id=${encodeURIComponent(materialId ?? '')}`
    call<{ stock_adjustments: StockAdjustment[] }>(`/api/stock-adjustments?${query}`)
      .then((data) => alive && setItems(data.stock_adjustments))
      .catch((reason) => alive && setError(reason instanceof Error ? reason.message : String(reason)))
    return () => {
      alive = false
    }
  }, [materialId, lotId, version])

  if (!error && items && !items.length) return null
  return (
    <div className="stock-adjust-log">
      <div className="calc-lines-head">
        <span>Ajustes de saldo</span>
        <em>{items ? `${items.length} registro(s)` : '…'}</em>
      </div>
      {error && <p className="calc-hint">{error}</p>}
      {items && items.length > 0 && (
        <ul>
          {items.slice(0, 8).map((item) => (
            <li key={item.id}>
              <span>{when(item.createdAt)}</span>
              <strong className={item.delta < 0 ? 'out' : 'in'}>
                {item.delta > 0 ? '+' : '−'}
                {fmt(Math.abs(item.delta))} {item.unit ?? ''}
              </strong>
              <small>
                {item.reasonLabel}
                {!lotId && item.lotCode ? ` · lote ${item.lotCode}` : ''}
                {item.notes ? ` · ${item.notes}` : ''}
              </small>
              <em>
                {fmt(item.quantityBefore)} → {fmt(item.quantityAfter)}
              </em>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
