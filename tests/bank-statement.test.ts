import { expect, test } from 'bun:test'
import { PROFILES, detectProfile, readStatementFile } from '../src/client/bank-statement'

// Layout real do C6 Bank, com nomes e valores fictícios.
const HEADER =
  'Data Lançamento,Data Contábil,Título,Descrição,Entrada(R$),Saída(R$),Saldo do Dia(R$)'
const ROWS = [
  '02/10/2026,02/10/2026,Pix enviado para LOJA EXEMPLO LTDA,TRANSF ENVIADA PIX,0.00,100.00,78.00',
  '29/11/2026,30/11/2026,Pix recebido de Ana Teste,Pix recebido de Ana Teste,10.71,0.00,95.18',
  '29/11/2026,30/11/2026,Pix recebido de Bruno Teste,Pix recebido de Bruno Teste,10.71,0.00,95.18',
  '30/11/2026,30/11/2026,Pix recebido de Ana Teste,Pix recebido de Ana Teste,10.75,0.00,95.18',
  '30/11/2026,30/11/2026,Pix enviado para LOJA EXEMPLO LTDA,TRANSF ENVIADA PIX,0.00,14.99,95.18',
  '01/12/2026,01/12/2026,"Pix recebido de carla teste ","Pix recebido de carla teste ",1000.50,0.00,1095.68',
]

async function read(rows: string[], header = HEADER) {
  const text = [
    '\uFEFFEXTRATO DE CONTA CORRENTE C6 BANK',
    '',
    'Agência: 1 / Conta: 000000000',
    'Extrato gerado em 26/12/2026 - as 17:09:26',
    '',
    'Extrato de 27/09/2026 a 26/12/2026',
    '',
    '',
    header,
    ...rows,
    '',
  ].join('\r\n')
  const { table } = await readStatementFile(new File([text], 'extrato.csv'))
  const profile = detectProfile(table)
  return { profile, result: PROFILES.find((item) => item.id === profile)!.parse(table) }
}

test('reconhece o extrato do C6 Bank e lê todas as linhas', async () => {
  const { profile, result } = await read(ROWS)
  expect(profile).toBe('c6')
  expect(result.lines.map((line) => line.amount)).toEqual([-100, 10.71, 10.71, 10.75, -14.99, 1000.5])
  const first = result.lines[1]
  expect(new Date(first.date).getDate()).toBe(29)
  expect(first.kind).toBe('Pix recebido')
  expect(first.counterparty).toBe('Ana Teste')
  expect(result.lines[0].counterparty).toBe('LOJA EXEMPLO LTDA')
  expect(result.lines[5].counterparty).toBe('carla teste')
  expect(result.lines[5].description).toBe('Pix recebido de carla teste')
})

test('C6: confere o saldo por dia contábil, não linha a linha', async () => {
  const { result } = await read(ROWS)
  expect(result.summary).toEqual({ initial: 178, credits: 1032.67, debits: -114.99, final: 1095.68 })
  expect(result.checks.map((check) => check.ok)).toEqual([true])
  const missing = await read(ROWS.filter((_, index) => index !== 2))
  expect(missing.result.checks.map((check) => check.ok)).toEqual([false])
})

test('C6: arquivo do mais novo para o mais antigo dá o mesmo resumo', async () => {
  const { result } = await read([...ROWS].reverse())
  expect(result.summary?.initial).toBe(178)
  expect(result.summary?.final).toBe(1095.68)
  expect(result.checks.every((check) => check.ok)).toBe(true)
})

test('C6: chaves são únicas e se repetem em outro extrato do mesmo período', async () => {
  const twice = [...ROWS.slice(0, 2), ROWS[1], ...ROWS.slice(2)]
  const all = (await read(twice)).result.lines.map((line) => line.key)
  expect(new Set(all).size).toBe(twice.length)
  const later = (await read(twice.slice(1))).result.lines.map((line) => line.key)
  expect(later).toEqual(all.slice(1))
})

test('C6: aceita o arquivo salvo de novo no Excel, com ponto e vírgula e vírgula decimal', async () => {
  const { profile, result } = await read(
    ['02/10/2026;02/10/2026;Pix enviado para LOJA EXEMPLO LTDA;TRANSF ENVIADA PIX;0,00;1.100,00;78,00'],
    HEADER.replaceAll(',', ';'),
  )
  expect(profile).toBe('c6')
  expect(result.lines[0].amount).toBe(-1100)
})

test('CSV simples continua no perfil genérico', async () => {
  const { table } = await readStatementFile(
    new File(['Data;Descrição;Valor\n01/12/2026;Teste;10,00\n'], 'x.csv'),
  )
  expect(detectProfile(table)).toBe('generic')
})
