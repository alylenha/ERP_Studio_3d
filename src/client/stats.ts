// Contas pequenas dos cartões do topo das telas.

/**
 * Barras do cartão: as listas do ERP chegam da mais nova para a mais antiga; o gráfico
 * mostra as mais recentes, com a última à direita (a que fica em destaque).
 */
export const recentValues = (newestFirst: number[], limit = 24): number[] =>
  newestFirst.slice(0, limit).reverse()

export type StockItem = {
  currentStock: number
  minimumStock: number
  reorderPoint?: number
  blockedStock?: number
  onOrder?: number
}

/** Saldo que dá para usar: o do estoque menos o que está em lote bloqueado. */
export const availableStock = (item: StockItem) =>
  Math.max(0, item.currentStock - (item.blockedStock ?? 0))

/**
 * Mesma regra dos alertas (`stock_level` em routers/_common.py). O ponto de pedido soma
 * o que já foi comprado e está a caminho, para não pedir duas vezes.
 */
export function stockLevel(item: StockItem): 'empty' | 'low' | 'reorder' | 'ok' {
  const available = availableStock(item)
  if (available <= 0) return 'empty'
  if (available <= item.minimumStock) return 'low'
  const point = item.reorderPoint ?? 0
  return point > 0 && available + (item.onOrder ?? 0) <= point ? 'reorder' : 'ok'
}

export const needsRestock = (item: StockItem) => ['empty', 'low'].includes(stockLevel(item))

/** Etiqueta do item nas listas do Estoque. */
export function stockTag(item: StockItem): { label: string; tone: 'overdue' | 'unpaid' | 'paid' } {
  const level = stockLevel(item)
  if (level === 'ok') return { label: 'OK', tone: 'paid' }
  if (level === 'reorder') return { label: 'Pedir', tone: 'unpaid' }
  return { label: 'Repor', tone: 'overdue' }
}

/**
 * Texto do cartão "Abaixo do mínimo". Só diz "estoque em dia" quando todo item tem
 * mínimo definido: sem mínimo, o item só entra no alerta depois de zerar.
 */
export function stockStatus(items: StockItem[]): {
  note: string
  tone?: 'pos' | 'neg'
} {
  if (items.some(needsRestock)) return { note: 'precisam de reposição', tone: 'neg' }
  if (!items.length) return { note: 'nada cadastrado' }
  const toOrder = items.filter((item) => stockLevel(item) === 'reorder').length
  if (toOrder) return { note: `${toOrder} no ponto de pedido` }
  const withoutMinimum = items.filter((item) => !(item.minimumStock > 0)).length
  if (withoutMinimum) return { note: `${withoutMinimum} sem mínimo definido` }
  return { note: 'estoque em dia', tone: 'pos' }
}
