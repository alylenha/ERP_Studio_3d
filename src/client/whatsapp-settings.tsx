// WhatsApp: painel de configuração (aba "WhatsApp" em Configurações) e a
// janela de envio usada no orçamento do CRM.
//
// Dois modos:
// - WhatsApp Web (padrão, gratuito): o ERP só monta o link
//   https://web.whatsapp.com/send?phone=...&text=... e a pessoa envia na própria conversa.
// - API oficial da Meta (WhatsApp Cloud API): o servidor envia. O token fica
//   cifrado no banco e nunca volta ao navegador. Todo envio pede confirmação.
// - OpenWA local (não oficial): o servidor envia por um gateway OpenWA neste
//   computador. Vai contra os termos do WhatsApp e pode bloquear o número; a
//   tela avisa isso e pede um número dedicado. Todo envio pede confirmação.
import { useEffect, useMemo, useState } from 'react'
import './whatsapp-settings.css'

export type WhatsAppProvider = 'web' | 'meta' | 'openwa'

export type WhatsAppSettings = {
  provider: WhatsAppProvider
  phoneNumberId: string | null
  businessAccountId: string | null
  apiVersion: string
  defaultCountryCode: string
  hasToken: boolean
  openwaUrl: string
  openwaSessionId: string | null
  hasOpenwaKey: boolean
  apiReady: boolean
  configured: boolean
}

export type WhatsAppTemplate = {
  id: string
  name: string
  body: string
  metaTemplateName: string | null
  language: string
  createdAt: number
  updatedAt: number
}

// Variáveis aceitas nos modelos. A ordem em que aparecem no texto é a ordem
// dos parâmetros {{1}}, {{2}}... enviados a um modelo aprovado na Meta.
export const WHATSAPP_VARIABLES: { key: string; label: string }[] = [
  { key: 'cliente', label: 'Nome do cliente' },
  { key: 'orcamento', label: 'Número do orçamento' },
  { key: 'total', label: 'Valor total' },
  { key: 'validade', label: 'Validade do orçamento' },
]

