import { useMemo, useState, type CSSProperties, type FormEvent } from 'react'
import type {
  Material,
  Product,
} from '../shared/types'
import { toNumber } from './number'
import {
  PRICING_DEFAULT_LIMITS,
  PRICING_DEFAULT_NUMBER_KEYS,
  type PricingDefaults,
} from '../shared/pricing-defaults'

export type LineItem = {
  id: string
  name: string
  quantity: number
  unitCost: number
  /** Item agregado vindo do Estoque: o nome fica travado; o custo pode ser editado. */
  materialId?: string
  unit?: string
  /** Desconto sobre o item, em % (0 a 100). */
  discountPct?: number
  /** Só em `finishing`: item da lista Embalagem. Sem grupo, é Acabamento. */
  group?: 'packaging'
}

/** Listas de itens da calculadora; cada uma busca só o seu tipo no Estoque. */
export type LineSection = 'aggregates' | 'finishing' | 'packaging'

const SECTION_LABELS: Record<LineSection, string> = {
  aggregates: 'Insumos agregados',
  finishing: 'Acabamento',
  packaging: 'Embalagem',
}

/** Lista da calculadora que corresponde ao tipo do item no Estoque. */
function sectionOf(material: Material): LineSection {
  // Itens de montagem (cola, parafuso) ficam na peça: entram com os agregados.
  return material.supplyGroup === 'finishing' || material.supplyGroup === 'packaging'
    ? material.supplyGroup
    : 'aggregates'
}

export function stockForSection(materials: Material[], section: LineSection) {
  return materials.filter(
    (material) => material.category === 'aggregate' && sectionOf(material) === section,
  )
}

type FinishingSection = Exclude<LineSection, 'aggregates'>

/**
 * Acabamento e embalagem são gravados juntos em `finishing`. Item salvo antes
 * da separação não tem grupo: vale o tipo dele no Estoque e, sem isso, Acabamento.
 */
export function finishingItemsOf(items: LineItem[], section: FinishingSection, stock: Material[]) {
  const packagingIds = new Set(stockForSection(stock, 'packaging').map((material) => material.id))
  return items.filter((item) => {
    const packaging =
      item.group === 'packaging' || Boolean(item.materialId && packagingIds.has(item.materialId))
    return packaging === (section === 'packaging')
  })
}

/** Troca os itens de uma das duas listas e preserva os da outra. */
export function replaceFinishingItems(
  items: LineItem[],
  section: FinishingSection,
  stock: Material[],
  next: LineItem[],
): LineItem[] {
  return section === 'finishing'
    ? [...next, ...finishingItemsOf(items, 'packaging', stock)]
    : [
        ...finishingItemsOf(items, 'finishing', stock),
        ...next.map((item): LineItem => ({ ...item, group: 'packaging' })),
      ]
}

export type PricingInputs = {
  /** Filamento escolhido no estoque: vai junto com o produto e com o job. */
  materialId?: string
  pieces: number
  weightG: number
  purgePct: number
  manualCostPerKg: number
  /** Custo de material fixo por peça; se > 0, substitui o cálculo por peso. */
  materialPerPiece: number
  printHours: number
  powerWatts: number
  energyTariff: number
  machineHourCost: number
  laborRate: number
  prepMinutes: number
  finishMinutes: number
  packingMinutes: number
  aggregates: LineItem[]
  finishing: LineItem[]
  licenseCost: number
  royaltyPerPiece: number
  overheadCost: number
  acquisitionPerPiece: number
  shippingPerPiece: number
  taxPct: number
  platformPct: number
  platformFixed: number
  piecesPerOrder: number
  cardPct: number
  marginPct: number
  failurePct: number
  roundPrice: boolean
  /** Preço de venda digitado à mão (R$ por peça). 0 ou vazio = usa o sugerido. */
  manualPrice?: number
}

export type CostLine = { key: string; label: string; value: number }

export type PricingResult = {
  pieces: number
  lines: CostLine[]
  variablePerPiece: number
  fixedPerPiece: number
  costPerPiece: number
  platformFixedPerPiece: number
  chargesPct: number
  breakEvenPrice: number
  /** Preço calculado pela margem desejada. */
  suggestedPrice: number
  /** Preço que vale: o manual, se informado, senão o sugerido. */
  salePrice: number
  isManualPrice: boolean
  profitPerPiece: number
  effectiveMarginPct: number
  lotCost: number
  lotRevenue: number
  lotProfit: number
  invalidPct: boolean
}

// Sem exemplos fixos: custo fantasma não deve entrar no preço. Os agregados
// vêm do Estoque ou são digitados manualmente pelo usuário.
const DEFAULT_AGGREGATES: LineItem[] = []

const DEFAULT_FINISHING: LineItem[] = [
  { id: 'f1', name: 'Lixa / massa', quantity: 1, unitCost: 0.15 },
  { id: 'f2', name: 'Caixa e etiqueta', quantity: 1, unitCost: 0.5, group: 'packaging' },
]

export const DEFAULT_PRICING_INPUTS: PricingInputs = {
  pieces: 10,
  weightG: 45,
  purgePct: 8,
  manualCostPerKg: 110,
  materialPerPiece: 0,
  printHours: 3,
  powerWatts: 120,
  energyTariff: 0.95,
  machineHourCost: 1,
  laborRate: 40,
  prepMinutes: 10,
  finishMinutes: 6,
  packingMinutes: 3,
  aggregates: DEFAULT_AGGREGATES,
  finishing: DEFAULT_FINISHING,
  licenseCost: 0,
  royaltyPerPiece: 0,
  overheadCost: 0,
  acquisitionPerPiece: 0,
  shippingPerPiece: 0,
  taxPct: 6,
  platformPct: 14,
  platformFixed: 4,
  piecesPerOrder: 1,
  cardPct: 0,
  marginPct: 30,
  failurePct: 5,
  roundPrice: true,
}

/**
 * Sobrepõe os padrões de custo salvos (Padrões de custo) aos campos da
 * calculadora. Só mexe nos custos de operação: peças, peso, tempo, lote,
 * material e agregados do cálculo ficam como estão.
 */
