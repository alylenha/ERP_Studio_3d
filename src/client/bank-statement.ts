// Leitura de extratos bancários no navegador e perfis por banco.
//
// O arquivo nunca sai do computador inteiro: aqui ele vira uma tabela de
// células, o perfil do banco transforma a tabela em linhas normalizadas
// (data, valor com sinal, descrição, chave estável) e só essas linhas vão
// para a API. Para treinar um banco novo, acrescente um perfil em PROFILES.

export type Cell = string | number | null
export type Table = Cell[][]

export type StatementLine = {
  key: string
  date: number
  description: string
  amount: number
  reference: string | null
  balance: number | null
  /** Tipo da transação no banco (ex.: "Pix recebido"). */
  kind: string
  /** Nome da outra parte, quando o banco informa. */
  counterparty: string
  /** Categoria sugerida pelo perfil (pode ficar vazia). */
  category: string
}

export type StatementCheck = { label: string; ok: boolean; detail: string }

export type ParsedStatement = {
  profile: string
  lines: StatementLine[]
  summary: { initial: number; credits: number; debits: number; final: number } | null
  checks: StatementCheck[]
}

export type BankProfile = {
  id: string
  label: string
  hint: string
  detect: (table: Table) => boolean
  parse: (table: Table) => ParsedStatement
}

// ------------------------------------------------------------------ números

export function parseAmount(raw: Cell): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null
  if (raw === null) return null
  let text = String(raw).replace(/R\$|\s| /g, '')
  if (!text) return null
  let negative = false
  if (/^\(.*\)$/.test(text)) {
    negative = true
    text = text.slice(1, -1)
  }
  if (text.endsWith('-')) {
    negative = true
    text = text.slice(0, -1)
  }
  const lastComma = text.lastIndexOf(',')
  const lastDot = text.lastIndexOf('.')
  const normalized =
    lastComma > lastDot ? text.replace(/\./g, '').replace(',', '.') : text.replace(/,/g, '')
  if (!/^[-+]?\d+(\.\d+)?$/.test(normalized)) return null
  const value = Number(normalized)
  return Number.isFinite(value) ? (negative ? -Math.abs(value) : value) : null
}

/** Data do extrato ao meio-dia local (mesma regra do importador de CSV). */
export function parseDate(raw: Cell): number | null {
  if (raw === null) return null
  if (typeof raw === 'number') {
    // Número de série do Excel (dias desde 1899-12-30).
    if (raw > 20000 && raw < 80000) {
      const base = new Date(1899, 11, 30, 12)
      base.setDate(base.getDate() + Math.floor(raw))
      return base.getTime()
    }
    return null
  }
  const text = String(raw).trim()
  let match = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(text)
  let year: number, month: number, day: number
  if (match) {
    year = Number(match[1])
    month = Number(match[2])
    day = Number(match[3])
  } else {
    match = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})/.exec(text)
    if (!match) return null
    day = Number(match[1])
    month = Number(match[2])
    year = Number(match[3])
    if (year < 100) year += 2000
  }
  const date = new Date(year, month - 1, day, 12)
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day)
    return null
  return date.getTime()
}

