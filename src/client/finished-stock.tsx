// Estoque de produtos prontos (aba Estoque › Prontos).
// Peças já prontas de um produto do catálogo atendem um orçamento sem passar
// pela produção e podem ser faturadas na hora. Entradas: produção (peças feitas
// para estoque), compra para revenda e acerto. Saída: o faturamento do
// orçamento (automática). O saldo, a reserva e o custo médio vêm do servidor.
import { useMemo, useState, type FormEvent } from 'react'
import type { FinishedStockItem, FinishedStockMove, PrintJob, Product, QuoteItem } from '../shared/types'
import './finished-stock.css'

type Request = <T>(url: string, init?: RequestInit) => Promise<T>

const brl = (value: number) =>
  new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL', maximumFractionDigits: 2 }).format(
    Number.isFinite(value) ? value : 0,
  )
const qty = (value: number) =>
  new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 3 }).format(Number.isFinite(value) ? value : 0)
const dateLabel = (value: number) =>
  new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit', year: '2-digit' }).format(new Date(value))
// Mesma regra do main.tsx: com vírgula, ponto é milhar; sem vírgula, ponto é decimal.
const toNumber = (raw: string) => {
  const text = String(raw).trim()
  const cleaned = text.includes(',') ? text.replace(/\./g, '').replace(',', '.') : text
  const parsed = Number(cleaned)
  return text && Number.isFinite(parsed) ? parsed : NaN
}
const todayInput = () => {
  const now = new Date()
  now.setMinutes(now.getMinutes() - now.getTimezoneOffset())
  return now.toISOString().slice(0, 10)
}
const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? '')
    .join('') || '?'

// Status do saldo de um produto pronto.
export const finishedStockStatus = (item: FinishedStockItem) => {
  if (item.onHand <= 0) return { label: 'Sem peças', pill: 'overdue' }
  if (item.available <= 0) return { label: 'Tudo reservado', pill: 'unpaid' }
  return { label: `${qty(item.available)} livre${item.available === 1 ? '' : 's'}`, pill: 'paid' }
}

// Quanto cada produto ainda pode reservar NESTE orçamento: o disponível de
// todos mais o que o próprio orçamento já reservava (ao editar).
export function stockForQuote(stock: FinishedStockItem[], ownItems: QuoteItem[]): Record<string, number> {
  const result: Record<string, number> = {}
  for (const item of stock) result[item.productId] = Math.max(item.available, 0)
  for (const item of ownItems) {
    if (!item.productId || !(item.fromStock > 0)) continue
    result[item.productId] = (result[item.productId] ?? 0) + item.fromStock
  }
  return result
}

// Linha extra no editor de itens do orçamento: quantas peças saem do estoque
// de prontos. O restante vai para a produção quando o negócio entra em "Produzindo".
export function QuoteItemStockLine({
  available,
  quantity,
  value,
  onChange,
}: {
  available: number
  quantity: number
  value: string
  onChange: (value: string) => void
}) {
  const used = Math.max(0, Math.min(toNumber(value || '0') || 0, quantity))
  const rest = Math.max(quantity - used, 0)
  return (
    <div className="quote-item-stock">
      <span className="quote-item-stock-tag">Pronta entrega</span>
      <label>
        <span>Do estoque</span>
        <input
          value={value}
          inputMode="decimal"
          onChange={(event) => onChange(event.target.value)}
          aria-label="Peças do estoque de prontos"
        />
      </label>
      <small>
        {qty(available)} disponível
        {used > 0
          ? rest > 0
            ? ` · ${qty(rest)} vai para a produção`
            : ' · não precisa de produção'
          : ' · tudo vai para a produção'}
      </small>
      {available > 0 && used < Math.min(available, quantity) && (
        <button type="button" className="tiny-btn" onClick={() => onChange(String(Math.min(available, quantity)))}>
          Usar {qty(Math.min(available, quantity))}
        </button>
      )}
    </div>
  )
}

type EntryKind = 'production' | 'purchase' | 'adjust'

