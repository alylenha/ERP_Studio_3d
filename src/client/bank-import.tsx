import { useEffect, useMemo, useState, type ChangeEvent, type DragEvent } from 'react'
import type { BankImport, CashAccount, Partner, Supplier } from '../shared/types'
import {
  PROFILES,
  detectProfile,
  normalizeName,
  readStatementFile,
  type ParsedStatement,
  type StatementLine,
  type Table,
} from './bank-statement'
import './bank-import.css'

// Financeiro › Importar extrato. À esquerda: caixa, banco, arquivo e
// conferência; à direita: o detalhamento de tudo que vai entrar no caixa,
// com o vínculo de cliente/fornecedor por linha (e cadastro ali mesmo).

type LineStatus = 'new' | 'imported' | 'similar' | 'invalid'
type PreviewLine = {
  key: string | null
  status: LineStatus
  similar?: { id: string; description: string; date: number }
}
type Row = StatementLine & {
  status: LineStatus
  similar?: PreviewLine['similar']
  selected: boolean
  party: string // "customer:<id>" | "supplier:<id>" | ""
}

type Props = {
  cashAccounts: CashAccount[]
  companies: Partner[]
  suppliers: Supplier[]
  categories: string[]
  onImported: () => Promise<void> | void
  onPartiesChanged: () => Promise<void> | void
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

type Party = { value: string; type: 'customer' | 'supplier'; id: string; name: string; norm: string }

/** Sugere o cliente/fornecedor pelo nome da outra parte no extrato. */
function suggestParty(line: StatementLine, parties: Party[]) {
  const target = normalizeName(line.counterparty || line.description)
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

export function BankImportView({
  cashAccounts,
  companies,
  suppliers,
  categories,
  onImported,
  onPartiesChanged,
  onNotice,
}: Props) {
  const activeAccounts = cashAccounts.filter((account) => account.active)
  const [accountId, setAccountId] = useState(activeAccounts[0]?.id ?? '')
  const [profileId, setProfileId] = useState('mercadopago')
  const [table, setTable] = useState<Table | null>(null)
  const [fileName, setFileName] = useState('')
  const [fileHash, setFileHash] = useState('')
  const [parsed, setParsed] = useState<ParsedStatement | null>(null)
  const [rows, setRows] = useState<Row[]>([])
  const [previous, setPrevious] = useState<BankImport | null>(null)
  const [history, setHistory] = useState<BankImport[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [creatingFor, setCreatingFor] = useState<string | null>(null)
  const [newParty, setNewParty] = useState<{ type: 'customer' | 'supplier'; name: string }>({
    type: 'customer',
    name: '',
  })
  const [extraParties, setExtraParties] = useState<Party[]>([])
  const [confirmUndo, setConfirmUndo] = useState<string | null>(null)
  const [filter, setFilter] = useState<'all' | 'in' | 'out' | 'pending'>('all')

  useEffect(() => {
    if (!accountId && activeAccounts[0]) setAccountId(activeAccounts[0].id)
  }, [accountId, activeAccounts])

  const parties = useMemo(() => {
    const list: Party[] = [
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
    ]
    for (const extra of extraParties) if (!list.some((party) => party.value === extra.value)) list.push(extra)
    return list
  }, [companies, suppliers, extraParties])
  const customers = parties.filter((party) => party.type === 'customer')
  const vendors = parties.filter((party) => party.type === 'supplier')

  async function loadHistory(id = accountId) {
    if (!id) return setHistory([])
    try {
      const body = await api<{ bank_imports: BankImport[] }>(
        `/api/bank-imports?account_id=${encodeURIComponent(id)}`,
      )
      setHistory(body.bank_imports)
      // O banco do caixa é o da última importação feita nele.
      if (body.bank_imports[0] && !table) setProfileId(body.bank_imports[0].profile)
    } catch {
      setHistory([])
    }
  }

  useEffect(() => {
    void loadHistory(accountId)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId])

  // Lê de novo quando muda o arquivo, o perfil ou o caixa.
  useEffect(() => {
    if (!table) return
    const profile = PROFILES.find((item) => item.id === profileId)
    if (!profile) return
    const result = profile.parse(table)
    setParsed(result)
    if (!result.lines.length) {
      setRows([])
      setError(
        `Não encontrei lançamentos no formato "${profile.label}". Confira o banco escolhido ou o arquivo.`,
      )
      return
    }
    setError('')
    if (!accountId) return
    let cancelled = false
    setBusy(true)
    api<{ previous_import: BankImport | null; lines: PreviewLine[] }>('/api/bank-imports/preview', {
      method: 'POST',
      body: JSON.stringify({
        cash_account_id: accountId,
        file_hash: fileHash,
        lines: result.lines.map((line) => ({ key: line.key, date: line.date, amount: line.amount })),
      }),
    })
      .then((preview) => {
        if (cancelled) return
        setPrevious(preview.previous_import)
        setRows(
          result.lines.map((line, index) => {
            const status = preview.lines[index]?.status ?? 'invalid'
            return {
              ...line,
              status,
              similar: preview.lines[index]?.similar,
              selected: status === 'new',
              party: suggestParty(line, parties),
            }
          }),
        )
      })
      .catch((reason: unknown) => {
        if (!cancelled) setError(reason instanceof Error ? reason.message : 'Falha na prévia.')
      })
      .finally(() => {
        if (!cancelled) setBusy(false)
      })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [table, profileId, accountId, fileHash])

  async function openFile(file: File | undefined) {
    if (!file) return
    setError('')
    setRows([])
    setParsed(null)
    setPrevious(null)
    try {
      const { table: next, hash } = await readStatementFile(file)
      const detected = detectProfile(next)
      if (detected) setProfileId(detected)
      setFileName(file.name)
      setFileHash(hash)
      setTable(next)
    } catch (reason) {
      setTable(null)
      setFileName('')
      setError(reason instanceof Error ? reason.message : 'Não consegui ler o arquivo.')
    }
  }

  function clearFile() {
    setTable(null)
    setParsed(null)
    setRows([])
    setPrevious(null)
    setFileName('')
    setFileHash('')
    setError('')
  }

  const updateRow = (key: string, patch: Partial<Row>) =>
    setRows((current) => current.map((row) => (row.key === key ? { ...row, ...patch } : row)))

  /** Aplica a mesma escolha às linhas da mesma outra parte que ainda estão vazias. */
  function applyToSiblings(source: Row, patch: Partial<Row>, field: 'party' | 'category') {
    const target = normalizeName(source.counterparty)
    setRows((current) =>
      current.map((row) => {
        if (row.key === source.key) return { ...row, ...patch }
        if (target && normalizeName(row.counterparty) === target && !row[field])
          return { ...row, ...patch }
        return row
      }),
    )
  }

  function startCreate(row: Row) {
    setCreatingFor(row.key)
    setNewParty({
      type: row.amount > 0 ? 'customer' : 'supplier',
      name: titleCase(row.counterparty || row.description),
    })
  }

  async function createParty(row: Row) {
    const name = newParty.name.trim()
    if (!name) return
    try {
      setBusy(true)
      let party: Party
      if (newParty.type === 'customer') {
        const body = await api<{ company: Partner }>('/api/companies', {
          method: 'POST',
          body: JSON.stringify({ name, description: 'Cadastrado na importação de extrato' }),
        })
        party = {
          value: `customer:${body.company.id}`,
          type: 'customer',
          id: body.company.id,
          name: body.company.name,
          norm: normalizeName(body.company.name),
        }
      } else {
        const body = await api<{ supplier: Supplier }>('/api/suppliers', {
          method: 'POST',
          body: JSON.stringify({ name }),
        })
        party = {
          value: `supplier:${body.supplier.id}`,
          type: 'supplier',
          id: body.supplier.id,
          name: body.supplier.name,
          norm: normalizeName(body.supplier.name),
        }
      }
      setExtraParties((current) => [...current, party])
      applyToSiblings(row, { party: party.value }, 'party')
      setCreatingFor(null)
      onNotice(`${party.type === 'customer' ? 'Cliente' : 'Fornecedor'} "${party.name}" cadastrado.`)
      void onPartiesChanged()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível cadastrar.')
    } finally {
      setBusy(false)
    }
  }

  const selectable = rows.filter((row) => row.status === 'new' || row.status === 'similar')
  const selected = rows.filter((row) => row.selected)
  const missingParty = selected.filter((row) => !row.party)
  const selectedIn = selected.filter((row) => row.amount > 0).reduce((sum, row) => sum + row.amount, 0)
  const selectedOut = selected.filter((row) => row.amount < 0).reduce((sum, row) => sum - row.amount, 0)
  const counts = {
    new: rows.filter((row) => row.status === 'new').length,
    imported: rows.filter((row) => row.status === 'imported').length,
    similar: rows.filter((row) => row.status === 'similar').length,
  }
  const visibleRows = rows.filter((row) =>
    filter === 'in'
      ? row.amount > 0
      : filter === 'out'
        ? row.amount < 0
        : filter === 'pending'
          ? row.selected && !row.party
          : true,
  )
  const account = cashAccounts.find((item) => item.id === accountId)
  const profile = PROFILES.find((item) => item.id === profileId)

  async function commit() {
    if (!selected.length || missingParty.length || !parsed) return
    try {
      setBusy(true)
      setError('')
      const dates = parsed.lines.map((line) => line.date)
      const body = await api<{ bank_import: BankImport; imported: number; skipped: number }>(
        '/api/bank-imports',
        {
          method: 'POST',
          body: JSON.stringify({
            cash_account_id: accountId,
            profile: profileId,
            file_name: fileName,
            file_hash: fileHash,
            period_start: Math.min(...dates),
            period_end: Math.max(...dates),
            lines: selected.map((row) => {
              const [partyType, ...rest] = row.party.split(':')
              return {
                key: row.key,
                date: row.date,
                amount: row.amount,
                description: row.description,
                category: row.category || null,
                party_type: partyType,
                party_id: rest.join(':'),
              }
            }),
          }),
        },
      )
      const parts = [`${body.imported} lançamento(s) importado(s) em "${account?.name ?? 'caixa'}"`]
      if (body.skipped) parts.push(`${body.skipped} já existiam`)
      onNotice(parts.join(' · '))
      clearFile()
      await Promise.all([onImported(), loadHistory()])
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Falha ao importar.')
    } finally {
      setBusy(false)
    }
  }

  async function undo(item: BankImport) {
    if (confirmUndo !== item.id) {
      setConfirmUndo(item.id)
      window.setTimeout(() => setConfirmUndo((current) => (current === item.id ? null : current)), 5000)
      return
    }
    try {
      setBusy(true)
      setConfirmUndo(null)
      const body = await api<{ removed: number }>(`/api/bank-imports/${encodeURIComponent(item.id)}`, {
        method: 'DELETE',
      })
      onNotice(`Importação desfeita: ${body.removed} lançamento(s) removido(s) do caixa.`)
      await Promise.all([onImported(), loadHistory()])
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível desfazer.')
    } finally {
      setBusy(false)
    }
  }

  function onDrop(event: DragEvent<HTMLLabelElement>) {
    event.preventDefault()
    setDragging(false)
    void openFile(event.dataTransfer.files?.[0])
  }

  if (!activeAccounts.length)
    return (
      <div className="list-empty">
        <p>Crie um caixa em Financeiro › Contas antes de importar extratos.</p>
      </div>
    )

  return (
    <div className="board bank-import">
      <section className="list-panel bank-import-setup" aria-label="Arquivo do extrato">
        <div className="list-head">
          <h3>Importar extrato</h3>
        </div>

        <label className="field">
          <span>Caixa que recebe os lançamentos</span>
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

        {previous && (
          <p className="bank-warn">
            Este mesmo arquivo já foi importado em {day(previous.createdAt)} ({previous.importedCount}{' '}
            lançamento(s)). Linhas que já entraram ficam bloqueadas.
          </p>
        )}
        {error && <p className="bank-error">{error}</p>}

        <div className="bank-history">
          <h4>Importações neste caixa</h4>
          {history.length ? (
            <ul>
              {history.map((item) => (
                <li key={item.id}>
                  <span title={item.fileName ?? undefined}>
                    <strong>{item.fileName || PROFILES.find((p) => p.id === item.profile)?.label}</strong>
                    <small>
                      {day(item.periodStart)} a {day(item.periodEnd)} · {item.importedCount} lanç. ·{' '}
                      <em className="pos">+{brl(item.totalIn)}</em> <em className="neg">−{brl(item.totalOut)}</em>
                    </small>
                  </span>
                  <button
                    className={confirmUndo === item.id ? 'bank-undo confirm' : 'ghost bank-undo'}
                    disabled={busy}
                    onClick={() => void undo(item)}
                  >
                    {confirmUndo === item.id ? 'Confirmar' : 'Desfazer'}
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="bank-hint">Nenhum extrato importado ainda.</p>
          )}
        </div>
      </section>

      <section className="detail bank-import-detail" aria-label="Detalhamento do que será importado">
        <div className="detail-head">
          <div>
            <small className="kicker">Detalhamento</small>
            <h3>{rows.length ? 'O que vai entrar no caixa' : 'Nada para importar ainda'}</h3>
            {rows.length > 0 && (
              <p className="bank-counts">
                {counts.new} nova(s) · {counts.similar} parecida(s) com lançamento manual ·{' '}
                {counts.imported} já importada(s)
              </p>
            )}
          </div>
          {rows.length > 0 && (
            <div className="segmented" role="tablist" aria-label="Filtro do detalhamento">
              {(
                [
                  ['all', 'Todas'],
                  ['in', 'Entradas'],
                  ['out', 'Saídas'],
                  ['pending', `Sem vínculo (${missingParty.length})`],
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

        {rows.length === 0 ? (
          <div className="empty-detail">
            <p>
              Escolha o caixa e o arquivo do extrato. Antes de gravar, cada linha aparece aqui para você
              conferir, escolher o cliente ou fornecedor (ou cadastrar um novo) e a categoria.
            </p>
          </div>
        ) : (
          <div className="bank-table-wrap">
            <table className="bank-table">
              <thead>
                <tr>
                  <th>
                    <input
                      type="checkbox"
                      aria-label="Selecionar todas"
                      checked={selectable.length > 0 && selectable.every((row) => row.selected)}
                      onChange={(event) =>
                        setRows((current) =>
                          current.map((row) =>
                            row.status === 'new' || row.status === 'similar'
                              ? { ...row, selected: event.target.checked }
                              : row,
                          ),
                        )
                      }
                    />
                  </th>
                  <th>Data</th>
                  <th>Descrição</th>
                  <th>Cliente / fornecedor</th>
                  <th>Categoria</th>
                  <th className="num">Valor</th>
                </tr>
              </thead>
              <tbody>
                {visibleRows.map((row) => {
                  const locked = row.status === 'imported' || row.status === 'invalid'
                  return [
                    <tr key={row.key} className={`${locked ? 'locked' : ''} ${row.selected ? 'on' : ''}`}>
                      <td>
                        <input
                          type="checkbox"
                          aria-label="Importar esta linha"
                          disabled={locked}
                          checked={row.selected}
                          onChange={(event) => updateRow(row.key, { selected: event.target.checked })}
                        />
                      </td>
                      <td className="nowrap">{day(row.date)}</td>
                      <td>
                        <strong className="bank-desc">{row.description}</strong>
                        {row.status === 'imported' && <span className="pill paid">Já importada</span>}
                        {row.status === 'similar' && row.similar && (
                          <span className="pill overdue" title="Marque para importar mesmo assim">
                            Parecida com “{row.similar.description}” de {day(row.similar.date)}
                          </span>
                        )}
                        {row.status === 'invalid' && <span className="pill overdue">Linha inválida</span>}
                      </td>
                      <td>
                        {!locked && (
                          <div className="bank-party">
                            <select
                              value={row.party}
                              className={row.selected && !row.party ? 'missing' : undefined}
                              onChange={(event) =>
                                applyToSiblings(row, { party: event.target.value }, 'party')
                              }
                            >
                              <option value="">— escolher —</option>
                              <optgroup label="Clientes">
                                {customers.map((party) => (
                                  <option key={party.value} value={party.value}>
                                    {party.name}
                                  </option>
                                ))}
                              </optgroup>
                              <optgroup label="Fornecedores">
                                {vendors.map((party) => (
                                  <option key={party.value} value={party.value}>
                                    {party.name}
                                  </option>
                                ))}
                              </optgroup>
                            </select>
                            <button
                              className="ghost bank-add"
                              title="Cadastrar cliente ou fornecedor"
                              onClick={() => startCreate(row)}
                            >
                              + Novo
                            </button>
                          </div>
                        )}
                      </td>
                      <td>
                        {!locked && (
                          <input
                            className="bank-cat"
                            list="bank-import-categories"
                            value={row.category}
                            placeholder="Categoria"
                            onChange={(event) => updateRow(row.key, { category: event.target.value })}
                            onBlur={(event) =>
                              applyToSiblings(row, { category: event.target.value }, 'category')
                            }
                          />
                        )}
                      </td>
                      <td className={`num nowrap ${row.amount > 0 ? 'pos' : 'neg'}`}>
                        {row.amount > 0 ? '+' : '−'}
                        {brl(Math.abs(row.amount))}
                      </td>
                    </tr>,
                    creatingFor === row.key && (
                      <tr key={`${row.key}-new`} className="bank-create">
                        <td />
                        <td colSpan={5}>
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
                              onChange={(event) =>
                                setNewParty((current) => ({ ...current, name: event.target.value }))
                              }
                              onKeyDown={(event) => {
                                if (event.key === 'Enter') void createParty(row)
                                if (event.key === 'Escape') setCreatingFor(null)
                              }}
                            />
                            <button
                              className="pay-btn"
                              disabled={busy || !newParty.name.trim()}
                              onClick={() => void createParty(row)}
                            >
                              Cadastrar e vincular
                            </button>
                            <button className="ghost" onClick={() => setCreatingFor(null)}>
                              Cancelar
                            </button>
                          </div>
                          <small className="bank-hint">
                            Linhas com o mesmo nome no extrato e ainda sem vínculo recebem o novo cadastro também.
                          </small>
                        </td>
                      </tr>
                    ),
                  ]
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

        {rows.length > 0 && (
          <div className="detail-foot">
            <div className="foot-values">
              <span>
                <small>Selecionadas</small>
                <strong>{selected.length}</strong>
              </span>
              <span>
                <small>Entradas</small>
                <strong className="pos">{brl(selectedIn)}</strong>
              </span>
              <span>
                <small>Saídas</small>
                <strong className="neg">{brl(selectedOut)}</strong>
              </span>
            </div>
            <div className="foot-actions">
              {missingParty.length > 0 && (
                <small className="bank-error">{missingParty.length} linha(s) sem cliente/fornecedor</small>
              )}
              <button
                className="pay-btn"
                disabled={busy || !selected.length || missingParty.length > 0}
                onClick={() => void commit()}
              >
                Importar {selected.length} lançamento(s)
              </button>
            </div>
          </div>
        )}
      </section>
    </div>
  )
}
