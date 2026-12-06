// Contas a pagar (paridade com backend/app/routers/payables.py).
// Uma conta em aberto não mexe no saldo dos caixas; ao ser paga gera uma
// saída em cash_movements. Compras de material (lotes) criam a conta.
import type { Hono } from 'hono'
import type { Payable } from '../shared/types'
import type { AppContext } from './ai'

export type PayableRow = {
  id: string
  description: string
  amount: number
  category: string | null
  supplier_id: string | null
  supplier_name: string | null
  due_date: number | null
  status: 'open' | 'paid' | 'cancelled'
  paid_at: number | null
  cash_movement_id: string | null
  cash_account_id: string | null
  refund_movement_id: string | null
  material_lot_id: string | null
  notes: string | null
  created_at: number
  updated_at: number
}

export const payableSelect = `SELECT p.id, p.description, p.amount, p.category, p.supplier_id, p.due_date, p.status,
    p.paid_at, p.cash_movement_id, p.refund_movement_id, p.material_lot_id, p.notes, p.created_at, p.updated_at,
    s.name AS supplier_name, m.cash_account_id AS cash_account_id
  FROM payables p
  LEFT JOIN suppliers s ON s.id = p.supplier_id AND s.owner_sub = p.owner_sub
  LEFT JOIN cash_movements m ON m.id = p.cash_movement_id AND m.owner_sub = p.owner_sub
  WHERE p.owner_sub = ?`

export const mapPayable = (row: PayableRow): Payable => ({
  id: row.id,
  description: row.description,
  amount: row.amount,
  category: row.category,
  supplierId: row.supplier_id,
  supplierName: row.supplier_name ?? null,
  dueDate: row.due_date,
  status: row.status,
  paidAt: row.paid_at,
  cashMovementId: row.cash_movement_id,
  cashAccountId: row.cash_account_id ?? null,
  refundMovementId: row.refund_movement_id,
  materialLotId: row.material_lot_id,
  notes: row.notes,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
})

export const getPayable = (db: D1Database, owner: string, id: string) =>
  db.prepare(`${payableSelect} AND p.id = ?`).bind(owner, id).first<PayableRow>()

export function insertPayable(
  db: D1Database,
  owner: string,
  values: {
    id: string
    description: string
    amount: number
    supplierId: string | null
    dueDate: number | null
    category: string | null
    materialLotId?: string | null
    notes?: string | null
  },
): D1PreparedStatement {
  const now = Date.now()
  return db
    .prepare(
      "INSERT INTO payables (id, owner_sub, description, amount, category, supplier_id, due_date, status, material_lot_id, notes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)",
    )
    .bind(
      values.id,
      owner,
      values.description,
      values.amount,
      values.category,
      values.supplierId,
      values.dueDate,
      values.materialLotId ?? null,
      values.notes ?? null,
      now,
      now,
    )
}

/** Saída no caixa + conta marcada como paga (statements para um batch). */
export function payStatements(
  db: D1Database,
  owner: string,
  payable: { id: string; amount: number; description: string; category: string | null; supplierId: string },
  accountId: string,
  paidAt: number,
): D1PreparedStatement[] {
  const now = Date.now()
  const movementId = crypto.randomUUID()
  return [
    db
      .prepare(
        "INSERT INTO cash_movements (id, owner_sub, cash_account_id, type, amount, description, category, party_type, party_id, date, created_at, updated_at) VALUES (?, ?, ?, 'out', ?, ?, ?, 'supplier', ?, ?, ?, ?)",
      )
      .bind(
        movementId,
        owner,
        accountId,
        payable.amount,
        payable.description,
        payable.category,
        payable.supplierId,
        paidAt,
        now,
        now,
      ),
    db
      .prepare(
        "UPDATE payables SET status = 'paid', paid_at = ?, cash_movement_id = ?, updated_at = ? WHERE id = ? AND owner_sub = ?",
      )
      .bind(paidAt, movementId, now, payable.id, owner),
  ]
}

/** Novo valor da conta e da saída já paga (compra chegou com preço diferente). */
export function amountStatements(
  db: D1Database,
  owner: string,
  payable: PayableRow,
  amount: number,
): D1PreparedStatement[] {
  if (payable.status === 'cancelled') return []
  const now = Date.now()
  const statements = [
    db
      .prepare('UPDATE payables SET amount = ?, updated_at = ? WHERE id = ? AND owner_sub = ?')
      .bind(amount, now, payable.id, owner),
  ]
  if (payable.cash_movement_id)
    statements.push(
      db
        .prepare('UPDATE cash_movements SET amount = ?, updated_at = ? WHERE id = ? AND owner_sub = ?')
        .bind(amount, now, payable.cash_movement_id, owner),
    )
  return statements
}

