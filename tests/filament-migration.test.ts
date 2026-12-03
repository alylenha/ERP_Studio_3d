import { afterAll, beforeAll, expect, test } from 'bun:test'
import { Miniflare } from 'miniflare'
import { ensureSchema } from '../src/worker/db'

// Formato de `materials` antes da classificação por cor existir: é o banco que
// a migração encontra nos backups (todos sem color_hex).
const legacyTable = `CREATE TABLE materials (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    name TEXT NOT NULL,
    unit TEXT NOT NULL DEFAULT 'kg',
    current_stock REAL NOT NULL DEFAULT 0,
    minimum_stock REAL NOT NULL DEFAULT 0,
    maximum_stock REAL,
    cost_per_unit REAL NOT NULL DEFAULT 0,
    supplier TEXT,
    reorder_point INTEGER NOT NULL DEFAULT 0,
    location TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
)`

const runtime = new Miniflare({
  workers: [
    {
      config: {
        name: 'migration-test',
        compatibilityDate: '2026-11-11',
        manifest: {
          mainModule: 'index.js',
          modules: {
            'index.js': {
              type: 'esm',
              contents:
                'export default { fetch() { return new Response("test") } }',
            },
          },
        },
        env: { DB: { type: 'd1', name: 'erp-migration-test' } },
      },
    },
  ],
  port: 0,
})

let db: D1Database

beforeAll(async () => {
  db = (await runtime.getD1Database('DB')) as unknown as D1Database
  await db.prepare(legacyTable).run()
  const insert = db.prepare(
    'INSERT INTO materials (id, owner_sub, name, unit, current_stock, cost_per_unit, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  )
  await insert
    .bind('fora', 'dono', 'Filamento de Outra Marca', 'kg', 300, 80, 1, 1)
    .run()
  await insert.bind('conhecido', 'dono', 'PETG - Branco', 'kg', 300, 80, 1, 1).run()
  await ensureSchema(db)
}, 20_000)

afterAll(() => runtime.dispose())

test('legacy filament outside the known names is converted to R$ per gram', async () => {
  const rows = await db
    .prepare(
      'SELECT name, unit, cost_per_unit, brand, filament_type, finish, color_hex FROM materials ORDER BY name',
    )
    .all<{
      name: string
      unit: string
      cost_per_unit: number
      brand: string | null
      filament_type: string | null
      finish: string | null
      color_hex: string | null
    }>()
  const materials = new Map((rows.results ?? []).map((row) => [row.name, row]))

  const other = materials.get('Filamento de Outra Marca')
  expect(other?.unit).toBe('g')
  expect(other?.cost_per_unit).toBeCloseTo(0.08, 6)

  const known = materials.get('PETG - Branco')
  expect(known?.unit).toBe('g')
  expect(known?.cost_per_unit).toBeCloseTo(0.08, 6)
  expect(known?.brand).toBe('MasterPrint')
  expect(known?.filament_type).toBe('PETG')
  expect(known?.finish).toBe('comum')
  expect(known?.color_hex).toBe('#F5F2EA')
})
