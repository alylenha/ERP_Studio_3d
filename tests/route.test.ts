import { describe, expect, test } from 'bun:test'
import { parseRoute, routeHash } from '../src/client/route'
import { decimal, plural, qty } from '../src/client/number'

describe('endereço da tela (hash)', () => {
  test('ida e volta em cada módulo e aba', () => {
    for (const hash of [
      '#/painel',
      '#/crm',
      '#/configuracoes',
      '#/financeiro/caixa',
      '#/financeiro/a-receber',
      '#/financeiro/contas',
      '#/producao/calculadora',
      '#/producao/qualidade',
      '#/estoque/insumos',
      '#/estoque/lotes',
    ]) {
      const route = parseRoute(hash)
      expect(route).not.toBeNull()
      expect(routeHash(route!)).toBe(hash)
    }
  })

  test('módulo sem aba abre a primeira; endereço estranho é ignorado', () => {
    expect(parseRoute('#/financeiro')).toEqual({ module: 'financeiro', view: 'fluxo' })
    expect(parseRoute('#/estoque/inexistente')).toEqual({ module: 'inventory', view: 'filaments' })
    expect(parseRoute('')).toBeNull()
    expect(parseRoute('#/constructor')).toBeNull()
    expect(parseRoute('#/%E0%A4%A')).toBeNull()
  })
})

describe('números e plural', () => {
  test('plural concorda com a quantidade e formata o número', () => {
    expect(plural(0, 'fatura vencida', 'faturas vencidas')).toBe('0 faturas vencidas')
    expect(plural(1, 'fatura vencida', 'faturas vencidas')).toBe('1 fatura vencida')
    expect(plural(1500, 'peça', 'peças')).toBe('1.500 peças')
  })
  test('quantidade não mostra resto de ponto flutuante', () => {
    expect(qty(5721.599999999999)).toBe('5.721,6')
    expect(qty(Number.NaN)).toBe('0')
  })
  test('decimal usa vírgula e casas fixas', () => {
    expect(decimal(45, 1)).toBe('45,0')
    expect(decimal(-3.25, 1)).toBe('-3,3')
    expect(decimal(Number.POSITIVE_INFINITY, 1)).toBe('0,0')
  })
})