/** Cancela a conta; se já paga, lança o estorno (entrada) no mesmo caixa. */
export function cancelStatements(
  db: D1Database,
  owner: string,
  payable: PayableRow,
): D1PreparedStatement[] {
  if (payable.status === 'cancelled') return []
  const now = Date.now()
  const statements: D1PreparedStatement[] = []
  let refundId: string | null = null
  if (payable.status === 'paid' && payable.cash_account_id) {
    refundId = crypto.randomUUID()
    statements.push(
      db
        .prepare(
          "INSERT INTO cash_movements (id, owner_sub, cash_account_id, type, amount, description, category, party_type, party_id, date, created_at, updated_at) VALUES (?, ?, ?, 'in', ?, ?, ?, 'supplier', ?, ?, ?, ?)",
        )
        .bind(
          refundId,
          owner,
          payable.cash_account_id,
          payable.amount,
          `Estorno: ${payable.description}`,
          payable.category,
          payable.supplier_id,
          now,
          now,
          now,
        ),
    )
  }
  statements.push(
    db
      .prepare(
        "UPDATE payables SET status = 'cancelled', refund_movement_id = ?, updated_at = ? WHERE id = ? AND owner_sub = ?",
      )
      .bind(refundId, now, payable.id, owner),
  )
  return statements
}

export async function movementLockedByPayable(db: D1Database, owner: string, movementId: string) {
  const row = await db
    .prepare(
      'SELECT 1 FROM payables WHERE owner_sub = ? AND (cash_movement_id = ? OR refund_movement_id = ?) LIMIT 1',
    )
    .bind(owner, movementId, movementId)
    .first()
  return Boolean(row)
}

const isNumber = (value: unknown) => value !== null && value !== '' && Number.isFinite(Number(value))

