import { expect, test } from 'bun:test'
import {
  applyPricingDefaults,
  computePricing,
  DEFAULT_PRICING_INPUTS,
  finishingItemsOf,
  pickPricingDefaults,
  replaceFinishingItems,
  stockForSection,
  type LineItem,
} from '../src/client/pricing'
import type { Material } from '../src/shared/types'

const material = (id: string, supplyGroup: string | null, category = 'aggregate') =>
  ({ id, name: id, category, supplyGroup, unit: 'un', costPerUnit: 1, currentStock: 1 }) as Material

const stock = [
  material('verniz', 'finishing'),
  material('caixa', 'packaging'),
  material('cola', 'assembly'),
  material('cordao', null),
  material('pla', null, 'filament'),
]
const ids = (items: { id: string }[]) => items.map((item) => item.id)

test('cada lista mostra só os itens do seu tipo', () => {
  expect(ids(stockForSection(stock, 'finishing'))).toEqual(['verniz'])
  expect(ids(stockForSection(stock, 'packaging'))).toEqual(['caixa'])
  // Agregados: componentes sem grupo e itens de montagem.
  expect(ids(stockForSection(stock, 'aggregates'))).toEqual(['cola', 'cordao'])
})

const saved: LineItem[] = [
  { id: '1', name: 'Verniz', quantity: 1, unitCost: 2, materialId: 'verniz' },
  { id: '2', name: 'Caixa', quantity: 1, unitCost: 3, materialId: 'caixa' },
  { id: '3', name: 'Livre antigo', quantity: 1, unitCost: 4 },
  { id: '4', name: 'Fita', quantity: 1, unitCost: 5, group: 'packaging' },
  { id: '5', name: 'Apagado do Estoque', quantity: 1, unitCost: 6, materialId: 'sumiu' },
]

test('itens já salvos aparecem uma única vez, em Acabamento ou Embalagem', () => {
  expect(ids(finishingItemsOf(saved, 'finishing', stock))).toEqual(['1', '3', '5'])
  expect(ids(finishingItemsOf(saved, 'packaging', stock))).toEqual(['2', '4'])
})

test('editar uma lista não mexe na outra nem no custo dela', () => {
  const edited = replaceFinishingItems(saved, 'packaging', stock, [
    { id: '9', name: 'Saco', quantity: 1, unitCost: 1 },
  ])
  expect(ids(finishingItemsOf(edited, 'finishing', stock))).toEqual(['1', '3', '5'])
  expect(ids(finishingItemsOf(edited, 'packaging', stock))).toEqual(['9'])
  const cost = (finishing: LineItem[]) =>
    computePricing({ ...DEFAULT_PRICING_INPUTS, finishing }).lines.find(
      (line) => line.key === 'finishing',
    )?.value
  expect(cost(saved)).toBe(20)
  expect(cost(edited)).toBe(13)
})

test('padrões de custo lembram quais itens são de embalagem', () => {
  const defaults = pickPricingDefaults({ ...DEFAULT_PRICING_INPUTS, finishing: saved })
  const applied = applyPricingDefaults(DEFAULT_PRICING_INPUTS, defaults).finishing
  expect(applied.find((item) => item.name === 'Fita')?.group).toBe('packaging')
  expect(applied.find((item) => item.name === 'Verniz')?.group).toBeUndefined()
})
