// Ordem da fila de produção: por prazo ou por impressora.
import type { PrintJob } from '../shared/types'
import { plural } from './number'

export type QueueOrder = 'recent' | 'due' | 'printer'
export const QUEUE_ORDERS: { value: QueueOrder; label: string }[] = [
  { value: 'recent', label: 'Mais recentes' },
  { value: 'due', label: 'Prazo' },
  { value: 'printer', label: 'Impressora' },
]

export type QueueJob = Pick<
  PrintJob,
  'stage' | 'status' | 'priority' | 'createdAt' | 'printTime' | 'materialId' | 'dueAt' | 'printer'
>

const PRIORITY_RANK: Record<string, number> = { urgent: 0, high: 1, normal: 2, low: 3 }
const rank = (job: QueueJob) => PRIORITY_RANK[job.priority] ?? 2
const byText = (a: string, b: string) => a.localeCompare(b, 'pt-BR', { numeric: true })

/** Finalizado ou cancelado: não disputa mais a impressora. */
export const isClosedJob = (job: Pick<PrintJob, 'stage' | 'status'>) =>
  job.stage === 'done' ||
  ['cancelled', 'canceled', 'cancelado'].includes(String(job.status ?? '').toLowerCase())

/**
 * Prazo mais próximo primeiro; sem prazo vai depois. No mesmo dia, decide a prioridade
 * e depois o filamento (menos trocas de rolo); no fim, quem entrou antes na fila.
 */
function compareDue(a: QueueJob, b: QueueJob): number {
  return (
    (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity) ||
    rank(a) - rank(b) ||
    byText(a.materialId ?? '', b.materialId ?? '') ||
    a.createdAt - b.createdAt
  )
}

/** Fila na ordem escolhida. Jobs encerrados ficam no fim, na ordem em que chegaram. */
export function sortQueue<T extends QueueJob>(jobs: T[], order: QueueOrder): T[] {
  if (order === 'recent') return jobs
  const open = jobs.filter((job) => !isClosedJob(job))
  const closed = jobs.filter(isClosedJob)
  open.sort((a, b) => {
    if (order === 'printer') {
      if (Boolean(a.printer) !== Boolean(b.printer)) return a.printer ? -1 : 1
      const printer = byText(a.printer ?? '', b.printer ?? '')
      if (printer) return printer
    }
    // Infinity − Infinity é NaN: dois sem prazo empatam.
    return a.dueAt == null && b.dueAt == null
      ? compareDue({ ...a, dueAt: 0 }, { ...b, dueAt: 0 })
      : compareDue(a, b)
  })
  return [...open, ...closed]
}

export type QueueGroup<T> = { key: string; label: string | null; minutes: number; jobs: T[] }

/** Blocos da lista: um por impressora na ordem "Impressora"; nas outras, um só sem título. */
export function groupQueue<T extends QueueJob>(jobs: T[], order: QueueOrder): QueueGroup<T>[] {
  const sorted = sortQueue(jobs, order)
  if (order !== 'printer') return [{ key: 'all', label: null, minutes: 0, jobs: sorted }]
  const groups = new Map<string, QueueGroup<T>>()
  for (const job of sorted) {
    const closed = isClosedJob(job)
    const key = closed ? 'closed' : job.printer ? `p:${job.printer}` : 'none'
    const label = closed ? 'Encerrados' : job.printer || 'Sem impressora'
    const group = groups.get(key) ?? { key, label, minutes: 0, jobs: [] }
    group.jobs.push(job)
    group.minutes += job.printTime || 0
    groups.set(key, group)
  }
  return [...groups.values()]
}

const dayStart = (ms: number) => {
  const date = new Date(ms)
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

/** Etiqueta do prazo de um job em aberto; null quando não há o que avisar. */
export function dueTag(
  job: Pick<PrintJob, 'stage' | 'status' | 'dueAt'>,
  now = Date.now(),
): { label: string; tone: 'overdue' | 'unpaid' | 'draft'; late: boolean } | null {
  if (job.dueAt == null || isClosedJob(job)) return null
  const days = Math.round((dayStart(job.dueAt) - dayStart(now)) / 86_400_000)
  if (days < 0)
    return { label: `Atrasado ${plural(-days, 'dia', 'dias')}`, tone: 'overdue', late: true }
  if (days === 0) return { label: 'Vence hoje', tone: 'overdue', late: false }
  if (days === 1) return { label: 'Vence amanhã', tone: 'unpaid', late: false }
  const label = new Date(job.dueAt).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })
  return { label: `Prazo ${label}`, tone: 'draft', late: false }
}

/** Impressoras já usadas em algum job, para sugerir no campo. */
export const knownPrinters = (jobs: Pick<PrintJob, 'printer'>[]): string[] =>
  [...new Set(jobs.map((job) => job.printer).filter((name): name is string => Boolean(name)))].sort(byText)

const ORDER_KEY = 'erp-fila-ordem'

export function savedQueueOrder(): QueueOrder {
  try {
    const saved = localStorage.getItem(ORDER_KEY)
    return QUEUE_ORDERS.find((item) => item.value === saved)?.value ?? 'recent'
  } catch {
    return 'recent'
  }
}

export function saveQueueOrder(order: QueueOrder): void {
  try {
    localStorage.setItem(ORDER_KEY, order)
  } catch {
    // Sem armazenamento: a escolha vale até recarregar.
  }
}
