import { useEffect, useMemo, useState, type ComponentProps, type FormEvent } from 'react'
import type { PricingDefaults } from '../shared/pricing-defaults'
import {
  DEFAULT_PRICING_INPUTS,
  LineItemsEditor,
  NumberField,
  PricingCalculator,
  TimeField,
  applyPricingDefaults,
  finishingItemsOf,
  pickPricingDefaults,
  replaceFinishingItems,
  type PricingInputs,
} from './pricing'
import { decimal } from './number'

type DefaultsState = { defaults: PricingDefaults | null; updatedAt: number | null }

const ENDPOINT = '/api/pricing/defaults'

async function api<T>(init?: RequestInit): Promise<T> {
  const response = await fetch(ENDPOINT, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  })
  let body: T & { error?: string }
  try {
    body = (await response.json()) as T & { error?: string }
  } catch {
    body = { error: 'Não foi possível falar com o servidor. Tente novamente.' } as T & {
      error?: string
    }
  }
  if (!response.ok) throw new Error(body.error || 'A requisição falhou. Tente novamente.')
  return body
}

// Guardado no módulo: reabrir a calculadora não pisca "carregando" de novo.
let cached: DefaultsState | null = null

const brl = (value: number) =>
  new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(
    Number.isFinite(value) ? value : 0,
  )

const dateTime = (ms: number) =>
  new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' }).format(ms)

type CalculatorProps = Omit<ComponentProps<typeof PricingCalculator>, 'defaults' | 'onEditDefaults'>

/**
 * Calculadora + tela de Padrões de custo. A calculadora fica montada (só
 * escondida) enquanto os padrões são editados, então o cálculo em andamento
 * não se perde.
 */
export function PricingWorkspace(props: CalculatorProps) {
  const [state, setState] = useState<DefaultsState | null>(cached)
  const [loadError, setLoadError] = useState('')
  const [mode, setMode] = useState<'calculator' | 'defaults'>('calculator')

  useEffect(() => {
    let alive = true
    api<DefaultsState>()
      .then((loaded) => {
        cached = loaded
        if (alive) setState(loaded)
      })
      .catch((reason) => {
        if (!alive) return
        setLoadError(reason instanceof Error ? reason.message : 'Falha ao carregar os padrões.')
        // Sem os padrões a calculadora ainda funciona com os valores de fábrica.
        setState((current) => current ?? { defaults: null, updatedAt: null })
      })
    return () => {
      alive = false
    }
  }, [])

  if (!state) {
    return (
      <section className="calc-card" aria-busy="true">
        <p className="calc-hint">Carregando padrões de custo…</p>
      </section>
    )
  }

  return (
    <>
      {loadError && (
        <p className="modal-error" role="alert">
          Não foi possível carregar os padrões de custo ({loadError}). Usando os valores de fábrica.
        </p>
      )}
      <div hidden={mode !== 'calculator'}>
        <PricingCalculator
          {...props}
          defaults={state.defaults}
          onEditDefaults={() => setMode('defaults')}
        />
      </div>
      {mode === 'defaults' && (
        <PricingDefaultsEditor
          state={state}
          onSaved={(saved) => {
            cached = saved
            setState(saved)
            setLoadError('')
          }}
          onClose={() => setMode('calculator')}
        />
      )}
    </>
  )
}

