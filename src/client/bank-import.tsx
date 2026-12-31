import { Fragment, useEffect, useMemo, useState, type ChangeEvent, type DragEvent } from 'react'
import type {
  BankDuplicate,
  BankImport,
  BankLine,
  CashAccount,
  CashMovement,
  Partner,
  Supplier,
} from '../shared/types'
import {
  PROFILES,
  detectProfile,
  normalizeName,
  readStatementFile,
  type ParsedStatement,
  type Table,
} from './bank-statement'
import { plural } from './number'
import './bank-import.css'

// Financeiro › Conciliação. À esquerda: caixa, banco e arquivo do extrato; à
// direita: as linhas do extrato, cada uma vinculada a lançamentos já baixados
// no caixa. O extrato não mexe no saldo: quem mexe é a baixa da conta.

type Bill = {
  id: string
  type: 'in' | 'out'
  title: string
  amount: number
  settle: (preset?: { accountId: string; date: number }) => void
}
type Filter = 'pending' | 'done' | 'all'

type Props = {
  cashAccounts: CashAccount[]
  companies: Partner[]
  suppliers: Supplier[]
  categories: string[]
  movements: CashMovement[]
  // Contas em aberto: não conciliam, mas a tela oferece a baixa quando o valor bate.
  openBills: Bill[]
  onChanged: () => Promise<void> | void
  onNotice: (message: string) => void
}

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers)
  if (typeof init?.body === 'string') headers.set('Content-Type', 'application/json')
  const response = await fetch(url, { ...init, headers })
  let body: T & { error?: string }
  try {
    body = (await response.json()) as T & { error?: string }
  } catch {
    body = { error: 'Não foi possível falar com o servidor. Tente novamente.' } as T & { error?: string }
  }
  if (!response.ok) throw new Error(body.error || 'A requisição falhou. Tente novamente.')
  return body
}

const brl = (value: number) =>
  value.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
const day = (ms: number | null) =>
  ms ? new Date(ms).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: '2-digit' }) : '—'
const titleCase = (text: string) =>
  text
    .toLowerCase()
    .replace(/(^|\s)(\p{L})/gu, (_, space: string, letter: string) => space + letter.toUpperCase())
    .replace(/\s+/g, ' ')
    .trim()

const post = <T,>(url: string, body: unknown) =>
  api<T>(url, { method: 'POST', body: JSON.stringify(body) })
const cents = (value: number) => Math.round(value * 100)
const signed = (movement: CashMovement) =>
  movement.type === 'out' ? -movement.amount : movement.amount
/** Quem está do outro lado: o nome lido do extrato ou, sem ele, a descrição. */
const otherSide = (line: BankLine) => normalizeName(line.counterparty || line.description)

type Party = { value: string; type: 'customer' | 'supplier'; id: string; name: string; norm: string }

/** Sugere o cliente/fornecedor pelo nome da outra parte no extrato. */
function suggestParty(line: BankLine, parties: Party[]) {
  const target = otherSide(line)
  if (target.length < 3) return ''
  const preferred = line.amount > 0 ? 'customer' : 'supplier'
  const matches = parties.filter(
    (party) =>
      party.norm.length >= 3 &&
      (party.norm === target ||
        target.startsWith(party.norm + ' ') ||
        (party.norm.startsWith(target) && target.length >= 8)),
  )
  const best =
    matches.find((party) => party.type === preferred && party.norm === target) ??
    matches.find((party) => party.type === preferred) ??
    matches[0]
  return best?.value ?? ''
}

