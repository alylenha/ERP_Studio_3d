import { describe, expect, test } from 'bun:test'
import { availableStock, recentValues, stockLevel, stockStatus, stockTag } from '../src/client/stats'

describe('barras dos cartões', () => {
  test('mostram as mais recentes, com a mais nova por último', () => {
    const newestFirst = Array.from({ length: 30 }, (_, index) => 30 - index)
    const bars = recentValues(newestFirst)
    expect(bars.length).toBe(24)
    expect(bars[bars.length - 1]).toBe(30)
    expect(bars[0]).toBe(7)
  })
  test('sem dados não inventa barra', () => expect(recentValues([])).toEqual([]))
})

describe('cartão "Abaixo do mínimo"', () => {
  const item = (currentStock: number, minimumStock: number) => ({ currentStock, minimumStock })
  test('no mínimo ou abaixo pede reposição', () => {
    expect(stockStatus([item(200, 200), item(900, 100)]).tone).toBe('neg')
    expect(stockStatus([item(0, 0)]).tone).toBe('neg')
  })
  test('item sem mínimo não conta como em dia', () => {
    expect(stockStatus([item(10, 0), item(900, 100)])).toEqual({ note: '1 sem mínimo definido' })
  })
  test('lista vazia não diz que está em dia', () => expect(stockStatus([]).tone).toBeUndefined())
  test('todos acima do mínimo: em dia', () => {
    expect(stockStatus([item(900, 100)])).toEqual({ note: 'estoque em dia', tone: 'pos' })
  })
})

describe('ponto de pedido e lote bloqueado', () => {
  const item = { currentStock: 400, minimumStock: 200, reorderPoint: 500 }
  test('entre o mínimo e o ponto de pedido: pedir', () => {
    expect(stockTag(item)).toEqual({ label: 'Pedir', tone: 'unpaid' })
    expect(stockStatus([item])).toEqual({ note: '1 no ponto de pedido' })
  })
  test('compra a caminho conta, mas não esconde o mínimo', () => {
    expect(stockLevel({ ...item, onOrder: 1000 })).toBe('ok')
    expect(stockLevel({ ...item, currentStock: 150, onOrder: 1000 })).toBe('low')
  })
  test('saldo bloqueado não conta como disponível', () => {
    expect(availableStock({ ...item, blockedStock: 300 })).toBe(100)
    expect(stockLevel({ ...item, blockedStock: 300 })).toBe('low')
    expect(stockLevel({ ...item, blockedStock: 400 })).toBe('empty')
  })
})
