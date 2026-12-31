// Mercado Livre: aba em Configurações (conta, consulta, vínculos de anúncio,
// avisos pelo ntfy) e a faixa da Produção com "Sincronizar agora".
//
// O ERP não recebe webhook (roda no PC): o servidor consulta a API do Mercado
// Livre a cada 4 horas, ao abrir e no botão "Sincronizar agora". Pedido pago
// vira job em Pendentes. Só existe no servidor local (Python).
import { useCallback, useEffect, useState } from 'react'
import { plural, toNumber } from './number'
import './mercadolivre.css'

type NtfySettings = {
  enabled: boolean
  server: string
  topic: string
  hasToken: boolean
  digestHour: number
  lastDigestDay: string | null
}

type MLSettings = {
  clientId: string
  hasClientSecret: boolean
  redirectUri: string
  connected: boolean
  sellerId: string | null
  sellerNickname: string | null
  enabled: boolean
  intervalMinutes: number
  lastSyncAt: number | null
  lastSyncError: string | null
  lastSyncCount: number | null
  nextSyncAt: number | null
  ntfy: NtfySettings
}

type MLOrder = {
  orderId: string
  packId: string | null
  status: string
  buyer: string | null
  summary: string
  handlingLimit: string | null
  logisticType: string | null
  shipmentStatus: string | null
  openJobs: number
  unlinkedJobs: number
  fraud: boolean
}

type Unlinked = { itemId: string; variationId: string; title: string; jobs: number }

type Overview = {
  connected: boolean
  enabled: boolean
  lastSyncAt: number | null
  nextSyncAt: number | null
  lastSyncError: string | null
  orders: MLOrder[]
  counts: { late: number; today: number; tomorrow: number; week: number; cancelled: number }
  unlinked: Unlinked[]
}

type Link = {
  itemId: string
  variationId: string
  productId: string
  productName: string | null
  piecesPerUnit: number
  title: string | null
  source: string
}

type ProductOption = { id: string; name: string; sku: string | null }

type SyncSummary = { orders: number; newOrders: number; jobs: number; cancelled: number }

const INTERVALS = [
  { minutes: 30, label: '30 minutos' },
  { minutes: 60, label: '1 hora' },
  { minutes: 120, label: '2 horas' },
  { minutes: 240, label: '4 horas (padrão)' },
  { minutes: 480, label: '8 horas' },
]

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  })
  let body: T & { error?: string }
  try {
    body = (await response.json()) as T & { error?: string }
  } catch {
    body = { error: 'Não foi possível falar com o servidor. Tente novamente.' } as T & { error?: string }
  }
  if (!response.ok) throw new Error(body.error || 'A requisição falhou. Tente novamente.')
  return body
}

const when = (stamp: number | null) =>
  stamp
    ? new Date(stamp).toLocaleString('pt-BR', {
        day: '2-digit',
        month: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      })
    : '—'

const dayLabel = (day: string | null) => (day ? `${day.slice(8, 10)}/${day.slice(5, 7)}` : 'sem prazo')

function summaryText(summary: SyncSummary) {
  if (!summary.newOrders && !summary.cancelled) return 'Consulta feita. Nenhum pedido novo.'
  const parts = []
  if (summary.newOrders) parts.push(`${plural(summary.newOrders, 'pedido novo', 'pedidos novos')}, ${plural(summary.jobs, 'job', 'jobs')} em Pendentes`)
  if (summary.cancelled) parts.push(plural(summary.cancelled, 'cancelado', 'cancelados'))
  return `Consulta feita: ${parts.join(' · ')}.`
}

/* ------------------------------------------------------------------ *
 * Faixa da Produção
 * ------------------------------------------------------------------ */

