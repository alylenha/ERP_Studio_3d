import { expect, test } from 'bun:test'
import { localDate, numberText, parseNumber, toNumber } from '../src/client/number'

test('ponto com grupos de três dígitos é milhar', () => {
  expect(parseNumber('1.500')).toBe(1500)
  expect(parseNumber('1.234.567')).toBe(1234567)
  expect(parseNumber('1.234,56')).toBe(1234.56)
  expect(parseNumber('R$ 1.500,00')).toBe(1500)
})

test('ponto decimal continua valendo fora desse formato', () => {
  expect(parseNumber('12.5')).toBe(12.5)
  expect(parseNumber('0.125')).toBe(0.125)
  expect(parseNumber('1500')).toBe(1500)
  expect(parseNumber('0,1')).toBe(0.1)
})

test('vazio e texto não viram número', () => {
  expect(parseNumber('')).toBeNaN()
  expect(parseNumber('abc')).toBeNaN()
  expect(toNumber('abc')).toBe(0)
})

test('valor preenchido no campo volta igual ao ser lido', () => {
  for (const value of [28.675, 1500, 0.1, 1234.567, 0]) expect(parseNumber(numberText(value))).toBe(value)
  expect(numberText(0.00005)).toBe('0,00005')
})

test('data local não pula para amanhã à noite', () => {
  expect(localDate(new Date(2026, 11, 24, 23, 30))).toBe('2026-12-24')
})
