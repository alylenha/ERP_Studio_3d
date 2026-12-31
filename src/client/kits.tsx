import { useState, type FormEvent } from 'react'
import type { KitExtra, KitItem, Material, Product } from '../shared/types'
import { decimal, numberText, plural, qty, toNumber } from './number'
import { finishingItemsOf, lineItemCost, LineItemsEditor, replaceFinishingItems } from './pricing'
import { Overlay } from './overlay'
import './kits.css'

// Kits: produto pai formado por outros produtos do catálogo. O kit guarda o
// custo e o preço de cada filho; se o filho mudar e o ajuste não for levado ao
// kit, o item aparece com alerta até ser atualizado (veja backend/app/kits.py).

export type KitImpact = {
  kitId: string
  name: string
  manualPrice: boolean
  extrasCost: number
  costBefore: number
  costAfter: number
  sellBefore: number
  sellAfter: number
  suggestedAfter: number
  marginBefore: number
  marginAfter: number
  items: {
    productId: string
    name: string
    quantity: number
    costBefore: number
    costAfter: number
    sellBefore: number
    sellAfter: number
    changed: boolean
  }[]
}

export type KitChoice = 'apply' | 'ignore' | null

export type KitPayload = {
  name: string
  sku: string
  description: string
  version_label: string
  items: { product_id: string; quantity: number }[]
  /** null = o kit acompanha a soma dos produtos. */
  sell_price: number | null
  aggregates: KitExtra[]
  finishing: KitExtra[]
}

const brl = (value: number) =>
  new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(
    Number.isFinite(value) ? value : 0,
  )
const pct = (value: number) => `${decimal(value, 1)}%`
const cents = (value: number) => Math.round(value * 100)

const extrasOf = (product: Product | null) => [
  ...(product?.kit?.aggregates ?? []),
  ...(product?.kit?.finishing ?? []),
]

function Change({ from, to }: { from: number; to: number }) {
  if (cents(from) === cents(to)) return <>{brl(to)}</>
  return (
    <span className="kit-change">
      <s>{brl(from)}</s> <strong>{brl(to)}</strong>
    </span>
  )
}

/** Custo e preço que o kit passa a ter ao atualizar estes itens. */
export function refreshedTotals(product: Product, items: KitItem[]) {
  const kit = product.kit
  const cost = items.reduce(
    (sum, item) => sum + (item.currentCostPrice - item.costPrice) * item.quantity,
    product.costPrice,
  )
  const suggested = items.reduce(
    (sum, item) => sum + (item.currentSellPrice - item.sellPrice) * item.quantity,
    kit?.suggestedPrice ?? product.sellPrice,
  )
  return { cost, suggested, sell: kit?.manualPrice ?? suggested }
}

/** Composição do kit no detalhe do produto, com os alertas de filho desatualizado. */
export function KitComposition({
  product,
  onRefresh,
  onOpen,
}: {
  product: Product
  onRefresh: (product: Product, items: KitItem[]) => void
  onOpen: (productId: string) => void
}) {
  const kit = product.kit
  if (!kit) return null
  const stale = kit.items.filter((item) => item.stale)
  const extras = extrasOf(product)
  const difference = product.sellPrice - kit.suggestedPrice
  return (
    <div className="version-block">
      <div className="calc-lines-head">
        <span>Produtos do kit</span>
        <em>
          {plural(kit.items.length, 'produto', 'produtos')}
          {extras.length > 0 && ` · ${plural(extras.length, 'agregado', 'agregados')}`}
        </em>
      </div>
      {stale.length > 0 && (
        <div className="kit-alert" role="status">
          <span>
            <strong>⚠ Preço desatualizado no kit.</strong>{' '}
            {stale.map((item) => item.name).join(', ')}{' '}
            {stale.length > 1 ? 'mudaram' : 'mudou'} e o ajuste não foi trazido para cá.
          </span>
          <button className="tiny-btn" onClick={() => onRefresh(product, stale)}>
            {stale.length > 1 ? 'Atualizar todos' : 'Atualizar'}
          </button>
        </div>
      )}
      <div className="kit-scroll">
        <table className="compare-table">
          <thead>
            <tr>
              <th>Produto</th>
              <th>Qtd.</th>
              <th>Custo</th>
              <th>Preço avulso</th>
            </tr>
          </thead>
          <tbody>
            {kit.items.map((item) => (
              <tr key={item.productId}>
                <td>
                  <button className="kit-link" onClick={() => onOpen(item.productId)}>
                    {item.name}
                  </button>
                  {!item.active && <small> · inativo</small>}
                  {item.stale && (
                    <button
                      className="kit-flag"
                      title="O produto mudou depois que o kit foi gravado. Clique para ver e atualizar."
                      onClick={() => onRefresh(product, [item])}
                    >
                      ⚠ desatualizado
                    </button>
                  )}
                </td>
                <td>{qty(item.quantity)}</td>
                <td>{brl(item.costPrice * item.quantity)}</td>
                <td>{brl(item.sellPrice * item.quantity)}</td>
              </tr>
            ))}
            {extras.map((item) => (
              <tr key={item.id}>
                <td>
                  {item.name}
                  <small> · {item.materialId ? 'agregado' : 'agregado livre, sem baixa no Estoque'}</small>
                </td>
                <td>
                  {numberText(item.quantity)} {item.unit ?? ''}
                </td>
                <td>{brl(lineItemCost(item))}</td>
                <td>{brl(lineItemCost(item))}</td>
              </tr>
            ))}
            <tr className="compare-total">
              <td>{extras.length ? 'Soma dos produtos e agregados' : 'Soma dos produtos'}</td>
              <td />
              <td>{brl(product.costPrice)}</td>
              <td>{brl(kit.suggestedPrice)}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p className="calc-hint">
        {kit.manualPrice === null
          ? 'O preço do kit acompanha a soma.'
          : `Preço específico: ${brl(product.sellPrice)}` +
            (cents(difference) === 0
              ? ', igual à soma.'
              : `, ${brl(Math.abs(difference))} ${difference < 0 ? 'abaixo' : 'acima'} da soma.`)}
      </p>
    </div>
  )
}

