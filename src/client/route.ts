// Endereço de cada tela no navegador (ex.: #/financeiro/a-receber): recarregar a
// página, usar "voltar" ou guardar o link leva à mesma tela.

export type Module = 'dashboard' | 'financeiro' | 'crm' | 'production' | 'inventory' | 'settings'
export type InventoryView = 'filaments' | 'aggregates' | 'supplies' | 'finished' | 'lots'
export type ProductionView = 'queue' | 'calculator' | 'products' | 'quality'
export type FinanceView = 'fluxo' | 'extrato' | 'cobrancas' | 'apagar' | 'contas'

export type Route =
  | { module: 'dashboard' | 'crm' | 'settings' }
  | { module: 'financeiro'; view: FinanceView }
  | { module: 'production'; view: ProductionView }
  | { module: 'inventory'; view: InventoryView }

const MODULE_SLUG: [Module, string][] = [
  ['dashboard', 'painel'],
  ['financeiro', 'financeiro'],
  ['crm', 'crm'],
  ['production', 'producao'],
  ['inventory', 'estoque'],
  ['settings', 'configuracoes'],
]

// A primeira aba de cada módulo é a que abre quando o endereço não diz qual.
const VIEW_SLUG: Partial<Record<Module, [string, string][]>> = {
  financeiro: [
    ['fluxo', 'caixa'],
    ['cobrancas', 'a-receber'],
    ['apagar', 'a-pagar'],
    ['extrato', 'conciliacao'],
    ['contas', 'contas'],
  ],
  production: [
    ['queue', 'fila'],
    ['calculator', 'calculadora'],
    ['products', 'produtos'],
    ['quality', 'qualidade'],
  ],
  inventory: [
    ['filaments', 'filamentos'],
    ['aggregates', 'agregados'],
    ['supplies', 'insumos'],
    ['finished', 'prontos'],
    ['lots', 'lotes'],
  ],
}

export function routeHash(route: Route): string {
  const slug = MODULE_SLUG.find(([id]) => id === route.module)?.[1] ?? 'painel'
  const views = VIEW_SLUG[route.module]
  if (!views || !('view' in route)) return `#/${slug}`
  return `#/${slug}/${views.find(([id]) => id === route.view)?.[1] ?? views[0][1]}`
}

/** Lê o endereço; devolve null quando ele não aponta para uma tela do ERP. */
export function parseRoute(hash: string): Route | null {
  const [moduleSlug, viewSlug] = hash.replace(/^#\/?/, '').split('/')
  const module = MODULE_SLUG.find(([, slug]) => slug === moduleSlug)?.[0]
  if (!module) return null
  const views = VIEW_SLUG[module]
  if (!views) return { module } as Route
  const view = (views.find(([, slug]) => slug === viewSlug) ?? views[0])[0]
  return { module, view } as Route
}
