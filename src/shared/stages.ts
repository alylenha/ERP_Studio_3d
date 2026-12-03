// Production stages of a print job. Client and worker share this list so the
// kanban columns, the checklist groups and the API validation always agree.
export type JobStage = {
  key: string
  label: string
  status: string
  hint: string
}

export const JOB_STAGES: JobStage[] = [
  { key: 'pending', label: 'Pendentes', status: 'pending', hint: 'Aguardando início' },
  { key: 'prep', label: 'Preparação', status: 'pending', hint: 'Arquivo, mesa e material' },
  { key: 'printing', label: 'Imprimindo', status: 'printing', hint: 'Máquina rodando' },
  { key: 'assembly', label: 'Montagem', status: 'printing', hint: 'Peças e componentes' },
  { key: 'finishing', label: 'Acabamento', status: 'printing', hint: 'Lixa, pintura e cola' },
  { key: 'packaging', label: 'Embalagem', status: 'printing', hint: 'Proteção e etiqueta' },
  { key: 'done', label: 'Finalizados', status: 'completed', hint: 'Pronto para entrega' },
]

export const JOB_STAGE_KEYS: string[] = JOB_STAGES.map((stage) => stage.key)
export function isJobStage(value: unknown): value is string {
  return typeof value === 'string' && JOB_STAGE_KEYS.includes(value)
}
export function stageInfo(key: string | null | undefined): JobStage {
  return JOB_STAGES.find((stage) => stage.key === key) ?? JOB_STAGES[0]
}
export function stageLabel(key: string | null | undefined): string {
  return stageInfo(key).label
}
/** Position of the stage in the pipeline; unknown values count as the first one. */
export function stageIndex(key: string | null | undefined): number {
  const index = JOB_STAGE_KEYS.indexOf(key ?? '')
  return index === -1 ? 0 : index
}
/** Word the user must type to move a job back to an earlier stage. */
export const BACKWARD_STAGE_CONFIRMATION = 'quero'

/** Retorna se mover de um estágio para outro é para trás. */
export function isBackwardMove(from: string | null | undefined, to: string): boolean {
  return stageIndex(to) < stageIndex(from)
}

/** CRM pipeline stages for the Kanban board */
export type CrmStage = {
  key: string
  label: string
  color: string
}

export const CRM_STAGES: CrmStage[] = [
  { key: 'contact', label: 'Orçamentos', color: 'green' },
  { key: 'budget', label: 'Orçamentos enviados', color: 'orange' },
  { key: 'negotiation', label: 'Negociação', color: 'blue' },
  { key: 'closed', label: 'Fechado', color: 'red' },
  { key: 'producing', label: 'Produzindo', color: 'purple' },
  { key: 'billed', label: 'Finalizado', color: 'yellow' },
  // Orçamentos que não foram aprovados ou não tiveram mais retorno.
  { key: 'lost', label: 'Perdido', color: 'gray' },
]

export const CRM_STAGE_KEYS: string[] = CRM_STAGES.map((stage) => stage.key)
export function isCrmStage(value: unknown): value is string {
  return typeof value === 'string' && CRM_STAGE_KEYS.includes(value)
}
export function crmStageInfo(key: string | null | undefined): CrmStage {
  return CRM_STAGES.find((stage) => stage.key === key) ?? CRM_STAGES[0]
}
export function crmStageLabel(key: string | null | undefined): string {
  return crmStageInfo(key).label
}
export function crmStageColor(key: string | null | undefined): string {
  return crmStageInfo(key).color
}
/** Position of the stage in the CRM pipeline; unknown values count as the first one. */
export function crmStageIndex(key: string | null | undefined): number {
  const index = CRM_STAGE_KEYS.indexOf(key ?? '')
  return index === -1 ? 0 : index
}
/** Converte uma status string em estágio de pipeline. */
export function stageForStatus(status: string | null | undefined): string {
  const value = (status ?? '').toLowerCase()
  if (['completed', 'concluído', 'concluido', 'done'].includes(value)) return 'done'
  if (['printing', 'imprimindo', 'in_progress'].includes(value)) return 'printing'
  return 'pending'
}

/** Retorna o status de um estágio. */
export function statusForStage(key: string | null | undefined): string {
  return stageInfo(key).status
}
