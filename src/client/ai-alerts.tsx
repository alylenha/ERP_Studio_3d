// Alertas de pontos críticos (sino no topo) e configuração da IA (aba
// "IA e alertas" em Configurações).
//
// Os alertas são calculados pelo servidor do ERP, sem IA. A análise por IA
// (Google Gemini ou outro provedor) é opcional, começa desligada e só roda
// quando o usuário aperta "Analisar com IA".
import { useCallback, useEffect, useRef, useState } from 'react'
import { decimal, plural } from './number'
import './ai-alerts.css'

type Severity = 'critical' | 'warning'
type Area = 'financeiro' | 'estoque' | 'operacoes'

export type ErpAlert = {
  id: string
  area: Area
  severity: Severity
  title: string
  detail: string
  items: string[]
  more: number
  module: string | null
}

type AlertsResponse = {
  alerts: ErpAlert[]
  counts: { critical: number; warning: number }
  generatedAt: number
  aiEnabled: boolean
}

type Analysis = { analysis: string; model: string; sent: string; generatedAt: number }

type Settings = {
  preset: string
  transport: 'server' | 'browser'
  baseUrl: string
  model: string
  hasKey: boolean
  configured: boolean
  alertsAi: boolean
}

export const GOOGLE_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai'
export const GOOGLE_DEFAULT_MODEL = 'gemini-3.8-flash'

const PRESETS: { id: string; label: string; hint: string; baseUrl: string; model: string }[] = [
  { id: 'google', label: 'Google Gemini', hint: 'Cloud', baseUrl: GOOGLE_BASE_URL, model: GOOGLE_DEFAULT_MODEL },
  { id: 'ollama', label: 'Ollama', hint: 'Local', baseUrl: 'http://localhost:11434/v1', model: 'llama3.1' },
  { id: 'lmstudio', label: 'LM Studio', hint: 'Local', baseUrl: 'http://localhost:1234/v1', model: 'local-model' },
  { id: 'openai', label: 'OpenAI', hint: 'Cloud', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  { id: 'custom', label: 'Outro', hint: 'Compatível com OpenAI', baseUrl: '', model: '' },
]

const AREA_LABEL: Record<Area, string> = {
  financeiro: 'Financeiro',
  estoque: 'Estoque',
  operacoes: 'Operações',
}

const MODULE_LABEL: Record<string, string> = {
  financeiro: 'Abrir Financeiro',
  inventory: 'Abrir Estoque',
  production: 'Abrir Produção',
}

const REFRESH_MS = 5 * 60 * 1000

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

const clock = (stamp: number) =>
  new Date(stamp).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })

function BellIcon({ size = 15 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 22a2.5 2.5 0 0 0 2.45-2h-4.9A2.5 2.5 0 0 0 12 22Zm7-6V11a7 7 0 0 0-5.5-6.84V3.5a1.5 1.5 0 0 0-3 0v.66A7 7 0 0 0 5 11v5l-1.7 1.7A1 1 0 0 0 4 19.4h16a1 1 0 0 0 .7-1.7Z" />
    </svg>
  )
}