export function registerPayableRoutes(app: Hono<AppContext>) {
  app.get('/api/payables', async (c) => {
    const result = await c
      .get('db')
      .prepare(
        `${payableSelect} ORDER BY CASE p.status WHEN 'open' THEN 0 ELSE 1 END, COALESCE(p.due_date, p.created_at) ASC, p.id ASC`,
      )
      .bind(c.get('user').sub)
      .all<PayableRow>()
    return c.json({ payables: result.results.map(mapPayable) })
  })

  app.post('/api/payables', async (c) => {
    const body: any = await c.req.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return c.json({ error: 'Dados inválidos.' }, 400)
    const owner = c.get('user').sub
    const db = c.get('db')
    const description = typeof body.description === 'string' ? body.description.trim() : ''
    if (!description) return c.json({ error: 'Informe uma descrição.' }, 400)
    const amount = Number(body.amount)
    if (!Number.isFinite(amount) || amount <= 0)
      return c.json({ error: 'O valor deve ser maior que zero.' }, 400)
    const supplierId = typeof body.supplier_id === 'string' ? body.supplier_id : ''
    const supplier = supplierId
      ? await db
          .prepare('SELECT 1 FROM suppliers WHERE id = ? AND owner_sub = ?')
          .bind(supplierId, owner)
          .first()
      : null
    if (!supplier) return c.json({ error: 'Selecione o fornecedor.' }, 400)
    const id = crypto.randomUUID()
    await insertPayable(db, owner, {
      id,
      description: description.slice(0, 200),
      amount,
      supplierId,
      dueDate: isNumber(body.due_date) ? Number(body.due_date) : null,
      category: typeof body.category === 'string' && body.category.trim() ? body.category.trim() : null,
      notes: typeof body.notes === 'string' && body.notes.trim() ? body.notes.trim() : null,
    }).run()
    return c.json({ payable: mapPayable((await getPayable(db, owner, id))!) }, 201)
  })

  app.patch('/api/payables/:id', async (c) => {
    const body: any = await c.req.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return c.json({ error: 'Dados inválidos.' }, 400)
    const owner = c.get('user').sub
    const db = c.get('db')
    const id = c.req.param('id')
    const payable = await getPayable(db, owner, id)
    if (!payable) return c.json({ error: 'Conta a pagar não encontrada.' }, 404)
    const updates: string[] = []
    const values: unknown[] = []
    if (body.description !== undefined) {
      const description = typeof body.description === 'string' ? body.description.trim() : ''
      if (!description) return c.json({ error: 'Informe uma descrição.' }, 400)
      updates.push('description = ?')
      values.push(description.slice(0, 200))
    }
    if (body.due_date !== undefined) {
      updates.push('due_date = ?')
      values.push(isNumber(body.due_date) ? Number(body.due_date) : null)
    }
    if (body.notes !== undefined) {
      updates.push('notes = ?')
      values.push(typeof body.notes === 'string' && body.notes.trim() ? body.notes.trim() : null)
    }
    if (body.amount !== undefined) {
      const amount = Number(body.amount)
      if (!Number.isFinite(amount) || amount <= 0)
        return c.json({ error: 'O valor deve ser maior que zero.' }, 400)
      if (payable.status !== 'open')
        return c.json({ error: 'Só dá para mudar o valor de uma conta em aberto.' }, 409)
      updates.push('amount = ?')
      values.push(amount)
    }
    if (!updates.length) return c.json({ error: 'Nenhuma alteração informada.' }, 400)
    updates.push('updated_at = ?')
    values.push(Date.now(), id, owner)
    await db
      .prepare(`UPDATE payables SET ${updates.join(', ')} WHERE id = ? AND owner_sub = ?`)
      .bind(...values)
      .run()
    return c.json({ payable: mapPayable((await getPayable(db, owner, id))!) })
  })

  app.post('/api/payables/:id/pay', async (c) => {
    const body: any = await c.req.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return c.json({ error: 'Dados inválidos.' }, 400)
    const owner = c.get('user').sub
    const db = c.get('db')
    const id = c.req.param('id')
    const payable = await getPayable(db, owner, id)
    if (!payable) return c.json({ error: 'Conta a pagar não encontrada.' }, 404)
    if (payable.status !== 'open')
      return c.json({ error: 'Só é possível pagar uma conta em aberto.' }, 409)
    const accountId = typeof body.cash_account_id === 'string' ? body.cash_account_id : ''
    const account = accountId
      ? await db
          .prepare('SELECT 1 FROM cash_accounts WHERE id = ? AND owner_sub = ?')
          .bind(accountId, owner)
          .first()
      : null
    if (!account) return c.json({ error: 'Selecione o caixa de onde saiu o pagamento.' }, 400)
    if (!payable.supplier_id)
      return c.json({ error: 'Vincule um fornecedor à conta antes de pagar.' }, 400)
    await db.batch(
      payStatements(
        db,
        owner,
        {
          id,
          amount: payable.amount,
          description: payable.description,
          category: payable.category,
          supplierId: payable.supplier_id,
        },
        accountId,
        isNumber(body.date) ? Number(body.date) : Date.now(),
      ),
    )
    return c.json({ payable: mapPayable((await getPayable(db, owner, id))!) })
  })

  app.post('/api/payables/:id/reverse', async (c) => {
    const owner = c.get('user').sub
    const db = c.get('db')
    const id = c.req.param('id')
    const payable = await getPayable(db, owner, id)
    if (!payable) return c.json({ error: 'Conta a pagar não encontrada.' }, 404)
    if (payable.status !== 'paid') return c.json({ error: 'Esta conta não está paga.' }, 409)
    const statements: D1PreparedStatement[] = []
    if (payable.cash_movement_id)
      statements.push(
        db
          .prepare('DELETE FROM cash_movements WHERE id = ? AND owner_sub = ?')
          .bind(payable.cash_movement_id, owner),
      )
    statements.push(
      db
        .prepare(
          "UPDATE payables SET status = 'open', paid_at = NULL, cash_movement_id = NULL, updated_at = ? WHERE id = ? AND owner_sub = ?",
        )
        .bind(Date.now(), id, owner),
    )
    await db.batch(statements)
    return c.json({ payable: mapPayable((await getPayable(db, owner, id))!) })
  })

  app.delete('/api/payables/:id', async (c) => {
    const owner = c.get('user').sub
    const db = c.get('db')
    const body: any = await c.req.json().catch(() => null)
    const confirmation =
      typeof body?.confirmation === 'string' ? body.confirmation.trim().toLowerCase() : ''
    if (confirmation !== 'apagar')
      return c.json({ error: 'Digite "apagar" para confirmar a exclusão.' }, 400)
    const payable = await getPayable(db, owner, c.req.param('id'))
    if (!payable) return c.json({ error: 'Conta a pagar não encontrada.' }, 404)
    if (payable.material_lot_id)
      return c.json(
        { error: 'Esta conta pertence a uma compra do Estoque. Cancele o pedido por lá.' },
        409,
      )
    if (payable.status === 'paid')
      return c.json({ error: 'Estorne o pagamento antes de excluir a conta.' }, 409)
    await db.prepare('DELETE FROM payables WHERE id = ? AND owner_sub = ?').bind(payable.id, owner).run()
    return c.json({ ok: true })
  })
}