/** Linha aberta: escolher o lançamento baixado ou, sem conta nenhuma, criar uma. */
function LinePanel({
  line,
  candidates,
  siblings,
  customers,
  vendors,
  busy,
  onLink,
  onSettle,
  onCreateParty,
}: {
  line: BankLine
  candidates: CashMovement[]
  siblings: BankLine[]
  customers: Party[]
  vendors: Party[]
  busy: boolean
  onLink: (movementIds: string[]) => void
  onSettle: (lines: BankLine[], party: string, category: string) => void
  onCreateParty: (type: Party['type'], name: string) => Promise<string | null>
}) {
  const [picked, setPicked] = useState<string[]>([])
  const [party, setParty] = useState(() => suggestParty(line, [...customers, ...vendors]))
  const [category, setCategory] = useState(line.category ?? '')
  const [withSiblings, setWithSiblings] = useState(false)
  const [creating, setCreating] = useState(false)
  const [newParty, setNewParty] = useState<{ type: Party['type']; name: string }>({
    type: line.amount > 0 ? 'customer' : 'supplier',
    name: titleCase(line.counterparty || line.description),
  })
  const sum = candidates
    .filter((movement) => picked.includes(movement.id))
    .reduce((total, movement) => total + signed(movement), 0)
  const matches = picked.length > 0 && cents(sum) === cents(line.amount)
  const targets = withSiblings ? [line, ...siblings] : [line]

  async function createParty() {
    const value = await onCreateParty(newParty.type, newParty.name.trim())
    if (!value) return
    setParty(value)
    setCreating(false)
  }

  return (
    <div className="bank-panel">
      <div>
        <h5>Vincular a lançamento já baixado neste caixa</h5>
        {candidates.length ? (
          <>
            <ul className="bank-candidates">
              {candidates.map((movement) => (
                <li key={movement.id}>
                  <label>
                    <input
                      type="checkbox"
                      checked={picked.includes(movement.id)}
                      onChange={(event) =>
                        setPicked((current) =>
                          event.target.checked
                            ? [...current, movement.id]
                            : current.filter((id) => id !== movement.id),
                        )
                      }
                    />
                    <span>{movement.description}</span>
                    <span>{day(movement.date)}</span>
                    <strong>{brl(movement.amount)}</strong>
                  </label>
                </li>
              ))}
            </ul>
            <div className="bank-panel-foot">
              <button className="pay-btn" disabled={busy || !matches} onClick={() => onLink(picked)}>
                Conciliar
              </button>
              <small>
                Marcado {brl(Math.abs(sum))} de {brl(Math.abs(line.amount))}. A soma precisa bater.
              </small>
            </div>
          </>
        ) : (
          <small>
            Nenhuma {line.amount > 0 ? 'entrada baixada' : 'saída baixada'} livre neste caixa.
          </small>
        )}
      </div>

      <div>
        <h5>
          Não tem conta para isto? Criar a conta {line.amount > 0 ? 'a receber' : 'a pagar'}, baixar e
          conciliar
        </h5>
        <div className="bank-panel-foot">
          <div className="bank-party">
            <select
              aria-label="Cliente ou fornecedor"
              value={party}
              onChange={(event) => setParty(event.target.value)}
            >
              <option value="">Cliente / fornecedor</option>
              <optgroup label="Clientes">
                {customers.map((item) => (
                  <option key={item.value} value={item.value}>
                    {item.name}
                  </option>
                ))}
              </optgroup>
              <optgroup label="Fornecedores">
                {vendors.map((item) => (
                  <option key={item.value} value={item.value}>
                    {item.name}
                  </option>
                ))}
              </optgroup>
            </select>
            <button className="ghost bank-add" onClick={() => setCreating((open) => !open)}>
              + Novo
            </button>
          </div>
          <input
            className="bank-cat"
            aria-label="Categoria"
            list="bank-import-categories"
            value={category}
            placeholder="Categoria"
            onChange={(event) => setCategory(event.target.value)}
          />
          <button
            className="pay-btn"
            disabled={busy || !party}
            onClick={() => onSettle(targets, party, category)}
          >
            Criar e baixar{targets.length > 1 ? ` ${targets.length}` : ''}
          </button>
          {siblings.length > 0 && (
            <label>
              <input
                type="checkbox"
                checked={withSiblings}
                onChange={(event) => setWithSiblings(event.target.checked)}
              />{' '}
              Fazer igual nas outras {siblings.length} linhas parecidas sem lançamento
            </label>
          )}
        </div>
        {creating && (
          <div className="bank-create-form">
            <div className="segmented" role="tablist" aria-label="Tipo de cadastro">
              {(['customer', 'supplier'] as const).map((type) => (
                <button
                  key={type}
                  role="tab"
                  aria-selected={newParty.type === type}
                  className={newParty.type === type ? 'active' : undefined}
                  onClick={() => setNewParty((current) => ({ ...current, type }))}
                >
                  {type === 'customer' ? 'Cliente' : 'Fornecedor'}
                </button>
              ))}
            </div>
            <input
              autoFocus
              value={newParty.name}
              placeholder="Nome"
              onChange={(event) => setNewParty((current) => ({ ...current, name: event.target.value }))}
              onKeyDown={(event) => {
                if (event.key === 'Enter') void createParty()
                if (event.key === 'Escape') setCreating(false)
              }}
            />
            <button
              className="pay-btn"
              disabled={busy || !newParty.name.trim()}
              onClick={() => void createParty()}
            >
              Cadastrar
            </button>
          </div>
        )}
      </div>
    </div>
  )
}