const isoDay = (ms: number) => {
  const date = new Date(ms)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

const cents = (value: number) => Math.round(value * 100)

export const normalizeName = (text: string) =>
  text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()

const cellText = (cell: Cell) => (cell === null ? '' : String(cell).trim())

// ------------------------------------------------------------------ arquivos

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate-raw'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

/** Leitor mínimo de ZIP (XLSX é um ZIP de XMLs). */
async function unzip(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(buffer)
  const view = new DataView(buffer)
  let end = -1
  for (let index = bytes.length - 22; index >= Math.max(0, bytes.length - 65557); index--) {
    if (view.getUint32(index, true) === 0x06054b50) {
      end = index
      break
    }
  }
  if (end < 0) throw new Error('Arquivo XLSX corrompido ou incompleto.')
  const count = view.getUint16(end + 10, true)
  let offset = view.getUint32(end + 16, true)
  const entries = new Map<string, { method: number; size: number; local: number }>()
  const decoder = new TextDecoder()
  for (let index = 0; index < count; index++) {
    if (view.getUint32(offset, true) !== 0x02014b50) break
    const method = view.getUint16(offset + 10, true)
    const size = view.getUint32(offset + 20, true)
    const nameLength = view.getUint16(offset + 28, true)
    const extraLength = view.getUint16(offset + 30, true)
    const commentLength = view.getUint16(offset + 32, true)
    const local = view.getUint32(offset + 42, true)
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength))
    entries.set(name, { method, size, local })
    offset += 46 + nameLength + extraLength + commentLength
  }
  return async (name: string): Promise<string | null> => {
    const entry = entries.get(name)
    if (!entry) return null
    const start =
      entry.local + 30 + view.getUint16(entry.local + 26, true) + view.getUint16(entry.local + 28, true)
    const raw = bytes.subarray(start, start + entry.size)
    const data = entry.method === 0 ? raw : entry.method === 8 ? await inflateRaw(raw) : null
    if (!data) throw new Error('Compressão do XLSX não suportada.')
    return decoder.decode(data)
  }
}

const columnIndex = (ref: string) => {
  const letters = /^[A-Z]+/.exec(ref)?.[0] ?? 'A'
  let index = 0
  for (const letter of letters) index = index * 26 + (letter.charCodeAt(0) - 64)
  return index - 1
}

const textOf = (node: Element) =>
  Array.from(node.getElementsByTagName('t'))
    .map((item) => item.textContent ?? '')
    .join('')

