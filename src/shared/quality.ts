// Listas fixas da qualidade FDM. Mantenha igual a backend/app/quality.py.

export type Option = { value: string; label: string }

export const DEFECTS: Option[] = [
  { value: 'warping', label: 'Descolou da mesa / warping' },
  { value: 'spaghetti', label: 'Spaghetti / falha no meio' },
  { value: 'under_extrusion', label: 'Subextrusão / camadas faltando' },
  { value: 'stringing', label: 'Stringing / bolhas' },
  { value: 'layer_shift', label: 'Layer shift' },
  { value: 'layer_crack', label: 'Rachadura entre camadas' },
  { value: 'dimensional', label: 'Dimensional fora da tolerância' },
  { value: 'cosmetic', label: 'Defeito estético' },
  { value: 'other', label: 'Outro' },
]

export const PHASES: Option[] = [
  { value: 'printing', label: 'Durante a impressão' },
  { value: 'inspection', label: 'Inspeção' },
  { value: 'post_processing', label: 'Pós-processo' },
  { value: 'customer', label: 'Reclamação do cliente' },
]

export const DISPOSITIONS: Option[] = [
  { value: 'scrap', label: 'Descartar e reimprimir' },
  { value: 'accept', label: 'Aceitar como está' },
  { value: 'rework', label: 'Retrabalho' },
  { value: 'ask_customer', label: 'Consultar o cliente' },
]

// Causas prováveis por defeito (skill fdm-qualidade-falhas), mostradas como dica.
export const DEFECT_HINTS: Record<string, string> = {
  warping: 'Mesa suja, primeira camada, temperatura da mesa, corrente de ar, material (ABS/ASA).',
  spaghetti: 'Descolamento, suporte insuficiente, colisão do bico.',
  under_extrusion: 'Entupimento, filamento úmido, temperatura baixa, extrusor patinando, rolo enroscado.',
  stringing: 'Filamento úmido, retração, temperatura alta.',
  layer_shift: 'Correia frouxa, colisão, velocidade/aceleração alta.',
  layer_crack: 'Temperatura baixa, ventoinha alta, material higroscópico.',
  dimensional: 'Fluxo/e-steps, encolhimento do material, compensação de furos.',
  cosmetic: 'Perfil do fatiador, ressonância, rolo trocado.',
}

export type NonconformanceLot = { lotId: string | null; code: string; grams: number }

export type Nonconformance = {
  id: string
  printJobId: string | null
  jobName: string | null
  quoteId: string | null
  materialId: string | null
  materialName: string | null
  printer: string | null
  slicerProfile: string | null
  defect: string
  defectLabel: string
  phase: string
  phaseLabel: string
  disposition: string
  dispositionLabel: string
  quantityAffected: number
  gramsLost: number
  hoursLost: number
  details: string | null
  rootCause: string | null
  correctiveAction: string | null
  actionOwner: string | null
  actionDue: number | null
  effectivenessCheck: string | null
  status: 'open' | 'closed'
  occurredAt: number
  closedAt: number | null
  createdAt: number
  updatedAt: number
  lots: NonconformanceLot[]
}

export type RepeatAlert = {
  dimension: string
  dimensionLabel: string
  target: string
  defect: string
  defectLabel: string
  count: number
  hint: string
}

export type QualitySummary = {
  days: number
  jobsDone: number
  failures: number
  openCount: number
  staleActions: number
  gramsLost: number
  gramsUsed: number
  successRate: number | null
  scrapRate: number | null
  complaintsPer100: number | null
  repeats: RepeatAlert[]
}
