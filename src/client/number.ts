// Leitura e escrita de números digitados, no padrão brasileiro.

/** "1.500" (um a três dígitos e grupos de três) é milhar: 1500, e não 1,5. */
const THOUSANDS = /^[+-]?[1-9]\d{0,2}(\.\d{3})+$/

/**
 * Converte o que foi digitado em número. Com vírgula, ponto é milhar
 * ("1.234,56"); sem vírgula, ponto seguido de grupos de três dígitos também é
 * milhar ("1.500"); fora isso, ponto é decimal ("12.5"). Vazio ou inválido = NaN.
 */
export function parseNumber(raw: string): number {
  const text = String(raw ?? '')
    .replace(/R\$/i, '')
    .replace(/\s/g, '')
  if (!text) return NaN
  const cleaned =
    text.includes(',') || THOUSANDS.test(text) ? text.replace(/\./g, '').replace(',', '.') : text
  const parsed = Number(cleaned)
  return Number.isFinite(parsed) ? parsed : NaN
}

/** Como `parseNumber`, mas vazio ou inválido vale 0. */
export function toNumber(raw: string): number {
  const parsed = parseNumber(raw)
  return Number.isNaN(parsed) ? 0 : parsed
}

/**
 * Número para preencher um campo editável: vírgula decimal e sem milhar. Com
 * `String(28.675)` o campo abriria com "28.675", que seria lido como 28 mil.
 */
export function numberText(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return ''
  return String(Math.round(value * 1e6) / 1e6).replace('.', ',')
}

/** Data local (aaaa-mm-dd) para campos de data; o `toISOString` puro usa UTC. */
export function localDate(value: Date | number = new Date()): string {
  const date = new Date(value)
  const pad = (part: number) => String(part).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

const finite = (value: number) => (Number.isFinite(value) ? value : 0)
const QTY = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 3 })

/** Quantidade para leitura: "5.721,6", sem o resto do ponto flutuante. */
export const qty = (value: number) => QTY.format(finite(value))

/** Número para leitura com casas fixas: decimal(45, 1) = "45,0". */
export const decimal = (value: number, digits: number) =>
  new Intl.NumberFormat('pt-BR', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(finite(value))

/** "1 fatura vencida", "3 faturas vencidas". */
export const plural = (count: number, one: string, many: string) =>
  `${qty(count)} ${count === 1 ? one : many}`
