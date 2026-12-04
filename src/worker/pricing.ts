import { isSameOriginRequest } from '@freebuff/auth'
import type { Hono } from 'hono'
import type { AppContext, Authenticate } from './ai'
import { appOrigin } from './auth'
import { ensureSchema } from './db'
import { sanitizePricingDefaults, type PricingDefaults } from '../shared/pricing-defaults'

/** Padrões de custo da calculadora de preço (mesmas rotas do backend Python). */

async function readDefaults(
  db: D1Database,
  owner: string,
): Promise<{ defaults: PricingDefaults | null; updatedAt: number | null }> {
  const row = await db
    .prepare('SELECT data, updated_at FROM pricing_settings WHERE owner_sub = ?')
    .bind(owner)
    .first<{ data: string; updated_at: number }>()
  if (!row) return { defaults: null, updatedAt: null }
  let stored: unknown
  try {
    stored = JSON.parse(row.data || '{}')
  } catch {
    return { defaults: null, updatedAt: null }
  }
  // Revalida o que está no banco: um limite que mudou não quebra a tela.
  const checked = sanitizePricingDefaults(stored)
  if (!checked.ok) return { defaults: null, updatedAt: null }
  return { defaults: checked.value, updatedAt: Number(row.updated_at) }
}

export function registerPricingRoutes(app: Hono<AppContext>, authenticate: Authenticate) {
  app.use('/api/pricing/*', async (c, next) => {
    const user = await authenticate(c.req.raw, c.env)
    if (!user) return c.json({ error: 'Sign in required.' }, 401)
    if (!['GET', 'HEAD'].includes(c.req.method)) {
      const origin = appOrigin(c.req.raw, c.env)
      if (!origin || !isSameOriginRequest(c.req.raw, origin))
        return c.json({ error: 'Cross-origin request refused.' }, 403)
    }
    if (!c.env.DB)
      return c.json({ error: 'This app is still being set up. Please try again later.' }, 503)
    await ensureSchema(c.env.DB)
    c.set('user', user)
    c.set('db', c.env.DB)
    await next()
  })

  app.get('/api/pricing/defaults', async (c) =>
    c.json(await readDefaults(c.get('db'), c.get('user').sub)),
  )

  app.put('/api/pricing/defaults', async (c) => {
    const body: any = await c.req.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return c.json({ error: 'Dados inválidos.' }, 400)
    const checked = sanitizePricingDefaults(body.defaults)
    if (!checked.ok) return c.json({ error: checked.error }, 400)
    const owner = c.get('user').sub
    const db = c.get('db')
    await db
      .prepare(
        `INSERT INTO pricing_settings (owner_sub, data, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(owner_sub) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
      )
      .bind(owner, JSON.stringify(checked.value), Date.now())
      .run()
    return c.json(await readDefaults(db, owner))
  })

  app.delete('/api/pricing/defaults', async (c) => {
    await c.get('db')
      .prepare('DELETE FROM pricing_settings WHERE owner_sub = ?')
      .bind(c.get('user').sub)
      .run()
    return c.json({ defaults: null, updatedAt: null })
  })
}
