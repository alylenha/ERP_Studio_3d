import { useState, type FormEvent } from 'react'
import type { Product, ProductCampaign } from '../shared/types'
import { Overlay } from './overlay'
import { plural } from './number'
import './campaigns.css'

// Campanhas ("Volta às aulas", "Natal"): separam os produtos no catálogo. Um
// produto pode estar em várias; os cadastrados enquanto uma campanha é a atual
// já entram nela (veja backend/app/campaigns.py).

/** 'all', 'none' (sem campanha) ou o id de uma campanha. */
export type CampaignFilter = string

export type CampaignPayload = { name: string; current: boolean; product_ids: string[] }

export function productsInCampaign(
  products: Product[],
  campaigns: ProductCampaign[],
  filter: CampaignFilter,
) {
  if (filter === 'all') return products
  if (filter === 'none') {
    const linked = new Set(campaigns.flatMap((campaign) => campaign.productIds))
    return products.filter((product) => !linked.has(product.id))
  }
  const ids = new Set(campaigns.find((campaign) => campaign.id === filter)?.productIds)
  return products.filter((product) => ids.has(product.id))
}

/** Separação da lista de produtos por campanha. */
export function CampaignBar({
  products,
  campaigns,
  filter,
  onFilter,
  onCreate,
  onEdit,
  onDelete,
}: {
  products: Product[]
  campaigns: ProductCampaign[]
  filter: CampaignFilter
  onFilter: (filter: CampaignFilter) => void
  onCreate: () => void
  onEdit: (campaign: ProductCampaign) => void
  onDelete: (campaign: ProductCampaign) => void
}) {
  const selected = campaigns.find((campaign) => campaign.id === filter) ?? null
  const options = [
    { id: 'all', name: 'Todos', current: false },
    ...campaigns,
    ...(campaigns.length ? [{ id: 'none', name: 'Sem campanha', current: false }] : []),
  ]
  return (
    <div className="campaign-bar">
      <div className="campaign-chips" role="group" aria-label="Separar produtos por campanha">
        {options.map((option) => (
          <button
            key={option.id}
            className="campaign-chip"
            aria-pressed={filter === option.id}
            title={option.current ? 'Campanha atual: produto novo já entra nela' : undefined}
            onClick={() => onFilter(option.id)}
          >
            {option.name}
            {option.current && <small>atual</small>}
            <em>{productsInCampaign(products, campaigns, option.id).length}</em>
          </button>
        ))}
        <button className="campaign-chip campaign-new" onClick={onCreate}>
          + Nova campanha
        </button>
      </div>
      {selected && (
        <div className="campaign-selected">
          <span>
            {selected.current
              ? 'Campanha atual: produto novo já entra aqui.'
              : 'Produto novo não entra aqui sozinho.'}
          </span>
          <button onClick={() => onEdit(selected)}>Editar campanha</button>
          <button onClick={() => onDelete(selected)}>Excluir</button>
        </div>
      )}
    </div>
  )
}

/** Campanhas do produto, ligadas e desligadas no detalhe. */
export function ProductCampaigns({
  product,
  campaigns,
  disabled,
  onChange,
  onCreate,
}: {
  product: Product
  campaigns: ProductCampaign[]
  disabled: boolean
  onChange: (product: Product, campaignIds: string[]) => void
  onCreate: () => void
}) {
  const linked = campaigns.filter((campaign) => campaign.productIds.includes(product.id))
  const linkedIds = linked.map((campaign) => campaign.id)
  return (
    <div className="version-block">
      <div className="calc-lines-head">
        <span>Campanhas</span>
        <em>{linked.length ? 'clique para pôr ou tirar' : 'sem campanha'}</em>
      </div>
      <div className="campaign-chips campaign-toggles">
        {campaigns.map((campaign) => {
          const active = linkedIds.includes(campaign.id)
          return (
            <button
              key={campaign.id}
              className="campaign-chip"
              aria-pressed={active}
              disabled={disabled}
              onClick={() =>
                onChange(
                  product,
                  active ? linkedIds.filter((id) => id !== campaign.id) : [...linkedIds, campaign.id],
                )
              }
            >
              {active ? '✓ ' : '+ '}
              {campaign.name}
            </button>
          )
        })}
        {!campaigns.length && (
          <button className="campaign-chip campaign-new" onClick={onCreate}>
            + Nova campanha
          </button>
        )}
      </div>
    </div>
  )
}

/** Cria ou edita uma campanha e escolhe os produtos dela de uma vez. */
export function CampaignModal({
  campaign,
  campaigns,
  products,
  onClose,
  onSave,
}: {
  campaign: ProductCampaign | null
  campaigns: ProductCampaign[]
  products: Product[]
  onClose: () => void
  onSave: (payload: CampaignPayload) => Promise<void>
}) {
  const [name, setName] = useState(campaign?.name ?? '')
  const [current, setCurrent] = useState(campaign ? campaign.current : true)
  const [chosen, setChosen] = useState<string[]>(campaign?.productIds ?? [])
  const [search, setSearch] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const replaced = campaigns.find((item) => item.current && item.id !== campaign?.id)
  const term = search.trim().toLowerCase()
  const listed = products.filter((product) =>
    `${product.name} ${product.sku ?? ''}`.toLowerCase().includes(term),
  )

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy) return
    if (!name.trim()) return setError('Informe o nome da campanha.')
    setBusy(true)
    setError('')
    try {
      await onSave({ name: name.trim(), current, product_ids: chosen })
      onClose()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível salvar a campanha.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Overlay onClose={onClose} closeOnBackdrop={false} busy={busy}>
      <form className="modal" onSubmit={submit} role="dialog" aria-modal="true" aria-labelledby="campaign-title">
        <div className="modal-head">
          <h2 id="campaign-title">{campaign ? 'Editar campanha' : 'Nova campanha'}</h2>
        </div>
        <label className="field">
          <span>Nome da campanha</span>
          <input
            value={name}
            autoFocus
            maxLength={80}
            placeholder="Volta às aulas"
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        <label className="check-row">
          <input
            type="checkbox"
            checked={current}
            onChange={(event) => setCurrent(event.target.checked)}
          />
          Campanha atual: todo produto novo já entra nela
        </label>
        {current && replaced && (
          <p className="modal-hint">
            {replaced.name} deixa de ser a campanha atual. Os produtos dela continuam nela.
          </p>
        )}
        <fieldset className="campaign-pick">
          <legend>
            Produtos da campanha <em>{plural(chosen.length, 'escolhido', 'escolhidos')}</em>
          </legend>
          {products.length > 8 && (
            <label className="field">
              <input
                type="search"
                aria-label="Buscar produto"
                placeholder="Buscar por nome ou SKU"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </label>
          )}
          <div className="campaign-options">
            {listed.map((product) => (
              <label key={product.id}>
                <input
                  type="checkbox"
                  checked={chosen.includes(product.id)}
                  onChange={(event) =>
                    setChosen((previous) =>
                      event.target.checked
                        ? [...previous, product.id]
                        : previous.filter((id) => id !== product.id),
                    )
                  }
                />
                <span>{product.name}</span>
                <small>
                  {product.sku || 'sem SKU'}
                  {product.active ? '' : ' · inativo'}
                </small>
              </label>
            ))}
            {!listed.length && (
              <p className="modal-hint">
                {products.length ? 'Nenhum produto com essa busca.' : 'Nenhum produto cadastrado ainda.'}
              </p>
            )}
          </div>
        </fieldset>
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
            {busy ? 'Salvando…' : campaign ? 'Salvar campanha' : 'Criar campanha'}
          </button>
        </div>
      </form>
    </Overlay>
  )
}
