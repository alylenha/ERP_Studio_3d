import { expect, test } from 'bun:test'
import { computePricing, DEFAULT_PRICING_INPUTS, type PricingInputs } from '../src/client/pricing'

// Todos os valores esperados foram calculados à mão; a conta está no comentário.

const zero: PricingInputs = {
  ...DEFAULT_PRICING_INPUTS,
  pieces: 1,
  weightG: 0,
  purgePct: 0,
  manualCostPerKg: 0,
  materialPerPiece: 0,
  printHours: 0,
  powerWatts: 0,
  energyTariff: 0,
  machineHourCost: 0,
  laborRate: 0,
  prepMinutes: 0,
  finishMinutes: 0,
  packingMinutes: 0,
  aggregates: [],
  finishing: [],
  taxPct: 0,
  platformPct: 0,
  platformFixed: 0,
  piecesPerOrder: 1,
  cardPct: 0,
  marginPct: 0,
  failurePct: 0,
  roundPrice: false,
}

const line = (inputs: PricingInputs, key: string) =>
  computePricing(inputs).lines.find((item) => item.key === key)?.value ?? 0

test('produto real salvo: refugo 1/(1 − f) e margem sobre o preço', () => {
  // material 86 g × R$ 100/kg = 8,60 · energia 3,15 h × 0,12 kW × 1,76 = 0,66528
  // máquina 3,15 h × 2,50 = 7,875 · impressão 17,14028 ÷ 0,95 = 18,0424
  // preço 18,0424 ÷ (1 − 0,555) = 40,5447 → arredonda para 41,00
  const result = computePricing({
    ...zero,
    weightG: 86,
    manualCostPerKg: 100,
    printHours: 3.15,
    powerWatts: 120,
    energyTariff: 1.76,
    machineHourCost: 2.5,
    laborRate: 30,
    marginPct: 55.5,
    failurePct: 5,
    roundPrice: true,
  })
  expect(result.costPerPiece).toBeCloseTo(18.0424, 6)
  expect(result.suggestedPrice).toBe(41)
  expect(result.profitPerPiece).toBeCloseTo(41 - 18.0424, 6)
})

test('refugo não incide sobre frete, acabamento, agregados nem mão de obra', () => {
  // impressão 100 g × R$ 100/kg = 10 → 10 ÷ 0,8 = 12,50 (refugo 2,50)
  // frete 15 + caixa 2 + ímã 1 + 30 min × R$ 40/h = 20 entram sem refugo
  const inputs: PricingInputs = {
    ...zero,
    weightG: 100,
    manualCostPerKg: 100,
    shippingPerPiece: 15,
    finishing: [{ id: 'f', name: 'Caixa', quantity: 1, unitCost: 2 }],
    aggregates: [{ id: 'a', name: 'Ímã', quantity: 1, unitCost: 1 }],
    laborRate: 40,
    finishMinutes: 30,
    failurePct: 20,
  }
  expect(line(inputs, 'failure')).toBeCloseTo(2.5, 9)
  expect(computePricing(inputs).costPerPiece).toBeCloseTo(12.5 + 15 + 2 + 1 + 20, 9)
})

test('falha acima de 90% é limitada a 90%', () => {
  // 10 ÷ (1 − 0,9) = 100
  const result = computePricing({ ...zero, materialPerPiece: 10, failurePct: 100 })
  expect(result.costPerPiece).toBeCloseTo(100, 9)
  expect(Number.isFinite(result.suggestedPrice)).toBe(true)
})

test('arredondamento não sobe R$ 0,50 a mais por ruído de ponto flutuante', () => {
  // 9 ÷ (1 − 0,06 − 0,04) = 10,00 exatos
  expect(
    computePricing({ ...zero, materialPerPiece: 9, taxPct: 6, marginPct: 4, roundPrice: true })
      .suggestedPrice,
  ).toBe(10)
  // 4,90 ÷ 0,7 = 7,00 exatos
  expect(
    computePricing({ ...zero, materialPerPiece: 4.9, marginPct: 30, roundPrice: true }).suggestedPrice,
  ).toBe(7)
  // 4,907 ÷ 0,7 = 7,01 → próximo múltiplo de 0,50 é 7,50
  expect(
    computePricing({ ...zero, materialPerPiece: 4.907, marginPct: 30, roundPrice: true })
      .suggestedPrice,
  ).toBe(7.5)
})

test('cenário completo: purga, energia, máquina, mão de obra, rateio da mesa, taxas e margem', () => {
  // mesa de 10 peças em 3 h → 0,3 h/peça
  // material 45 g × R$ 110/kg × 1,08 = 5,346 · energia 0,3 × 0,12 × 0,95 = 0,0342 · máquina 0,3 × 1 = 0,3
  // impressão 5,6802 ÷ 0,95 = 5,9791579 · mão de obra (10 ÷ 10 + 6 + 3) min × R$ 40/h = 6,6666667
  // acabamento 0,15 + 0,50 = 0,65 · licença 20 ÷ 10 = 2 · overhead 50 ÷ 10 = 5
  // custo = 20,2958246 · taxa fixa 4 ÷ 1 = 4
  // preço = 24,2958246 ÷ (1 − 0,20 − 0,30) = 48,5916491 → 49,00
  // equilíbrio = 24,2958246 ÷ 0,80 = 30,3697807
  // lucro = 49 − 49 × 0,20 − 4 − 20,2958246 = 14,9041754
  const result = computePricing({ ...DEFAULT_PRICING_INPUTS, licenseCost: 20, overheadCost: 50 })
  expect(result.costPerPiece).toBeCloseTo(20.2958246, 6)
  expect(result.suggestedPrice).toBe(49)
  expect(result.breakEvenPrice).toBeCloseTo(30.3697807, 6)
  expect(result.profitPerPiece).toBeCloseTo(14.9041754, 6)
  expect(result.effectiveMarginPct).toBeCloseTo((14.9041754 / 49) * 100, 6)
  expect(result.lotCost).toBeCloseTo(202.958246, 5)
  expect(result.lotRevenue).toBe(490)
})

test('tempo de impressão e preparo são da mesa inteira, rateados pelas peças', () => {
  // mesa de 4 peças em 8 h → 2 h/peça: energia 2 × 0,1 kW × R$ 1 = 0,20 · máquina 2 × 2 = 4
  // preparo 20 min ÷ 4 = 5 min × R$ 60/h = 5 · acabamento 6 min por peça × R$ 60/h = 6
  const result = computePricing({
    ...zero,
    pieces: 4,
    printHours: 8,
    powerWatts: 100,
    energyTariff: 1,
    machineHourCost: 2,
    laborRate: 60,
    prepMinutes: 20,
    finishMinutes: 6,
  })
  expect(result.costPerPiece).toBeCloseTo(0.2 + 4 + 5 + 6, 9)
})

test('margem sobre o preço, não markup', () => {
  // custo 10, margem 30%: 10 ÷ 0,7 = 14,2857 (markup daria 13,00)
  const result = computePricing({ ...zero, materialPerPiece: 10, marginPct: 30 })
  expect(result.suggestedPrice).toBeCloseTo(14.2857143, 6)
  expect(result.effectiveMarginPct).toBeCloseTo(30, 9)
})

test('impostos + taxas + margem ≥ 100% não gera preço', () => {
  const result = computePricing({ ...zero, materialPerPiece: 10, taxPct: 50, marginPct: 50 })
  expect(result.invalidPct).toBe(true)
  expect(result.suggestedPrice).toBe(0)
})