export function applyPricingDefaults(
  inputs: PricingInputs,
  defaults: PricingDefaults | null | undefined,
): PricingInputs {
  if (!defaults) return inputs
  const next: PricingInputs = { ...inputs }
  for (const key of PRICING_DEFAULT_NUMBER_KEYS) {
    const value = defaults[key]
    if (typeof value === 'number' && Number.isFinite(value)) next[key] = value
  }
  if (typeof defaults.roundPrice === 'boolean') next.roundPrice = defaults.roundPrice
  if (Array.isArray(defaults.finishing))
    next.finishing = defaults.finishing.map((item, index) => ({
      id: `def-${index}-${Date.now()}`,
      name: item.name,
      quantity: item.quantity,
      unitCost: item.unitCost,
      ...(item.group ? { group: item.group } : {}),
    }))
  return next
}

/** Extrai dos campos da calculadora só o que vira padrão de custo. */
export function pickPricingDefaults(inputs: PricingInputs): PricingDefaults {
  const defaults: PricingDefaults = { roundPrice: inputs.roundPrice }
  for (const key of PRICING_DEFAULT_NUMBER_KEYS) defaults[key] = positive(inputs[key])
  defaults.finishing = inputs.finishing
    .filter((item) => item.name.trim() || positive(item.unitCost) > 0)
    .map((item) => ({
      name: item.name.trim(),
      quantity: positive(item.quantity),
      unitCost: positive(item.unitCost),
      ...(item.group ? { group: item.group } : {}),
    }))
  return defaults
}

const positive = (value: number) => (Number.isFinite(value) && value > 0 ? value : 0)

/** Custo de um item da lista por peça: quantidade × custo, menos o desconto (%). */
export function lineItemCost(item: LineItem) {
  const discount = Math.min(positive(item.discountPct ?? 0), 100)
  return positive(item.quantity) * positive(item.unitCost) * (1 - discount / 100)
}
/** Acima disso o fator 1/(1 − falha) explode; o mesmo teto vale nos padrões. */
const MAX_FAILURE_PCT = PRICING_DEFAULT_LIMITS.failurePct
const clampPct = (value: number) => Math.min(Math.max(Number.isFinite(value) ? value : 0, 0), 100)

/**
 * Pure pricing engine. Every monetary input is in BRL, weights in grams and
 * time in hours/minutes. Percent charges are applied on the sale price, so the
 * price is a gross-up, not a markup over the cost.
 */
export function computePricing(inputs: PricingInputs): PricingResult {
  const pieces = positive(inputs.pieces) || 1
  const manualMaterial =
    (positive(inputs.weightG) / 1000) *
    positive(inputs.manualCostPerKg) *
    (1 + positive(inputs.purgePct) / 100)
  const material = positive(inputs.materialPerPiece) || manualMaterial
  // Tempo de impressão e preparo/fatiamento são da mesa inteira (todas as
  // peças do lote): rateados por peça. Acabamento e embalagem são por peça.
  const printHoursPerPiece = positive(inputs.printHours) / pieces
  const energy = printHoursPerPiece * (positive(inputs.powerWatts) / 1000) * positive(inputs.energyTariff)
  const machine = printHoursPerPiece * positive(inputs.machineHourCost)
  const labor =
    ((positive(inputs.prepMinutes) / pieces + positive(inputs.finishMinutes) + positive(inputs.packingMinutes)) /
      60) *
    positive(inputs.laborRate)
  const aggregateCost = inputs.aggregates.reduce((sum, item) => sum + lineItemCost(item), 0)
  const finishingCost = inputs.finishing.reduce((sum, item) => sum + lineItemCost(item), 0)
  const shipping = positive(inputs.shippingPerPiece)
  // Refugo: uma impressão que falha perde material, energia e hora de máquina,
  // mas nunca chega a ser acabada, embalada ou enviada. Com taxa de falha f,
  // cada peça boa custa 1/(1 − f) impressões (20% de falha: 5 impressões
  // rendem 4 peças boas, fator 1,25 e não 1,20).
  const printCost = material + energy + machine
  const failureRate = Math.min(positive(inputs.failurePct), MAX_FAILURE_PCT) / 100
  const failureCost = printCost / (1 - failureRate) - printCost
  const variablePerPiece =
    printCost + failureCost + labor + aggregateCost + finishingCost + shipping

  const license = positive(inputs.licenseCost) / pieces
  const overhead = positive(inputs.overheadCost) / pieces
  const royalty = positive(inputs.royaltyPerPiece)
  const acquisition = positive(inputs.acquisitionPerPiece)
  const fixedPerPiece = license + overhead + royalty + acquisition
  const costPerPiece = variablePerPiece + fixedPerPiece

  const piecesPerOrder = positive(inputs.piecesPerOrder) || 1
  const platformFixedPerPiece = positive(inputs.platformFixed) / piecesPerOrder
  const chargesPct = clampPct(inputs.taxPct) + clampPct(inputs.platformPct) + clampPct(inputs.cardPct)
  const marginPct = Math.max(Number.isFinite(inputs.marginPct) ? inputs.marginPct : 0, 0)
  const breakEvenDenominator = 1 - chargesPct / 100
  const denominator = breakEvenDenominator - marginPct / 100
  // Preço manual: a margem deixa de ser entrada e passa a ser resultado.
  const manualPrice = positive(inputs.manualPrice ?? 0)
  const isManualPrice = manualPrice > 0
  const invalidPct = !isManualPrice && denominator <= 0.01
  const breakEvenPrice =
    breakEvenDenominator <= 0.01 ? 0 : (costPerPiece + platformFixedPerPiece) / breakEvenDenominator
  const rawPrice = denominator <= 0.01 ? 0 : (costPerPiece + platformFixedPerPiece) / denominator
  // Fecha os centavos antes de subir para o próximo R$ 0,50: sem isso, um
  // preço exato como 10 vira 10,000000000000002 no ponto flutuante e sobe a 10,50.
  const suggestedPrice =
    inputs.roundPrice && rawPrice > 0 ? Math.ceil(Math.round(rawPrice * 100) / 50) / 2 : rawPrice
  const salePrice = isManualPrice ? manualPrice : suggestedPrice
  const charges = (salePrice * chargesPct) / 100 + platformFixedPerPiece
  const profitPerPiece = salePrice - charges - costPerPiece
  const effectiveMarginPct = salePrice > 0 ? (profitPerPiece / salePrice) * 100 : 0

  const lines: CostLine[] = [
    { key: 'material', label: 'Material', value: material },
    { key: 'energy', label: 'Energia elétrica', value: energy },
    { key: 'machine', label: 'Depreciação e manutenção', value: machine },
    { key: 'labor', label: 'Hora homem', value: labor },
    { key: 'aggregates', label: 'Insumos agregados', value: aggregateCost },
    { key: 'finishing', label: 'Acabamento e embalagem', value: finishingCost },
    { key: 'shipping', label: 'Frete', value: shipping },
    { key: 'failure', label: 'Refugo / falha', value: failureCost },
    { key: 'license', label: 'Licença / arquivo', value: license },
    { key: 'overhead', label: 'Overhead fixo', value: overhead },
    { key: 'royalty', label: 'Royalty', value: royalty },
    { key: 'acquisition', label: 'Aquisição de cliente', value: acquisition },
  ].filter((line) => line.value > 0)

  return {
    pieces,
    lines,
    variablePerPiece,
    fixedPerPiece,
    costPerPiece,
    platformFixedPerPiece,
    chargesPct,
    breakEvenPrice,
    suggestedPrice,
    salePrice,
    isManualPrice,
    profitPerPiece,
    effectiveMarginPct,
    lotCost: costPerPiece * pieces,
    lotRevenue: salePrice * pieces,
    lotProfit: profitPerPiece * pieces,
    invalidPct,
  }
}

