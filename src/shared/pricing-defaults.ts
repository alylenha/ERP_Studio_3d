/**
 * Padrões de custo da calculadora de preço.
 *
 * Só entram aqui os custos de operação que se repetem de um cálculo para o
 * outro (energia, máquina, hora homem, taxas, margem...). Os dados de cada
 * peça (quantidade, peso, tempo de impressão, lote, material e agregados)
 * ficam de fora: são preenchidos a cada cálculo.
 *
 * A mesma regra existe em Python (backend/app/routers/pricing.py); mantenha
 * as duas listas iguais.
 */

/** Limite máximo de cada campo numérico. Todos aceitam no mínimo 0. */
export const PRICING_DEFAULT_LIMITS = {
  purgePct: 100,
  manualCostPerKg: 100_000,
  powerWatts: 100_000,
  energyTariff: 1_000,
  machineHourCost: 100_000,
  laborRate: 100_000,
  prepMinutes: 10_000,
  finishMinutes: 10_000,
  packingMinutes: 10_000,
  overheadCost: 1_000_000,
  acquisitionPerPiece: 100_000,
  shippingPerPiece: 100_000,
  taxPct: 100,
  platformPct: 100,
  platformFixed: 100_000,
  piecesPerOrder: 100_000,
  cardPct: 100,
  marginPct: 95,
  failurePct: 90,
} as const

export type PricingDefaultNumberKey = keyof typeof PRICING_DEFAULT_LIMITS

export const PRICING_DEFAULT_NUMBER_KEYS = Object.keys(
  PRICING_DEFAULT_LIMITS,
) as PricingDefaultNumberKey[]

export const MAX_DEFAULT_FINISHING_ITEMS = 20
export const MAX_DEFAULT_ITEM_NAME = 80

export type PricingDefaultItem = {
  name: string
  quantity: number
  unitCost: number
  /** Item da lista Embalagem. Sem grupo, é Acabamento. */
  group?: 'packaging'
}

export type PricingDefaults = Partial<Record<PricingDefaultNumberKey, number>> & {
  roundPrice?: boolean
  finishing?: PricingDefaultItem[]
}

const LABELS: Record<PricingDefaultNumberKey, string> = {
  purgePct: 'Purga / torre',
  manualCostPerKg: 'Filamento',
  powerWatts: 'Potência média',
  energyTariff: 'Tarifa de energia',
  machineHourCost: 'Depreciação e manutenção',
  laborRate: 'Valor da hora',
  prepMinutes: 'Preparação / fatiamento',
  finishMinutes: 'Acabamento (mão de obra)',
  packingMinutes: 'Embalagem / expedição',
  overheadCost: 'Overhead fixo do lote',
  acquisitionPerPiece: 'Aquisição de cliente',
  shippingPerPiece: 'Frete subsidiado',
  taxPct: 'Impostos',
  platformPct: 'Taxa da plataforma',
  platformFixed: 'Taxa fixa por venda',
  piecesPerOrder: 'Peças por pedido',
  cardPct: 'Antecipação / cartão',
  marginPct: 'Margem desejada',
  failurePct: 'Falha / refugo',
}

const finiteNumber = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null

/**
 * Valida o que veio do formulário (ou do banco). Campos desconhecidos são
 * ignorados; campo conhecido com valor inválido recusa tudo, com a mensagem
 * pronta para mostrar ao usuário.
 */
export function sanitizePricingDefaults(
  raw: unknown,
): { ok: true; value: PricingDefaults } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    return { ok: false, error: 'Padrões inválidos.' }
  const source = raw as Record<string, unknown>
  const value: PricingDefaults = {}

  for (const key of PRICING_DEFAULT_NUMBER_KEYS) {
    if (source[key] === undefined || source[key] === null) continue
    const parsed = finiteNumber(source[key])
    const max = PRICING_DEFAULT_LIMITS[key]
    if (parsed === null || parsed < 0 || parsed > max)
      return { ok: false, error: `${LABELS[key]}: informe um número entre 0 e ${max}.` }
    value[key] = parsed
  }

  if (source.roundPrice !== undefined && source.roundPrice !== null) {
    if (typeof source.roundPrice !== 'boolean')
      return { ok: false, error: 'Arredondamento inválido.' }
    value.roundPrice = source.roundPrice
  }

  if (source.finishing !== undefined && source.finishing !== null) {
    if (!Array.isArray(source.finishing))
      return { ok: false, error: 'Itens de acabamento inválidos.' }
    if (source.finishing.length > MAX_DEFAULT_FINISHING_ITEMS)
      return {
        ok: false,
        error: `Use no máximo ${MAX_DEFAULT_FINISHING_ITEMS} itens de acabamento.`,
      }
    const items: PricingDefaultItem[] = []
    for (const entry of source.finishing) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry))
        return { ok: false, error: 'Itens de acabamento inválidos.' }
      const item = entry as Record<string, unknown>
      const name = typeof item.name === 'string' ? item.name.trim() : ''
      const quantity = finiteNumber(item.quantity)
      const unitCost = finiteNumber(item.unitCost)
      if (name.length > MAX_DEFAULT_ITEM_NAME)
        return { ok: false, error: 'Nome de item de acabamento longo demais.' }
      if (quantity === null || quantity < 0 || quantity > 100_000)
        return { ok: false, error: 'Quantidade de item de acabamento inválida.' }
      if (unitCost === null || unitCost < 0 || unitCost > 100_000)
        return { ok: false, error: 'Custo de item de acabamento inválido.' }
      // Linha em branco do formulário: não vale a pena guardar.
      if (!name && unitCost === 0) continue
      items.push({
        name,
        quantity,
        unitCost,
        ...(item.group === 'packaging' ? { group: 'packaging' as const } : {}),
      })
    }
    value.finishing = items
  }

  return { ok: true, value }
}
