import { useEffect, Fragment, useState } from 'react'
import type {
  Partner,
  Contact,
  Product,
  ProductVersion,
  Quote,
  QuoteItem,
} from '../shared/types'
import patoboiaWordmark from './brand/patoboia-wordmark.png'
import { qty } from './number'

const brl = (value: number) =>
  new Intl.NumberFormat('pt-BR', {
    style: 'currency',
    currency: 'BRL',
    maximumFractionDigits: 2,
  }).format(Number.isFinite(value) ? value : 0)

const fullDate = (value: number | null) =>
  value
    ? new Date(value).toLocaleDateString('pt-BR', {
        day: '2-digit',
        month: 'long',
        year: 'numeric',
      })
    : '—'

const STATUS_LABEL: Record<string, string> = {
  draft: 'Rascunho',
  sent: 'Enviado',
  rejected: 'Recusado',
  expired: 'Expirado',
  cancelled: 'Cancelado',
}

const COST_COLOR = '#5856d6'
const CHARGES_COLOR = '#8e8e93'
const PROFIT_COLOR = '#248a3d'
const LOSS_COLOR = '#d70015'

const num = (value: unknown) => (Number.isFinite(Number(value)) ? Number(value) : 0)

export type Composition = {
  cost: number
  charges: number
  profit: number
  total: number
}

/**
 * Splits an item's total into cost, sale charges and profit. Cost comes from
 * the product snapshot; the charge percentages come from the version inputs
 * saved with that product. When the version is missing, the product margin is
 * used to derive the profit instead of the charge rates.
 */
export function compositionFor(
  item: QuoteItem,
  product: Product | undefined,
  version: ProductVersion | undefined,
): Composition | null {
  if (!product) return null
  const total = Number.isFinite(item.total) ? item.total : 0
  if (total <= 0) return null
  const quantity = item.quantity > 0 ? item.quantity : 1
  const cost = Math.max(product.costPrice, 0) * quantity

  let chargesPct = 0
  let fixedPerPiece = 0
  let hasInputs = false
  if (version) {
    try {
      const inputs = JSON.parse(version.inputs) as Record<string, unknown>
      chargesPct =
        (num(inputs.taxPct) + num(inputs.platformPct) + num(inputs.cardPct)) / 100
      fixedPerPiece = num(inputs.platformFixed) / (num(inputs.piecesPerOrder) || 1)
      hasInputs = true
    } catch {
      hasInputs = false
    }
  }

  if (!hasInputs) {
    // Sem a versão, estima as taxas como a mesma fração do preço cheio do
    // produto. Assim um desconto no item reduz o lucro, e não as taxas.
    const listPrice = Math.max(product.sellPrice, 0)
    if (listPrice > 0) {
      const unitCost = Math.max(product.costPrice, 0)
      const chargesShare = Math.max(1 - unitCost / listPrice - product.marginPct / 100, 0)
      const charges = total * chargesShare
      return { cost, charges, profit: total - cost - charges, total }
    }
    const profit = total * (product.marginPct / 100)
    return { cost, charges: total - cost - profit, profit, total }
  }

  const charges = total * chargesPct + fixedPerPiece * quantity
  return { cost, charges, profit: total - cost - charges, total }
}