function EntryModal({
  products,
  stock,
  printJobs,
  initialProductId,
  initialKind,
  request,
  onClose,
  onSaved,
}: {
  products: Product[]
  stock: FinishedStockItem[]
  printJobs: PrintJob[]
  initialProductId: string
  initialKind: EntryKind
  request: Request
  onClose: () => void
  onSaved: (productId: string) => Promise<void>
}) {
  const [kind, setKind] = useState<EntryKind>(initialKind)
  const [productId, setProductId] = useState(initialProductId)
  const [newProduct, setNewProduct] = useState(false)
  const [newName, setNewName] = useState('')
  const [newPrice, setNewPrice] = useState('')
  const [quantity, setQuantity] = useState('')
  const product = products.find((item) => item.id === productId)
  const stockRow = stock.find((item) => item.productId === productId)
  const [unitCost, setUnitCost] = useState(() =>
    product ? String(stockRow?.averageCost || product.costPrice || '') : '',
  )
  const [jobId, setJobId] = useState('')
  const [date, setDate] = useState(todayInput())
  const [notes, setNotes] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  // Jobs do produto feitos para estoque (sem orçamento) e ainda sem entrada.
  const jobs = useMemo(
    () =>
      printJobs
        .filter((job) => job.productId === productId && job.stage === 'done')
        .sort((a, b) => (b.completedAt ?? b.updatedAt) - (a.completedAt ?? a.updatedAt))
        .slice(0, 30),
    [printJobs, productId],
  )

  function pickProduct(id: string) {
    setProductId(id)
    setJobId('')
    const next = products.find((item) => item.id === id)
    const row = stock.find((item) => item.productId === id)
    setUnitCost(next ? String(row?.averageCost || next.costPrice || '') : '')
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy) return
    const amount = toNumber(quantity)
    if (!Number.isFinite(amount) || amount === 0) return setError('Informe a quantidade de peças.')
    if (kind !== 'adjust' && amount < 0) return setError('A entrada precisa de quantidade positiva.')
    const cost = unitCost.trim() ? toNumber(unitCost) : NaN
    if (unitCost.trim() && (!Number.isFinite(cost) || cost < 0)) return setError('Custo unitário inválido.')
    setBusy(true)
    setError('')
    try {
      let targetId = productId
      if (newProduct) {
        const name = newName.trim()
        if (!name) throw new Error('Informe o nome do item de revenda.')
        const price = newPrice.trim() ? toNumber(newPrice) : 0
        const created = await request<{ product: Product }>('/api/products', {
          method: 'POST',
          body: JSON.stringify({
            name,
            sell_price: Number.isFinite(price) ? price : 0,
            cost_price: Number.isFinite(cost) ? cost : 0,
          }),
        })
        targetId = created.product.id
      }
      if (!targetId) throw new Error('Escolha o produto.')
      await request('/api/finished-stock/moves', {
        method: 'POST',
        body: JSON.stringify({
          product_id: targetId,
          kind,
          quantity: amount,
          ...(Number.isFinite(cost) ? { unit_cost: cost } : {}),
          ...(kind === 'production' && jobId ? { print_job_id: jobId } : {}),
          date: date ? new Date(`${date}T12:00:00`).getTime() : undefined,
          notes: notes.trim(),
        }),
      })
      await onSaved(targetId)
      onClose()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível lançar.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="overlay" role="presentation" onClick={onClose}>
      <form className="modal" onClick={(event) => event.stopPropagation()} onSubmit={submit}>
        <div className="modal-head">
          <h2>{kind === 'adjust' ? 'Acerto do estoque de prontos' : 'Entrada no estoque de prontos'}</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Fechar">
            ×
          </button>
        </div>
        <div className="segmented fs-kind" role="tablist" aria-label="Tipo de lançamento">
          {(
            [
              { value: 'production', label: 'Da produção' },
              { value: 'purchase', label: 'Compra p/ revenda' },
              { value: 'adjust', label: 'Acerto' },
            ] as { value: EntryKind; label: string }[]
          ).map((option) => (
            <button
              key={option.value}
              type="button"
              role="tab"
              aria-selected={kind === option.value}
              className={kind === option.value ? 'active' : undefined}
              onClick={() => {
                setKind(option.value)
                if (option.value !== 'purchase') setNewProduct(false)
              }}
            >
              {option.label}
            </button>
          ))}
        </div>
        {!newProduct ? (
          <label className="field">
            <span>Produto</span>
            <select value={productId} onChange={(event) => pickProduct(event.target.value)}>
              <option value="">Escolha…</option>
              {products
                .filter((item) => item.active || item.id === productId)
                .map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                    {item.sku ? ` (${item.sku})` : ''}
                  </option>
                ))}
            </select>
          </label>
        ) : (
          <div className="calc-grid-2">
            <label className="field">
              <span>Nome do item de revenda</span>
              <input value={newName} onChange={(event) => setNewName(event.target.value)} autoFocus />
            </label>
            <label className="field">
              <span>Preço de venda (R$)</span>
              <input value={newPrice} inputMode="decimal" onChange={(event) => setNewPrice(event.target.value)} />
            </label>
          </div>
        )}
        {kind === 'purchase' && (
          <button type="button" className="tiny-btn fs-new-product" onClick={() => setNewProduct((value) => !value)}>
            {newProduct ? 'Escolher um produto do catálogo' : '+ Item comprado que não está no catálogo'}
          </button>
        )}
        <div className="calc-grid-2">
          <label className="field">
            <span>{kind === 'adjust' ? 'Peças (+ entra, − sai)' : 'Peças'}</span>
            <input
              value={quantity}
              inputMode="decimal"
              onChange={(event) => setQuantity(event.target.value)}
              placeholder={kind === 'adjust' ? 'ex.: -1' : 'ex.: 5'}
            />
          </label>
          <label className="field">
            <span>Custo por peça (R$)</span>
            <input
              value={unitCost}
              inputMode="decimal"
              onChange={(event) => setUnitCost(event.target.value)}
              placeholder={kind === 'adjust' ? 'Custo médio' : 'Custo do produto'}
            />
          </label>
          {kind === 'production' && (
            <label className="field">
              <span>Job de origem (opcional)</span>
              <select value={jobId} onChange={(event) => setJobId(event.target.value)} disabled={!productId}>
                <option value="">Sem vínculo</option>
                {jobs.map((job) => (
                  <option key={job.id} value={job.id}>
                    {job.name}
                    {job.completedAt ? ` · ${dateLabel(job.completedAt)}` : ''}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="field">
            <span>Data</span>
            <input type="date" value={date} onChange={(event) => setDate(event.target.value)} />
          </label>
          <label className="field fs-notes">
            <span>Observação</span>
            <input
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
              placeholder={kind === 'adjust' ? 'Motivo: contagem, peça quebrada…' : 'Fornecedor, lote, onde está guardado…'}
            />
          </label>
        </div>
        {kind === 'purchase' && (
          <p className="calc-hint">
            Este lançamento só dá entrada nas peças. Se a compra ainda vai ser paga, lance também em Financeiro › A
            pagar.
          </p>
        )}
        {stockRow && (
          <p className="calc-hint">
            Hoje: {qty(stockRow.onHand)} em estoque, {qty(stockRow.reserved)} reservada(s) em orçamentos, custo médio{' '}
            {brl(stockRow.averageCost)}.
          </p>
        )}
        {error && (
          <p className="modal-error" role="alert">
            {error}
          </p>
        )}
        <div className="modal-foot">
          <button type="button" className="ghost" onClick={onClose}>
            Cancelar
          </button>
          <button type="submit" className="primary" disabled={busy}>
            {busy ? 'Lançando…' : 'Lançar'}
          </button>
        </div>
      </form>
    </div>
  )
}

export function FinishedStockBoard({
  stock,
  moves,
  products,
  printJobs,
  request,
  onChanged,
  entryOpen,
  setEntryOpen,
}: {
  stock: FinishedStockItem[]
  moves: FinishedStockMove[]
  products: Product[]
  printJobs: PrintJob[]
  request: Request
  onChanged: () => Promise<void>
  entryOpen: boolean
  setEntryOpen: (open: boolean) => void
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [entryKind, setEntryKind] = useState<EntryKind>('production')
  const [showEmpty, setShowEmpty] = useState(false)
  const [deleting, setDeleting] = useState<{ id: string; text: string } | null>(null)
  const [error, setError] = useState('')
  const visible = showEmpty ? stock : stock.filter((item) => item.onHand > 0 || item.reserved > 0)
  const active = visible.find((item) => item.productId === selectedId) ?? visible[0] ?? null
  const activeMoves = active ? moves.filter((move) => move.productId === active.productId) : []

  function openEntry(kind: EntryKind) {
    setEntryKind(kind)
    setEntryOpen(true)
  }

  async function removeMove(id: string) {
    setError('')
    try {
      await request(`/api/finished-stock/moves/${id}`, {
        method: 'DELETE',
        body: JSON.stringify({ confirmation: 'apagar' }),
      })
      setDeleting(null)
      await onChanged()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível excluir o lançamento.')
    }
  }

  return (
    <>
      <div className="board">
        <section className="list-panel" aria-label="Produtos prontos">
          <div className="list-head">
            <h3>Prontos</h3>
            <span>{visible.length}</span>
          </div>
          {stock.some((item) => item.onHand <= 0 && item.reserved <= 0) && (
            <label className="fs-show-empty">
              <input type="checkbox" checked={showEmpty} onChange={(event) => setShowEmpty(event.target.checked)} />
              Mostrar produtos zerados
            </label>
          )}
          {visible.length ? (
            <ul className="rows">
              {visible.map((item) => {
                const status = finishedStockStatus(item)
                return (
                  <li key={item.productId}>
                    <button
                      className={`row ${active?.productId === item.productId ? 'selected' : ''}`}
                      onClick={() => setSelectedId(item.productId)}
                    >
                      <span className="ava">{initials(item.name)}</span>
                      <span className="row-main">
                        <strong>{item.name}</strong>
                        <small>
                          {item.sku ? `${item.sku} · ` : ''}venda {brl(item.sellPrice)}
                          {item.reserved > 0 ? ` · ${qty(item.reserved)} reservada(s)` : ''}
                        </small>
                      </span>
                      <span className={`pill ${status.pill}`}>{status.label}</span>
                      <span className="amount">{qty(item.onHand)} pç</span>
                    </button>
                  </li>
                )
              })}
            </ul>
          ) : (
            <div className="list-empty">
              <p>Nenhuma peça pronta em estoque.</p>
              <button className="ghost-light" onClick={() => openEntry('production')}>
                Lançar entrada
              </button>
            </div>
          )}
        </section>
        <section className="detail" aria-label="Detalhes do produto pronto">
          {active ? (
            <>
              <div className="detail-head">
                <div>
                  <small className="kicker">Produto pronto</small>
                  <h3>{active.name}</h3>
                  <span className="chip-light">{finishedStockStatus(active).label}</span>
                  <p className="filament-meta">
                    {active.lastMoveAt ? `Última movimentação em ${dateLabel(active.lastMoveAt)}` : 'Sem movimentação'}
                    {!active.active ? ' · produto inativo no catálogo' : ''}
                  </p>
                </div>
              </div>
              <div className="tiles">
                <div className="tile">
                  <span>
                    <small>Em estoque</small>
                    <strong>{qty(active.onHand)} pç</strong>
                  </span>
                </div>
                <div className="tile">
                  <span>
                    <small>Reservado em orçamentos</small>
                    <strong>{qty(active.reserved)} pç</strong>
                  </span>
                </div>
                <div className="tile">
                  <span>
                    <small>Disponível</small>
                    <strong>{qty(active.available)} pç</strong>
                  </span>
                </div>
                <div className="tile">
                  <span>
                    <small>Custo médio</small>
                    <strong>{brl(active.averageCost)}</strong>
                  </span>
                </div>
                <div className="tile">
                  <span>
                    <small>Preço de venda</small>
                    <strong>{brl(active.sellPrice)}</strong>
                  </span>
                </div>
              </div>
              <div className="supply-usages fs-moves">
                <h4>Movimentações</h4>
                {error && (
                  <p className="modal-error" role="alert">
                    {error}
                  </p>
                )}
                {activeMoves.length ? (
                  <ul>
                    {activeMoves.slice(0, 20).map((move) => {
                      const manual = ['production', 'purchase', 'adjust'].includes(move.kind)
                      const origin = [
                        move.quoteNumber ? `Orçamento ${move.quoteNumber}` : null,
                        move.invoiceNumber ? `Fatura ${move.invoiceNumber}` : null,
                        move.printJobName ? `Job ${move.printJobName}` : null,
                        move.notes,
                      ]
                        .filter(Boolean)
                        .join(' · ')
                      return (
                        <li key={move.id} className={`fs-move fs-move-${move.kind}`}>
                          <span>{dateLabel(move.movedAt)}</span>
                          <strong>
                            {move.quantity > 0 ? '+' : '−'}
                            {qty(Math.abs(move.quantity))} pç
                          </strong>
                          <small>
                            {move.kindLabel}
                            {origin ? ` · ${origin}` : ''}
                          </small>
                          <em>{brl(Math.abs(move.quantity) * move.unitCost)}</em>
                          {manual &&
                            (deleting?.id === move.id ? (
                              <span className="fs-confirm">
                                <input
                                  value={deleting.text}
                                  onChange={(event) => setDeleting({ id: move.id, text: event.target.value })}
                                  placeholder='digite "apagar"'
                                  aria-label='Digite "apagar" para confirmar'
                                  autoFocus
                                />
                                <button
                                  className="tiny-btn"
                                  disabled={deleting.text.trim().toLowerCase() !== 'apagar'}
                                  onClick={() => void removeMove(move.id)}
                                >
                                  Excluir
                                </button>
                                <button className="tiny-btn" onClick={() => setDeleting(null)}>
                                  Cancelar
                                </button>
                              </span>
                            ) : (
                              <button
                                className="round-btn"
                                title="Excluir este lançamento"
                                onClick={() => setDeleting({ id: move.id, text: '' })}
                              >
                                ×
                              </button>
                            ))}
                        </li>
                      )
                    })}
                  </ul>
                ) : (
                  <p className="calc-hint">Nenhuma movimentação.</p>
                )}
              </div>
              <div className="detail-foot">
                <div className="foot-values">
                  <span>
                    <small>Valor em estoque</small>
                    <strong>{brl(active.stockValue)}</strong>
                  </span>
                </div>
                <div className="foot-actions">
                  <button
                    className="tiny-btn"
                    onClick={() => {
                      setSelectedId(active.productId)
                      openEntry('adjust')
                    }}
                  >
                    Acerto
                  </button>
                  <button
                    className="pay-btn"
                    onClick={() => {
                      setSelectedId(active.productId)
                      openEntry('production')
                    }}
                  >
                    Lançar entrada
                  </button>
                </div>
              </div>
            </>
          ) : (
            <div className="empty-detail">
              <h3>Estoque de prontos</h3>
              <p>
                Peças já prontas (feitas para estoque ou compradas para revenda). No orçamento, escolha o produto e
                marque quantas saem daqui: elas não vão para a produção e podem ser faturadas na hora. A baixa acontece
                ao faturar.
              </p>
              <button className="pay-btn" onClick={() => openEntry('production')}>
                Lançar entrada
              </button>
            </div>
          )}
        </section>
      </div>
      {entryOpen && (
        <EntryModal
          products={products}
          stock={stock}
          printJobs={printJobs}
          initialProductId={active?.productId ?? ''}
          initialKind={entryKind}
          request={request}
          onClose={() => setEntryOpen(false)}
          onSaved={async (productId) => {
            setSelectedId(productId)
            await onChanged()
          }}
        />
      )}
    </>
  )
}