/** Aviso antes de gravar o ajuste de um produto que está em kits. */
export function KitImpactModal({
  kits,
  onChoose,
}: {
  kits: KitImpact[]
  onChoose: (choice: KitChoice) => void
}) {
  return (
    <Overlay onClose={() => onChoose(null)} closeOnBackdrop={false}>
      <div className="modal modal-wide" role="dialog" aria-modal="true" aria-labelledby="kit-impact-title">
        <div className="modal-head">
          <h2 id="kit-impact-title">
            {kits.length > 1 ? `Este ajuste muda ${kits.length} kits` : 'Este ajuste muda um kit'}
          </h2>
        </div>
        {kits.map((kit) => (
          <section className="kit-impact" key={kit.kitId}>
            <h3>{kit.name}</h3>
            <div className="kit-scroll">
              <table className="kit-table">
                <thead>
                  <tr>
                    <th>Produto</th>
                    <th>Custo</th>
                    <th>Preço avulso</th>
                  </tr>
                </thead>
                <tbody>
                  {kit.items.map((item) => (
                    <tr key={item.productId} className={item.changed ? 'changed' : undefined}>
                      <td>
                        {qty(item.quantity)}× {item.name}
                      </td>
                      <td>
                        <Change from={item.costBefore} to={item.costAfter} />
                      </td>
                      <td>
                        <Change from={item.sellBefore} to={item.sellAfter} />
                      </td>
                    </tr>
                  ))}
                  {kit.extrasCost > 0 && (
                    <tr>
                      <td>Agregados do kit</td>
                      <td>{brl(kit.extrasCost)}</td>
                      <td>{brl(kit.extrasCost)}</td>
                    </tr>
                  )}
                </tbody>
                <tfoot>
                  <tr>
                    <td>Kit (margem {pct(kit.marginBefore)} → {pct(kit.marginAfter)})</td>
                    <td>
                      <Change from={kit.costBefore} to={kit.costAfter} />
                    </td>
                    <td>
                      <Change from={kit.sellBefore} to={kit.sellAfter} />
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>
            {kit.manualPrice && (
              <p className="modal-hint">
                Este kit tem preço específico, que não muda. A soma passa a{' '}
                {brl(kit.suggestedAfter)}.
              </p>
            )}
          </section>
        ))}
        <p className="modal-hint">
          <strong>Aplicar</strong> salva o ajuste e atualiza {kits.length > 1 ? 'os kits' : 'o kit'}.{' '}
          <strong>Ignorar</strong> salva só no produto: {kits.length > 1 ? 'os kits ficam' : 'o kit fica'}{' '}
          como está, com um alerta. <strong>Cancelar</strong> não salva nada.
        </p>
        <div className="modal-foot kit-foot">
          <button type="button" className="ghost" onClick={() => onChoose(null)}>
            Cancelar
          </button>
          <button type="button" className="ghost" onClick={() => onChoose('ignore')}>
            Ignorar nos kits
          </button>
          <button type="button" className="primary" autoFocus onClick={() => onChoose('apply')}>
            Aplicar aos kits
          </button>
        </div>
      </div>
    </Overlay>
  )
}

type Line = { key: number; productId: string; quantity: string }