function PricingDefaultsEditor({
  state,
  onSaved,
  onClose,
}: {
  state: DefaultsState
  onSaved: (state: DefaultsState) => void
  onClose: () => void
}) {
  const [form, setForm] = useState<PricingInputs>(() =>
    applyPricingDefaults(DEFAULT_PRICING_INPUTS, state.defaults),
  )
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')

  const set = <K extends keyof PricingInputs>(key: K, value: PricingInputs[K]) => {
    setMessage('')
    setForm((previous) => ({ ...previous, [key]: value }))
  }

  // Resumo do que os padrões significam numa hora de trabalho.
  const preview = useMemo(() => {
    const machineHour = (form.powerWatts / 1000) * form.energyTariff + form.machineHourCost
    // O preparo é da mesa inteira e depende de quantas peças ela leva: fica de fora.
    const laborPerPiece = ((form.finishMinutes + form.packingMinutes) / 60) * form.laborRate
    const finishing = form.finishing.reduce(
      (sum, item) => sum + Math.max(item.quantity, 0) * Math.max(item.unitCost, 0),
      0,
    )
    const charges = form.taxPct + form.platformPct + form.cardPct
    return { machineHour, laborPerPiece, finishing, charges }
  }, [form])
  const invalidPct = preview.charges + form.marginPct >= 99

  async function save(event: FormEvent) {
    event.preventDefault()
    if (saving) return
    setSaving(true)
    setError('')
    setMessage('')
    try {
      const saved = await api<DefaultsState>({
        method: 'PUT',
        body: JSON.stringify({ defaults: pickPricingDefaults(form) }),
      })
      onSaved(saved)
      setMessage(
        'Padrões salvos. Novos cálculos já começam com eles; no cálculo aberto, use “Aplicar padrões”.',
      )
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível salvar os padrões.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="calc">
      <div className="calc-inputs">
        <div className="calc-defaults-bar">
          <p>
            Valores que a calculadora preenche sozinha em todo novo cálculo. Peças, peso, tempo de
            impressão, lote e material continuam sendo informados em cada cálculo.
          </p>
          <div className="calc-defaults-actions">
            <button type="button" className="tiny-btn" onClick={onClose}>
              ← Voltar à calculadora
            </button>
          </div>
        </div>

        <section className="calc-card">
          <h3>Material</h3>
          <p className="calc-hint">
            Usado quando o cálculo não tem lote vinculado nem material escolhido do Estoque.
          </p>
          <div className="calc-grid-2">
            <NumberField
              label="Filamento"
              value={form.manualCostPerKg}
              onChange={(value) => set('manualCostPerKg', value)}
              suffix="R$/kg"
            />
            <NumberField
              label="Purga / torre"
              value={form.purgePct}
              onChange={(value) => set('purgePct', value)}
              suffix="%"
            />
          </div>
        </section>

        <section className="calc-card">
          <h3>Máquina e energia</h3>
          <div className="calc-grid-2">
            <NumberField
              label="Potência média"
              value={form.powerWatts}
              onChange={(value) => set('powerWatts', value)}
              suffix="W"
            />
            <NumberField
              label="Tarifa de energia"
              value={form.energyTariff}
              onChange={(value) => set('energyTariff', value)}
              suffix="R$/kWh"
            />
            <NumberField
              label="Depreciação e manutenção"
              value={form.machineHourCost}
              onChange={(value) => set('machineHourCost', value)}
              suffix="R$/h"
            />
          </div>
        </section>

        <section className="calc-card">
          <h3>Hora homem</h3>
          <div className="calc-grid-2">
            <NumberField
              label="Valor da hora"
              value={form.laborRate}
              onChange={(value) => set('laborRate', value)}
              suffix="R$/h"
            />
            <TimeField
              label="Preparação / fatiamento (por mesa)"
              value={form.prepMinutes}
              unit="min"
              onChange={(value) => set('prepMinutes', value)}
            />
            <TimeField
              label="Acabamento (mão de obra)"
              value={form.finishMinutes}
              unit="min"
              onChange={(value) => set('finishMinutes', value)}
            />
            <TimeField
              label="Embalagem / expedição"
              value={form.packingMinutes}
              unit="min"
              onChange={(value) => set('packingMinutes', value)}
            />
          </div>
        </section>

        <section className="calc-card">
          <h3>Acabamento e embalagem</h3>
          <LineItemsEditor
            title="Acabamento por peça"
            hint="Consumíveis que entram em quase todo pedido. Insumos agregados do Estoque continuam sendo escolhidos em cada cálculo."
            items={finishingItemsOf(form.finishing, 'finishing', [])}
            suggestions={['Primer', 'Tinta', 'Verniz', 'Lixa']}
            onChange={(items) =>
              set('finishing', replaceFinishingItems(form.finishing, 'finishing', [], items))
            }
          />
          <LineItemsEditor
            title="Embalagem por peça"
            hint="Caixa, etiqueta e o que mais acompanha quase toda peça enviada."
            items={finishingItemsOf(form.finishing, 'packaging', [])}
            suggestions={['Caixa', 'Etiqueta', 'Plástico bolha', 'Saco']}
            onChange={(items) =>
              set('finishing', replaceFinishingItems(form.finishing, 'packaging', [], items))
            }
          />
        </section>

        <section className="calc-card">
          <h3>Venda, taxas e margem</h3>
          <div className="calc-grid-2">
            <NumberField
              label="Overhead fixo do lote"
              value={form.overheadCost}
              onChange={(value) => set('overheadCost', value)}
              suffix="R$/lote"
            />
            <NumberField
              label="Aquisição de cliente"
              value={form.acquisitionPerPiece}
              onChange={(value) => set('acquisitionPerPiece', value)}
              suffix="R$/peça"
            />
            <NumberField
              label="Frete subsidiado"
              value={form.shippingPerPiece}
              onChange={(value) => set('shippingPerPiece', value)}
              suffix="R$/peça"
            />
            <NumberField
              label="Impostos"
              value={form.taxPct}
              onChange={(value) => set('taxPct', value)}
              suffix="%"
            />
            <NumberField
              label="Taxa da plataforma"
              value={form.platformPct}
              onChange={(value) => set('platformPct', value)}
              suffix="%"
            />
            <NumberField
              label="Taxa fixa por venda"
              value={form.platformFixed}
              onChange={(value) => set('platformFixed', value)}
              suffix="R$"
            />
            <NumberField
              label="Peças por pedido"
              value={form.piecesPerOrder}
              onChange={(value) => set('piecesPerOrder', value)}
              suffix="un"
            />
            <NumberField
              label="Antecipação / cartão"
              value={form.cardPct}
              onChange={(value) => set('cardPct', value)}
              suffix="%"
            />
            <NumberField
              label="Margem desejada"
              value={form.marginPct}
              onChange={(value) => set('marginPct', value)}
              suffix="%"
            />
            <NumberField
              label="Falha / refugo"
              value={form.failurePct}
              onChange={(value) => set('failurePct', value)}
              suffix="%"
            />
          </div>
          <label className="calc-check">
            <input
              type="checkbox"
              checked={form.roundPrice}
              onChange={(event) => set('roundPrice', event.target.checked)}
            />
            Arredondar o preço para cima em múltiplos de R$ 0,50
          </label>
        </section>
      </div>

      <aside className="calc-summary" aria-label="Resumo dos padrões de custo">
        <div className="calc-summary-head">
          <span className="kicker">Padrões de custo</span>
          <strong className="calc-price">{brl(preview.machineHour)}</strong>
          <span className="calc-margin">por hora de impressão (energia + depreciação)</span>
        </div>

        <div className="calc-tiles">
          <span>
            <small>Mão de obra de acabamento + embalagem / peça</small>
            <strong>{brl(preview.laborPerPiece)}</strong>
          </span>
          <span>
            <small>Itens de acabamento e embalagem / peça</small>
            <strong>{brl(preview.finishing)}</strong>
          </span>
          <span>
            <small>Taxas + impostos</small>
            <strong>{decimal(preview.charges, 1)}%</strong>
          </span>
        </div>

        {invalidPct && (
          <p className="calc-alert">
            Impostos + taxas + margem somam 100% ou mais: nenhum preço seria possível. Reduza os
            percentuais.
          </p>
        )}

        <form className="calc-save" onSubmit={save}>
          <p className="calc-chip">
            {state.updatedAt
              ? `Último ajuste em ${dateTime(state.updatedAt)}.`
              : 'Ainda usando os valores de fábrica.'}{' '}
            Salvar não altera produtos nem versões já gravados.
          </p>
          {error && (
            <p className="modal-error" role="alert">
              {error}
            </p>
          )}
          {message && <p className="modal-hint">{message}</p>}
          <button type="submit" className="primary" disabled={saving || invalidPct}>
            {saving ? 'Salvando…' : 'Salvar padrões'}
          </button>
          <button
            type="button"
            className="tiny-btn calc-defaults-reset"
            disabled={saving}
            onClick={() => {
              setForm(DEFAULT_PRICING_INPUTS)
              setMessage('Valores de fábrica preenchidos. Clique em “Salvar padrões” para usar.')
            }}
          >
            Preencher com valores de fábrica
          </button>
        </form>
      </aside>
    </div>
  )
}
