import { useEffect, useRef, useState } from 'react'

type ChatRole = 'user' | 'assistant'
type Message = { id: string; role: ChatRole; content: string }
type WireMessage = { role: ChatRole; content: string }

type Settings = {
  preset: string
  transport: 'server' | 'browser'
  baseUrl: string
  model: string
  hasKey: boolean
  configured: boolean
}

type SaveState = 'idle' | 'saving' | 'saved' | 'testing' | 'ok' | 'fail'

const PRESETS: {
  id: string
  label: string
  hint: string
  baseUrl: string
  model: string
}[] = [
  { id: 'ollama', label: 'Ollama', hint: 'Local', baseUrl: 'http://localhost:11434/v1', model: 'llama3.1' },
  { id: 'lmstudio', label: 'LM Studio', hint: 'Local', baseUrl: 'http://localhost:1234/v1', model: 'local-model' },
  { id: 'openai', label: 'OpenAI', hint: 'Cloud', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  {
    id: 'groq',
    label: 'Groq',
    hint: 'Cloud',
    baseUrl: 'https://api.groq.com/openai/v1',
    model: 'llama-3.3-70b-versatile',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    hint: 'Cloud',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'openai/gpt-4o-mini',
  },
  {
    id: 'google',
    label: 'Google Gemini',
    hint: 'Cloud',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model: 'gemini-3.8-flash',
  },
  { id: 'custom', label: 'Personalizado', hint: 'Compatível com OpenAI', baseUrl: '', model: '' },
]

const DEFAULT_SETTINGS: Settings = {
  preset: 'ollama',
  transport: 'server',
  baseUrl: 'http://localhost:11434/v1',
  model: 'llama3.1',
  hasKey: false,
  configured: false,
}

const SUGGESTIONS = [
  'Resumo da operação de hoje',
  'Quais faturas estão atrasadas?',
  'O que precisa repor no estoque?',
  'Como está a produção?',
]

const uid = () => Math.random().toString(36).slice(2)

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

function sseDelta(line: string): string {
  const trimmed = line.trim()
  if (!trimmed.startsWith('data:')) return ''
  const data = trimmed.slice(5).trim()
  if (!data || data === '[DONE]') return ''
  try {
    const parsed = JSON.parse(data)
    const delta =
      parsed?.choices?.[0]?.delta?.content ??
      parsed?.choices?.[0]?.message?.content ??
      parsed?.message?.content ??
      parsed?.response ??
      ''
    if (typeof delta === 'string') return delta
    if (Array.isArray(delta)) return delta.map((part: any) => part?.text ?? '').join('')
  } catch {
    // Partial JSON line; the next chunk completes it.
  }
  return ''
}

async function readPlainStream(response: Response, onText: (text: string) => void): Promise<void> {
  if (!response.body) throw new Error('O servidor não iniciou a resposta em streaming.')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    text += decoder.decode(value, { stream: true })
    onText(text)
  }
  text += decoder.decode()
  onText(text)
  if (!text.trim()) throw new Error('A LLM não devolveu texto. Confira se o modelo está carregado.')
}

/** Answer streamed by our Worker, which keeps the API key server-side. */
async function streamServer(
  history: WireMessage[],
  onText: (text: string) => void,
  signal: AbortSignal,
): Promise<void> {
  const response = await fetch('/api/ai/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: history }),
    signal,
  })
  if (!response.ok) {
    const raw = await response.text()
    let message = 'A requisição falhou. Tente novamente.'
    try {
      message = JSON.parse(raw).error || message
    } catch {
      // Keep the generic message.
    }
    throw new Error(message)
  }
  await readPlainStream(response, onText)
}