/** Cria ou edita um kit. Editar gera uma nova versão, como nos demais produtos. */
export function KitEditorModal({
  product,
  products,
  stock,
  onClose,
  onSave,
}: {
  product: Product | null
  products: Product[]
  /** Itens agregados do Estoque. */
  stock: Material[]
  onClose: () => void
  onSave: (payload: KitPayload) => Promise<void>
}) {
  const kit = product?.kit ?? null
  const [name, setName] = useState(product?.name ?? '')
  const [sku, setSku] = useState(product?.sku ?? '')
  const [description, setDescription] = useState(product?.description ?? '')
  const [label, setLabel] = useState('')
  const [lines, setLines] = useState<Line[]>(() =>
    kit
      ? kit.items.map((item, index) => ({
          key: index,
          productId: item.productId,
          quantity: String(item.quantity),
        }))
      : [
          { key: 0, productId: '', quantity: '1' },
          { key: 1, productId: '', quantity: '1' },
        ],
  )
  const [specific, setSpecific] = useState(kit ? kit.manualPrice !== null : false)
  const [price, setPrice] = useState(kit?.manualPrice ? numberText(kit.manualPrice) : '')
  const [aggregates, setAggregates] = useState<KitExtra[]>(kit?.aggregates ?? [])
  const [finishing, setFinishing] = useState<KitExtra[]>(kit?.finishing ?? [])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const saved = new Map((kit?.items ?? []).map((item) => [item.productId, item]))
  const options = products.filter((item) => !item.isKit && (item.active || saved.has(item.id)))
  // Produto que já estava no kit vale pelo que está gravado nele: quem atualiza
  // preço é o alerta, não a edição.
  const valueOf = (id: string) => saved.get(id) ?? products.find((item) => item.id === id) ?? null
  const rows = lines.map((line) => {
    const value = line.productId ? valueOf(line.productId) : null
    const quantity = toNumber(line.quantity)
    const valid = Number.isInteger(quantity) && quantity > 0
    return {
      line,
      quantity,
      valid,
      cost: value && valid ? value.costPrice * quantity : 0,
      sell: value && valid ? value.sellPrice * quantity : 0,
    }
  })
  const extras = [...aggregates, ...finishing]
  const extrasCost = extras.reduce((sum, item) => sum + lineItemCost(item), 0)
  const cost = rows.reduce((sum, row) => sum + row.cost, 0) + extrasCost
  const suggested = rows.reduce((sum, row) => sum + row.sell, 0) + extrasCost
  const sell = specific ? toNumber(price) : suggested
  const difference = sell - suggested

  const setLine = (key: number, patch: Partial<Line>) =>
    setLines((previous) => previous.map((line) => (line.key === key ? { ...line, ...patch } : line)))

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy) return
    const filled = rows.filter((row) => row.line.productId)
    if (!name.trim()) return setError('Informe o nome do kit.')
    if (filled.some((row) => !row.valid))
      return setError('A quantidade de cada produto precisa ser um número inteiro maior que zero.')
    if (filled.reduce((sum, row) => sum + row.quantity, 0) < (extras.length ? 1 : 2))
      return setError('Um kit precisa de pelo menos duas peças, ou de um produto com agregados.')
    if (extras.some((item) => !item.name.trim() || !(item.quantity > 0)))
      return setError('Cada agregado precisa de nome e de quantidade maior que zero.')
    if (specific && !(sell > 0)) return setError('Informe o preço específico do kit.')
    setBusy(true)
    setError('')
    try {
      await onSave({
        name: name.trim(),
        sku: sku.trim(),
        description: description.trim(),
        version_label: label.trim(),
        items: filled.map((row) => ({ product_id: row.line.productId, quantity: row.quantity })),
        sell_price: specific ? sell : null,
        aggregates,
        finishing,
      })
      onClose()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível salvar o kit.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Overlay onClose={onClose} closeOnBackdrop={false} busy={busy}>
      <form className="modal modal-wide" onSubmit={submit} aria-labelledby="kit-editor-title">
        <div className="modal-head">
          <h2 id="kit-editor-title">{product ? 'Editar kit' : 'Criar kit'}</h2>
        </div>
        <div className="kit-fields">
          <label className="field">
            <span>Nome do kit</span>
            <input value={name} autoFocus onChange={(event) => setName(event.target.value)} />
          </label>
          <label className="field">
            <span>SKU (opcional)</span>
            <input value={sku} maxLength={40} onChange={(event) => setSku(event.target.value)} />
          </label>
        </div>
        <label className="field">
          <span>Descrição (opcional)</span>
          <input value={description} onChange={(event) => setDescription(event.target.value)} />
        </label>

        <div className="kit-lines">
          <div className="kit-line kit-line-head" aria-hidden="true">
            <span>Produto</span>
            <span>Qtd.</span>
            <span>Custo</span>
            <span>Preço avulso</span>
            <span />
          </div>
          {rows.map(({ line, cost: lineCost, sell: lineSell }) => (
            <div className="kit-line field" key={line.key}>
              <select
                aria-label="Produto"
                value={line.productId}
                onChange={(event) => setLine(line.key, { productId: event.target.value })}
              >
                <option value="">Escolha um produto…</option>
                {options
                  .filter(
                    (item) =>
                      item.id === line.productId || !lines.some((other) => other.productId === item.id),
                  )
                  .map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                      {item.sku ? ` (${item.sku})` : ''}
                    </option>
                  ))}
              </select>
              <input
                aria-label="Quantidade"
                inputMode="numeric"
                value={line.quantity}
                onChange={(event) => setLine(line.key, { quantity: event.target.value })}
              />
              <b>{brl(lineCost)}</b>
              <b>{brl(lineSell)}</b>
              <button
                type="button"
                className="icon-btn"
                aria-label="Tirar do kit"
                title="Tirar do kit"
                onClick={() => setLines((previous) => previous.filter((item) => item.key !== line.key))}
              >
                ×
              </button>
            </div>
          ))}
          <button
            type="button"
            className="tiny-btn kit-add"
            onClick={() =>
              setLines((previous) => [
                ...previous,
                { key: Math.max(-1, ...previous.map((line) => line.key)) + 1, productId: '', quantity: '1' },
              ])
            }
          >
            + Adicionar produto
          </button>
        </div>
        {kit?.stale && (
          <p className="modal-hint">
            Os valores são os gravados no kit. Para trazer os preços atuais, use o alerta no detalhe do kit.
          </p>
        )}

        <div className="kit-extras">
          <LineItemsEditor
            title="Insumos agregados"
            hint="O que junta ou completa o kit: cordão, argola, ímã, fita."
            items={aggregates}
            suggestions={['Cordão', 'Argola', 'Fita']}
            onChange={setAggregates}
            stock={stock}
            unitLabel="kit"
          />
          <LineItemsEditor
            title="Acabamento"
            hint="Consumíveis usados no kit montado: cola, verniz, tinta."
            items={finishingItemsOf(finishing, 'finishing', stock)}
            suggestions={['Verniz', 'Tinta']}
            onChange={(items) => setFinishing(replaceFinishingItems(finishing, 'finishing', stock, items))}
            stock={stock}
            section="finishing"
            unitLabel="kit"
          />
          <LineItemsEditor
            title="Embalagem"
            hint="O que embala o kit inteiro: caixa, etiqueta, plástico bolha."
            items={finishingItemsOf(finishing, 'packaging', stock)}
            suggestions={['Caixa', 'Etiqueta', 'Saco']}
            onChange={(items) => setFinishing(replaceFinishingItems(finishing, 'packaging', stock, items))}
            stock={stock}
            section="packaging"
            unitLabel="kit"
          />
          <p className="modal-hint">
            Coloque aqui só o que é do kit. O que já está na ficha de cada produto entra no custo dele.
          </p>
        </div>

        <fieldset className="kit-price">
          <legend>Preço de venda do kit</legend>
          <label>
            <input type="radio" name="kit-price" checked={!specific} onChange={() => setSpecific(false)} />
            Usar a soma: <strong>{brl(suggested)}</strong>
          </label>
          <label>
            <input
              type="radio"
              name="kit-price"
              checked={specific}
              onChange={() => {
                setSpecific(true)
                if (!price && suggested > 0) setPrice(numberText(suggested))
              }}
            />
            Preço específico
            <input
              className="kit-price-input"
              aria-label="Preço específico em reais"
              inputMode="decimal"
              placeholder="0,00"
              disabled={!specific}
              value={price}
              onChange={(event) => setPrice(event.target.value)}
            />
          </label>
        </fieldset>

        <div className="settle-summary">
          <span>
            <small>Custo do kit</small>
            <strong>{brl(cost)}</strong>
          </span>
          <span>
            <small>Preço do kit</small>
            <strong>{brl(sell)}</strong>
          </span>
          <span>
            <small>Preço menos custo, antes das taxas</small>
            <strong>{brl(sell - cost)}</strong>
          </span>
          {cents(difference) !== 0 && (
            <span>
              <small>{difference < 0 ? 'Desconto sobre a soma' : 'Acima da soma'}</small>
              <strong>
                {brl(Math.abs(difference))}
                {suggested > 0 && ` (${pct((Math.abs(difference) / suggested) * 100)})`}
              </strong>
            </span>
          )}
        </div>
        {sell > 0 && sell < cost && (
          <p className="modal-error" role="status">
            Este preço fica abaixo do custo do kit.
          </p>
        )}
        {product && (
          <label className="field">
            <span>O que mudou nesta versão (opcional)</span>
            <input value={label} maxLength={120} onChange={(event) => setLabel(event.target.value)} />
          </label>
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
            {busy ? 'Salvando…' : product ? 'Salvar nova versão' : 'Criar kit'}
          </button>
        </div>
      </form>
    </Overlay>
  )
}
