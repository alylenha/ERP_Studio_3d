import { afterAll, beforeAll, expect, test } from 'bun:test'
import { Miniflare } from 'miniflare'
import { createApp } from '../src/worker/app'
import type { Env } from '../src/worker/auth'

const runtime = new Miniflare({
  workers: [
    {
      config: {
        name: 'test-db',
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
        env: { DB: { type: 'd1', name: 'erp-test' } },
      },
    },
  ],
  port: 0,
})
let env: Env
beforeAll(async () => {
  const db = await runtime.getD1Database('DB')
  env = {
    DB: db as unknown as D1Database,
    APP_ORIGIN: 'https://app.example.test',
    ASSETS: {
      fetch: async () => new Response('public page'),
    } as unknown as Fetcher,
  }
}, 20_000)
afterAll(() => runtime.dispose())

// This identity seam exists only in the app factory. The Worker entrypoint
// never reads these test headers and always calls the real auth SDK.
const app = createApp(async (request) => {
  const sub = request.headers.get('test-user')
  return sub ? { sub } : null
})
const call = (
  path: string,
  user?: string,
  method = 'GET',
  body?: unknown,
  origin = env.APP_ORIGIN!,
) =>
  app.request(
    `https://app.example.test${path}`,
    {
      method,
      headers: {
        ...(user ? { 'test-user': user } : {}),
        Origin: origin,
        'Content-Type': 'application/json',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    env,
  )

async function createFilament(user = 'alice', overrides: Record<string, unknown> = {}) {
  const response = await call('/api/materials', user, 'POST', {
    name: 'Volt PLA Matte Preto',
    brand: 'Volt',
    filament_type: 'pla',
    finish: 'Matte',
    color_name: 'Preto',
    color_hex: '#1c1c1c',
    spool_weight_g: 1000,
    cost_per_unit: 0.12,
    minimum_stock: 100,
    ...overrides,
  })
  expect(response.status).toBe(201)
  const payload = (await response.json()) as {
    material: {
      id: string
      unit: string
      filamentType: string | null
      colorHex: string | null
    }
  }
  return payload.material
}

async function buy(user: string, materialId: string, grams: number, total: number, at: number) {
  const response = await call('/api/material-lots', user, 'POST', {
    material_id: materialId,
    quantity: grams,
    total_cost: total,
    unit: 'kg',
    code: `ROLO-${at}`,
    purchased_at: at,
  })
  expect(response.status).toBe(201)
  return ((await response.json()) as { material_lot: { id: string; unit: string } }).material_lot
}

async function stockOf(user: string, materialId: string) {
  const response = await call('/api/materials', user)
  const { materials } = (await response.json()) as {
    materials: { id: string; currentStock: number }[]
  }
  return materials.find((material) => material.id === materialId)!.currentStock
}

async function logsOf(user: string) {
  const response = await call('/api/production-logs', user)
  const { production_logs } = (await response.json()) as {
    production_logs: { materialLotId: string | null; weightUsed: number; notes: string | null }[]
  }
  return production_logs
}

async function createAggregate(user = 'alice', overrides: Record<string, unknown> = {}) {
  const response = await call('/api/materials', user, 'POST', {
    name: 'Argola dourada 25 mm',
    category: 'aggregate',
    unit: 'un',
    cost_per_unit: 0.5,
    minimum_stock: 2,
    supplier: 'Metal Forte',
    location: 'Caixa A3',
    ...overrides,
  })
  expect(response.status).toBe(201)
  return (
    (await response.json()) as {
      material: { id: string; category: string; unit: string; currentStock: number }
    }
  ).material
}

async function createProduct(
  user: string,
  aggregates: { materialId: string; quantity: number }[],
  overrides: Record<string, unknown> = {},
) {
  const response = await call('/api/products', user, 'POST', {
    name: 'Chaveiro com argola',
    weight_g: 20,
    cost_price: 1,
    sell_price: 5,
    margin_pct: 80,
    inputs: { aggregates },
    ...overrides,
  })
  expect(response.status).toBe(201)
  return ((await response.json()) as { product: { id: string } }).product
}

async function componentStock(user: string, materialId: string) {
  const response = await call('/api/materials?category=aggregate', user)
  const { materials } = (await response.json()) as {
    materials: { id: string; currentStock: number }[]
  }
  return materials.find((material) => material.id === materialId)!.currentStock
}

test('unauthenticated data routes refuse access and foreign origins are refused', async () => {
  expect((await call('/api/materials')).status).toBe(401)
  expect((await call('/api/materials', 'alice', 'POST', { name: 'x' }, 'https://foreign.example')).status).toBe(403)
  expect(await (await call('/')).text()).toBe('public page')
  expect((await call('/api/health')).status).toBe(200)
})

test('filament keeps brand, type, finish and a normalized hexadecimal color', async () => {
  const material = await createFilament()
  expect(material.filamentType).toBe('PLA')
  expect(material.colorHex).toBe('#1C1C1C')
  expect(material.unit).toBe('g')

  const invalid = await call('/api/materials', 'alice', 'POST', {
    name: 'Quebrado',
    filament_type: 'PLA',
    color_hex: '#12345',
  })
  expect(invalid.status).toBe(400)
})

test('purchase lots feed the stock in grams and stay isolated by owner', async () => {
  const material = await createFilament('alice')
  const lot = await buy('alice', material.id, 750, 60, 1_700_000_000_000)
  expect(lot.unit).toBe('g')
  expect(await stockOf('alice', material.id)).toBe(750)

  const bob = await call('/api/materials', 'bob')
  expect(((await bob.json()) as { materials: unknown[] }).materials).toHaveLength(0)
  expect(bob.status).toBe(200)
})

test('concluding a job consumes the oldest lot and reopening gives it back', async () => {
  const material = await createFilament('carol')
  const first = await buy('carol', material.id, 500, 50, 1_700_000_000_000)
  const second = await buy('carol', material.id, 300, 30, 1_700_100_000_000)

  const created = await call('/api/print-jobs', 'carol', 'POST', {
    name: 'Suporte',
    stage: 'pending',
    material_id: material.id,
    filament_used: 600,
  })
  expect(created.status).toBe(201)
  const job = ((await created.json()) as { print_job: { id: string; materialId: string } })
    .print_job

  expect((await call(`/api/print-jobs/${job.id}/stage`, 'carol', 'PATCH', { stage: 'done' })).status).toBe(200)
  const logs = await logsOf('carol')
  expect(logs.reduce((sum, log) => sum + log.weightUsed, 0)).toBe(600)
  expect(new Set(logs.map((log) => log.materialLotId))).toEqual(new Set([first.id, second.id]))
  expect(await stockOf('carol', material.id)).toBe(200)

  const reopened = await call(`/api/print-jobs/${job.id}/stage`, 'carol', 'PATCH', {
    stage: 'printing',
    confirmation: 'quero',
  })
  expect(reopened.status).toBe(200)
  expect(await logsOf('carol')).toHaveLength(0)
  expect(await stockOf('carol', material.id)).toBe(800)
})

test('missing filament is recorded without blocking the job', async () => {
  const material = await createFilament('dave')
  await buy('dave', material.id, 300, 30, 1_700_000_000_000)
  const created = await call('/api/print-jobs', 'dave', 'POST', {
    name: 'Peça grande',
    material_id: material.id,
    filament_used: 500,
  })
  const job = ((await created.json()) as { print_job: { id: string } }).print_job

  expect((await call(`/api/print-jobs/${job.id}/stage`, 'dave', 'PATCH', { stage: 'done' })).status).toBe(200)

  const logs = await logsOf('dave')
  expect(logs.reduce((sum, log) => sum + log.weightUsed, 0)).toBe(500)
  expect(logs.find((log) => log.materialLotId === null)?.notes).toContain('Faltaram 200 g')
  expect(await stockOf('dave', material.id)).toBe(0)
})

test('aggregate has its own category and the purchase lot follows its unit', async () => {
  const aggregate = await createAggregate('erin')
  expect(aggregate.category).toBe('aggregate')
  expect(aggregate.unit).toBe('un')

  const lot = await buy('erin', aggregate.id, 10, 5, 1_700_000_000_000)
  expect(lot.unit).toBe('un')
  expect(await componentStock('erin', aggregate.id)).toBe(10)

  const filtered = await call('/api/materials?category=aggregate', 'erin')
  const { materials } = (await filtered.json()) as { materials: { id: string }[] }
  expect(materials.map((material) => material.id)).toEqual([aggregate.id])
})

test('the aggregate ficha becomes the job snapshot and is withdrawn on conclusion', async () => {
  const aggregate = await createAggregate('frank')
  const lot = await buy('frank', aggregate.id, 10, 5, 1_700_000_000_000)
  const product = await createProduct('frank', [{ materialId: aggregate.id, quantity: 2 }])

  const ficha = await call(`/api/product-components?product_id=${product.id}`, 'frank')
  const { product_components } = (await ficha.json()) as {
    product_components: { quantity: number; unitCost: number; total: number }[]
  }
  expect(product_components).toHaveLength(1)
  expect(product_components[0]).toMatchObject({ quantity: 2, unitCost: 0.5, total: 1 })

  const created = await call('/api/print-jobs', 'frank', 'POST', {
    name: 'Lote chaveiro',
    stage: 'pending',
    product_id: product.id,
  })
  const job = ((await created.json()) as { print_job: { id: string } }).print_job

  const snapshot = await call(`/api/job-components?print_job_id=${job.id}`, 'frank')
  const { job_components } = (await snapshot.json()) as { job_components: unknown[] }
  expect(job_components).toHaveLength(1)

  expect((await call(`/api/print-jobs/${job.id}/stage`, 'frank', 'PATCH', { stage: 'done' })).status).toBe(200)
  expect(await componentStock('frank', aggregate.id)).toBe(8)

  const consumptions = await call(`/api/job-component-consumptions?print_job_id=${job.id}`, 'frank')
  const { job_component_consumptions } = (await consumptions.json()) as {
    job_component_consumptions: { materialLotId: string | null; quantity: number; source: string }[]
  }
  expect(job_component_consumptions).toHaveLength(1)
  expect(job_component_consumptions[0]).toMatchObject({
    materialLotId: lot.id,
    quantity: 2,
    source: 'lot',
  })

  expect(
    (await call(`/api/print-jobs/${job.id}/stage`, 'frank', 'PATCH', {
      stage: 'printing',
      confirmation: 'quero',
    })).status,
  ).toBe(200)
  expect(await componentStock('frank', aggregate.id)).toBe(10)
  const afterReopen = await call(`/api/job-component-consumptions?print_job_id=${job.id}`, 'frank')
  expect(((await afterReopen.json()) as { job_component_consumptions: unknown[] }).job_component_consumptions).toHaveLength(0)
})

test('a new version updates the ficha but the job keeps its old snapshot', async () => {
  const aggregate = await createAggregate('gina')
  await buy('gina', aggregate.id, 5, 2.5, 1_700_000_000_000)
  const product = await createProduct('gina', [{ materialId: aggregate.id, quantity: 1 }])
  const created = await call('/api/print-jobs', 'gina', 'POST', {
    name: 'Lote antigo',
    stage: 'pending',
    product_id: product.id,
  })
  const job = ((await created.json()) as { print_job: { id: string } }).print_job

  const version = await call(`/api/products/${product.id}/versions`, 'gina', 'POST', {
    inputs: { aggregates: [{ materialId: aggregate.id, quantity: 3 }] },
    cost_price: 1.5,
    sell_price: 6,
  })
  expect(version.status).toBe(201)

  const ficha = await call(`/api/product-components?product_id=${product.id}`, 'gina')
  expect(
    ((await ficha.json()) as { product_components: { quantity: number }[] }).product_components[0]
      .quantity,
  ).toBe(3)

  expect((await call(`/api/print-jobs/${job.id}/stage`, 'gina', 'PATCH', { stage: 'done' })).status).toBe(200)
  expect(await componentStock('gina', aggregate.id)).toBe(4)
})

test('missing aggregate is recorded as shortfall and links protect deletion', async () => {
  const aggregate = await createAggregate('helen')
  const product = await createProduct('helen', [{ materialId: aggregate.id, quantity: 3 }])
  const created = await call('/api/print-jobs', 'helen', 'POST', {
    name: 'Sem argolas',
    stage: 'pending',
    product_id: product.id,
  })
  const job = ((await created.json()) as { print_job: { id: string } }).print_job

  expect((await call(`/api/print-jobs/${job.id}/stage`, 'helen', 'PATCH', { stage: 'done' })).status).toBe(200)
  expect(await componentStock('helen', aggregate.id)).toBe(0)
  const consumptions = await call(`/api/job-component-consumptions?print_job_id=${job.id}`, 'helen')
  const { job_component_consumptions } = (await consumptions.json()) as {
    job_component_consumptions: { source: string; quantity: number }[]
  }
  expect(job_component_consumptions).toHaveLength(1)
  expect(job_component_consumptions[0]).toMatchObject({ source: 'shortfall', quantity: 3 })

  expect((await call(`/api/materials/${aggregate.id}`, 'helen', 'DELETE')).status).toBe(409)
  expect((await call(`/api/products/${product.id}`, 'helen', 'DELETE', { confirmation: 'apagar' })).status).toBe(200)
  // O job mantém a foto: o material continua em uso mesmo sem o produto.
  expect((await call(`/api/materials/${aggregate.id}`, 'helen', 'DELETE')).status).toBe(409)
  expect((await call(`/api/print-jobs/${job.id}`, 'helen', 'DELETE')).status).toBe(200)
  expect((await call(`/api/materials/${aggregate.id}`, 'helen', 'DELETE')).status).toBe(200)
})

test('changing the category adjusts the unit between grams and units', async () => {
  const material = await createAggregate('joana', { name: 'Item conversível', unit: 'kg' })

  expect(
    (await call(`/api/materials/${material.id}`, 'joana', 'PATCH', {
      category: 'filament',
      filament_type: 'PLA',
    })).status,
  ).toBe(200)
  let list = await call('/api/materials?category=filament', 'joana')
  let rows = ((await list.json()) as { materials: { id: string; unit: string }[] }).materials
  expect(rows.find((row) => row.id === material.id)?.unit).toBe('g')

  expect(
    (await call(`/api/materials/${material.id}`, 'joana', 'PATCH', {
      category: 'aggregate',
    })).status,
  ).toBe(200)
  list = await call('/api/materials?category=aggregate', 'joana')
  rows = ((await list.json()) as { materials: { id: string; unit: string }[] }).materials
  expect(rows.find((row) => row.id === material.id)?.unit).toBe('un')
})