function Markdown({ text }: { text: string }) {
  return (
    <div className="alerts-md">
      {text.split('\n').map((line, index) => {
        const trimmed = line.trim()
        if (!trimmed) return null
        const heading = /^#{1,4}\s+/.test(trimmed)
        const clean = heading ? trimmed.replace(/^#{1,4}\s+/, '') : line
        const isList = /^([-*•]\s|\d+\.\s)/.test(trimmed)
        return (
          <p key={index} className={heading ? 'alerts-md-h' : isList ? 'alerts-md-li' : undefined}>
            {clean.split(/(\*\*[^*]+\*\*)/g).map((part, partIndex) =>
              part.startsWith('**') && part.endsWith('**') && part.length > 4 ? (
                <strong key={partIndex}>{part.slice(2, -2)}</strong>
              ) : (
                part
              ),
            )}
          </p>
        )
      })}
    </div>
  )
}

/* ------------------------------------------------------------------ *
 * Sino de alertas (topo do ERP)
 * ------------------------------------------------------------------ */

export function AlertsBell({
  onNavigate,
  onOpenSettings,
}: {
  onNavigate?: (module: string) => void
  onOpenSettings?: () => void
}) {
  const [open, setOpen] = useState(false)
  const [data, setData] = useState<AlertsResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [analysis, setAnalysis] = useState<Analysis | null>(null)
  const [analyzing, setAnalyzing] = useState(false)
  const [analysisError, setAnalysisError] = useState('')
  const rootRef = useRef<HTMLDivElement>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      setData(await api<AlertsResponse>('/api/ai/alerts'))
      setError('')
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Não foi possível carregar os alertas.')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
    const timer = window.setInterval(() => void load(), REFRESH_MS)
    return () => window.clearInterval(timer)
  }, [load])

  useEffect(() => {
    if (!open) return
    void load()
    const onKey = (event: KeyboardEvent) => event.key === 'Escape' && setOpen(false)
    const onClick = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false)
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('mousedown', onClick)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('mousedown', onClick)
    }
  }, [open, load])

  const analyze = async () => {
    setAnalyzing(true)
    setAnalysisError('')
    try {
      setAnalysis(await api<Analysis>('/api/ai/alerts/analyze', { method: 'POST', body: '{}' }))
    } catch (failure) {
      setAnalysisError(failure instanceof Error ? failure.message : 'A análise falhou.')
    } finally {
      setAnalyzing(false)
    }
  }

  const critical = data?.counts.critical ?? 0
  const warning = data?.counts.warning ?? 0
  const total = critical + warning
  const label = total
    ? `${plural(total, 'alerta', 'alertas')}: ${plural(critical, 'crítico', 'críticos')}, ${warning} de atenção`
    : 'Alertas: nada crítico'

  return (
    <div className="alerts-root" ref={rootRef}>
      <button
        type="button"
        className={`icon-btn alerts-bell${open ? ' on' : ''}`}
        title={label}
        aria-label={label}
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <BellIcon />
        {total > 0 && (
          <em className={`alerts-badge ${critical ? 'critical' : 'warning'}`} aria-hidden="true">
            {total > 9 ? '9+' : total}
          </em>
        )}
      </button>

      {open && (
        <section className="alerts-panel" role="dialog" aria-label="Alertas do ERP">
          <header className="alerts-head">
            <div>
              <h3>Pontos críticos</h3>
              <p>
                {data
                  ? total
                    ? `${plural(critical, 'crítico', 'críticos')} · ${warning} de atenção · atualizado às ${clock(data.generatedAt)}`
                    : `Nada crítico agora · atualizado às ${clock(data.generatedAt)}`
                  : 'Carregando…'}
              </p>
            </div>
            <button type="button" className="ghost" onClick={() => void load()} disabled={loading}>
              {loading ? 'Atualizando…' : 'Atualizar'}
            </button>
          </header>

          <div className="alerts-body">
            {error && (
              <p className="alerts-error" role="alert">
                {error}
              </p>
            )}

            <div className="alerts-ai">
              {data?.aiEnabled ? (
                <>
                  <button type="button" className="primary" onClick={() => void analyze()} disabled={analyzing}>
                    {analyzing ? 'Analisando…' : analysis ? 'Analisar de novo' : 'Analisar com IA'}
                  </button>
                  <small>Envia só a lista abaixo (sem nomes de clientes) ao provedor de IA configurado.</small>
                </>
              ) : (
                <small>
                  Análise por IA desligada.{' '}
                  {onOpenSettings ? (
                    <button type="button" className="alerts-link" onClick={() => { setOpen(false); onOpenSettings() }}>
                      Ligar em Configurações › IA e alertas
                    </button>
                  ) : (
                    'Ligue em Configurações › IA e alertas.'
                  )}
                </small>
              )}
            </div>
            {analysisError && (
              <p className="alerts-error" role="alert">
                {analysisError}
              </p>
            )}
            {analysis && (
              <div className="alerts-analysis">
                <Markdown text={analysis.analysis} />
                <details>
                  <summary>
                    O que foi enviado · {analysis.model} · {clock(analysis.generatedAt)}
                  </summary>
                  <pre>{analysis.sent}</pre>
                </details>
              </div>
            )}

            {data && !data.alerts.length && (
              <p className="alerts-empty">Estoque, financeiro e produção sem pontos críticos.</p>
            )}

            {data?.alerts.map((alert) => (
              <article key={alert.id} className={`alerts-card ${alert.severity}`}>
                <div className="alerts-card-top">
                  <span className="alerts-tag">{AREA_LABEL[alert.area]}</span>
                  <span className={`alerts-sev ${alert.severity}`}>
                    {alert.severity === 'critical' ? 'Crítico' : 'Atenção'}
                  </span>
                </div>
                <h4>{alert.title}</h4>
                <p>{alert.detail}</p>
                {alert.items.length > 0 && (
                  <ul>
                    {alert.items.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                    {alert.more > 0 && <li className="alerts-more">e mais {alert.more}</li>}
                  </ul>
                )}
                {alert.module && onNavigate && (
                  <button
                    type="button"
                    className="alerts-link"
                    onClick={() => {
                      setOpen(false)
                      onNavigate(alert.module!)
                    }}
                  >
                    {MODULE_LABEL[alert.module] ?? 'Abrir'} →
                  </button>
                )}
              </article>
            ))}
          </div>
        </section>
      )}
    </div>
  )
}