async function readXlsx(buffer: ArrayBuffer): Promise<Table> {
  const read = await unzip(buffer)
  const parser = new DOMParser()
  const xml = (text: string) => parser.parseFromString(text, 'application/xml')

  let sheetPath = 'xl/worksheets/sheet1.xml'
  const workbook = await read('xl/workbook.xml')
  const rels = await read('xl/_rels/workbook.xml.rels')
  if (workbook && rels) {
    const first = xml(workbook).getElementsByTagName('sheet')[0]
    const relId =
      first?.getAttribute('r:id') ??
      first?.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id')
    const target = Array.from(xml(rels).getElementsByTagName('Relationship')).find(
      (rel) => rel.getAttribute('Id') === relId,
    )?.getAttribute('Target')
    if (target) sheetPath = target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`
  }
  const sheet = await read(sheetPath)
  if (!sheet) throw new Error('Não encontrei a planilha dentro do arquivo.')

  const shared: string[] = []
  const sharedXml = await read('xl/sharedStrings.xml')
  if (sharedXml)
    for (const item of Array.from(xml(sharedXml).getElementsByTagName('si'))) shared.push(textOf(item))

  const table: Table = []
  for (const row of Array.from(xml(sheet).getElementsByTagName('row'))) {
    const values: Cell[] = []
    for (const cell of Array.from(row.getElementsByTagName('c'))) {
      const type = cell.getAttribute('t')
      const column = columnIndex(cell.getAttribute('r') ?? '')
      const raw = cell.getElementsByTagName('v')[0]?.textContent ?? null
      let value: Cell = null
      if (type === 's') value = raw === null ? null : shared[Number(raw)] ?? null
      else if (type === 'inlineStr') value = textOf(cell)
      else if (type === 'str' || type === 'b') value = raw
      else if (raw !== null) value = Number.isFinite(Number(raw)) ? Number(raw) : raw
      while (values.length < column) values.push(null)
      values[column] = value
    }
    const index = Number(row.getAttribute('r') ?? table.length + 1) - 1
    while (table.length < index) table.push([])
    table[index] = values
  }
  return table
}

function readCsv(text: string): Table {
  const sample = text.split(/\r?\n/).slice(0, 10).join('\n')
  const count = (char: string) => sample.split(char).length
  const delimiter = [';', ',', '\t'].reduce((best, char) => (count(char) > count(best) ? char : best), ';')
  const rows: Table = []
  let row: Cell[] = []
  let field = ''
  let quoted = false
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') {
        field += '"'
        index++
      } else if (char === '"') quoted = false
      else field += char
    } else if (char === '"') quoted = true
    else if (char === delimiter) {
      row.push(field)
      field = ''
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[index + 1] === '\n') index++
      row.push(field)
      rows.push(row)
      row = []
      field = ''
    } else field += char
  }
  if (field || row.length) {
    row.push(field)
    rows.push(row)
  }
  return rows
}

function readHtmlTable(text: string): Table {
  const doc = new DOMParser().parseFromString(text, 'text/html')
  return Array.from(doc.querySelectorAll('tr')).map((tr) =>
    Array.from(tr.querySelectorAll('td,th')).map((cell) => (cell.textContent ?? '').trim()),
  )
}

function decodeText(buffer: ArrayBuffer) {
  const utf8 = new TextDecoder('utf-8').decode(buffer).replace(/^﻿/, '')
  return utf8.includes('�') ? new TextDecoder('windows-1252').decode(buffer) : utf8
}

/** Impressão digital do arquivo, para avisar quando o mesmo extrato volta. */
export function fingerprint(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(buffer)
  let a = 0x811c9dc5
  let b = 0x01000193
  for (let index = 0; index < bytes.length; index++) {
    a = Math.imul(a ^ bytes[index], 0x01000193) >>> 0
    b = Math.imul(b ^ bytes[index], 0x5bd1e995) >>> 0
  }
  return `${bytes.length.toString(16)}-${a.toString(16)}-${b.toString(16)}`
}

export async function readStatementFile(file: File): Promise<{ table: Table; hash: string }> {
  const buffer = await file.arrayBuffer()
  const head = new Uint8Array(buffer.slice(0, 8))
  const hash = fingerprint(buffer)
  if (head[0] === 0x50 && head[1] === 0x4b) return { table: await readXlsx(buffer), hash }
  if (head[0] === 0xd0 && head[1] === 0xcf && head[2] === 0x11 && head[3] === 0xe0)
    throw new Error(
      'Este .xls está no formato antigo do Excel (97-2003). Abra no Excel ou LibreOffice e salve como .xlsx ou .csv.',
    )
  const text = decodeText(buffer)
  // Muitos bancos exportam ".xls" que na verdade é uma tabela HTML.
  if (/^\s*</.test(text)) return { table: readHtmlTable(text), hash }
  return { table: readCsv(text), hash }
}

// ------------------------------------------------------------------ perfis

const findHeader = (table: Table, required: string[]) =>
  table.findIndex((row) => {
    const cells = row.map((cell) => cellText(cell).toUpperCase())
    return required.every((name) => cells.includes(name))
  })

const sumChecks = (
  lines: StatementLine[],
  summary: ParsedStatement['summary'],
): StatementCheck[] => {
  const credits = lines.filter((line) => line.amount > 0).reduce((sum, line) => sum + line.amount, 0)
  const debits = lines.filter((line) => line.amount < 0).reduce((sum, line) => sum + line.amount, 0)
  const checks: StatementCheck[] = []
  if (summary) {
    checks.push({
      label: 'Créditos batem com o resumo do banco',
      ok: cents(credits) === cents(summary.credits),
      detail: `${cents(credits) / 100} × ${summary.credits}`,
    })
    checks.push({
      label: 'Débitos batem com o resumo do banco',
      ok: cents(debits) === cents(summary.debits),
      detail: `${cents(debits) / 100} × ${summary.debits}`,
    })
    checks.push({
      label: 'Saldo inicial + movimento = saldo final',
      ok: cents(summary.initial + credits + debits) === cents(summary.final),
      detail: '',
    })
  }
  let running: number | null = summary ? summary.initial : null
  let chainOk = true
  let chained = false
  for (const line of lines) {
    if (line.balance === null) {
      running = null
      continue
    }
    if (running !== null) {
      chained = true
      if (cents(running + line.amount) !== cents(line.balance)) chainOk = false
    }
    running = line.balance
  }
  if (chained)
    checks.push({ label: 'Saldo parcial confere linha a linha', ok: chainOk, detail: '' })
  return checks
}

const MERCADOPAGO_KINDS: { prefix: string; counterparty?: string; category?: string }[] = [
  { prefix: 'Pagamento com QR Pix' },
  { prefix: 'Pagamento com QR' },
  { prefix: 'Pagamento Mercado Livre', counterparty: 'Mercado Livre' },
  { prefix: 'Pix recebido' },
  { prefix: 'Pix enviado' },
  { prefix: 'Transferência recebida' },
  { prefix: 'Transferência enviada' },
  { prefix: 'Transferência Pix recebida' },
  { prefix: 'Transferência Pix enviada' },
  { prefix: 'Rendimentos', counterparty: 'Mercado Pago', category: 'Rendimento' },
  { prefix: 'Rendimento', counterparty: 'Mercado Pago', category: 'Rendimento' },
  { prefix: 'Reembolso', category: 'Reembolso Compra' },
  { prefix: 'Devolução', category: 'Reembolso Compra' },
  { prefix: 'Tarifa', counterparty: 'Mercado Pago' },
  { prefix: 'Pagamento' },
]

function splitMercadoPago(description: string) {
  const clean = description.replace(/\s+/g, ' ').trim()
  const lower = clean.toLowerCase()
  const kind = MERCADOPAGO_KINDS.find((item) => lower.startsWith(item.prefix.toLowerCase()))
  if (!kind) return { kind: clean.split(' ').slice(0, 2).join(' '), counterparty: '', category: '' }
  const rest = clean.slice(kind.prefix.length).replace(/\.{3}$/, '').trim()
  return {
    kind: kind.prefix,
    counterparty: rest || kind.counterparty || '',
    category: kind.category ?? '',
  }
}

const mercadoPago: BankProfile = {
  id: 'mercadopago',
  label: 'Mercado Pago',
  hint: 'Relatório "Extrato da conta" (XLSX ou CSV) com RELEASE_DATE, TRANSACTION_TYPE, REFERENCE_ID e TRANSACTION_NET_AMOUNT.',
  detect: (table) => findHeader(table, ['RELEASE_DATE', 'TRANSACTION_NET_AMOUNT']) >= 0,
  parse: (table) => {
    const headerRow = findHeader(table, ['RELEASE_DATE', 'TRANSACTION_NET_AMOUNT'])
    const header = table[headerRow].map((cell) => cellText(cell).toUpperCase())
    const col = (name: string) => header.indexOf(name)
    const iDate = col('RELEASE_DATE')
    const iType = col('TRANSACTION_TYPE')
    const iRef = col('REFERENCE_ID')
    const iAmount = col('TRANSACTION_NET_AMOUNT')
    const iBalance = col('PARTIAL_BALANCE')

    let summary: ParsedStatement['summary'] = null
    const summaryRow = findHeader(table.slice(0, headerRow), ['INITIAL_BALANCE', 'FINAL_BALANCE'])
    if (summaryRow >= 0) {
      const names = table[summaryRow].map((cell) => cellText(cell).toUpperCase())
      const values = table[summaryRow + 1] ?? []
      const value = (name: string) => parseAmount(values[names.indexOf(name)] ?? null)
      const initial = value('INITIAL_BALANCE')
      const credits = value('CREDITS')
      const debits = value('DEBITS')
      const final = value('FINAL_BALANCE')
      if (initial !== null && credits !== null && debits !== null && final !== null)
        summary = { initial, credits, debits: -Math.abs(debits), final }
    }

    const lines: StatementLine[] = []
    for (const row of table.slice(headerRow + 1)) {
      const date = parseDate(row[iDate] ?? null)
      const amount = parseAmount(row[iAmount] ?? null)
      if (date === null || amount === null || amount === 0) continue
      const description = cellText(row[iType] ?? null) || 'Lançamento Mercado Pago'
      const reference = cellText(row[iRef] ?? null) || null
      const parts = splitMercadoPago(description)
      lines.push({
        key: `mercadopago:${reference ?? normalizeName(description)}:${isoDay(date)}:${cents(amount)}`,
        date,
        description: description.replace(/\s+/g, ' ').trim(),
        amount,
        reference,
        balance: iBalance >= 0 ? parseAmount(row[iBalance] ?? null) : null,
        ...parts,
      })
    }
    return { profile: 'mercadopago', lines, summary, checks: sumChecks(lines, summary) }
  },
}

// Perfil genérico: CSV/XLSX com colunas Data, Descrição/Histórico e Valor
// (ou Crédito e Débito). Serve de ponto de partida para bancos sem perfil.
const GENERIC_DATE = ['DATA', 'DATE', 'DATA LANCAMENTO', 'DATA DO LANCAMENTO', 'DATA MOVIMENTO']
const GENERIC_DESC = ['DESCRICAO', 'HISTORICO', 'LANCAMENTO', 'DESCRIPTION', 'DETALHES', 'MEMO']
const GENERIC_AMOUNT = ['VALOR', 'VALOR R', 'AMOUNT', 'VALOR (R$)']
const GENERIC_CREDIT = ['CREDITO', 'ENTRADA', 'ENTRADAS']
const GENERIC_DEBIT = ['DEBITO', 'SAIDA', 'SAIDAS']
const GENERIC_BALANCE = ['SALDO', 'BALANCE']

const headerKey = (cell: Cell) => normalizeName(cellText(cell)).toUpperCase()

function genericColumns(row: Cell[]) {
  const names = row.map(headerKey)
  const find = (options: string[]) => names.findIndex((name) => options.includes(name))
  return {
    date: find(GENERIC_DATE),
    desc: find(GENERIC_DESC),
    amount: find(GENERIC_AMOUNT.map((name) => normalizeName(name).toUpperCase())),
    credit: find(GENERIC_CREDIT),
    debit: find(GENERIC_DEBIT),
    balance: find(GENERIC_BALANCE),
  }
}

const genericHeaderRow = (table: Table) =>
  table.findIndex((row) => {
    const columns = genericColumns(row)
    return columns.date >= 0 && columns.desc >= 0 && (columns.amount >= 0 || columns.credit >= 0)
  })

const generic: BankProfile = {
  id: 'generic',
  label: 'Genérico (Data, Descrição, Valor)',
  hint: 'Planilha ou CSV com colunas Data, Descrição (ou Histórico) e Valor — ou Crédito e Débito separados.',
  detect: (table) => genericHeaderRow(table) >= 0,
  parse: (table) => {
    const headerRow = genericHeaderRow(table)
    if (headerRow < 0) return { profile: 'generic', lines: [], summary: null, checks: [] }
    const columns = genericColumns(table[headerRow])
    const seen = new Map<string, number>()
    const lines: StatementLine[] = []
    for (const row of table.slice(headerRow + 1)) {
      const date = parseDate(row[columns.date] ?? null)
      let amount = columns.amount >= 0 ? parseAmount(row[columns.amount] ?? null) : null
      if (amount === null && (columns.credit >= 0 || columns.debit >= 0)) {
        const credit = columns.credit >= 0 ? parseAmount(row[columns.credit] ?? null) : null
        const debit = columns.debit >= 0 ? parseAmount(row[columns.debit] ?? null) : null
        amount = credit ? Math.abs(credit) : debit ? -Math.abs(debit) : null
      }
      const description = cellText(row[columns.desc] ?? null).replace(/\s+/g, ' ')
      if (date === null || amount === null || amount === 0 || !description) continue
      if (/^saldo/i.test(description)) continue
      const base = `generic:${isoDay(date)}:${cents(amount)}:${normalizeName(description).slice(0, 60)}`
      const occurrence = (seen.get(base) ?? 0) + 1
      seen.set(base, occurrence)
      lines.push({
        key: `${base}:${occurrence}`,
        date,
        description,
        amount,
        reference: null,
        balance: columns.balance >= 0 ? parseAmount(row[columns.balance] ?? null) : null,
        kind: description.split(' ').slice(0, 2).join(' '),
        counterparty: '',
        category: '',
      })
    }
    return { profile: 'generic', lines, summary: null, checks: sumChecks(lines, null) }
  },
}

// C6 Bank: CSV com título, agência e período antes do cabeçalho. O saldo é o do
// fim do dia contábil, repetido em todas as linhas do dia, então a conferência é
// por dia. Não há identificador: linhas iguais no mesmo dia são numeradas.
const C6_COLUMNS = {
  date: 'DATA LANCAMENTO',
  posted: 'DATA CONTABIL',
  title: 'TITULO',
  desc: 'DESCRICAO',
  credit: 'ENTRADA R',
  debit: 'SAIDA R',
  balance: 'SALDO DO DIA R',
}
const C6_REQUIRED = Object.values(C6_COLUMNS).filter((name) => name !== C6_COLUMNS.desc)

const c6HeaderRow = (table: Table) =>
  table.findIndex((row) => {
    const names = row.map(headerKey)
    return C6_REQUIRED.every((name) => names.includes(name))
  })

function splitC6(title: string) {
  const pix = /^(Pix (?:recebido|enviado)) (?:de|para) (.+)$/i.exec(title)
  return pix
    ? { kind: pix[1], counterparty: pix[2] }
    : { kind: title.split(' ').slice(0, 2).join(' '), counterparty: '' }
}

const c6: BankProfile = {
  id: 'c6',
  label: 'C6 Bank',
  hint: 'Extrato da conta corrente em CSV, com Data Lançamento, Título, Entrada(R$), Saída(R$) e Saldo do Dia(R$).',
  detect: (table) => c6HeaderRow(table) >= 0,
  parse: (table) => {
    const headerRow = c6HeaderRow(table)
    if (headerRow < 0) return { profile: 'c6', lines: [], summary: null, checks: [] }
    const names = table[headerRow].map(headerKey)
    const cell = (row: Cell[], column: keyof typeof C6_COLUMNS) =>
      row[names.indexOf(C6_COLUMNS[column])] ?? null
    const seen = new Map<string, number>()
    const days = new Map<number, { net: number; balances: Set<number> }>()
    const lines: StatementLine[] = []
    for (const row of table.slice(headerRow + 1)) {
      const date = parseDate(cell(row, 'date'))
      const credit = Math.abs(parseAmount(cell(row, 'credit')) ?? 0)
      const debit = Math.abs(parseAmount(cell(row, 'debit')) ?? 0)
      const value = cents(credit) - cents(debit)
      if (date === null || value === 0) continue
      const title = (cellText(cell(row, 'title')) || cellText(cell(row, 'desc'))).replace(/\s+/g, ' ')
      const description = title || 'Lançamento C6 Bank'

      const posted = parseDate(cell(row, 'posted')) ?? date
      const dayTotal = days.get(posted) ?? { net: 0, balances: new Set<number>() }
      dayTotal.net += value
      const balance = parseAmount(cell(row, 'balance'))
      if (balance !== null) dayTotal.balances.add(cents(balance))
      days.set(posted, dayTotal)

      const base = `c6:${isoDay(date)}:${value}:${normalizeName(description).slice(0, 120)}`
      const occurrence = (seen.get(base) ?? 0) + 1
      seen.set(base, occurrence)
      lines.push({
        key: `${base}:${occurrence}`,
        date,
        description,
        amount: value / 100,
        reference: null,
        balance: null,
        category: '',
        ...splitC6(description),
      })
    }

    // Saldo do dia anterior + movimento do dia = saldo do dia.
    const ordered = [...days].sort(([a], [b]) => a - b).map(([, item]) => item)
    if (!ordered.length || ordered.some((item) => item.balances.size === 0))
      return { profile: 'c6', lines, summary: null, checks: [] }
    const closing = ordered.map((item) => [...item.balances][0])
    const ok = ordered.every(
      (item, index) =>
        item.balances.size === 1 && (index === 0 || closing[index - 1] + item.net === closing[index]),
    )
    const total = (sign: number) =>
      lines.reduce((sum, line) => sum + (line.amount * sign > 0 ? cents(line.amount) : 0), 0) / 100
    return {
      profile: 'c6',
      lines,
      summary: {
        initial: (closing[0] - ordered[0].net) / 100,
        credits: total(1),
        debits: total(-1),
        final: closing[closing.length - 1] / 100,
      },
      checks: ordered.length > 1 ? [{ label: 'Saldo confere dia a dia', ok, detail: '' }] : [],
    }
  },
}

export const PROFILES: BankProfile[] = [mercadoPago, c6, generic]

export const detectProfile = (table: Table) =>
  PROFILES.find((profile) => profile.detect(table))?.id ?? null