/** Importação antiga criava o lançamento de novo quando ele já estava no caixa. */
function Duplicates({
  items,
  busy,
  onMerge,
}: {
  items: BankDuplicate[]
  busy: boolean
  onMerge: (lineIds: string[]) => void
}) {
  const [open, setOpen] = useState(false)
  const [skipped, setSkipped] = useState<string[]>([])
  const chosen = items.filter((item) => !skipped.includes(item.lineId))
  const effect = chosen.reduce((sum, item) => sum - item.amount, 0)
  return (
    <div className="bank-duplicates">
      <p>
        <strong>{plural(items.length, 'lançamento parece', 'lançamentos parecem')} estar duas vezes neste caixa:</strong> um que já
        existia e outro criado pela importação antiga do extrato. Confira os pares antes de juntar.
      </p>
      {open && (
        <>
          <ul>
            {items.map((item) => (
              <li key={item.lineId}>
                <label>
                  <input
                    type="checkbox"
                    checked={!skipped.includes(item.lineId)}
                    onChange={(event) =>
                      setSkipped((current) =>
                        event.target.checked
                          ? current.filter((id) => id !== item.lineId)
                          : [...current, item.lineId],
                      )
                    }
                  />
                  <strong>{brl(item.amount)}</strong>
                  <span>
                    Fica: {item.keepDescription} ({day(item.keepDate)})
                  </span>
                  <span>
                    Sai: {item.removeDescription} ({day(item.removeDate)})
                  </span>
                </label>
              </li>
            ))}
          </ul>
          <p>
            Juntar {chosen.length} muda o saldo do caixa em {effect >= 0 ? '+' : '−'}
            {brl(Math.abs(effect))}.
          </p>
        </>
      )}
      <div className="bank-panel-foot">
        <button className="ghost" onClick={() => setOpen((value) => !value)}>
          {open ? 'Fechar' : 'Ver os pares'}
        </button>
        {open && (
          <button
            className="pay-btn"
            disabled={busy || !chosen.length}
            onClick={() => {
              if (
                window.confirm(
                  `Apagar do caixa ${plural(chosen.length, 'lançamento repetido', 'lançamentos repetidos')}? Os originais ficam e são conciliados com o extrato.`,
                )
              )
                onMerge(chosen.map((item) => item.lineId))
            }}
          >
            Juntar {plural(chosen.length, 'par', 'pares')}
          </button>
        )}
      </div>
    </div>
  )
}