const brl = (value: number) =>
  new Intl.NumberFormat('pt-BR', {
    style: 'currency',
    currency: 'BRL',
    maximumFractionDigits: 2,
  }).format(Number.isFinite(value) ? value : 0)

export type SaveProductPayload = {
  name: string
  sku: string
  description: string
  versionLabel: string
  versionNotes: string
  inputs: PricingInputs
  result: PricingResult
}

/**
 * Numeric inputs keep what was typed while focused, so a half-typed "1,4" is
 * not rounded away before the user reaches the cents. The number is committed
 * on every keystroke (parsed with either comma or dot) and reformatted on blur.
 */
const formatNumber = (value: number, decimals?: number) => {
  const safe = Number.isFinite(value) ? value : 0
  if (decimals) return safe.toFixed(decimals).replace('.', ',')
  return String(Math.round(safe * 10000) / 10000).replace('.', ',')
}

function DraftNumberInput({
  value,
  onChange,
  decimals,
  className,
  ariaLabel,
}: {
  value: number
  onChange: (value: number) => void
  decimals?: number
  className?: string
  ariaLabel?: string
}) {
  const [draft, setDraft] = useState<string | null>(null)
  return (
    <input
      type="text"
      inputMode="decimal"
      className={className}
      aria-label={ariaLabel}
      value={draft ?? formatNumber(value, decimals)}
      onChange={(event) => {
        const text = event.target.value
        setDraft(text)
        onChange(toNumber(text))
      }}
      onFocus={() => setDraft(formatNumber(value, decimals))}
      onBlur={() => setDraft(null)}
    />
  )
}

export function NumberField({
  label,
  value,
  onChange,
  suffix,
}: {
  label: string
  value: number
  onChange: (value: number) => void
  suffix?: string
}) {
  // Money fields keep two decimals; the others only show what they need.
  const decimals = suffix?.startsWith('R$') ? 2 : undefined
  return (
    <label className="calc-field">
      <span>{label}</span>
      <span className="calc-input">
        <DraftNumberInput value={value} onChange={onChange} decimals={decimals} />
        {suffix && <em>{suffix}</em>}
      </span>
    </label>
  )
}

/**
 * Time fields accept either a decimal (3,5) or the clock notation used on the
 * shop floor (3:50). The clock part is always the fraction of the unit written
 * in the label, so "3:50" reads 3 h 50 min on an hours field and 3 min 50 s on
 * a minutes field. The stored value is always decimal.
 */
const formatClock = (value: number) => {
  const total = Number.isFinite(value) ? Math.max(value, 0) : 0
  let whole = Math.floor(total)
  let rest = Math.round((total - whole) * 60)
  if (rest === 60) {
    whole += 1
    rest = 0
  }
  return `${whole}:${String(rest).padStart(2, '0')}`
}

const parseClock = (raw: string) => {
  const text = raw.trim()
  if (!text) return 0
  if (text.includes(':')) {
    const [head, tail] = text.split(':')
    const whole = toNumber(head)
    const rest = Math.min(Math.max(toNumber(tail), 0), 59)
    return whole + rest / 60
  }
  return toNumber(text)
}

export function TimeField({
  label,
  value,
  unit,
  onChange,
}: {
  label: string
  value: number
  unit: 'h' | 'min'
  onChange: (value: number) => void
}) {
  const [draft, setDraft] = useState<string | null>(null)
  return (
    <label className="calc-field">
      <span>{label}</span>
      <span className="calc-input">
        <input
          type="text"
          value={draft ?? formatClock(value)}
          placeholder={unit === 'h' ? '3:30' : '10:00'}
          title={`Aceita ${unit === 'h' ? '3:30 (3 h 30 min)' : '3:50 (3 min 50 s)'} ou decimal`}
          onChange={(event) => {
            const text = event.target.value
            setDraft(text)
            onChange(parseClock(text))
          }}
          onFocus={(event) => {
            setDraft(formatClock(value))
            event.currentTarget.select()
          }}
          onBlur={() => setDraft(null)}
        />
        <em>{unit}</em>
      </span>
    </label>
  )
}

const normalizeText = (value: string) =>
  value
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .trim()
    .toLowerCase()

/** Itens livres (sem vínculo com o Estoque) que contam no custo. */
export function freeLineItems(items: LineItem[]) {
  return items.filter(
    (item) => !item.materialId && (item.name.trim() || positive(item.unitCost) > 0),
  )
}

type StockOption = { kind: 'stock'; material: Material } | { kind: 'free'; name: string }