/* ------------------------------------------------------------------ *
 * Aba "IA e alertas" em Configurações
 * ------------------------------------------------------------------ */

export function AiSettingsPanel() {
  const [form, setForm] = useState<Settings | null>(null)
  const [keyDraft, setKeyDraft] = useState('')
  const [busy, setBusy] = useState<'idle' | 'saving' | 'testing'>('idle')
  const [message, setMessage] = useState<{ tone: 'ok' | 'fail'; text: string } | null>(null)

  useEffect(() => {
    let live = true
    void api<{ settings: Settings }>('/api/ai/settings')
      .then((result) => {
        if (!live) return
        const settings = result.settings
        // Sem nada salvo ainda, a sugestão é o Google Gemini.
        setForm(
          settings.configured
            ? settings
            : { ...settings, preset: 'google', transport: 'server', baseUrl: GOOGLE_BASE_URL, model: GOOGLE_DEFAULT_MODEL },
        )
      })
      .catch((failure) => live && setMessage({ tone: 'fail', text: String(failure.message ?? failure) }))
    return () => {
      live = false
    }
  }, [])

  if (!form) {
    return <div className="ai-settings-panel">{message ? <p className="alerts-error">{message.text}</p> : 'Carregando…'}</div>
  }

  const update = (patch: Partial<Settings>) => setForm((previous) => (previous ? { ...previous, ...patch } : previous))
  const isGoogle = form.preset === 'google'

  const save = async (alsoTest: boolean, override?: Partial<Settings>) => {
    const next = { ...form, ...override }
    setBusy('saving')
    setMessage(null)
    try {
      const saved = await api<{ settings: Settings }>('/api/ai/settings', {
        method: 'PUT',
        body: JSON.stringify({
          preset: next.preset,
          transport: next.transport,
          baseUrl: next.baseUrl,
          model: next.model,
          alertsAi: next.alertsAi,
          ...(keyDraft.trim() ? { apiKey: keyDraft.trim() } : {}),
        }),
      })
      setForm(saved.settings)
      setKeyDraft('')
      if (!alsoTest) {
        setMessage({ tone: 'ok', text: 'Configuração salva.' })
        return
      }
      setBusy('testing')
      const result = await api<{ model: string; latencyMs: number }>('/api/ai/test', { method: 'POST', body: '{}' })
      setMessage({ tone: 'ok', text: `Conectado: ${result.model} respondeu em ${decimal(result.latencyMs / 1000, 1)} s.` })
    } catch (failure) {
      setMessage({ tone: 'fail', text: failure instanceof Error ? failure.message : 'Falhou.' })
    } finally {
      setBusy('idle')
    }
  }

  const removeKey = async () => {
    setBusy('saving')
    try {
      const saved = await api<{ settings: Settings }>('/api/ai/settings', {
        method: 'PUT',
        body: JSON.stringify({ ...form, clearKey: true, alertsAi: false }),
      })
      setForm(saved.settings)
      setMessage({ tone: 'ok', text: 'Chave removida e análise por IA desligada.' })
    } catch (failure) {
      setMessage({ tone: 'fail', text: failure instanceof Error ? failure.message : 'Falhou.' })
    } finally {
      setBusy('idle')
    }
  }

  return (
    <div className="ai-settings-panel">
      <section className="ai-settings-block">
        <h3>Provedor de IA</h3>
        <p className="ai-settings-hint">
          Usado pela análise de alertas e pelo assistente (botão ✦ no canto da tela). Para o Google, crie uma chave
          gratuita no Google AI Studio e cole abaixo.
        </p>
        <div className="ai-settings-presets">
          {PRESETS.map((preset) => (
            <button
              type="button"
              key={preset.id}
              className={form.preset === preset.id ? 'on' : undefined}
              onClick={() =>
                update({
                  preset: preset.id,
                  baseUrl: preset.baseUrl || form.baseUrl,
                  model: preset.model || form.model,
                  transport: preset.hint === 'Local' ? form.transport : 'server',
                })
              }
            >
              {preset.label}
              <small>{preset.hint}</small>
            </button>
          ))}
        </div>

        {!isGoogle && (
          <label className="field">
            <span>URL base (API compatível com OpenAI)</span>
            <input value={form.baseUrl} onChange={(event) => update({ baseUrl: event.target.value })} spellCheck={false} />
          </label>
        )}
        <label className="field">
          <span>Modelo</span>
          <input
            value={form.model}
            onChange={(event) => update({ model: event.target.value })}
            placeholder={isGoogle ? GOOGLE_DEFAULT_MODEL : 'llama3.1'}
            spellCheck={false}
          />
        </label>
        <label className="field">
          <span>{form.hasKey ? 'Chave de API: configurada ✓ (preencha só para trocar)' : 'Chave de API'}</span>
          <input
            type="password"
            value={keyDraft}
            onChange={(event) => setKeyDraft(event.target.value)}
            placeholder={form.hasKey ? '••••••••••••' : isGoogle ? 'Cole a chave do Google AI Studio' : 'Opcional para modelos locais'}
            autoComplete="off"
            spellCheck={false}
          />
        </label>
        <p className="ai-settings-hint">
          A chave fica cifrada no banco local do ERP e nunca volta para a tela. Ela não vai para o Git.
        </p>
      </section>

      <section className="ai-settings-block">
        <h3>Análise de alertas com IA</h3>
        <label className="ai-settings-toggle">
          <input
            type="checkbox"
            checked={form.alertsAi}
            onChange={(event) => update({ alertsAi: event.target.checked })}
          />
          <span>Permitir enviar a lista de alertas ao provedor para priorizar o dia</span>
        </label>
        <div className="ai-settings-hint ai-settings-privacy">
          <strong>O que sai do computador quando você aperta “Analisar com IA”:</strong> só o texto dos alertas
          (área, gravidade, título e resumo, com totais em R$, nomes de materiais e números de fatura). Nomes de
          clientes e fornecedores não vão. Nada é enviado sozinho em segundo plano: os alertas do sino são calculados
          aqui, sem IA. Pelos termos da API do Google, no uso gratuito o que é enviado pode ser usado pelo Google
          para melhorar os produtos dele; no uso pago, não.
        </div>
      </section>

      {message && (
        <p className={message.tone === 'fail' ? 'alerts-error' : 'ai-settings-ok'} role="status">
          {message.text}
        </p>
      )}
      <div className="ai-settings-actions">
        {form.hasKey && (
          <button type="button" className="ghost" onClick={() => void removeKey()} disabled={busy !== 'idle'}>
            Remover chave
          </button>
        )}
        <button type="button" className="ghost" onClick={() => void save(false)} disabled={busy !== 'idle'}>
          {busy === 'saving' ? 'Salvando…' : 'Salvar'}
        </button>
        <button type="button" className="primary" onClick={() => void save(true)} disabled={busy !== 'idle'}>
          {busy === 'testing' ? 'Testando…' : 'Salvar e testar'}
        </button>
      </div>
    </div>
  )
}