/** Answer streamed straight from a local LLM, read by this browser. */
async function streamBrowser(
  settings: Settings,
  history: WireMessage[],
  onText: (text: string) => void,
  signal: AbortSignal,
): Promise<void> {
  const built = await api<{ messages: { role: string; content: string }[] }>('/api/ai/context', {
    method: 'POST',
    body: JSON.stringify({ messages: history }),
    signal,
  })
  let response: Response
  try {
    response = await fetch(`${settings.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: settings.model,
        messages: built.messages,
        temperature: 0.2,
        max_tokens: 1000,
        stream: true,
      }),
      signal,
    })
  } catch {
    throw new Error(
      `Não foi possível conectar em ${settings.baseUrl} pelo navegador. Confira se a LLM local está rodando e libera CORS (no Ollama: OLLAMA_ORIGINS=*).`,
    )
  }
  if (!response.ok) {
    const raw = await response.text()
    throw new Error(`A LLM respondeu ${response.status}. ${raw.replace(/\s+/g, ' ').slice(0, 180)}`)
  }
  const contentType = response.headers.get('content-type') ?? ''
  if (contentType.includes('application/json') || !response.body) {
    // A provider that ignores `stream: true` answers once, at the end.
    const raw = await response.text()
    let parsed: any
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new Error('A LLM respondeu em um formato inesperado. A URL base deve terminar em /v1.')
    }
    const content = parsed?.choices?.[0]?.message?.content
    const text = typeof content === 'string' ? content : ''
    if (!text.trim()) throw new Error('A LLM não devolveu texto. Confira se o modelo está carregado.')
    onText(text.trim())
    return
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let text = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    let out = ''
    for (const line of lines) out += sseDelta(line)
    if (out) {
      text += out
      onText(text)
    }
  }
  if (buffer.trim()) {
    const tail = sseDelta(buffer)
    if (tail) {
      text += tail
      onText(text)
    }
  }
  if (!text.trim()) throw new Error('A LLM não devolveu texto. Confira se o modelo está carregado.')
}

function Spark({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 2.6l1.9 5.1a4 4 0 0 0 2.4 2.4l5.1 1.9-5.1 1.9a4 4 0 0 0-2.4 2.4L12 21.4l-1.9-5.1a4 4 0 0 0-2.4-2.4L2.6 12l5.1-1.9a4 4 0 0 0 2.4-2.4L12 2.6z" />
    </svg>
  )
}

function Gear({ size = 15 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Zm0 2a2 2 0 1 1 0 4 2 2 0 0 1 0-4Zm-1.6-8h3.2l.5 2.2 1.6.9 2.1-.8 1.6 2.8-1.6 1.6v1.8l1.6 1.6-1.6 2.8-2.1-.8-1.6.9-.5 2.2h-3.2l-.5-2.2-1.6-.9-2.1.8-1.6-2.8 1.6-1.6v-1.8L4.6 7.1l1.6-2.8 2.1.8 1.6-.9.5-2.2Z" />
    </svg>
  )
}

function Close({ size = 15 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M19 6.4 17.6 5 12 10.6 6.4 5 5 6.4 10.6 12 5 17.6 6.4 19 12 13.4 17.6 19 19 17.6 13.4 12 19 6.4Z" />
    </svg>
  )
}

function Stop({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M7 7h10v10H7z" />
    </svg>
  )
}

function Send({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M3 11.2 21 3l-8.2 18-2-7.1-7.8-2.7Zm3.6-.6 4.6 1.6 1.6 4.6 4-8.8-10.2 2.6Z" />
    </svg>
  )
}

function Rich({ text }: { text: string }) {
  return (
    <div className="ai-text">
      {text.split('\n').map((line, index) => {
        const trimmed = line.trim()
        const isList = trimmed.startsWith('- ') || trimmed.startsWith('• ') || /^\d+\.\s/.test(trimmed)
        return (
          <p key={index} className={isList ? 'ai-li' : undefined}>
            {line.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).map((part, partIndex) => {
              if (part.startsWith('**') && part.endsWith('**') && part.length > 4)
                return <strong key={partIndex}>{part.slice(2, -2)}</strong>
              if (part.startsWith('`') && part.endsWith('`') && part.length > 2)
                return <code key={partIndex}>{part.slice(1, -1)}</code>
              return part
            })}
          </p>
        )
      })}
    </div>
  )
}

export function AssistantDock({ enabled }: { enabled: boolean }) {
  const [open, setOpen] = useState(false)
  const [view, setView] = useState<'chat' | 'settings'>('chat')
  const [messages, setMessages] = useState<Message[]>([])
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [settings, setSettings] = useState<Settings | null>(null)
  const [form, setForm] = useState<Settings>(DEFAULT_SETTINGS)
  const [keyDraft, setKeyDraft] = useState('')
  const [saveState, setSaveState] = useState<SaveState>('idle')
  const [saveMessage, setSaveMessage] = useState('')
  const scrollRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const abortRef = useRef<AbortController | null>(null)

  useEffect(() => {
    if (!enabled) return
    let live = true
    void api<{ settings: Settings }>('/api/ai/settings')
      .then((result) => {
        if (!live) return
        setSettings(result.settings)
        setForm(result.settings)
      })
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [enabled])

  useEffect(() => {
    if (!open || view !== 'chat') return
    const node = scrollRef.current
    if (node) node.scrollTop = node.scrollHeight
  }, [messages, busy, open, view, error])

  useEffect(() => {
    if (open && view === 'chat') inputRef.current?.focus()
  }, [open, view])

  if (!enabled) return null

  const ready = Boolean(settings?.configured)
  const subtitle = settings
    ? ready
      ? `${settings.model} · ${settings.transport === 'browser' ? 'navegador' : 'servidor'}`
      : 'Conecte sua LLM'
    : 'Carregando…'

  async function send(text: string) {
    const content = text.trim()
    if (!content || busy) return
    if (!ready) {
      setView('settings')
      setError('')
      return
    }
    const assistantId = uid()
    const history = [...messages, { id: uid(), role: 'user' as const, content }]
    setMessages([...history, { id: assistantId, role: 'assistant', content: '' }])
    setDraft('')
    setError('')
    setBusy(true)
    const controller = new AbortController()
    abortRef.current = controller
    const apply = (value: string) =>
      setMessages((previous) =>
        previous.map((message) =>
          message.id === assistantId ? { ...message, content: value } : message,
        ),
      )
    try {
      const wire: WireMessage[] = history.map(({ role, content: value }) => ({ role, content: value }))
      if (settings?.transport === 'browser')
        await streamBrowser(settings, wire, apply, controller.signal)
      else await streamServer(wire, apply, controller.signal)
      // Trim the finished answer and drop the bubble if the model said nothing.
      setMessages((previous) =>
        previous.flatMap((message) => {
          if (message.id !== assistantId) return [message]
          return message.content.trim() ? [{ ...message, content: message.content.trim() }] : []
        }),
      )
    } catch (reason) {
      // Keep any partial text that already arrived; drop an empty placeholder.
      setMessages((previous) =>
        previous.filter((message) => message.id !== assistantId || Boolean(message.content)),
      )
      // A stop is not a failure: the partial answer stays as it is.
      if (!controller.signal.aborted)
        setError(reason instanceof Error ? reason.message : 'Não foi possível falar com a IA.')
    } finally {
      abortRef.current = null
      setBusy(false)
    }
  }

  function stop() {
    abortRef.current?.abort()
  }

  function applyPreset(preset: (typeof PRESETS)[number]) {
    setForm((previous) => ({
      ...previous,
      preset: preset.id,
      baseUrl: preset.baseUrl || previous.baseUrl,
      model: preset.model || previous.model,
    }))
    setSaveState('idle')
    setSaveMessage('')
  }

  async function testBrowserConnection() {
    let response: Response
    try {
      response = await fetch(`${form.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: form.model,
          messages: [{ role: 'user', content: 'Responda apenas: ok' }],
          temperature: 0,
          stream: false,
        }),
      })
    } catch {
      throw new Error(
        `O navegador não alcançou ${form.baseUrl}. Verifique se a LLM local está rodando e libera CORS (no Ollama: OLLAMA_ORIGINS=*).`,
      )
    }
    if (!response.ok)
      throw new Error(`A LLM recusou a conexão (${response.status}). Confira a URL base e o modelo.`)
  }

  async function save(test: boolean) {
    if (saveState === 'saving' || saveState === 'testing') return
    setSaveState('saving')
    setSaveMessage('')
    try {
      const body: Record<string, unknown> = {
        preset: form.preset,
        transport: form.transport,
        baseUrl: form.baseUrl,
        model: form.model,
      }
      if (keyDraft.trim()) body.apiKey = keyDraft.trim()
      const saved = await api<{ settings: Settings }>('/api/ai/settings', {
        method: 'PUT',
        body: JSON.stringify(body),
      })
      setSettings(saved.settings)
      setForm(saved.settings)
      setKeyDraft('')
      if (!test) {
        setSaveState('saved')
        setSaveMessage('Conexão salva.')
        return
      }
      setSaveState('testing')
      if (saved.settings.transport === 'browser') {
        await testBrowserConnection()
        setSaveState('ok')
        setSaveMessage(`Conexão salva. O navegador alcançou ${saved.settings.model}.`)
      } else {
        const result = await api<{ ok: boolean; model: string; latencyMs: number }>('/api/ai/test', {
          method: 'POST',
        })
        setSaveState('ok')
        setSaveMessage(`Conexão salva e testada: ${result.model} respondeu em ${result.latencyMs} ms.`)
      }
    } catch (reason) {
      setSaveState('fail')
      setSaveMessage(reason instanceof Error ? reason.message : 'Não foi possível conectar.')
    }
  }

  return (
    <div className="ai-dock">
      {open && (
        <section className="ai-panel" aria-label="Assistente de IA">
          <header className="ai-head">
            <span className="ai-orb">
              <Spark size={16} />
            </span>
            <div className="ai-head-text">
              <strong>Assistente PatoBoia</strong>
              <small>{view === 'chat' ? subtitle : 'Conexão com a LLM'}</small>
            </div>
            <button
              type="button"
              className="ai-icon"
              onClick={() => {
                setView(view === 'chat' ? 'settings' : 'chat')
                setError('')
              }}
              title={view === 'chat' ? 'Configurações da IA' : 'Voltar ao chat'}
              aria-label={view === 'chat' ? 'Configurações da IA' : 'Voltar ao chat'}
            >
              {view === 'chat' ? <Gear /> : <Close />}
            </button>
            <button
              type="button"
              className="ai-icon"
              onClick={() => setOpen(false)}
              title="Fechar assistente"
              aria-label="Fechar assistente"
            >
              <Close />
            </button>
          </header>

          {view === 'chat' ? (
            <>
              <div className="ai-body" ref={scrollRef}>
                {!messages.length && (
                  <div className="ai-intro">
                    <p>
                      <strong>Olá!</strong> Leio os dados atuais de faturas, caixa, CRM, produção e
                      estoque a cada pergunta, sem precisar de exportação.
                    </p>
                    {!ready && (
                      <p className="ai-warn">
                        Nenhuma LLM conectada.{' '}
                        <button type="button" className="ai-link" onClick={() => setView('settings')}>
                          Configurar agora
                        </button>
                      </p>
                    )}
                    <div className="ai-suggest">
                      {SUGGESTIONS.map((suggestion) => (
                        <button
                          type="button"
                          key={suggestion}
                          onClick={() => void send(suggestion)}
                          disabled={busy || !ready}
                        >
                          {suggestion}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                {messages.map((message) => (
                  <div key={message.id} className={`ai-msg ${message.role === 'user' ? 'me' : 'bot'}`}>
                    <div className="ai-bubble">
                      {message.content ? (
                        message.role === 'user' ? message.content : <Rich text={message.content} />
                      ) : (
                        <span className="ai-typing">
                          <i />
                          <i />
                          <i />
                        </span>
                      )}
                    </div>
                  </div>
                ))}
                {error && (
                  <p className="ai-error" role="alert">
                    {error}
                    {!ready && (
                      <>
                        {' '}
                        <button type="button" className="ai-link" onClick={() => setView('settings')}>
                          Abrir configurações
                        </button>
                      </>
                    )}
                  </p>
                )}
              </div>
              <form
                className="ai-compose"
                onSubmit={(event) => {
                  event.preventDefault()
                  void send(draft)
                }}
              >
                <textarea
                  ref={inputRef}
                  rows={1}
                  value={draft}
                  placeholder="Pergunte sobre os dados do sistema…"
                  onChange={(event) => setDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.shiftKey) {
                      event.preventDefault()
                      void send(draft)
                    }
                  }}
                />
                {busy ? (
                  <button
                    type="button"
                    className="ai-send ai-stop"
                    onClick={stop}
                    aria-label="Parar geração"
                    title="Parar geração"
                  >
                    <Stop />
                  </button>
                ) : (
                  <button
                    type="submit"
                    className="ai-send"
                    disabled={!draft.trim()}
                    aria-label="Enviar pergunta"
                    title="Enviar (Enter)"
                  >
                    <Send />
                  </button>
                )}
              </form>
              <p className="ai-foot-note">
                Análise gerada com os dados desta conta. A IA não altera registros.
              </p>
            </>
          ) : (
            <>
              <div className="ai-body ai-body-form">
                <p className="ai-label">Provedor</p>
                <div className="ai-presets">
                  {PRESETS.map((preset) => (
                    <button
                      type="button"
                      key={preset.id}
                      className={form.preset === preset.id ? 'on' : undefined}
                      onClick={() => applyPreset(preset)}
                    >
                      {preset.label}
                      <small>{preset.hint}</small>
                    </button>
                  ))}
                </div>

                <label className="field">
                  <span>Onde executar a chamada</span>
                  <select
                    value={form.transport}
                    onChange={(event) =>
                      setForm((previous) => ({
                        ...previous,
                        transport: event.target.value === 'browser' ? 'browser' : 'server',
                      }))
                    }
                  >
                    <option value="server">No servidor (chave protegida)</option>
                    <option value="browser">Neste navegador (LLM local)</option>
                  </select>
                </label>

                <label className="field">
                  <span>URL base (API compatível com OpenAI)</span>
                  <input
                    value={form.baseUrl}
                    onChange={(event) =>
                      setForm((previous) => ({ ...previous, baseUrl: event.target.value }))
                    }
                    placeholder="http://localhost:11434/v1"
                    spellCheck={false}
                  />
                </label>

                <label className="field">
                  <span>Modelo</span>
                  <input
                    value={form.model}
                    onChange={(event) =>
                      setForm((previous) => ({ ...previous, model: event.target.value }))
                    }
                    placeholder="llama3.1"
                    spellCheck={false}
                  />
                </label>

                <label className="field">
                  <span>{form.hasKey ? 'Chave de API (salva — preencha para trocar)' : 'Chave de API'}</span>
                  <input
                    type="password"
                    value={keyDraft}
                    onChange={(event) => setKeyDraft(event.target.value)}
                    placeholder={form.hasKey ? '••••••••••••' : 'Opcional para modelos locais'}
                    autoComplete="off"
                    spellCheck={false}
                  />
                </label>

                <p className="ai-hint">
                  No modo <strong>servidor</strong> a chave fica salva no seu workspace e nunca volta ao
                  navegador. Escolha <strong>navegador</strong> quando a LLM roda na sua máquina e o app
                  está publicado na internet — nesse caso use um modelo local, sem chave.
                </p>
                <p className="ai-hint">
                  Exemplos: <code>ollama serve</code> expõe <code>http://localhost:11434/v1</code>; LM
                  Studio usa <code>http://localhost:1234/v1</code>. Cada pergunta envia o snapshot atual
                  de faturas, caixa, CRM, produção e estoque ao provedor escolhido.
                </p>

                {saveMessage && (
                  <p className={saveState === 'fail' ? 'ai-error' : 'ai-ok'} role="status">
                    {saveMessage}
                  </p>
                )}
              </div>
              <div className="ai-actions">
                <button
                  type="button"
                  className="ghost"
                  onClick={() => {
                    setView('chat')
                    setSaveState('idle')
                    setSaveMessage('')
                  }}
                >
                  Voltar
                </button>
                <button
                  type="button"
                  className="primary"
                  onClick={() => void save(true)}
                  disabled={saveState === 'saving' || saveState === 'testing'}
                >
                  {saveState === 'saving'
                    ? 'Salvando…'
                    : saveState === 'testing'
                      ? 'Testando…'
                      : 'Salvar e testar'}
                </button>
              </div>
            </>
          )}
        </section>
      )}

      <button
        type="button"
        className={open ? 'ai-fab on' : 'ai-fab'}
        onClick={() => setOpen((previous) => !previous)}
        aria-label={open ? 'Fechar assistente de IA' : 'Abrir assistente de IA'}
        title="Assistente de IA"
      >
        {!open && <span className="ai-dot" aria-hidden="true" />}
        {open ? <Close size={22} /> : <Spark size={23} />}
      </button>
    </div>
  )
}