function StockSearch({
  stock,
  section,
  linkedIds,
  onPickStock,
  onPickFree,
  label,
}: {
  stock: Material[]
  section: LineSection
  linkedIds: Set<string>
  onPickStock: (material: Material) => void
  onPickFree: (name: string) => void
  label: string
}) {
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(0)
  const term = normalizeText(query)
  const matchesTerm = (material: Material) => {
    if (!term) return true
    const haystack = normalizeText(
      [material.name, material.brand, material.colorName, material.supplier, material.location]
        .filter(Boolean)
        .join(' '),
    )
    return term.split(/\s+/).every((part) => haystack.includes(part))
  }
  const available = stockForSection(stock, section).filter(
    (material) => !linkedIds.has(material.id),
  )
  const matches = available.filter(matchesTerm).slice(0, 8)
  // Achou o item, mas ele é de outro tipo: diz em qual lista procurar.
  const elsewhere =
    term && !matches.length
      ? stock.find((material) => sectionOf(material) !== section && matchesTerm(material))
      : undefined
  const exact = stock.some((material) => normalizeText(material.name) === term)
  const options: StockOption[] = [
    ...matches.map((material): StockOption => ({ kind: 'stock', material })),
    ...(term && !exact ? [{ kind: 'free', name: query.trim() } as StockOption] : []),
  ]

  function pick(index: number) {
    const option = options[index]
    if (!option) return
    if (option.kind === 'stock') onPickStock(option.material)
    else onPickFree(option.name)
    setQuery('')
    setActive(0)
    setOpen(false)
  }

  return (
    <div className="calc-stock-search">
      <input
        type="search"
        value={query}
        placeholder="Buscar no Estoque ou digitar item livre…"
        aria-label={label}
        role="combobox"
        aria-expanded={open && options.length > 0}
        aria-autocomplete="list"
        onFocus={() => setOpen(true)}
        onBlur={() => window.setTimeout(() => setOpen(false), 150)}
        onChange={(event) => {
          setQuery(event.target.value)
          setActive(0)
          setOpen(true)
        }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown') {
            event.preventDefault()
            setOpen(true)
            setActive((value) => Math.min(value + 1, Math.max(options.length - 1, 0)))
          } else if (event.key === 'ArrowUp') {
            event.preventDefault()
            setActive((value) => Math.max(value - 1, 0))
          } else if (event.key === 'Enter') {
            event.preventDefault()
            if (open && options.length) pick(active)
          } else if (event.key === 'Escape') {
            setOpen(false)
          }
        }}
      />
      {open && (
        <ul className="calc-stock-options" role="listbox">
          {options.map((option, index) => (
            <li
              key={option.kind === 'stock' ? option.material.id : 'free'}
              role="option"
              aria-selected={index === active}
              className={[index === active ? 'is-active' : '', option.kind === 'free' ? 'is-free' : '']
                .filter(Boolean)
                .join(' ')}
              onMouseDown={(event) => {
                event.preventDefault()
                pick(index)
              }}
              onMouseEnter={() => setActive(index)}
            >
              {option.kind === 'stock' ? (
                <>
                  <strong>{option.material.name}</strong>
                  <small>
                    {option.material.currentStock} {option.material.unit} em estoque ·{' '}
                    {brl(option.material.costPerUnit)}/{option.material.unit}
                  </small>
                </>
              ) : (
                <>
                  <strong>Usar “{option.name}” como item livre</strong>
                  <small>Fora do Estoque: entra no custo, mas não dá baixa.</small>
                </>
              )}
            </li>
          ))}
          {elsewhere ? (
            <li className="is-empty">
              “{elsewhere.name}” é do tipo {SECTION_LABELS[sectionOf(elsewhere)]} no Estoque: adicione
              pela lista {SECTION_LABELS[sectionOf(elsewhere)]}.
            </li>
          ) : (
            !options.length && (
              <li className="is-empty">
                {stockForSection(stock, section).length
                  ? 'Todos os itens deste tipo já estão na lista.'
                  : section === 'aggregates'
                    ? 'Nenhum item agregado no Estoque. Cadastre em Estoque → Agregados.'
                    : `Nenhum item de ${SECTION_LABELS[section]} no Estoque. Cadastre em Estoque → Insumos.`}
              </li>
            )
          )}
        </ul>
      )}
    </div>
  )
}

