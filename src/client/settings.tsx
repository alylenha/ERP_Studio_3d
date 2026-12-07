import { useState } from 'react'
import type { Session } from '../shared/types'
import { ThemeToggle, useTheme, type Theme } from './theme'
import { AiSettingsPanel } from './ai-alerts'
import { WhatsAppSettingsPanel } from './whatsapp-settings'
import { MercadoLivreSettingsPanel } from './mercadolivre'
import pkg from '../../package.json'
import './settings.css'

type SettingsTab = 'geral' | 'aparencia' | 'usuario' | 'ia' | 'whatsapp' | 'mercadolivre'

const TABS: { id: SettingsTab; label: string }[] = [
  { id: 'geral', label: 'Geral' },
  { id: 'aparencia', label: 'Aparência' },
  { id: 'usuario', label: 'Usuário' },
  { id: 'ia', label: 'IA e alertas' },
  { id: 'whatsapp', label: 'WhatsApp' },
  { id: 'mercadolivre', label: 'Mercado Livre' },
]

const MODE_LABEL: Record<Session['mode'], string> = {
  local: 'Local (sem login externo)',
  freebuff: 'Login Freebuff',
  setup: 'Em configuração',
}

const THEMES: { id: Theme; label: string; hint: string }[] = [
  { id: 'dark', label: 'Escuro', hint: 'Fundo escuro, ideal para a oficina e à noite.' },
  { id: 'light', label: 'Claro', hint: 'Fundo claro, melhor em ambientes iluminados.' },
]

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="settings-row">
      <span className="settings-label">{label}</span>
      <span className="settings-value">{children}</span>
    </div>
  )
}

export function SettingsView({ session, userName }: { session: Session | null; userName: string }) {
  const [tab, setTab] = useState<SettingsTab>('geral')
  const [theme, setTheme] = useTheme()
  const user = session?.user ?? null

  return (
    <>
      <div className="segmented subnav" role="tablist" aria-label="Seções de configuração">
        {TABS.map((item) => (
          <button
            key={item.id}
            role="tab"
            aria-selected={tab === item.id}
            className={tab === item.id ? 'active' : undefined}
            onClick={() => setTab(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>

      {tab === 'geral' && (
        <section className="settings-card" role="tabpanel" aria-label="Geral">
          <h2>Sistema</h2>
          <Row label="Nome exibido">PatoBoia Studio</Row>
          <Row label="Descrição">ERP de impressão 3D — finanças, CRM, produção e estoque</Row>
          <Row label="Versão">{pkg.version}</Row>
          <Row label="Build">{import.meta.env.MODE === 'production' ? 'Produção' : 'Desenvolvimento'}</Row>
          <h2>Ambiente</h2>
          <Row label="Acesso">{session ? MODE_LABEL[session.mode] : '—'}</Row>
          <Row label="Banco de dados">
            <span className={`pill ${session?.database ? 'paid' : 'overdue'}`}>
              {session?.database ? 'Conectado' : 'Indisponível'}
            </span>
          </Row>
          <Row label="Endereço">{window.location.origin}</Row>
          <p className="settings-hint">O nome exibido é fixo por enquanto.</p>
        </section>
      )}

      {tab === 'aparencia' && (
        <section className="settings-card" role="tabpanel" aria-label="Aparência">
          <h2>Tema</h2>
          <div className="settings-themes" role="radiogroup" aria-label="Tema da interface">
            {THEMES.map((item) => (
              <button
                key={item.id}
                type="button"
                role="radio"
                aria-checked={theme === item.id}
                className={`settings-theme${theme === item.id ? ' active' : ''}`}
                onClick={() => setTheme(item.id)}
              >
                <span className={`settings-swatch ${item.id}`} aria-hidden="true" />
                <strong>{item.label}</strong>
                <small>{item.hint}</small>
              </button>
            ))}
          </div>
          <Row label="Atalho rápido">
            <ThemeToggle />
          </Row>
          <p className="settings-hint">
            O botão sol/lua no topo da tela continua disponível. A escolha fica salva neste navegador.
          </p>
        </section>
      )}

      {tab === 'usuario' && (
        <section className="settings-card" role="tabpanel" aria-label="Usuário">
          <h2>Usuário conectado</h2>
          <Row label="Nome">{user?.name || userName}</Row>
          <Row label="E-mail">{user?.email || '—'}</Row>
          <Row label="Acesso">{session ? MODE_LABEL[session.mode] : '—'}</Row>
          <form method="post" action="/auth/freebuff/signout" className="settings-actions">
            <button className="ghost">Sair</button>
          </form>
        </section>
      )}

      {tab === 'ia' && (
        <section className="settings-card" role="tabpanel" aria-label="IA e alertas">
          <h2>IA e alertas</h2>
          <AiSettingsPanel />
        </section>
      )}

      {tab === 'whatsapp' && (
        <div role="tabpanel" aria-label="WhatsApp">
          <WhatsAppSettingsPanel />
        </div>
      )}

      {tab === 'mercadolivre' && (
        <div role="tabpanel" aria-label="Mercado Livre">
          <MercadoLivreSettingsPanel />
        </div>
      )}
    </>
  )
}