export function MercadoLivreStrip({ onSynced }: { onSynced?: () => void }) {
  const [data, setData] = useState<Overview | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')

  const load = useCallback(async () => {
    try {
      setData(await api<Overview>('/api/mercadolivre/overview'))
    } catch {
      setData(null)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  if (!data || !data.connected) return null

  async function syncNow() {
    setBusy(true)
    setMessage('')
    try {
      const result = await api<{ summary: SyncSummary }>('/api/mercadolivre/sync', { method: 'POST' })
      setMessage(summaryText(result.summary))
      await load()
      onSynced?.()
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'A consulta falhou.')
    } finally {
      setBusy(false)
    }
  }

  const urgent = data.orders.filter(
    (order) =>
      order.status === 'cancelled' ||
      order.fraud ||
      (order.handlingLimit && order.handlingLimit <= tomorrowIso() && order.shipmentStatus !== 'shipped'),
  )

  return (
    <section className="ml-strip" aria-label="Pedidos do Mercado Livre">
      <div className="ml-strip-head">
        <strong>Mercado Livre</strong>
        <span className="ml-strip-meta">
          Última consulta {when(data.lastSyncAt)}
          {data.enabled && data.nextSyncAt ? ` · próxima ${when(data.nextSyncAt)}` : ''}
        </span>
        <span className="ml-chips">
          {data.counts.late > 0 && <span className="ml-chip critical">{plural(data.counts.late, 'atrasado', 'atrasados')}</span>}
          {data.counts.cancelled > 0 && (
            <span className="ml-chip critical">{plural(data.counts.cancelled, 'cancelado', 'cancelados')} com job</span>
          )}
          {data.counts.today > 0 && <span className="ml-chip critical">{data.counts.today} p/ hoje</span>}
          {data.counts.tomorrow > 0 && <span className="ml-chip warning">{data.counts.tomorrow} p/ amanhã</span>}
          {data.unlinked.length > 0 && (
            <span className="ml-chip warning">{data.unlinked.length} sem vínculo</span>
          )}
        </span>
        <button type="button" className="ghost" disabled={busy} onClick={() => void syncNow()}>
          {busy ? 'Consultando…' : 'Sincronizar agora'}
        </button>
      </div>
      {data.lastSyncError && <p className="ml-strip-error">Última consulta falhou: {data.lastSyncError}</p>}
      {message && <p className="ml-strip-msg">{message}</p>}
      {urgent.length > 0 && (
        <ul className="ml-strip-list">
          {urgent.slice(0, 6).map((order) => (
            <li key={order.orderId}>
              <span className="ml-order">#{order.orderId}</span> {order.summary}
              <em>
                {order.status === 'cancelled' || order.fraud
                  ? ' · cancelado no Mercado Livre'
                  : ` · despachar até ${dayLabel(order.handlingLimit)}`}
              </em>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function tomorrowIso() {
  const now = new Date()
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${tomorrow.getFullYear()}-${pad(tomorrow.getMonth() + 1)}-${pad(tomorrow.getDate())}`
}

/* ------------------------------------------------------------------ *
 * Aba "Mercado Livre" em Configurações
 * ------------------------------------------------------------------ */

export function MercadoLivreSettingsPanel() {
  const [settings, setSettings] = useState<MLSettings | null>(null)
  const [form, setForm] = useState({ clientId: '', clientSecret: '', redirectUri: '' })
  const [authUrl, setAuthUrl] = useState('')
  const [returned, setReturned] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)

  const load = useCallback(async () => {
    const data = await api<MLSettings>('/api/mercadolivre/settings')
    setSettings(data)
    setForm({ clientId: data.clientId, clientSecret: '', redirectUri: data.redirectUri || 'https://localhost/mercadolivre' })
  }, [])

  useEffect(() => {
    void load().catch((err) => setNotice({ ok: false, text: String(err.message || err) }))
  }, [load])

  async function run<T>(action: () => Promise<T>, success?: (result: T) => string) {
    setBusy(true)
    setNotice(null)
    try {
      const result = await action()
      if (success) setNotice({ ok: true, text: success(result) })
      return result
    } catch (err) {
      setNotice({ ok: false, text: err instanceof Error ? err.message : 'Não foi possível concluir. Tente de novo.' })
      return null
    } finally {
      setBusy(false)
    }
  }

  async function saveApp() {
    const body: Record<string, string> = { clientId: form.clientId.trim(), redirectUri: form.redirectUri.trim() }
    if (form.clientSecret.trim()) body.clientSecret = form.clientSecret.trim()
    const data = await run(
      () => api<MLSettings>('/api/mercadolivre/settings', { method: 'PUT', body: JSON.stringify(body) }),
      () => 'Dados do app salvos.',
    )
    if (data) {
      setSettings(data)
      setForm((previous) => ({ ...previous, clientSecret: '' }))
    }
  }

  async function startConnect() {
    const data = await run(() => api<{ url: string }>('/api/mercadolivre/oauth/start', { method: 'POST' }))
    if (data) {
      setAuthUrl(data.url)
      window.open(data.url, '_blank', 'noopener')
    }
  }

  async function finishConnect() {
    const data = await run(
      () =>
        api<MLSettings>('/api/mercadolivre/oauth/exchange', {
          method: 'POST',
          body: JSON.stringify({ code: returned }),
        }),
      (result) => `Conta ${result.sellerNickname || ''} conectada. A primeira consulta busca os últimos 3 dias.`,
    )
    if (data) {
      setSettings(data)
      setAuthUrl('')
      setReturned('')
    }
  }

  async function patch(body: Record<string, unknown>, success?: string) {
    const data = await run(
      () => api<MLSettings>('/api/mercadolivre/settings', { method: 'PUT', body: JSON.stringify(body) }),
      success ? () => success : undefined,
    )
    if (data) setSettings(data)
  }

  async function disconnect() {
    if (!window.confirm('Desconectar a conta do Mercado Livre? A consulta para até você conectar de novo.')) return
    const data = await run(() => api<MLSettings>('/api/mercadolivre/disconnect', { method: 'POST' }), () => 'Conta desconectada.')
    if (data) setSettings(data)
  }

  async function syncNow() {
    await run(
      () => api<{ summary: SyncSummary; settings: MLSettings }>('/api/mercadolivre/sync', { method: 'POST' }),
      (result) => {
        setSettings(result.settings)
        return summaryText(result.summary)
      },
    )
  }

  if (!settings) {
    return (
      <section className="settings-card">
        <h2>Mercado Livre</h2>
        {notice ? <p className="ml-notice error">{notice.text}</p> : <p className="settings-hint">Carregando…</p>}
      </section>
    )
  }

  return (
    <div className="ml-settings">
      <section className="settings-card" aria-label="Conta do Mercado Livre">
        <h2>Conta do Mercado Livre</h2>
        {settings.connected ? (
          <>
            <div className="settings-row">
              <span className="settings-label">Conta</span>
              <span className="settings-value">
                <span className="pill paid">Conectada</span> {settings.sellerNickname || settings.sellerId}
              </span>
            </div>
            <div className="settings-row">
              <span className="settings-label">Consulta automática</span>
              <span className="settings-value">
                <label className="ml-inline">
                  <input
                    type="checkbox"
                    checked={settings.enabled}
                    disabled={busy}
                    onChange={(event) => void patch({ enabled: event.target.checked })}
                  />
                  {settings.enabled ? 'Ligada' : 'Desligada'}
                </label>
              </span>
            </div>
            <div className="settings-row">
              <span className="settings-label">Intervalo</span>
              <span className="settings-value">
                <select
                  value={settings.intervalMinutes}
                  disabled={busy}
                  onChange={(event) => void patch({ intervalMinutes: Number(event.target.value) }, 'Intervalo salvo.')}
                >
                  {INTERVALS.map((item) => (
                    <option key={item.minutes} value={item.minutes}>
                      {item.label}
                    </option>
                  ))}
                </select>
              </span>
            </div>
            <div className="settings-row">
              <span className="settings-label">Última consulta</span>
              <span className="settings-value">
                {when(settings.lastSyncAt)}
                {settings.nextSyncAt ? ` · próxima ${when(settings.nextSyncAt)}` : ''}
              </span>
            </div>
            {settings.lastSyncError && <p className="ml-notice error">Última consulta falhou: {settings.lastSyncError}</p>}
            <p className="settings-hint">
              Com consulta a cada {plural(Math.round(settings.intervalMinutes / 60) || settings.intervalMinutes, 'hora', 'horas')}, um
              pedido pode levar esse tempo para virar job. Use "Sincronizar agora" ao começar o dia e antes de montar a
              fila da impressora. O ERP também consulta ao abrir e antes do resumo diário.
            </p>
            <div className="settings-actions">
              <button type="button" className="primary" disabled={busy} onClick={() => void syncNow()}>
                {busy ? 'Consultando…' : 'Sincronizar agora'}
              </button>
              <button type="button" className="ghost" disabled={busy} onClick={() => void disconnect()}>
                Desconectar
              </button>
            </div>
          </>
        ) : (
          <>
            <p className="settings-hint ml-first">
              Crie um app em developers.mercadolivre.com.br (Minhas aplicações), com escopos de leitura e acesso
              offline e PKCE ligado. Copie o App ID e a chave secreta para cá. A URL de retorno tem que ser
              exatamente a mesma cadastrada no app.
            </p>
            <label className="field">
              <span>App ID (client_id)</span>
              <input
                value={form.clientId}
                inputMode="numeric"
                spellCheck={false}
                onChange={(event) => setForm((previous) => ({ ...previous, clientId: event.target.value }))}
              />
            </label>
            <label className="field">
              <span>Chave secreta (client_secret){settings.hasClientSecret ? ' · já salva, deixe vazio para manter' : ''}</span>
              <input
                type="password"
                autoComplete="off"
                value={form.clientSecret}
                onChange={(event) => setForm((previous) => ({ ...previous, clientSecret: event.target.value }))}
              />
            </label>
            <label className="field">
              <span>URL de retorno (redirect URI)</span>
              <input
                value={form.redirectUri}
                spellCheck={false}
                onChange={(event) => setForm((previous) => ({ ...previous, redirectUri: event.target.value }))}
              />
            </label>
            <div className="settings-actions">
              <button type="button" className="ghost" disabled={busy} onClick={() => void saveApp()}>
                Salvar dados do app
              </button>
              <button
                type="button"
                className="primary"
                disabled={busy || !settings.clientId || !settings.hasClientSecret}
                onClick={() => void startConnect()}
              >
                Conectar conta
              </button>
            </div>
            {authUrl && (
              <div className="ml-connect">
                <p>
                  Uma aba do Mercado Livre abriu. Entre com a sua conta e autorize. No fim, o navegador vai para a URL de
                  retorno (a página pode não carregar, tudo bem). Copie o endereço inteiro da barra e cole aqui:
                </p>
                <label className="field">
                  <span>Endereço da página de retorno</span>
                  <input
                    value={returned}
                    spellCheck={false}
                    placeholder="https://localhost/mercadolivre?code=TG-…&state=…"
                    onChange={(event) => setReturned(event.target.value)}
                  />
                </label>
                <div className="settings-actions">
                  <a className="ghost ml-link" href={authUrl} target="_blank" rel="noreferrer">
                    Abrir a autorização de novo
                  </a>
                  <button type="button" className="primary" disabled={busy || !returned.trim()} onClick={() => void finishConnect()}>
                    Concluir conexão
                  </button>
                </div>
              </div>
            )}
          </>
        )}
        {notice && <p className={`ml-notice ${notice.ok ? 'ok' : 'error'}`}>{notice.text}</p>}
      </section>

      <NtfyCard settings={settings} onChange={setSettings} />
      <GmailCard ntfyOn={settings.ntfy.enabled && !!settings.ntfy.topic} />
      {settings.connected && <LinksCard />}
    </div>
  )
}

/* ------------------------------------------------------------------ *
 * Avisos pelo ntfy
 * ------------------------------------------------------------------ */

function NtfyCard({ settings, onChange }: { settings: MLSettings; onChange: (value: MLSettings) => void }) {
  const ntfy = settings.ntfy
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)

  async function put(body: Record<string, unknown>, success?: string) {
    setBusy(true)
    setNotice(null)
    try {
      onChange(await api<MLSettings>('/api/notifications/ntfy', { method: 'PUT', body: JSON.stringify(body) }))
      if (success) setNotice({ ok: true, text: success })
    } catch (err) {
      setNotice({ ok: false, text: err instanceof Error ? err.message : 'Não foi possível concluir. Tente de novo.' })
    } finally {
      setBusy(false)
    }
  }

  async function post(url: string, success: string) {
    setBusy(true)
    setNotice(null)
    try {
      await api(url, { method: 'POST' })
      setNotice({ ok: true, text: success })
    } catch (err) {
      setNotice({ ok: false, text: err instanceof Error ? err.message : 'Não foi possível concluir. Tente de novo.' })
    } finally {
      setBusy(false)
    }
  }

  const subscribeUrl = ntfy.topic ? `${ntfy.server}/${ntfy.topic}` : ''

  return (
    <section className="settings-card" aria-label="Avisos no celular (ntfy)">
      <h2>Avisos no celular (ntfy)</h2>
      <p className="settings-hint ml-first">
        Os donos instalam o app <strong>ntfy</strong> no iPhone (App Store), tocam em "+" e assinam o tópico abaixo.
        Urgentes chegam na hora (atrasado, cancelado, despacho hoje ou amanhã); o resto vai no resumo diário. Os avisos
        levam só pedido, produto, quantidade e prazo, sem dados do comprador.
      </p>
      {!ntfy.topic ? (
        <div className="settings-actions">
          <button type="button" className="primary" disabled={busy} onClick={() => void put({ enabled: true }, 'Tópico criado. Assine no app.')}>
            Criar tópico e ligar avisos
          </button>
        </div>
      ) : (
        <>
          <div className="settings-row">
            <span className="settings-label">Avisos</span>
            <span className="settings-value">
              <label className="ml-inline">
                <input
                  type="checkbox"
                  checked={ntfy.enabled}
                  disabled={busy}
                  onChange={(event) => void put({ enabled: event.target.checked })}
                />
                {ntfy.enabled ? 'Ligados' : 'Desligados'}
              </label>
            </span>
          </div>
          <div className="settings-row">
            <span className="settings-label">Servidor</span>
            <span className="settings-value">{ntfy.server}</span>
          </div>
          <div className="settings-row">
            <span className="settings-label">Tópico (assinar no app)</span>
            <span className="settings-value ml-topic">
              <code>{ntfy.topic}</code>
              <button
                type="button"
                className="ghost"
                onClick={() => void navigator.clipboard?.writeText(ntfy.topic).then(() => setNotice({ ok: true, text: 'Tópico copiado.' }))}
              >
                Copiar
              </button>
            </span>
          </div>
          <div className="settings-row">
            <span className="settings-label">Resumo diário</span>
            <span className="settings-value">
              <select value={ntfy.digestHour} disabled={busy} onChange={(event) => void put({ digestHour: Number(event.target.value) }, 'Horário salvo.')}>
                {Array.from({ length: 24 }, (_, hour) => (
                  <option key={hour} value={hour}>
                    {String(hour).padStart(2, '0')}:00
                  </option>
                ))}
              </select>
            </span>
          </div>
          <p className="settings-hint">
            O nome do tópico funciona como senha: quem souber o nome lê os avisos. Não publique em lugar nenhum. Se
            vazar, gere outro e peça para os donos assinarem de novo. O resumo só sai com o PC ligado; se ele estava
            desligado no horário, sai quando o ERP abrir. Endereço para assinar: <code>{subscribeUrl}</code>
          </p>
          <div className="settings-actions">
            <button type="button" className="primary" disabled={busy} onClick={() => void post('/api/notifications/ntfy/test', 'Teste enviado. Confira os celulares.')}>
              Enviar teste
            </button>
            <button type="button" className="ghost" disabled={busy} onClick={() => void post('/api/notifications/ntfy/digest', 'Resumo enviado agora.')}>
              Enviar resumo agora
            </button>
            <button
              type="button"
              className="ghost"
              disabled={busy}
              onClick={() => {
                if (window.confirm('Gerar um tópico novo? Os celulares vão parar de receber até assinarem o novo.')) {
                  void put({ newTopic: true }, 'Tópico novo gerado. Peça para os donos assinarem.')
                }
              }}
            >
              Gerar tópico novo
            </button>
          </div>
        </>
      )}
      {notice && <p className={`ml-notice ${notice.ok ? 'ok' : 'error'}`}>{notice.text}</p>}
    </section>
  )
}

/* ------------------------------------------------------------------ *
 * Aviso de e-mail de venda (Gmail somente leitura → ntfy)
 * ------------------------------------------------------------------ */

type GmailSettings = {
  clientId: string
  hasClientSecret: boolean
  redirectUri: string
  defaultRedirectUri: string
  connected: boolean
  account: string | null
  enabled: boolean
  intervalMinutes: number
  lastCheckAt: number | null
  lastCheckError: string | null
  lastCheckFound: number | null
  lastCheckSuspicious: number | null
  nextCheckAt: number | null
  pending: number
  ntfyReady: boolean
}

type GmailSummary = { checked: number; found: number; notified: number; suspicious: number; pending: number }

function GmailCard({ ntfyOn }: { ntfyOn: boolean }) {
  const [settings, setSettings] = useState<GmailSettings | null>(null)
  const [form, setForm] = useState({ clientId: '', clientSecret: '', redirectUri: '' })
  const [authUrl, setAuthUrl] = useState('')
  const [returned, setReturned] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)

  const load = useCallback(async () => {
    const data = await api<GmailSettings>('/api/gmail/settings')
    setSettings(data)
    setForm({ clientId: data.clientId, clientSecret: '', redirectUri: data.redirectUri || data.defaultRedirectUri })
  }, [])

  useEffect(() => {
    void load().catch((err) => setNotice({ ok: false, text: String(err.message || err) }))
  }, [load])

  // A conexão pode terminar em outra aba (página de retorno do ERP): recarrega ao voltar.
  useEffect(() => {
    if (!authUrl) return
    const onFocus = () => void load().then(() => undefined).catch(() => undefined)
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [authUrl, load])

  async function run<T>(action: () => Promise<T>, success?: (result: T) => string) {
    setBusy(true)
    setNotice(null)
    try {
      const result = await action()
      if (success) setNotice({ ok: true, text: success(result) })
      return result
    } catch (err) {
      setNotice({ ok: false, text: err instanceof Error ? err.message : 'Não foi possível concluir. Tente de novo.' })
      return null
    } finally {
      setBusy(false)
    }
  }

  async function put(body: Record<string, unknown>, success?: string) {
    const data = await run(
      () => api<GmailSettings>('/api/gmail/settings', { method: 'PUT', body: JSON.stringify(body) }),
      success ? () => success : undefined,
    )
    if (data) setSettings(data)
    return data
  }

  async function saveApp() {
    const body: Record<string, string> = { clientId: form.clientId.trim(), redirectUri: form.redirectUri.trim() }
    if (form.clientSecret.trim()) body.clientSecret = form.clientSecret.trim()
    if (await put(body, 'Dados do cliente do Google salvos.')) setForm((previous) => ({ ...previous, clientSecret: '' }))
  }

  async function startConnect() {
    const data = await run(() => api<{ url: string }>('/api/gmail/oauth/start', { method: 'POST' }))
    if (data) {
      setAuthUrl(data.url)
      window.open(data.url, '_blank', 'noopener')
    }
  }

  async function finishConnect() {
    const data = await run(
      () => api<GmailSettings>('/api/gmail/oauth/exchange', { method: 'POST', body: JSON.stringify({ code: returned }) }),
      (result) => `Gmail ${result.account || ''} conectado. Só e-mails que chegarem a partir de agora geram aviso.`,
    )
    if (data) {
      setSettings(data)
      setAuthUrl('')
      setReturned('')
    }
  }

  async function checkNow() {
    await run(
      () => api<{ summary: GmailSummary; settings: GmailSettings }>('/api/gmail/check', { method: 'POST' }),
      (result) => {
        setSettings(result.settings)
        const s = result.summary
        if (!s.found) return `Verificado: ${plural(s.checked, 'e-mail novo', 'e-mails novos')} na caixa, nenhum de venda.`
        return `Verificado: ${plural(s.found, 'e-mail', 'e-mails')} de venda${s.notified ? ', aviso enviado.' : '. O aviso ficou pendente.'}`
      },
    )
  }

  async function disconnect() {
    if (!window.confirm('Desconectar o Gmail? O ERP para de olhar a caixa e o Google revoga o acesso.')) return
    const data = await run(() => api<GmailSettings>('/api/gmail/disconnect', { method: 'POST' }), () => 'Gmail desconectado.')
    if (data) setSettings(data)
  }

  if (!settings) {
    return (
      <section className="settings-card" aria-label="Aviso de e-mail de venda">
        <h2>Aviso de e-mail de venda (Gmail)</h2>
        {notice ? <p className="ml-notice error">{notice.text}</p> : <p className="settings-hint">Carregando…</p>}
      </section>
    )
  }

  return (
    <section className="settings-card" aria-label="Aviso de e-mail de venda">
      <h2>Aviso de e-mail de venda (Gmail)</h2>
      <p className="settings-hint ml-first">
        O ERP olha a caixa do Gmail e, quando chega um e-mail de venda do Mercado Livre, manda pelo ntfy só a frase
        "Chegou um e-mail de venda do Mercado Livre". A permissão é somente leitura de cabeçalhos (remetente e assunto):
        o Google não entrega o corpo nem anexos. E-mail que não passa na verificação de autenticidade do Gmail é
        ignorado (golpe comum contra vendedores).
      </p>
      {!ntfyOn && <p className="ml-notice error">Ligue os avisos do ntfy no quadro acima para receber no celular.</p>}
      {settings.connected ? (
        <>
          <div className="settings-row">
            <span className="settings-label">Conta</span>
            <span className="settings-value">
              <span className="pill paid">Conectada</span> {settings.account}
            </span>
          </div>
          <div className="settings-row">
            <span className="settings-label">Verificação automática</span>
            <span className="settings-value">
              <label className="ml-inline">
                <input type="checkbox" checked={settings.enabled} disabled={busy} onChange={(event) => void put({ enabled: event.target.checked })} />
                {settings.enabled ? 'Ligada' : 'Desligada'}
              </label>
            </span>
          </div>
          <div className="settings-row">
            <span className="settings-label">Intervalo</span>
            <span className="settings-value">
              <select value={settings.intervalMinutes} disabled={busy} onChange={(event) => void put({ intervalMinutes: Number(event.target.value) }, 'Intervalo salvo.')}>
                {INTERVALS.map((item) => (
                  <option key={item.minutes} value={item.minutes}>
                    {item.label}
                  </option>
                ))}
              </select>
            </span>
          </div>
          <div className="settings-row">
            <span className="settings-label">Última verificação</span>
            <span className="settings-value">
              {when(settings.lastCheckAt)}
              {settings.nextCheckAt ? ` · próxima ${when(settings.nextCheckAt)}` : ''}
            </span>
          </div>
          {settings.lastCheckError && <p className="ml-notice error">{settings.lastCheckError}</p>}
          {!!settings.lastCheckSuspicious && (
            <p className="ml-notice error">
              {plural(
                settings.lastCheckSuspicious,
                'e-mail com cara de venda do Mercado Livre falhou na verificação de autenticidade e foi ignorado',
                'e-mails com cara de venda do Mercado Livre falharam na verificação de autenticidade e foram ignorados',
              )}
              . Não clique em links desses e-mails; confira as vendas no app do Mercado Livre.
            </p>
          )}
          <div className="settings-actions">
            <button type="button" className="primary" disabled={busy} onClick={() => void checkNow()}>
              {busy ? 'Verificando…' : 'Verificar agora'}
            </button>
            <button type="button" className="ghost" disabled={busy} onClick={() => void disconnect()}>
              Desconectar
            </button>
          </div>
        </>
      ) : (
        <>
          {settings.lastCheckError && <p className="ml-notice error">{settings.lastCheckError}</p>}
          <p className="settings-hint">
            No Google Cloud Console: crie um projeto, ative a Gmail API, configure a tela de consentimento (Externo, com
            o seu e-mail como usuário de teste) e crie um ID do cliente OAuth do tipo "Aplicativo da Web" com a URL de
            retorno abaixo. Copie o ID e a chave secreta para cá.
          </p>
          <label className="field">
            <span>ID do cliente (termina com .apps.googleusercontent.com)</span>
            <input value={form.clientId} spellCheck={false} onChange={(event) => setForm((previous) => ({ ...previous, clientId: event.target.value }))} />
          </label>
          <label className="field">
            <span>Chave secreta do cliente{settings.hasClientSecret ? ' · já salva, deixe vazio para manter' : ''}</span>
            <input type="password" autoComplete="off" value={form.clientSecret} onChange={(event) => setForm((previous) => ({ ...previous, clientSecret: event.target.value }))} />
          </label>
          <label className="field">
            <span>URL de retorno (cadastre igual no Google)</span>
            <input value={form.redirectUri} spellCheck={false} onChange={(event) => setForm((previous) => ({ ...previous, redirectUri: event.target.value }))} />
          </label>
          <div className="settings-actions">
            <button type="button" className="ghost" disabled={busy} onClick={() => void saveApp()}>
              Salvar dados do cliente
            </button>
            <button
              type="button"
              className="primary"
              disabled={busy || !settings.clientId || !settings.hasClientSecret || !settings.redirectUri}
              onClick={() => void startConnect()}
            >
              Conectar Gmail
            </button>
          </div>
          {authUrl && (
            <div className="ml-connect">
              <p>
                Uma aba do Google abriu. Entre com o Gmail que recebe os e-mails de venda e autorize. Se o ERP estiver
                aberto neste PC, a conexão termina sozinha. Se a página de retorno não carregar, copie o endereço inteiro
                da barra e cole aqui:
              </p>
              <label className="field">
                <span>Endereço da página de retorno</span>
                <input value={returned} spellCheck={false} placeholder="http://localhost:3000/api/gmail/callback?code=…&state=…" onChange={(event) => setReturned(event.target.value)} />
              </label>
              <div className="settings-actions">
                <a className="ghost ml-link" href={authUrl} target="_blank" rel="noreferrer">
                  Abrir a autorização de novo
                </a>
                <button type="button" className="primary" disabled={busy || !returned.trim()} onClick={() => void finishConnect()}>
                  Concluir conexão
                </button>
              </div>
            </div>
          )}
        </>
      )}
      {notice && <p className={`ml-notice ${notice.ok ? 'ok' : 'error'}`}>{notice.text}</p>}
    </section>
  )
}

/* ------------------------------------------------------------------ *
 * Vínculos anúncio → produto
 * ------------------------------------------------------------------ */

function LinksCard() {
  const [links, setLinks] = useState<Link[]>([])
  const [unlinked, setUnlinked] = useState<Unlinked[]>([])
  const [products, setProducts] = useState<ProductOption[]>([])
  const [draft, setDraft] = useState({ itemId: '', variationId: '', productId: '', pieces: '1', title: '' })
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    const [linkData, productData] = await Promise.all([
      api<{ links: Link[]; unlinked: Unlinked[] }>('/api/mercadolivre/links'),
      api<{ products: ProductOption[] }>('/api/products'),
    ])
    setLinks(linkData.links)
    setUnlinked(linkData.unlinked)
    setProducts(productData.products)
  }, [])

  useEffect(() => {
    void load().catch(() => undefined)
  }, [load])

  async function save() {
    setBusy(true)
    setNotice(null)
    try {
      const result = await api<{ jobsUpdated: number }>('/api/mercadolivre/links', {
        method: 'PUT',
        body: JSON.stringify({
          itemId: draft.itemId.trim(),
          variationId: draft.variationId,
          productId: draft.productId,
          piecesPerUnit: toNumber(draft.pieces) || 1,
          title: draft.title || null,
        }),
      })
      setNotice({
        ok: true,
        text: result.jobsUpdated
          ? `Vínculo salvo. ${plural(result.jobsUpdated, 'job em aberto recebeu', 'jobs em aberto receberam')} a ficha do produto.`
          : 'Vínculo salvo. Vale para os próximos pedidos.',
      })
      setDraft({ itemId: '', variationId: '', productId: '', pieces: '1', title: '' })
      await load()
    } catch (err) {
      setNotice({ ok: false, text: err instanceof Error ? err.message : 'Não foi possível concluir. Tente de novo.' })
    } finally {
      setBusy(false)
    }
  }

  async function remove(link: Link) {
    if (!window.confirm(`Remover o vínculo de ${link.itemId}? Jobs já criados não mudam.`)) return
    await api('/api/mercadolivre/links', {
      method: 'DELETE',
      body: JSON.stringify({ itemId: link.itemId, variationId: link.variationId }),
    })
    await load()
  }

  return (
    <section className="settings-card" aria-label="Anúncios vinculados a produtos">
      <h2>Anúncios × produtos</h2>
      <p className="settings-hint ml-first">
        O vínculo diz qual produto do catálogo cada anúncio vende, para o job nascer com filamento, gramas, horas e ficha.
        Se o SKU do anúncio for igual ao SKU do produto, o ERP vincula sozinho.
      </p>
      {unlinked.length > 0 && (
        <>
          <h2>Esperando vínculo</h2>
          <ul className="ml-list">
            {unlinked.map((item) => (
              <li key={`${item.itemId}-${item.variationId}`}>
                <span>
                  <code>{item.itemId}</code>
                  {item.variationId ? ` · variação ${item.variationId}` : ''} · {item.title} · {plural(item.jobs, 'job', 'jobs')}
                </span>
                <button
                  type="button"
                  className="ghost"
                  onClick={() =>
                    setDraft({ itemId: item.itemId, variationId: item.variationId, productId: '', pieces: '1', title: item.title })
                  }
                >
                  Vincular
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      <div className="ml-link-form">
        <label className="field">
          <span>Anúncio (MLB…)</span>
          <input value={draft.itemId} spellCheck={false} onChange={(event) => setDraft({ ...draft, itemId: event.target.value })} />
        </label>
        <label className="field">
          <span>Produto do catálogo</span>
          <select value={draft.productId} onChange={(event) => setDraft({ ...draft, productId: event.target.value })}>
            <option value="">Escolha…</option>
            {products.map((product) => (
              <option key={product.id} value={product.id}>
                {product.name}
                {product.sku ? ` (${product.sku})` : ''}
              </option>
            ))}
          </select>
        </label>
        <label className="field ml-pieces">
          <span>Peças por venda</span>
          <input value={draft.pieces} inputMode="decimal" onChange={(event) => setDraft({ ...draft, pieces: event.target.value })} />
        </label>
      </div>
      {draft.variationId && <p className="settings-hint">Variação {draft.variationId}</p>}
      <div className="settings-actions">
        <button type="button" className="primary" disabled={busy || !draft.itemId || !draft.productId} onClick={() => void save()}>
          Salvar vínculo
        </button>
      </div>
      {notice && <p className={`ml-notice ${notice.ok ? 'ok' : 'error'}`}>{notice.text}</p>}
      {links.length > 0 && (
        <>
          <h2>Vínculos salvos</h2>
          <ul className="ml-list">
            {links.map((link) => (
              <li key={`${link.itemId}-${link.variationId}`}>
                <span>
                  <code>{link.itemId}</code>
                  {link.variationId ? ` · var. ${link.variationId}` : ''} → {link.productName || 'produto removido'} ·{' '}
                  {plural(link.piecesPerUnit, 'peça', 'peças')}
                  {link.source === 'sku' ? ' · pelo SKU' : ''}
                </span>
                <button type="button" className="ghost" onClick={() => void remove(link)}>
                  Remover
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  )
}