const SUGGESTED_TEMPLATES = [
  {
    name: 'Envio de orçamento',
    body: 'Olá, {cliente}! Aqui é da PatoBoia Studio. Segue o orçamento {orcamento}, no valor de {total}, válido até {validade}. Qualquer dúvida, é só responder por aqui.',
  },
  {
    name: 'Lembrete de validade',
    body: 'Oi, {cliente}! Passando para lembrar que o orçamento {orcamento} vale até {validade}. Quer seguir com a produção?',
  },
  {
    name: 'Pedido pronto',
    body: 'Oi, {cliente}! Seu pedido do orçamento {orcamento} está pronto. Como prefere receber?',
  },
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

// Mesma regra do servidor: 10 ou 11 dígitos (DDD + número) ganham o DDI;
// "+" ou "00" na frente já trazem o DDI.
export function whatsappDigits(phone: string | null | undefined, countryCode = '55'): string | null {
  const raw = (phone ?? '').trim()
  const hasCountry = raw.startsWith('+') || raw.startsWith('00')
  let digits = raw.replace(/\D/g, '').replace(/^00/, '')
  if (hasCountry) return digits.length >= 8 && digits.length <= 15 ? digits : null
  if (digits.length === 10 || digits.length === 11) digits = `${countryCode}${digits}`
  return digits.length >= 12 && digits.length <= 15 ? digits : null
}

export function whatsappWebLink(phone: string | null | undefined, message?: string, countryCode = '55') {
  const digits = whatsappDigits(phone, countryCode)
  if (!digits) return null
  const text = message?.trim() ? `&text=${encodeURIComponent(message.trim())}` : ''
  return `https://web.whatsapp.com/send?phone=${digits}${text}`
}

// Troca {variavel} pelo valor e devolve também os valores na ordem em que
// aparecem (parâmetros do modelo aprovado na Meta).
export function renderTemplate(body: string, values: Record<string, string>) {
  const ordered: string[] = []
  const text = body.replace(/\{(\w+)\}/g, (match, key: string) => {
    if (!(key in values)) return match
    ordered.push(values[key])
    return values[key]
  })
  return { text, ordered }
}

/* ------------------------------------------------------------------ *
 * Painel de configurações
 * ------------------------------------------------------------------ */

type SettingsForm = {
  provider: WhatsAppProvider
  phoneNumberId: string
  businessAccountId: string
  apiVersion: string
  defaultCountryCode: string
  openwaUrl: string
  openwaSessionId: string
}

const PROVIDER_LABEL: Record<WhatsAppProvider, string> = {
  web: 'WhatsApp Web',
  meta: 'API oficial da Meta',
  openwa: 'OpenWA (não oficial)',
}

const EMPTY_TEMPLATE = { id: '', name: '', body: '', metaTemplateName: '', language: 'pt_BR' }

export function WhatsAppSettingsPanel() {
  const [settings, setSettings] = useState<WhatsAppSettings | null>(null)
  const [form, setForm] = useState<SettingsForm>({
    provider: 'web',
    phoneNumberId: '',
    businessAccountId: '',
    apiVersion: 'v23.0',
    defaultCountryCode: '55',
    openwaUrl: 'http://localhost:2785',
    openwaSessionId: '',
  })
  const [token, setToken] = useState('')
  const [openwaKey, setOpenwaKey] = useState('')
  const [riskAccepted, setRiskAccepted] = useState(false)
  const [status, setStatus] = useState<{ tone: 'ok' | 'fail'; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [templates, setTemplates] = useState<WhatsAppTemplate[]>([])
  const [draft, setDraft] = useState<typeof EMPTY_TEMPLATE | null>(null)
  const [templateError, setTemplateError] = useState('')

  async function load() {
    const [settingsData, templateData] = await Promise.all([
      api<{ settings: WhatsAppSettings }>('/api/whatsapp/settings'),
      api<{ templates: WhatsAppTemplate[] }>('/api/whatsapp/templates'),
    ])
    setSettings(settingsData.settings)
    setForm({
      provider: settingsData.settings.provider,
      phoneNumberId: settingsData.settings.phoneNumberId ?? '',
      businessAccountId: settingsData.settings.businessAccountId ?? '',
      apiVersion: settingsData.settings.apiVersion,
      defaultCountryCode: settingsData.settings.defaultCountryCode,
      openwaUrl: settingsData.settings.openwaUrl || 'http://localhost:2785',
      openwaSessionId: settingsData.settings.openwaSessionId ?? '',
    })
    if (settingsData.settings.provider === 'openwa') setRiskAccepted(true)
    setTemplates(templateData.templates)
  }

  useEffect(() => {
    load().catch((failure: Error) => setStatus({ tone: 'fail', text: failure.message }))
  }, [])

  async function save(clearToken = false, clearOpenwaKey = false) {
    if (form.provider === 'openwa' && !riskAccepted) {
      setStatus({ tone: 'fail', text: 'Marque que entende o risco e que vai usar um número dedicado.' })
      return
    }
    setBusy(true)
    setStatus(null)
    try {
      const data = await api<{ settings: WhatsAppSettings }>('/api/whatsapp/settings', {
        method: 'PUT',
        body: JSON.stringify({
          ...form,
          accessToken: token || undefined,
          clearToken,
          openwaApiKey: openwaKey || undefined,
          clearOpenwaKey,
        }),
      })
      setSettings(data.settings)
      setToken('')
      setOpenwaKey('')
      setStatus({ tone: 'ok', text: 'Configuração salva.' })
    } catch (failure) {
      setStatus({ tone: 'fail', text: (failure as Error).message })
    } finally {
      setBusy(false)
    }
  }

  async function testConnection() {
    setBusy(true)
    setStatus(null)
    try {
      const data = await api<{
        provider?: string
        displayPhoneNumber?: string | null
        verifiedName?: string | null
        sessionStatus?: string | null
        ready?: boolean
        phone?: string | null
        pushName?: string | null
        restriction?: string | null
      }>('/api/whatsapp/test', { method: 'POST' })
      if (data.provider === 'openwa') {
        setStatus(
          data.ready
            ? {
                tone: 'ok',
                text: `OpenWA conectado: ${data.pushName ?? 'sessão'} (${data.phone ?? 'número não informado'}).`,
              }
            : {
                tone: 'fail',
                text: `O OpenWA respondeu, mas a sessão está "${data.sessionStatus ?? 'desconhecida'}"${
                  data.restriction ? ` (restrição: ${data.restriction})` : ''
                }. Abra o painel do OpenWA e leia o QR Code com o celular do número dedicado.`,
              },
        )
        return
      }
      setStatus({
        tone: 'ok',
        text: `Conectado: ${data.verifiedName ?? 'conta'} (${data.displayPhoneNumber ?? 'número sem nome'}).`,
      })
    } catch (failure) {
      setStatus({ tone: 'fail', text: (failure as Error).message })
    } finally {
      setBusy(false)
    }
  }

  async function saveTemplate() {
    if (!draft) return
    setTemplateError('')
    const payload = JSON.stringify({
      name: draft.name,
      body: draft.body,
      metaTemplateName: draft.metaTemplateName || null,
      language: draft.language || 'pt_BR',
    })
    try {
      if (draft.id) await api(`/api/whatsapp/templates/${draft.id}`, { method: 'PATCH', body: payload })
      else await api('/api/whatsapp/templates', { method: 'POST', body: payload })
      setDraft(null)
      await load()
    } catch (failure) {
      setTemplateError((failure as Error).message)
    }
  }

  async function removeTemplate(template: WhatsAppTemplate) {
    await api(`/api/whatsapp/templates/${template.id}`, { method: 'DELETE' })
    await load()
  }

  async function addSuggested() {
    for (const template of SUGGESTED_TEMPLATES)
      await api('/api/whatsapp/templates', { method: 'POST', body: JSON.stringify(template) })
    await load()
  }

  const preview = useMemo(
    () =>
      draft
        ? renderTemplate(draft.body, {
            cliente: 'Ana Souza',
            orcamento: 'ORC-0042',
            total: 'R$ 180,00',
            validade: '20/12/2026',
          }).text
        : '',
    [draft],
  )

  return (
    <div className="wa-settings">
      <section className="settings-card" aria-label="Conexão do WhatsApp">
        <h2>Conexão</h2>
        <div className="wa-providers" role="radiogroup" aria-label="Como enviar">
          <button
            type="button"
            role="radio"
            aria-checked={form.provider === 'web'}
            className={form.provider === 'web' ? 'wa-provider active' : 'wa-provider'}
            onClick={() => setForm((previous) => ({ ...previous, provider: 'web' }))}
          >
            <strong>WhatsApp Web</strong>
            <small>Gratuito. O ERP abre a conversa com a mensagem pronta e você aperta enviar.</small>
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={form.provider === 'meta'}
            className={form.provider === 'meta' ? 'wa-provider active' : 'wa-provider'}
            onClick={() => setForm((previous) => ({ ...previous, provider: 'meta' }))}
          >
            <strong>API oficial da Meta</strong>
            <small>O ERP envia direto. Precisa de conta WhatsApp Business na Meta; pode ter custo por conversa.</small>
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={form.provider === 'openwa'}
            className={form.provider === 'openwa' ? 'wa-provider wa-provider-risk active' : 'wa-provider wa-provider-risk'}
            onClick={() => setForm((previous) => ({ ...previous, provider: 'openwa' }))}
          >
            <strong>
              OpenWA local <span className="wa-risk-badge">Não oficial</span>
            </strong>
            <small>O ERP envia por um OpenWA rodando neste computador. Grátis, mas pode bloquear o número.</small>
          </button>
        </div>

        <label className="field">
          <span>DDI padrão (para números sem "+")</span>
          <input
            value={form.defaultCountryCode}
            inputMode="numeric"
            onChange={(event) => setForm((previous) => ({ ...previous, defaultCountryCode: event.target.value }))}
            placeholder="55"
          />
        </label>

        {form.provider === 'meta' && (
          <>
            <label className="field">
              <span>ID do número de telefone (Phone number ID)</span>
              <input
                value={form.phoneNumberId}
                inputMode="numeric"
                spellCheck={false}
                onChange={(event) => setForm((previous) => ({ ...previous, phoneNumberId: event.target.value }))}
                placeholder="Ex.: 123456789012345"
              />
            </label>
            <label className="field">
              <span>ID da conta WhatsApp Business (opcional)</span>
              <input
                value={form.businessAccountId}
                inputMode="numeric"
                spellCheck={false}
                onChange={(event) =>
                  setForm((previous) => ({ ...previous, businessAccountId: event.target.value }))
                }
                placeholder="WABA ID"
              />
            </label>
            <label className="field">
              <span>{settings?.hasToken ? 'Token de acesso (salvo; preencha só para trocar)' : 'Token de acesso'}</span>
              <input
                type="password"
                value={token}
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => setToken(event.target.value)}
                placeholder={settings?.hasToken ? '••••••••••••' : 'Token permanente do usuário do sistema'}
              />
            </label>
            <label className="field">
              <span>Versão da Graph API</span>
              <input
                value={form.apiVersion}
                spellCheck={false}
                onChange={(event) => setForm((previous) => ({ ...previous, apiVersion: event.target.value }))}
                placeholder="v23.0"
              />
            </label>
            <p className="settings-hint">
              Os dados ficam no Meta for Developers, em WhatsApp, Configuração da API. O token fica cifrado no
              banco deste computador e nunca volta para a tela. Fora da janela de 24 horas depois da última
              mensagem do cliente, a Meta só aceita modelos aprovados: preencha o nome do modelo na Meta abaixo.
            </p>
          </>
        )}

        {form.provider === 'openwa' && (
          <>
            <div className="wa-risk" role="alert">
              <strong>Canal não oficial, com risco de bloqueio do número.</strong>
              <p>
                O OpenWA automatiza o WhatsApp Web. Isso vai contra os termos de uso do WhatsApp, e o próprio
                projeto avisa que o número pode ser restringido ou banido a qualquer momento, sem volta pelo ERP.
              </p>
              <ul>
                <li>Use um número dedicado, que você aceite perder. Nunca o número principal da PatoBoia.</li>
                <li>Mande só para clientes que já falaram com você. Nada de disparo em massa.</li>
                <li>Mantenha o WhatsApp Web (link grátis) como plano B.</li>
              </ul>
              <label className="wa-risk-check">
                <input
                  type="checkbox"
                  checked={riskAccepted}
                  onChange={(event) => setRiskAccepted(event.target.checked)}
                />
                <span>Entendo o risco e vou usar um número dedicado.</span>
              </label>
            </div>
            <label className="field">
              <span>Endereço do OpenWA (só neste computador)</span>
              <input
                value={form.openwaUrl}
                spellCheck={false}
                onChange={(event) => setForm((previous) => ({ ...previous, openwaUrl: event.target.value }))}
                placeholder="http://localhost:2785"
              />
            </label>
            <label className="field">
              <span>ID da sessão no OpenWA</span>
              <input
                value={form.openwaSessionId}
                spellCheck={false}
                onChange={(event) => setForm((previous) => ({ ...previous, openwaSessionId: event.target.value }))}
                placeholder="Copie do painel do OpenWA, em Sessions"
              />
            </label>
            <label className="field">
              <span>{settings?.hasOpenwaKey ? 'Chave da API (salva; preencha só para trocar)' : 'Chave da API do OpenWA'}</span>
              <input
                type="password"
                value={openwaKey}
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => setOpenwaKey(event.target.value)}
                placeholder={settings?.hasOpenwaKey ? '••••••••••••' : 'Arquivo openwa\\data\\.api-key'}
              />
            </label>
            <p className="settings-hint">
              Abra o OpenWA com scripts\openwa\abrir-openwa.bat, na pasta do ERP. No painel (http://localhost:2785), crie
              uma sessão, leia o QR Code com o celular do número dedicado e copie o ID da sessão. A chave fica
              cifrada no banco deste computador e nunca volta para a tela.
            </p>
          </>
        )}

        {status && (
          <p className={status.tone === 'ok' ? 'wa-ok' : 'wa-error'} role="status">
            {status.text}
          </p>
        )}

        <div className="settings-actions wa-actions">
          {form.provider === 'meta' && settings?.hasToken && (
            <button type="button" className="ghost" disabled={busy} onClick={() => void save(true)}>
              Apagar token
            </button>
          )}
          {form.provider === 'openwa' && settings?.hasOpenwaKey && (
            <button type="button" className="ghost" disabled={busy} onClick={() => void save(false, true)}>
              Apagar chave
            </button>
          )}
          {form.provider !== 'web' && settings?.provider === form.provider && settings?.apiReady && (
            <button type="button" className="ghost" disabled={busy} onClick={() => void testConnection()}>
              Testar conexão
            </button>
          )}
          <button type="button" className="primary" disabled={busy} onClick={() => void save()}>
            {busy ? 'Salvando…' : 'Salvar'}
          </button>
        </div>
      </section>

      <section className="settings-card" aria-label="Modelos de mensagem">
        <h2>Modelos de mensagem</h2>
        <p className="settings-hint">
          Use as variáveis{' '}
          {WHATSAPP_VARIABLES.map((variable, index) => (
            <span key={variable.key}>
              {index > 0 && ', '}
              <code title={variable.label}>{`{${variable.key}}`}</code>
            </span>
          ))}
          . Elas são preenchidas com os dados do orçamento na hora de enviar.
        </p>

        {templates.length === 0 && !draft && (
          <div className="wa-empty">
            <p>Nenhum modelo ainda.</p>
            <button type="button" className="ghost" onClick={() => void addSuggested()}>
              Criar modelos sugeridos
            </button>
          </div>
        )}

        <ul className="wa-template-list">
          {templates.map((template) => (
            <li key={template.id} className="wa-template">
              <div>
                <strong>{template.name}</strong>
                {template.metaTemplateName && <em>Meta: {template.metaTemplateName}</em>}
                <p>{template.body}</p>
              </div>
              <div className="wa-template-actions">
                <button
                  type="button"
                  className="ghost"
                  onClick={() =>
                    setDraft({
                      id: template.id,
                      name: template.name,
                      body: template.body,
                      metaTemplateName: template.metaTemplateName ?? '',
                      language: template.language,
                    })
                  }
                >
                  Editar
                </button>
                <button type="button" className="ghost" onClick={() => void removeTemplate(template)}>
                  Excluir
                </button>
              </div>
            </li>
          ))}
        </ul>

        {draft ? (
          <div className="wa-template-form">
            <label className="field">
              <span>Nome do modelo</span>
              <input
                value={draft.name}
                onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                placeholder="Envio de orçamento"
              />
            </label>
            <label className="field">
              <span>Texto da mensagem</span>
              <textarea
                rows={5}
                value={draft.body}
                onChange={(event) => setDraft({ ...draft, body: event.target.value })}
                placeholder="Olá, {cliente}! Segue o orçamento {orcamento}..."
              />
            </label>
            <div className="wa-variable-chips">
              {WHATSAPP_VARIABLES.map((variable) => (
                <button
                  key={variable.key}
                  type="button"
                  className="wa-chip"
                  onClick={() => setDraft({ ...draft, body: `${draft.body}{${variable.key}}` })}
                >
                  + {variable.label}
                </button>
              ))}
            </div>
            <label className="field">
              <span>Nome do modelo aprovado na Meta (só para a API)</span>
              <input
                value={draft.metaTemplateName}
                spellCheck={false}
                onChange={(event) => setDraft({ ...draft, metaTemplateName: event.target.value })}
                placeholder="orcamento_enviado"
              />
            </label>
            <label className="field">
              <span>Idioma do modelo na Meta</span>
              <input
                value={draft.language}
                spellCheck={false}
                onChange={(event) => setDraft({ ...draft, language: event.target.value })}
                placeholder="pt_BR"
              />
            </label>
            {draft.body && (
              <div className="wa-preview" aria-label="Prévia">
                <small>Prévia com dados de exemplo</small>
                <p>{preview}</p>
              </div>
            )}
            {templateError && (
              <p className="wa-error" role="alert">
                {templateError}
              </p>
            )}
            <div className="settings-actions wa-actions">
              <button type="button" className="ghost" onClick={() => setDraft(null)}>
                Cancelar
              </button>
              <button type="button" className="primary" onClick={() => void saveTemplate()}>
                Salvar modelo
              </button>
            </div>
          </div>
        ) : (
          <div className="settings-actions wa-actions">
            <button type="button" className="ghost" onClick={() => setDraft({ ...EMPTY_TEMPLATE })}>
              + Novo modelo
            </button>
          </div>
        )}
      </section>
    </div>
  )
}

/* ------------------------------------------------------------------ *
 * Janela de envio (orçamento do CRM)
 * ------------------------------------------------------------------ */

export type WhatsAppComposerProps = {
  phone: string
  values: Record<string, string>
  quoteId?: string
  companyId?: string
  onClose: () => void
}

export function WhatsAppComposer({ phone, values, quoteId, companyId, onClose }: WhatsAppComposerProps) {
  const [settings, setSettings] = useState<WhatsAppSettings | null>(null)
  const [templates, setTemplates] = useState<WhatsAppTemplate[]>([])
  const [templateId, setTemplateId] = useState('')
  const [message, setMessage] = useState('')
  const [confirming, setConfirming] = useState(false)
  const [state, setState] = useState<{ tone: 'ok' | 'fail'; text: string } | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    Promise.all([
      api<{ settings: WhatsAppSettings }>('/api/whatsapp/settings'),
      api<{ templates: WhatsAppTemplate[] }>('/api/whatsapp/templates'),
    ])
      .then(([settingsData, templateData]) => {
        setSettings(settingsData.settings)
        setTemplates(templateData.templates)
        const first = templateData.templates[0]
        if (first) {
          setTemplateId(first.id)
          setMessage(renderTemplate(first.body, values).text)
        }
      })
      .catch(() => setSettings(null))
    // Carrega uma vez ao abrir a janela.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const template = templates.find((item) => item.id === templateId) ?? null
  const countryCode = settings?.defaultCountryCode ?? '55'
  const webLink = whatsappWebLink(phone, message, countryCode)
  const digits = whatsappDigits(phone, countryCode)
  const viaOpenwa = settings?.provider === 'openwa'
  const usesMetaTemplate = Boolean(settings?.provider === 'meta' && settings?.apiReady && template?.metaTemplateName)
  const channel = settings ? PROVIDER_LABEL[settings.provider] : 'API'

  function pickTemplate(id: string) {
    setTemplateId(id)
    setConfirming(false)
    const next = templates.find((item) => item.id === id)
    setMessage(next ? renderTemplate(next.body, values).text : '')
  }

  async function send() {
    setBusy(true)
    setState(null)
    try {
      await api('/api/whatsapp/send', {
        method: 'POST',
        body: JSON.stringify({
          to: phone,
          body: message,
          templateId: templateId || undefined,
          variables: template ? renderTemplate(template.body, values).ordered : [],
          quoteId,
          companyId,
          confirm: true,
        }),
      })
      setState({ tone: 'ok', text: 'Mensagem enviada pelo WhatsApp.' })
      setConfirming(false)
    } catch (failure) {
      setState({ tone: 'fail', text: (failure as Error).message })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="overlay" role="presentation" onClick={onClose}>
      <div className="modal wa-composer" role="dialog" aria-label="Mensagem no WhatsApp" onClick={(event) => event.stopPropagation()}>
        <div className="modal-head">
          <h2>Mensagem no WhatsApp</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Fechar">
            ×
          </button>
        </div>

        <p className="modal-hint">Para: {phone}{digits ? '' : ' (número sem DDD; corrija no cadastro do cliente)'}</p>

        <label className="field">
          <span>Modelo</span>
          <select value={templateId} onChange={(event) => pickTemplate(event.target.value)}>
            <option value="">Mensagem livre</option>
            {templates.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </label>

        <label className="field">
          <span>Mensagem</span>
          <textarea
            rows={6}
            value={message}
            readOnly={usesMetaTemplate}
            onChange={(event) => {
              setMessage(event.target.value)
              setConfirming(false)
            }}
          />
        </label>
        {usesMetaTemplate && (
          <p className="modal-hint">
            Pela API vai o modelo aprovado na Meta ({template?.metaTemplateName}); o texto acima é só a prévia.
          </p>
        )}
        {templates.length === 0 && (
          <p className="modal-hint">Crie modelos de mensagem em Configurações, aba WhatsApp.</p>
        )}

        {confirming && (
          <div className="wa-confirm" role="alert">
            Enviar esta mensagem agora para {phone} pelo canal {channel}? Depois de enviada não dá para desfazer.
            {viaOpenwa && ' Canal não oficial: envie só para quem já conversa com você.'}
          </div>
        )}
        {state && (
          <p className={state.tone === 'ok' ? 'wa-ok' : 'wa-error'} role="status">
            {state.text}
          </p>
        )}

        <div className="modal-foot">
          <button type="button" className="ghost" onClick={onClose}>
            Fechar
          </button>
          {webLink && (
            <a className="ghost wa-web-btn" href={webLink} target="_blank" rel="noopener noreferrer">
              Abrir no WhatsApp Web
            </a>
          )}
          {settings?.apiReady && digits &&
            (confirming ? (
              <button type="button" className="primary" disabled={busy} onClick={() => void send()}>
                {busy ? 'Enviando…' : 'Confirmar envio'}
              </button>
            ) : (
              <button
                type="button"
                className="primary"
                disabled={busy || (!message.trim() && !usesMetaTemplate)}
                onClick={() => setConfirming(true)}
              >
                {viaOpenwa ? 'Enviar pelo OpenWA' : 'Enviar pela API'}
              </button>
            ))}
        </div>
      </div>
    </div>
  )
}