export function QuoteDocument({
  quote,
  items,
  company,
  contact,
  products,
  versions,
  onClose,
}: {
  quote: Quote
  items: QuoteItem[]
  company: Partner | null
  contact: Contact | null
  products: Product[]
  versions: ProductVersion[]
  onClose: () => void
}) {
  // Hidden by default: the printed quote goes to the customer, so cost and
  // profit are only included when the owner asks for it.
  const [showComposition, setShowComposition] = useState(false)

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => event.key === 'Escape' && onClose()
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  const contactName = contact
    ? `${contact.firstName} ${contact.lastName ?? ''}`.trim()
    : ''

  const productById = new Map(products.map((product) => [product.id, product]))
  const versionFor = (product: Product | undefined) =>
    product
      ? versions.find(
          (version) =>
            version.productId === product.id && version.version === product.currentVersion,
        )
      : undefined

  return (
    <div className="print-overlay" role="dialog" aria-label="Orçamento para impressão">
      <div className="quote-doc">
        <div className="print-actions">
          <label className="doc-toggle">
            <input
              type="checkbox"
              checked={showComposition}
              onChange={(event) => setShowComposition(event.target.checked)}
            />
            Mostrar composição de custos (uso interno)
          </label>
          <button type="button" className="ghost" onClick={onClose}>
            Fechar
          </button>
          <button type="button" className="primary" onClick={() => window.print()}>
            Imprimir / Salvar PDF
          </button>
        </div>

        <header className="doc-head">
          <div className="doc-brand-block">
            <img className="doc-logo" src={patoboiaWordmark} alt="PatoBoia Studio · Impressão 3D" />
          </div>
          <div className="doc-number">
            <small>Orçamento</small>
            <strong># {quote.number}</strong>
            <em>{STATUS_LABEL[quote.status] ?? quote.status}</em>
          </div>
        </header>

        <section className="doc-meta">
          <div>
            <small>Cliente</small>
            <strong>{company?.name ?? 'Sem cliente cadastrado'}</strong>
            {company?.description && <span>{company.description}</span>}
            {contactName && <span>{contactName}</span>}
            {contact?.email && <span>{contact.email}</span>}
            {contact?.phone && <span>{contact.phone}</span>}
          </div>
          <div>
            <small>Emissão</small>
            <strong>{fullDate(quote.issueDate)}</strong>
            <small>Validade</small>
            <strong>{fullDate(quote.validUntil)}</strong>
          </div>
        </section>

        <table className="doc-table">
          <thead>
            <tr>
              <th>Item</th>
              <th>Qtd</th>
              <th>Unitário</th>
              <th>Total</th>
            </tr>
          </thead>
          <tbody>
            {items.map((item) => {
              const product =
                (item.productId ? productById.get(item.productId) : undefined) ?? undefined
              const composition = compositionFor(item, product, versionFor(product))
              const segments = composition
                ? [
                    { key: 'cost', label: 'custo', value: composition.cost, color: COST_COLOR },
                    {
                      key: 'charges',
                      label: 'taxas',
                      value: Math.max(composition.charges, 0),
                      color: CHARGES_COLOR,
                    },
                    {
                      key: composition.profit >= 0 ? 'profit' : 'loss',
                      label: composition.profit >= 0 ? 'lucro' : 'prejuízo',
                      value: Math.abs(composition.profit),
                      color: composition.profit >= 0 ? PROFIT_COLOR : LOSS_COLOR,
                    },
                  ]
                : null
              return (
                <Fragment key={item.id}>
                  <tr>
                    <td>
                      {item.description}
                      {item.discountPct > 0 && (
                        <small className="doc-discount">
                          {' '}
                          (desconto de {String(item.discountPct).replace('.', ',')}%)
                        </small>
                      )}
                    </td>
                    <td>{qty(item.quantity)}</td>
                    <td>{brl(item.unitPrice)}</td>
                    <td>{brl(item.total)}</td>
                  </tr>
                  {showComposition && (
                    <tr className="doc-comp-row">
                      <td colSpan={4}>
                        {segments && composition ? (
                          <div className="doc-comp">
                            <span className="doc-comp-bar" aria-hidden="true">
                              {segments.map((segment) => (
                                <span
                                  key={segment.key}
                                  style={{
                                    width: `${(segment.value / composition.total) * 100}%`,
                                    background: segment.color,
                                  }}
                                />
                              ))}
                            </span>
                            <span className="doc-comp-legend">
                              {segments.map((segment) => (
                                <em key={segment.key}>
                                  <i style={{ background: segment.color }} aria-hidden="true" />
                                  {segment.label} {brl(segment.value)}
                                </em>
                              ))}
                            </span>
                          </div>
                        ) : (
                          <span className="doc-comp-note">
                            Sem custo vinculado — associe um produto ao item para ver a composição.
                          </span>
                        )}
                      </td>
                    </tr>
                  )}
                </Fragment>
              )
            })}
            {!items.length && (
              <tr>
                <td colSpan={4}>Nenhum item neste orçamento.</td>
              </tr>
            )}
          </tbody>
          <tfoot>
            {quote.subtotal - quote.total > 0.004 && (
              <>
                <tr className="doc-subtotal">
                  <td colSpan={3}>Subtotal</td>
                  <td>{brl(quote.subtotal)}</td>
                </tr>
                <tr className="doc-subtotal">
                  <td colSpan={3}>Descontos</td>
                  <td>− {brl(quote.subtotal - quote.total)}</td>
                </tr>
              </>
            )}
            <tr>
              <td colSpan={3}>Total</td>
              <td>{brl(quote.total)}</td>
            </tr>
          </tfoot>
        </table>

        {quote.notes && (
          <section className="doc-notes">
            <small>Observações</small>
            <p>{quote.notes}</p>
          </section>
        )}

        <footer className="doc-foot">
          <span>
            {quote.validUntil
              ? `Orçamento válido até ${fullDate(quote.validUntil)}.`
              : 'Sem prazo de validade informado.'}
          </span>
          <span>Documento gerado em {new Date().toLocaleDateString('pt-BR')}.</span>
        </footer>
      </div>
    </div>
  )
}
