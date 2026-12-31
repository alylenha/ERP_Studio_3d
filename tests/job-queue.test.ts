import { describe, expect, test } from 'bun:test'
import { dueTag, groupQueue, knownPrinters, sortQueue, type QueueJob } from '../src/client/job-queue'

const DAY = 86_400_000
const now = new Date(2026, 11, 30, 15).getTime()
const day = (offset: number) => new Date(2026, 11, 30 + offset).getTime()
let seq = 0
const job = (id: string, extra: Partial<QueueJob> = {}) => ({
  id, stage: 'pending', status: 'pending', priority: 'normal', createdAt: ++seq, printTime: 60,
  materialId: null, dueAt: null, printer: null, ...extra,
})
const ids = (jobs: { id: string }[]) => jobs.map((item) => item.id).join(' ')

describe('ordem da fila', () => {
  test('por prazo: vencidos primeiro, sem prazo depois, encerrados no fim', () => {
    const jobs = [
      job('pronto', { stage: 'done', dueAt: day(-9) }), job('sem1'), job('longe', { dueAt: day(5) }),
      job('cancelado', { status: 'cancelled', dueAt: day(-9) }), job('atrasado', { dueAt: day(-1) }),
      job('sem2-urgente', { priority: 'urgent' }), job('sem3'),
    ]
    expect(ids(sortQueue(jobs, 'due'))).toBe('atrasado longe sem2-urgente sem1 sem3 pronto cancelado')
  })
  test('mesmo dia: prioridade e depois o mesmo filamento junto', () => {
    const due = { dueAt: day(1) }
    const jobs = [
      job('preto1', { ...due, materialId: 'a' }), job('branco', { ...due, materialId: 'b' }),
      job('preto2', { ...due, materialId: 'a' }), job('urgente', { ...due, priority: 'urgent' }),
    ]
    expect(ids(sortQueue(jobs, 'due'))).toBe('urgente preto1 preto2 branco')
  })
  test('por impressora: agrupa, soma as horas e ordena por prazo dentro de cada uma', () => {
    const jobs = [
      job('x'), job('b1', { printer: 'P1S' }), job('a2', { printer: 'A1', dueAt: day(3) }),
      job('a1', { printer: 'A1', dueAt: day(1) }), job('fim', { printer: 'A1', stage: 'done' }),
    ]
    const groups = groupQueue(jobs, 'printer')
    expect(groups.map((group) => `${group.label}: ${ids(group.jobs)}`)).toEqual([
      'A1: a1 a2', 'P1S: b1', 'Sem impressora: x', 'Encerrados: fim',
    ])
    expect(groups[0].minutes).toBe(120)
  })
  test('mais recentes mantém a ordem do servidor e não altera a lista', () => {
    const jobs = [job('b', { dueAt: day(2) }), job('a', { dueAt: day(1) })]
    expect(ids(sortQueue(jobs, 'recent'))).toBe('b a')
    sortQueue(jobs, 'due')
    expect(ids(jobs)).toBe('b a')
  })
})

describe('etiqueta do prazo', () => {
  const tag = (offset: number, extra = {}) => dueTag({ ...job('j'), dueAt: day(offset), ...extra }, now)
  test('conta por dia, e não por hora', () => {
    expect(tag(-1)).toMatchObject({ label: 'Atrasado 1 dia', late: true })
    expect(tag(0)).toMatchObject({ label: 'Vence hoje', late: false })
    expect(tag(1)?.label).toBe('Vence amanhã')
    expect(tag(5)?.label).toBe('Prazo 04/01')
  })
  test('encerrado ou sem prazo não avisa', () => {
    expect(tag(-1, { stage: 'done' })).toBeNull()
    expect(dueTag(job('j'), now)).toBeNull()
  })
})

test('sugere cada impressora uma vez', () =>
  expect(knownPrinters([{ printer: 'P1S' }, { printer: null }, { printer: 'A1' }, { printer: 'P1S' }])).toEqual(['A1', 'P1S']))