export function LineItemsEditor({
  title,
  hint,
  items,
  suggestions,
  onChange,
  stock,
  section = 'aggregates',
  unitLabel = 'peça',
}: {
  title: string
  hint: string
  items: LineItem[]
  suggestions: string[]
  onChange: (items: LineItem[]) => void
  /** Todos os agregados do Estoque; a busca lista só os do tipo de `section`. */
  stock?: Material[]
  section?: LineSection
  /** A que se refere o total da lista: peça (calculadora) ou kit. */
  unitLabel?: string
}) {
  const update = (id: string, patch: Partial<LineItem>) =>
    onChange(items.map((item) => (item.id === id ? { ...item, ...patch } : item)))
  const total = items.reduce((sum, item) => sum + lineItemCost(item), 0)
  // Desconto por item só na calculadora (com Estoque); os padrões de custo não guardam desconto.
  const withDiscount = Boolean(stock)
  const stockById = new Map((stock ?? []).map((material) => [material.id, material] as const))
  const linkedIds = new Set(
    items.map((item) => item.materialId).filter((id): id is string => Boolean(id)),
  )
  const stockByName = new Map(
    (stock ?? []).map((material) => [normalizeText(material.name), material] as const),
  )
  const addRow = (row: Omit<LineItem, 'id'>) =>
    onChange([...items, { id: `line-${Date.now()}-${items.length}`, ...row }])
  return (
    <div className="calc-lines-editor">
      <div className="calc-lines-head">
        <span>{title}</span>
        <em>
          {brl(total)} / {unitLabel}
        </em>
      </div>
      <p className="calc-hint">{hint}</p>
      {withDiscount && items.length > 0 && (
        <div className="calc-item-row calc-item-cols has-disc" aria-hidden="true">
          <span>Item</span>
          <span>Qtd</span>
          <span>Custo un.</span>
          <span>Desc. %</span>
          <span />
        </div>
      )}
      {items.map((item) => {
        // Item livre com o mesmo nome de um item do Estoque: oferece o vínculo.
        const match =
          stock && !item.materialId ? stockByName.get(normalizeText(item.name)) : undefined
        const linkable = match && !linkedIds.has(match.id) ? match : null
        // Custo editado à mão num item do Estoque: mostra e permite voltar ao custo do Estoque.
        const stockCost = item.materialId ? stockById.get(item.materialId)?.costPerUnit : undefined
        const costEdited =
          stockCost !== undefined && Math.abs(positive(item.unitCost) - stockCost) >= 0.005
        return (
          <div className={`calc-item-row${withDiscount ? ' has-disc' : ''}`} key={item.id}>
            {item.materialId ? (
              <span className="calc-item-free">
                <span
                  className={`calc-item-static${costEdited ? ' is-edited' : ''}`}
                  title={`${item.name} · vinculado ao Estoque`}
                >
                  {item.name}
                  {item.unit && <small> · {item.unit}</small>}
                </span>
                {costEdited && (
                  <button
                    type="button"
                    className="calc-item-link"
                    title={`Custo do Estoque: ${brl(stockCost ?? 0)}. Clique para voltar a ele.`}
                    onClick={() => update(item.id, { unitCost: stockCost })}
                  >
                    restaurar
                  </button>
                )}
              </span>
            ) : (
              <span className="calc-item-free">
                <input
                  className="calc-item-name"
                  value={item.name}
                  placeholder={suggestions[items.length % suggestions.length] ?? 'Item'}
                  onChange={(event) => update(item.id, { name: event.target.value })}
                  aria-label="Item"
                  title={stock ? 'Item livre: fora do Estoque, não dá baixa' : undefined}
                />
                {stock &&
                  (linkable ? (
                    <button
                      type="button"
                      className="calc-item-link"
                      title={`Vincular a “${linkable.name}” do Estoque`}
                      onClick={() =>
                        update(item.id, {
                          name: linkable.name,
                          unitCost: linkable.costPerUnit,
                          materialId: linkable.id,
                          unit: linkable.unit,
                        })
                      }
                    >
                      vincular
                    </button>
                  ) : (
                    <em className="calc-item-tag">livre</em>
                  ))}
              </span>
            )}
            <DraftNumberInput
              className="calc-item-qty"
              value={item.quantity}
              onChange={(value) => update(item.id, { quantity: value })}
              ariaLabel="Quantidade"
            />
            <DraftNumberInput
              className={`calc-item-cost${costEdited ? ' is-edited' : ''}`}
              value={item.unitCost}
              onChange={(value) => update(item.id, { unitCost: value })}
              decimals={2}
              ariaLabel="Custo unitário"
            />
            {withDiscount && (
              <DraftNumberInput
                className="calc-item-disc"
                value={item.discountPct ?? 0}
                onChange={(value) =>
                  update(item.id, { discountPct: Math.min(Math.max(value, 0), 100) })
                }
                ariaLabel="Desconto em %"
              />
            )}
            <button
              type="button"
              className="calc-item-remove"
              aria-label="Remover item"
              onClick={() => onChange(items.filter((row) => row.id !== item.id))}
            >
              ×
            </button>
          </div>
        )
      })}
      {stock ? (
        <StockSearch
          stock={stock}
          section={section}
          linkedIds={linkedIds}
          label={`Adicionar a ${title} do Estoque`}
          onPickStock={(material) =>
            addRow({
              name: material.name,
              quantity: 1,
              unitCost: material.costPerUnit,
              materialId: material.id,
              unit: material.unit,
            })
          }
          onPickFree={(name) => addRow({ name, quantity: 1, unitCost: 0 })}
        />
      ) : (
        <button
          type="button"
          className="tiny-btn"
          onClick={() => addRow({ name: '', quantity: 1, unitCost: 0 })}
        >
          + Adicionar item
        </button>
      )}
    </div>
  )
}