export function BankImportView({
  cashAccounts,
  companies,
  suppliers,
  categories,
  movements,
  openBills,
  onChanged,
  onNotice,
}: Props) {
  const activeAccounts = cashAccounts.filter((account) => account.active)
  const [accountId, setAccountId] = useState(activeAccounts[0]?.id ?? '')
  const [profileId, setProfileId] = useState('mercadopago')
  const [table, setTable] = useState<Table | null>(null)
  const [fileName, setFileName] = useState('')
  const [fileHash, setFileHash] = useState('')
  const [parsed, setParsed] = useState<ParsedStatement | null>(null)
  const [history, setHistory] = useState<BankImport[]>([])
  const [lines, setLines] = useState<BankLine[]>([])
  const [duplicates, setDuplicates] = useState<BankDuplicate[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [confirmUndo, setConfirmUndo] = useState<string | null>(null)
  const [filter, setFilter] = useState<Filter>('pending')
  const [openLineId, setOpenLineId] = useState<string | null>(null)

  useEffect(() => {
    if (!accountId && activeAccounts[0]) setAccountId(activeAccounts[0].id)
  }, [accountId, activeAccounts])

  const parties = useMemo<Party[]>(
    () => [
      ...companies.map((company) => ({
        value: `customer:${company.id}`,
        type: 'customer' as const,
        id: company.id,
        name: company.name,
        norm: normalizeName(company.name),
      })),
      ...suppliers.map((supplier) => ({
        value: `supplier:${supplier.id}`,
        type: 'supplier' as const,
        id: supplier.id,
        name: supplier.name,
        norm: normalizeName(supplier.name),
      })),
    ],
    [companies, suppliers],
  )
  const customers = parties.filter((party) => party.type === 'customer')
  const vendors = parties.filter((party) => party.type === 'supplier')

  // Recarrega ao trocar de caixa e sempre que o caixa muda (baixa, estorno).
  useEffect(() => {
    if (!accountId) return
    let cancelled = false
    const query = `account_id=${encodeURIComponent(accountId)}`
    Promise.all([
      api<{ bank_lines: BankLine[]; duplicates: BankDuplicate[] }>(`/api/bank-lines?${query}`),
      api<{ bank_imports: BankImport[] }>(`/api/bank-imports?${query}`),
    ])
      .then(([state, imports]) => {
        if (cancelled) return
        setLines(state.bank_lines)
        setDuplicates(state.duplicates)
        setHistory(imports.bank_imports)
      })
      .catch((reason: unknown) => {
        if (!cancelled) setError(reason instanceof Error ? reason.message : 'Falha ao ler o extrato.')
      })
    return () => {
      cancelled = true
    }
  }, [accountId, movements])

  // O banco do caixa é o do último extrato carregado nele.
  const lastProfile = history[0]?.profile
  useEffect(() => {
    if (lastProfile && !table) setProfileId(lastProfile)
  }, [lastProfile, table])

  useEffect(() => {
    if (!table) return
    const profile = PROFILES.find((item) => item.id === profileId)
    if (!profile) return
    const result = profile.parse(table)
    setParsed(result)
    setError(
      result.lines.length
        ? ''
        : `Não encontrei lançamentos no formato "${profile.label}". Confira o banco escolhido ou o arquivo.`,
    )
  }, [table, profileId])

  async function openFile(file: File | undefined) {
    if (!file) return
    clearFile()
    try {
      const { table: next, hash } = await readStatementFile(file)
      const detected = detectProfile(next)
      if (detected) {
        setProfileId(detected)
        // O caixa com o nome do banco é o do extrato (ex.: arquivo do C6 no caixa "C6 Bank").
        const bank = normalizeName(PROFILES.find((item) => item.id === detected)?.label ?? '')
        const sameBank = activeAccounts.filter((item) => normalizeName(item.name).includes(bank))
        if (sameBank.length === 1) setAccountId(sameBank[0].id)
      }
      setFileName(file.name)
      setFileHash(hash)
      setTable(next)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não consegui ler o arquivo.')
    }
  }

  function clearFile() {
    setTable(null)
    setParsed(null)
    setFileName('')
    setFileHash('')
    setError('')
  }

  /** Executa a ação, avisa e recarrega; devolve se deu certo. */
  async function run(action: () => Promise<string>) {
    if (busy) return false
    setBusy(true)
    setError('')
    try {
      const message = await action()
      await onChanged()
      onNotice(message)
      return true
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível concluir.')
      return false
    } finally {
      setBusy(false)
    }
  }

  async function loadStatement() {
    if (!parsed) return
    const done = await run(async () => {
      const body = await post<{ imported: number; skipped: number }>('/api/bank-imports', {
        cash_account_id: accountId,
        profile: profileId,
        file_name: fileName,
        file_hash: fileHash,
        lines: parsed.lines.map((line) => ({
          key: line.key,
          date: line.date,
          amount: line.amount,
          description: line.description,
          counterparty: line.counterparty || null,
          category: line.category || null,
        })),
      })
      const known = body.skipped ? ` ${body.skipped} já estavam carregadas.` : ''
      return `${plural(body.imported, 'linha nova', 'linhas novas')} para conciliar.${known}`
    })
    if (!done) return
    clearFile()
    setFilter('pending')
  }

  const reconcile = (links: { line_id: string; movement_ids: string[] }[]) =>
    run(async () => {
      const body = await post<{ reconciled: number }>('/api/bank-lines/reconcile', { links })
      setOpenLineId(null)
      return `${plural(body.reconciled, 'linha conciliada', 'linhas conciliadas')}.`
    })

  const release = (line: BankLine) =>
    run(async () => {
      await post(`/api/bank-lines/${encodeURIComponent(line.id)}/unreconcile`, {})
      return 'Conciliação desfeita. O lançamento continua no caixa.'
    })

  const settleNew = (targets: BankLine[], party: string, category: string) =>
    run(async () => {
      const [partyType, ...rest] = party.split(':')
      const body = await post<{ settled: number }>('/api/bank-lines/settle', {
        lines: targets.map((line) => ({
          line_id: line.id,
          party_type: partyType,
          party_id: rest.join(':'),
          category: category || null,
        })),
      })
      setOpenLineId(null)
      return `${plural(body.settled, 'conta criada, baixada no caixa e conciliada', 'contas criadas, baixadas no caixa e conciliadas')}.`
    })

  const merge = (lineIds: string[]) =>
    run(async () => {
      const body = await post<{ merged: number }>('/api/bank-lines/merge-duplicates', {
        cash_account_id: accountId,
        line_ids: lineIds,
        confirmation: 'apagar',
      })
      return `${plural(body.merged, 'lançamento repetido removido', 'lançamentos repetidos removidos')} do caixa.`
    })

  async function createParty(type: Party['type'], name: string) {
    let value: string | null = null
    await run(async () => {
      if (type === 'customer') {
        const body = await post<{ company: Partner }>('/api/companies', {
          name,
          description: 'Cadastrado na conciliação do extrato',
        })
        value = `customer:${body.company.id}`
      } else {
        const body = await post<{ supplier: Supplier }>('/api/suppliers', { name })
        value = `supplier:${body.supplier.id}`
      }
      return `${type === 'customer' ? 'Cliente' : 'Fornecedor'} "${name}" cadastrado.`
    })
    return value
  }

  async function undo(item: BankImport) {
    if (confirmUndo !== item.id) {
      setConfirmUndo(item.id)
      window.setTimeout(() => setConfirmUndo((current) => (current === item.id ? null : current)), 5000)
      return
    }
    setConfirmUndo(null)
    await run(async () => {
      const body = await api<{ lines: number; removed: number }>(
        `/api/bank-imports/${encodeURIComponent(item.id)}`,
        { method: 'DELETE' },
      )
      return body.removed
        ? `Extrato removido, com ${plural(body.removed, 'lançamento', 'lançamentos')} que ele tinha criado no caixa.`
        : `Extrato removido (${plural(body.lines, 'linha', 'linhas')}). O caixa não mudou.`
    })
  }

  function onDrop(event: DragEvent<HTMLLabelElement>) {
    event.preventDefault()
    setDragging(false)
    void openFile(event.dataTransfer.files?.[0])
  }

  if (!activeAccounts.length)
    return (
      <div className="list-empty">
        <p>Crie um caixa em Financeiro › Contas antes de conciliar extratos.</p>
      </div>
    )

  const profile = PROFILES.find((item) => item.id === profileId)
  const movementById = new Map(movements.map((movement) => [movement.id, movement]))
  const free = movements.filter(
    (movement) => movement.cashAccountId === accountId && !movement.bankLineId,
  )
  const pending = lines.filter((line) => !line.movementIds.length)
  const suggested = pending.filter((line) => line.suggestedMovementId)
  const visibleLines = filter === 'all' ? lines : filter === 'pending' ? pending : lines.filter((line) => line.movementIds.length)
  const billFor = (line: BankLine) =>
    openBills.find(
      (bill) => bill.type === (line.amount > 0 ? 'in' : 'out') && cents(bill.amount) === cents(Math.abs(line.amount)),
    )
  const candidatesFor = (line: BankLine) =>
    free
      .filter((movement) => (movement.type === 'in') === line.amount > 0)
      .sort(
        (a, b) =>
          Math.abs(cents(signed(a) - line.amount)) - Math.abs(cents(signed(b) - line.amount)) ||
          Math.abs(a.date - line.date) - Math.abs(b.date - line.date),
      )
  const siblingsOf = (line: BankLine) =>
    pending.filter(
      (other) =>
        other.id !== line.id &&
        !other.suggestedMovementId &&
        !billFor(other) &&
        other.amount > 0 === line.amount > 0 &&
        otherSide(other) === otherSide(line),
    )

  return (
    <div className="board bank-import">
      <section className="list-panel bank-import-setup" aria-label="Arquivo do extrato">
        <div className="list-head">
          <h3>Extrato do banco</h3>
        </div>

        <label className="field">
          <span>Caixa a conciliar</span>
          <select value={accountId} onChange={(event) => setAccountId(event.target.value)}>
            {activeAccounts.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </label>

        <label className="field">
          <span>Banco (layout do arquivo)</span>
          <select value={profileId} onChange={(event) => setProfileId(event.target.value)}>
            {PROFILES.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label}
              </option>
            ))}
          </select>
        </label>
        {profile && <p className="bank-hint">{profile.hint}</p>}

        <label
          className={`bank-drop ${dragging ? 'dragging' : ''}`}
          onDragOver={(event) => {
            event.preventDefault()
            setDragging(true)
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={onDrop}
        >
          <input
            type="file"
            accept=".xlsx,.xls,.csv,.txt"
            onChange={(event: ChangeEvent<HTMLInputElement>) => {
              void openFile(event.target.files?.[0])
              event.target.value = ''
            }}
          />
          <strong>{fileName || 'Escolha ou arraste o arquivo'}</strong>
          <small>XLSX, XLS ou CSV exportado do banco</small>
        </label>
        {fileName && (
          <button className="ghost bank-clear" onClick={clearFile} disabled={busy}>
            Trocar arquivo
          </button>
        )}

        {parsed && parsed.lines.length > 0 && (
          <div className="bank-summary">
            <div className="bank-summary-grid">
              <span>
                <small>Período</small>
                <strong>
                  {day(Math.min(...parsed.lines.map((line) => line.date)))} a{' '}
                  {day(Math.max(...parsed.lines.map((line) => line.date)))}
                </strong>
              </span>
              <span>
                <small>Linhas</small>
                <strong>{parsed.lines.length}</strong>
              </span>
              {parsed.summary && (
                <>
                  <span>
                    <small>Saldo inicial</small>
                    <strong>{brl(parsed.summary.initial)}</strong>
                  </span>
                  <span>
                    <small>Saldo final</small>
                    <strong>{brl(parsed.summary.final)}</strong>
                  </span>
                  <span>
                    <small>Créditos</small>
                    <strong className="pos">{brl(parsed.summary.credits)}</strong>
                  </span>
                  <span>
                    <small>Débitos</small>
                    <strong className="neg">{brl(Math.abs(parsed.summary.debits))}</strong>
                  </span>
                </>
              )}
            </div>
            {parsed.checks.length > 0 && (
              <ul className="bank-checks">
                {parsed.checks.map((check) => (
                  <li key={check.label} className={check.ok ? 'ok' : 'fail'}>
                    {check.ok ? '✓' : '✗'} {check.label}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {parsed && parsed.lines.length > 0 && (
          <button className="pay-btn bank-load" disabled={busy} onClick={() => void loadStatement()}>
            Carregar {plural(parsed.lines.length, 'linha', 'linhas')} para conciliar
          </button>
        )}
        {error && <p className="bank-error">{error}</p>}

        <div className="bank-history">
          <h4>Extratos carregados neste caixa</h4>
          {history.length ? (
            <ul>
              {history.map((item) => (
                <li key={item.id}>
                  <span title={item.fileName ?? undefined}>
                    <strong>{item.fileName || PROFILES.find((p) => p.id === item.profile)?.label}</strong>
                    <small>
                      {day(item.periodStart)} a {day(item.periodEnd)} · {plural(item.importedCount, 'linha', 'linhas')} ·{' '}
                      <em className="pos">+{brl(item.totalIn)}</em> <em className="neg">−{brl(item.totalOut)}</em>
                    </small>
                  </span>
                  <button
                    className={confirmUndo === item.id ? 'bank-undo confirm' : 'ghost bank-undo'}
                    disabled={busy}
                    onClick={() => void undo(item)}
                  >
                    {confirmUndo !== item.id
                      ? 'Desfazer'
                      : item.createdMovements
                        ? `Apagar ${item.createdMovements} do caixa`
                        : 'Confirmar'}
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="bank-hint">Nenhum extrato carregado ainda.</p>
          )}
        </div>
      </section>

      <section className="detail bank-import-detail" aria-label="Linhas do extrato">
        <div className="detail-head">
          <div>
            <small className="kicker">Conciliação</small>
            <h3>
              {!lines.length
                ? 'Nenhum extrato carregado'
                : pending.length
                  ? `${plural(pending.length, 'linha', 'linhas')} do extrato para conciliar`
                  : 'Extrato todo conciliado'}
            </h3>
            <p className="bank-counts">Só concilia com lançamento já baixado no caixa.</p>
          </div>
          {lines.length > 0 && (
            <div className="segmented" role="tablist" aria-label="Filtro das linhas">
              {(
                [
                  ['pending', `Pendentes (${pending.length})`],
                  ['done', `Conciliadas (${lines.length - pending.length})`],
                  ['all', 'Todas'],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  role="tab"
                  aria-selected={filter === value}
                  className={filter === value ? 'active' : undefined}
                  onClick={() => setFilter(value)}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>

        {duplicates.length > 0 && (
          <Duplicates key={accountId} items={duplicates} busy={busy} onMerge={(ids) => void merge(ids)} />
        )}

        {visibleLines.length === 0 ? (
          <div className="empty-detail">
            <p>
              {lines.length
                ? 'Nenhuma linha neste filtro.'
                : 'Escolha o caixa e o arquivo do extrato. As linhas aparecem aqui para vincular aos lançamentos baixados; o saldo do caixa não muda.'}
            </p>
          </div>
        ) : (
          <div className="bank-table-wrap">
            <table className="bank-table">
              <thead>
                <tr>
                  <th>Data</th>
                  <th>Extrato</th>
                  <th className="num">Valor</th>
                  <th>Lançamento no caixa</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {visibleLines.map((line) => {
                  const done = line.movementIds.length > 0
                  const match = line.suggestedMovementId
                    ? movementById.get(line.suggestedMovementId)
                    : undefined
                  const bill = done || match ? undefined : billFor(line)
                  const open = openLineId === line.id && !done
                  return (
                    <Fragment key={line.id}>
                      <tr className={open ? 'on' : undefined}>
                        <td className="nowrap">{day(line.date)}</td>
                        <td>
                          <strong className="bank-desc">{line.description}</strong>
                        </td>
                        <td className={`num nowrap ${line.amount > 0 ? 'pos' : 'neg'}`}>
                          {line.amount > 0 ? '+' : '−'}
                          {brl(Math.abs(line.amount))}
                        </td>
                        <td className="bank-match">
                          {done ? (
                            line.movementIds.map((id) => (
                              <span key={id}>
                                {movementById.get(id)?.description ?? 'Lançamento'}
                                <small>conciliado · {day(movementById.get(id)?.date ?? null)}</small>
                              </span>
                            ))
                          ) : match ? (
                            <span>
                              {match.description}
                              <small>sugestão · baixado em {day(match.date)}</small>
                            </span>
                          ) : bill ? (
                            <span>
                              {bill.title}
                              <small>em aberto neste valor: dê baixa para conciliar</small>
                            </span>
                          ) : (
                            <small>nenhum lançamento baixado com este valor</small>
                          )}
                        </td>
                        <td>
                          <div className="bank-actions">
                            {done ? (
                              <button className="ghost" disabled={busy} onClick={() => void release(line)}>
                                Desfazer
                              </button>
                            ) : (
                              <>
                                {match && (
                                  <button
                                    className="pay-btn"
                                    disabled={busy}
                                    onClick={() =>
                                      void reconcile([{ line_id: line.id, movement_ids: [match.id] }])
                                    }
                                  >
                                    Conciliar
                                  </button>
                                )}
                                {bill && (
                                  <button
                                    className="pay-btn"
                                    disabled={busy}
                                    onClick={() => bill.settle({ accountId, date: line.date })}
                                  >
                                    Dar baixa
                                  </button>
                                )}
                                <button
                                  className="ghost"
                                  aria-expanded={open}
                                  onClick={() => setOpenLineId(open ? null : line.id)}
                                >
                                  {open ? 'Fechar' : 'Escolher'}
                                </button>
                              </>
                            )}
                          </div>
                        </td>
                      </tr>
                      {open && (
                        <tr className="bank-create">
                          <td colSpan={5}>
                            <LinePanel
                              line={line}
                              candidates={candidatesFor(line)}
                              siblings={siblingsOf(line)}
                              customers={customers}
                              vendors={vendors}
                              busy={busy}
                              onLink={(ids) => void reconcile([{ line_id: line.id, movement_ids: ids }])}
                              onSettle={(targets, party, category) => void settleNew(targets, party, category)}
                              onCreateParty={createParty}
                            />
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  )
                })}
              </tbody>
            </table>
            <datalist id="bank-import-categories">
              {categories.map((category) => (
                <option key={category} value={category} />
              ))}
            </datalist>
          </div>
        )}

        {suggested.length > 0 && (
          <div className="detail-foot">
            <div className="foot-values">
              <span>
                <small>Com sugestão</small>
                <strong>{suggested.length}</strong>
              </span>
              <span>
                <small>Sem lançamento</small>
                <strong>{pending.length - suggested.length}</strong>
              </span>
            </div>
            <div className="foot-actions">
              <button
                className="pay-btn"
                disabled={busy}
                onClick={() =>
                  void reconcile(
                    suggested.map((line) => ({
                      line_id: line.id,
                      movement_ids: [line.suggestedMovementId as string],
                    })),
                  )
                }
              >
                Conciliar {plural(suggested.length, 'sugestão', 'sugestões')}
              </button>
            </div>
          </div>
        )}
      </section>
    </div>
  )
}