export function PricingCalculator({
  materials,
  product,
  initialInputs,
  defaults,
  onEditDefaults,
  onSave,
  onCancelEdit,
  onNewCalculation,
}: {
  materials: Material[]
  product: Product | null
  initialInputs?: PricingInputs
  /** Padrões de custo salvos; null = valores de fábrica. */
  defaults?: PricingDefaults | null
  onEditDefaults?: () => void
  onSave: (payload: SaveProductPayload) => Promise<void>
  /** Sai da edição de um produto sem salvar. */
  onCancelEdit?: () => void
  /** Larga o produto em edição e abre a calculadora com os campos padrão. */
  onNewCalculation?: () => void
}) {
  // Nova precificação começa pelos padrões salvos. Uma versão já salva de um
  // produto abre exatamente como foi gravada, para reproduzir o mesmo preço.
  const [inputs, setInputs] = useState<PricingInputs>(() => {
    const base = { ...DEFAULT_PRICING_INPUTS, ...(initialInputs ?? {}) }
    return product ? base : applyPricingDefaults(base, defaults)
  })
  const [name, setName] = useState(product?.name ?? '')
  const [sku, setSku] = useState(product?.sku ?? '')
  const [description, setDescription] = useState(product?.description ?? '')
  // Como a tela abriu (ou foi salva por último), para avisar antes de descartar.
  const [savedForm, setSavedForm] = useState(() => JSON.stringify([inputs, name, sku, description]))
  const [versionLabel, setVersionLabel] = useState('')
  const [versionNotes, setVersionNotes] = useState('')
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  // Clicking a color in the composition bar highlights its breakdown row.
  const [focusedSegment, setFocusedSegment] = useState<string | null>(null)

  function leaveEdit(leave: () => void) {
    const changed =
      JSON.stringify([inputs, name, sku, description]) !== savedForm || versionLabel || versionNotes
    if (changed && !window.confirm('Descartar as alterações que ainda não foram salvas?')) return
    leave()
  }

  const result = useMemo(() => computePricing(inputs), [inputs])
  // Com preço manual, o slider mostra a margem que esse preço entrega.
  const sliderMargin = result.isManualPrice ? result.effectiveMarginPct : inputs.marginPct

  // The price is split into every cost line, the sale charges and the final
  // net profit — the same numbers the breakdown below lists.
  const stackTotal = Math.max(result.salePrice, 0)
  const stackSegments = useMemo(() => {
    const palette = [
      '#7d7bf0',
      '#4aa8ff',
      '#39c4d6',
      '#4ad46a',
      '#c8a15a',
      '#ff9f0a',
      '#ff6482',
      '#c06ef5',
      '#6fd7ff',
      '#a9a3f5',
      '#5ac8fa',
      '#ffd60a',
    ]
    const rows = result.lines.map((line, index) => ({
      key: line.key,
      label: line.label,
      value: line.value,
      color: palette[index % palette.length],
    }))
    const charges = Math.max(0, stackTotal - result.costPerPiece - result.profitPerPiece)
    rows.push({ key: 'charges', label: 'Taxas e impostos', value: charges, color: '#9a99b4' })
    rows.push(
      result.profitPerPiece >= 0
        ? { key: 'profit', label: 'Lucro líquido', value: result.profitPerPiece, color: '#2ec27e' }
        : { key: 'loss', label: 'Prejuízo', value: Math.abs(result.profitPerPiece), color: '#e5484d' },
    )
    return rows
  }, [result, stackTotal])

  const set = <K extends keyof PricingInputs>(key: K, value: PricingInputs[K]) =>
    setInputs((previous) => ({ ...previous, [key]: value }))

  function applyMaterial(materialId: string) {
    const material = materials.find((item) => item.id === materialId)
    if (!material) return
    // cost per kg, whatever unit the inventory uses
    const perKg =
      material.unit === 'g'
        ? material.costPerUnit * 1000
        : material.unit === 'un'
          ? material.costPerUnit
          : material.costPerUnit
    setInputs((previous) => ({
      ...previous,
      materialId: materialId,
      manualCostPerKg: perKg,
      materialPerPiece: 0,
    }))
  }

  const aggregateMaterials = materials.filter((material) => material.category === 'aggregate')
  // Itens livres (fora do Estoque) só são gravados com a permissão do usuário.
  const setFinishing = (section: 'finishing' | 'packaging', items: LineItem[]) =>
    set('finishing', replaceFinishingItems(inputs.finishing, section, aggregateMaterials, items))
  const freeItems = [...freeLineItems(inputs.aggregates), ...freeLineItems(inputs.finishing)]
  const freeKey = freeItems.map((item) => `${item.id}:${item.name.trim()}`).join('|')
  // Guarda quais itens livres o usuário viu no aviso; mudou a lista, pergunta de novo.
  const [askedFreeKey, setAskedFreeKey] = useState('')
  const confirmFree = freeItems.length > 0 && askedFreeKey === freeKey

  async function save(event: FormEvent) {
    event.preventDefault()
    if (saving) return
    if (!name.trim()) {
      setError('Informe o nome do produto.')
      return
    }
    if (freeItems.length && !confirmFree) {
      setAskedFreeKey(freeKey)
      return
    }
    setAskedFreeKey('')
    setSaving(true)
    setError('')
    setMessage('')
    try {
      await onSave({
        name: name.trim(),
        sku: sku.trim(),
        description: description.trim(),
        versionLabel: versionLabel.trim(),
        versionNotes: versionNotes.trim(),
        inputs,
        result,
      })
      setSavedForm(JSON.stringify([inputs, name, sku, description]))
      setMessage(product ? 'Nova versão salva.' : 'Produto criado com a primeira versão.')
      setVersionLabel('')
      setVersionNotes('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível salvar o produto.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="calc">
      <div className={`calc-mode ${product ? 'editing' : ''}`} role="status">
        <span className="calc-mode-tag">{product ? 'Editando produto' : 'Novo cálculo'}</span>
        <p>
          {product ? (
            <>
              <strong>{product.name}</strong> · v{product.currentVersion} vigente. Salvar cria uma nova
              versão deste produto.
            </>
          ) : (
            'Não está ligado a nenhum produto cadastrado. Salvar cria um produto novo.'
          )}
        </p>
        {product && (
          <div className="calc-mode-actions">
            {onCancelEdit && (
              <button
                type="button"
                className="tiny-btn"
                disabled={saving}
                onClick={() => leaveEdit(onCancelEdit)}
              >
                Voltar ao produto
              </button>
            )}
            {onNewCalculation && (
              <button
                type="button"
                className="tiny-btn"
                disabled={saving}
                onClick={() => leaveEdit(onNewCalculation)}
              >
                Cancelar edição e fazer novo cálculo
              </button>
            )}
          </div>
        )}
      </div>
      <div className="calc-inputs">
        <section className="calc-card">
          <h3>Peças e material</h3>
          <p className="calc-hint">
            Escolha um material do Estoque para usar o custo dele, ou preencha manualmente.
          </p>
          <label className="calc-field">
            <span>Usar custo do Estoque</span>
            <select
              value={inputs.materialId ?? ''}
              onChange={(event) => applyMaterial(event.target.value)}
            >
              <option value="">Escolher material…</option>
              {materials
                .filter((material) => material.category !== 'aggregate')
                .map((material) => (
                  <option key={material.id} value={material.id}>
                    {material.name} · {brl(material.costPerUnit)}/{material.unit}
                  </option>
                ))}
            </select>
          </label>
          <div className="calc-grid-2">
            <NumberField label="Peças na mesa (lote)" value={inputs.pieces} onChange={(value) => set('pieces', value)} />
            <NumberField
              label="Peso por peça"
              value={inputs.weightG}
              onChange={(value) => set('weightG', value)}
              suffix="g"
            />
            <NumberField
              label="Filamento"
              value={inputs.manualCostPerKg}
              onChange={(value) => set('manualCostPerKg', value)}
              suffix="R$/kg"
            />
            <NumberField
              label="Purga / torre"
              value={inputs.purgePct}
              onChange={(value) => set('purgePct', value)}
              suffix="%"
            />
          </div>
        </section>

        <section className="calc-card">
          <h3>Máquina e energia</h3>
          <div className="calc-grid-2">
            <TimeField
              label="Tempo de impressão (mesa inteira)"
              value={inputs.printHours}
              unit="h"
              onChange={(value) => set('printHours', value)}
            />
            <NumberField
              label="Potência média"
              value={inputs.powerWatts}
              onChange={(value) => set('powerWatts', value)}
              suffix="W"
            />
            <NumberField
              label="Tarifa de energia"
              value={inputs.energyTariff}
              onChange={(value) => set('energyTariff', value)}
              suffix="R$/kWh"
            />
            <NumberField
              label="Depreciação e manutenção"
              value={inputs.machineHourCost}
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
              value={inputs.laborRate}
              onChange={(value) => set('laborRate', value)}
              suffix="R$/h"
            />
            <TimeField
              label="Preparação / fatiamento (por mesa)"
              value={inputs.prepMinutes}
              unit="min"
              onChange={(value) => set('prepMinutes', value)}
            />
            <TimeField
              label="Acabamento (mão de obra)"
              value={inputs.finishMinutes}
              unit="min"
              onChange={(value) => set('finishMinutes', value)}
            />
            <TimeField
              label="Embalagem / expedição"
              value={inputs.packingMinutes}
              unit="min"
              onChange={(value) => set('packingMinutes', value)}
            />
          </div>
        </section>

        <section className="calc-card">
          <h3>Insumos agregados, acabamento e embalagem</h3>
          <LineItemsEditor
            title="Insumos agregados"
            hint="Peças e itens de montagem que ficam no produto: corrente, argola, ímã, parafuso, cola."
            items={inputs.aggregates}
            suggestions={['Corrente de chaveiro', 'Ímã', 'Parafuso', 'Inserto']}
            onChange={(items) => set('aggregates', items)}
            stock={aggregateMaterials}
          />
          <LineItemsEditor
            title="Acabamento"
            hint="Consumíveis de acabamento por peça: primer, tinta, verniz, lixa."
            items={finishingItemsOf(inputs.finishing, 'finishing', aggregateMaterials)}
            suggestions={['Primer', 'Tinta', 'Verniz', 'Lixa']}
            onChange={(items) => setFinishing('finishing', items)}
            stock={aggregateMaterials}
            section="finishing"
          />
          <LineItemsEditor
            title="Embalagem"
            hint="O que embala e identifica cada peça: caixa, plástico bolha, etiqueta."
            items={finishingItemsOf(inputs.finishing, 'packaging', aggregateMaterials)}
            suggestions={['Caixa', 'Etiqueta', 'Plástico bolha', 'Saco']}
            onChange={(items) => setFinishing('packaging', items)}
            stock={aggregateMaterials}
            section="packaging"
          />
          <p className="calc-hint calc-stock-note">
            Itens do Estoque ficam com o nome travado e dão baixa ao concluir o job; o custo vem
            do Estoque, mas pode ser editado só para este cálculo. O desconto (%) vale por item.
            Item livre entra só no custo, e o salvamento pede sua confirmação.
          </p>
        </section>

        <section className="calc-card">
          <h3>Licença, logística e venda</h3>
          <div className="calc-grid-2">
            <NumberField
              label="Licença do arquivo"
              value={inputs.licenseCost}
              onChange={(value) => set('licenseCost', value)}
              suffix="R$/lote"
            />
            <NumberField
              label="Royalty"
              value={inputs.royaltyPerPiece}
              onChange={(value) => set('royaltyPerPiece', value)}
              suffix="R$/peça"
            />
            <NumberField
              label="Overhead fixo do lote"
              value={inputs.overheadCost}
              onChange={(value) => set('overheadCost', value)}
              suffix="R$/lote"
            />
            <NumberField
              label="Aquisição de cliente"
              value={inputs.acquisitionPerPiece}
              onChange={(value) => set('acquisitionPerPiece', value)}
              suffix="R$/peça"
            />
            <NumberField
              label="Frete subsidiado"
              value={inputs.shippingPerPiece}
              onChange={(value) => set('shippingPerPiece', value)}
              suffix="R$/peça"
            />
            <NumberField
              label="Impostos"
              value={inputs.taxPct}
              onChange={(value) => set('taxPct', value)}
              suffix="%"
            />
            <NumberField
              label="Taxa da plataforma"
              value={inputs.platformPct}
              onChange={(value) => set('platformPct', value)}
              suffix="%"
            />
            <NumberField
              label="Taxa fixa por venda"
              value={inputs.platformFixed}
              onChange={(value) => set('platformFixed', value)}
              suffix="R$"
            />
            <NumberField
              label="Peças por pedido"
              value={inputs.piecesPerOrder}
              onChange={(value) => set('piecesPerOrder', value)}
              suffix="un"
            />
            <NumberField
              label="Antecipação / cartão"
              value={inputs.cardPct}
              onChange={(value) => set('cardPct', value)}
              suffix="%"
            />
            <NumberField
              label="Margem desejada"
              value={inputs.marginPct}
              onChange={(value) => set('marginPct', value)}
              suffix="%"
            />
            <NumberField
              label="Falha / refugo"
              value={inputs.failurePct}
              onChange={(value) => set('failurePct', value)}
              suffix="%"
            />
          </div>
          <label className="calc-check">
            <input
              type="checkbox"
              checked={inputs.roundPrice}
              onChange={(event) => set('roundPrice', event.target.checked)}
            />
            Arredondar o preço para cima em múltiplos de R$ 0,50
          </label>
        </section>
        {onEditDefaults && (
          <div className="calc-defaults-bar">
            <p>
              {defaults
                ? 'Custos de operação preenchidos com os seus padrões.'
                : 'Custos de operação com os valores de fábrica.'}{' '}
              Alterar um campo aqui vale só para este cálculo.
            </p>
            <div className="calc-defaults-actions">
              <button
                type="button"
                className="tiny-btn"
                title="Volta energia, máquina, hora homem, acabamento, taxas e margem aos padrões, sem mexer em peças, peso, tempo e material"
                onClick={() =>
                  setInputs((previous) =>
                    applyPricingDefaults(
                      previous,
                      defaults ?? pickPricingDefaults(DEFAULT_PRICING_INPUTS),
                    ),
                  )
                }
              >
                Aplicar padrões
              </button>
              <button type="button" className="tiny-btn" onClick={onEditDefaults}>
                Editar padrões
              </button>
            </div>
          </div>
        )}
      </div>

      <aside className="calc-summary" aria-label="Resumo da precificação">
        <div className="calc-summary-head">
          <span className="kicker">{result.isManualPrice ? 'Preço de venda (manual)' : 'Preço sugerido'}</span>
          <strong className="calc-price">{brl(result.salePrice)}</strong>
          <span className={`calc-margin ${result.profitPerPiece < 0 ? 'neg' : ''}`}>
            lucro {brl(result.profitPerPiece)} / peça · margem {result.effectiveMarginPct.toFixed(1)}%
          </span>
          {result.isManualPrice && (
            <span className="calc-margin calc-suggested-ref">
              sugerido pela margem de {inputs.marginPct.toFixed(1).replace('.', ',')}%:{' '}
              {result.suggestedPrice > 0 ? brl(result.suggestedPrice) : '—'}
            </span>
          )}
        </div>

        <div className="calc-manual-price">
          <NumberField
            label="Preço de venda manual (opcional)"
            value={inputs.manualPrice ?? 0}
            onChange={(value) => set('manualPrice', Math.max(value, 0))}
            suffix="R$/peça"
          />
          {result.isManualPrice && (
            <button type="button" className="tiny-btn" onClick={() => set('manualPrice', 0)}>
              Usar o sugerido
            </button>
          )}
        </div>

        <label className="calc-slider">
          <span>
            {result.isManualPrice ? 'Margem com o preço manual' : 'Margem de lucro desejada'}
            <em>{sliderMargin.toFixed(1).replace('.', ',')}%</em>
          </span>
          <input
            type="range"
            min={0}
            max={85}
            step={0.5}
            value={Math.min(Math.max(sliderMargin, 0), 85)}
            style={
              {
                '--pct': `${(Math.min(Math.max(sliderMargin, 0), 85) / 85) * 100}%`,
              } as CSSProperties
            }
            aria-label="Margem de lucro desejada"
            title={
              result.isManualPrice
                ? 'Mover a margem descarta o preço manual e volta ao preço sugerido'
                : undefined
            }
            onChange={(event) =>
              setInputs((previous) => ({
                ...previous,
                marginPct: Number(event.target.value),
                manualPrice: 0,
              }))
            }
          />
        </label>

        {result.isManualPrice && result.salePrice < result.breakEvenPrice && (
          <p className="calc-alert">
            O preço manual está abaixo do equilíbrio ({brl(result.breakEvenPrice)}): cada peça dá
            prejuízo.
          </p>
        )}

        {result.invalidPct && (
          <p className="calc-alert">
            Impostos + taxas + margem somam 100% ou mais: não existe preço possível. Reduza os
            percentuais.
          </p>
        )}

        <div className="calc-tiles">
          <span>
            <small>Custo por peça</small>
            <strong>{brl(result.costPerPiece)}</strong>
          </span>
          <span>
            <small>Equilíbrio</small>
            <strong>{brl(result.breakEvenPrice)}</strong>
          </span>
          <span>
            <small>Taxas + impostos</small>
            <strong>{result.chargesPct.toFixed(1)}%</strong>
          </span>
        </div>

        <div className="calc-stack-block">
          <div className="calc-lines-head">
            <span>Composição do preço</span>
            <em>{brl(result.salePrice)}</em>
          </div>
          <div
            className="calc-stack"
            role="group"
            aria-label={`Custos, taxas e lucro somando ${brl(result.salePrice)}`}
          >
            {stackSegments.map((segment) => (
              <button
                type="button"
                key={segment.key}
                className="calc-stack-seg"
                title={`${segment.label}: ${brl(segment.value)}`}
                aria-pressed={focusedSegment === segment.key}
                aria-label={`Destacar ${segment.label}: ${brl(segment.value)}`}
                onClick={() =>
                  setFocusedSegment((current) =>
                    current === segment.key ? null : segment.key,
                  )
                }
                style={{
                  width: `${stackTotal > 0 ? (segment.value / stackTotal) * 100 : 0}%`,
                  background: segment.color,
                }}
              />
            ))}
          </div>
        </div>

        <ul className="calc-breakdown">
          {stackSegments.map((segment) => {
            const share = stackTotal > 0 ? (segment.value / stackTotal) * 100 : 0
            return (
              <li
                key={segment.key}
                className={focusedSegment === segment.key ? 'is-focused' : undefined}
              >
                <span className="calc-line-label">
                  <i className="calc-dot" style={{ background: segment.color }} aria-hidden="true" />
                  {segment.label}
                </span>
                <span className="calc-line-bar" aria-hidden="true">
                  <span style={{ width: `${Math.min(share, 100)}%`, background: segment.color }} />
                </span>
                <span className="calc-line-value">{brl(segment.value)}</span>
              </li>
            )
          })}
          {!result.lines.length && <li className="calc-empty">Preencha os custos para ver a composição.</li>}
        </ul>

        <div className="calc-lot">
          <span>
            <small>Lote ({result.pieces} peças)</small>
            <strong>Custo {brl(result.lotCost)}</strong>
          </span>
          <span>
            <small>Receita</small>
            <strong>{brl(result.lotRevenue)}</strong>
          </span>
          <span>
            <small>Lucro</small>
            <strong>{brl(result.lotProfit)}</strong>
          </span>
        </div>

        <form className="calc-save" onSubmit={save}>
          {product && (
            <p className="calc-chip">
              Editando <strong>{product.name}</strong> (v{product.currentVersion} vigente). Salvar cria
              uma nova versão e mantém as anteriores.
            </p>
          )}
          <label className="calc-field">
            <span>Nome do produto</span>
            <input value={name} onChange={(event) => setName(event.target.value)} placeholder="Chaveiro personalizado" />
          </label>
          <div className="calc-grid-2">
            <label className="calc-field">
              <span>SKU</span>
              <input value={sku} onChange={(event) => setSku(event.target.value)} placeholder="CHV-001" />
            </label>
            <label className="calc-field">
              <span>Descrição</span>
              <input value={description} onChange={(event) => setDescription(event.target.value)} />
            </label>
          </div>
          <div className="calc-grid-2">
            <label className="calc-field">
              <span>Rótulo da versão</span>
              <input
                value={versionLabel}
                onChange={(event) => setVersionLabel(event.target.value)}
                placeholder="Filamento mais barato"
              />
            </label>
            <label className="calc-field">
              <span>Observação</span>
              <input value={versionNotes} onChange={(event) => setVersionNotes(event.target.value)} />
            </label>
          </div>
          {error && (
            <p className="modal-error" role="alert">
              {error}
            </p>
          )}
          {message && <p className="modal-hint">{message}</p>}
          {confirmFree && (
            <div className="calc-free-confirm" role="alertdialog" aria-label="Confirmar itens livres">
              <p>
                {freeItems.length === 1
                  ? 'Este produto tem 1 item fora do Estoque:'
                  : `Este produto tem ${freeItems.length} itens fora do Estoque:`}{' '}
                <strong>{freeItems.map((item) => item.name.trim() || 'sem nome').join(', ')}</strong>.
                Eles entram no custo, mas não dão baixa no Estoque. Salvar mesmo assim?
              </p>
              <div className="calc-free-actions">
                <button type="button" className="tiny-btn" onClick={() => setAskedFreeKey('')}>
                  Voltar e revisar
                </button>
              </div>
            </div>
          )}
          <button type="submit" className="primary" disabled={saving || result.invalidPct}>
            {saving
              ? 'Salvando…'
              : confirmFree
                ? 'Sim, salvar com itens livres'
                : product
                  ? 'Salvar nova versão'
                  : 'Salvar como produto'}
          </button>
          {product && onCancelEdit && (
            <button type="button" className="tiny-btn" disabled={saving} onClick={() => leaveEdit(onCancelEdit)}>
              Cancelar edição
            </button>
          )}
        </form>
      </aside>
    </div>
  )
}
