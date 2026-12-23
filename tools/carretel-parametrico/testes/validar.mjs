// Validação no Node: gera as peças na resolução de exportação, confere se são sólidos
// fechados, calcula peso e monta A+B (+C) virtualmente procurando interferência na rosca.
// Uso: node testes/validar.mjs [--stl] [--varredura] [padrao=hex] [qualidade=normal] ...
import Module from '../vendor/manifold.js';
import { writeFileSync, mkdirSync } from 'node:fs';
import { inicializar, capacidade, metros, posicao, PRESETS_NUCLEO } from '../src/geometria.js';
import { malha, stlBinario, tresMF } from '../src/exportar.js';

const args = process.argv.slice(2);
const salvar = args.includes('--stl');
const varredura = args.includes('--varredura');
const base = {};
for (const a of args.filter((x) => x.includes('='))) {
  const [k, v] = a.split('=');
  base[k] = isNaN(+v) ? (v === 'true' ? true : v === 'false' ? false : v) : +v;
}

const wasm = await Module();
const ger = inicializar(wasm);
let falhas = 0;
const ok = (cond, msg) => { console.log(`${cond ? 'OK   ' : 'FALHA'} ${msg}`); if (!cond) falhas++; };
const LIMITE = 1e-3;   // mm³

function validar(param, detalhado) {
  const t0 = performance.now();
  const { d, pecas } = ger.gerar(param);
  const rot = JSON.stringify(param);
  if (detalhado) console.log(`Geração: ${(performance.now() - t0).toFixed(0)} ms`);
  let total = 0;
  for (const [k, m] of Object.entries(pecas)) {
    const vol = m.volume() / 1000;
    const g = vol * d.p.densidade;
    total += g;
    const valido = m.status().value === 0 && !m.isEmpty();
    if (detalhado || !valido) ok(valido, `${rot} peça ${k}: sólido fechado (status ${m.status().value}), genus ${m.genus()}, ${m.numTri()} triângulos, ${vol.toFixed(1)} cm³ ≈ ${g.toFixed(1)} g`);
  }
  const larguras = [d.p.larguraMin, Math.round((d.p.larguraMin + d.p.larguraMax) / 2), d.p.larguraMax];
  const interf = larguras.map((w) => ger.interferencia(d, pecas, w));
  ok(interf.every((v) => v < LIMITE), `${rot} A+B em ${larguras.join('/')} mm: interferência ${interf.map((v) => v.toFixed(4)).join(' / ')} mm³`);
  if (pecas.C && posicao(d, d.p.larguraMin).C.cabe) {
    const v = ger.interferencia(d, pecas, d.p.larguraMin, 'C');
    ok(v < LIMITE, `${rot} contraporca em ${d.p.larguraMin} mm: interferência ${v.toFixed(4)} mm³`);
  }
  if (detalhado) {
    ok(ger.interferencia(d, pecas, d.p.larguraMax, 'B', 180) > 1, 'Controle: B meia volta fora de fase colide (o teste enxerga colisão)');
    ok(total <= 100, `Peso total ≈ ${total.toFixed(1)} g (meta ≤ 100 g, peças maciças)`);
    ok(d.engajMax >= 3 * d.p.passo, `Engajamento na largura máxima: ${d.engajMax.toFixed(1)} mm (${(d.engajMax / d.p.passo).toFixed(1)} passos)`);
    console.log(`Núcleo ${(2 * d.rNucleo).toFixed(1)} mm, rosca Ø${(2 * d.rMaior).toFixed(1)} × passo ${d.p.passo}, macho ${d.compMacho.toFixed(1)} mm, bucha ${d.compBucha.toFixed(1)} mm`);
    console.log(`Em ${d.p.larguraMin} mm o macho sai ${d.sobraMin.toFixed(1)} mm por fora de B; contraporca trava até ${d.wMaxPorca.toFixed(0)} mm de largura`);
    console.log(`Encaixe: ${d.nucleo ? 'rosca no núcleo, bucha externa' : 'bucha interna'}; comprimento total em ${d.p.larguraMin} mm: ${(d.zTopo).toFixed(1)} mm`);
    for (const w of larguras) {
      const c = capacidade(d, w);
      console.log(`Capacidade em ${w} mm: ≈ ${c.toFixed(0)} g (${metros(d, c).toFixed(0)} m de ${d.p.diamFilamento} mm)`);
    }
    d.avisos.forEach((a) => console.log(`AVISO ${a}`));
  }
  return { d, pecas };
}

const { d, pecas } = validar(base, true);

// Controle: com folga negativa a rosca colide mesmo na fase certa.
{
  const apertado = ger.gerar({ ...base, folga: -0.3, contraporca: false });
  const v = ger.interferencia(apertado.d, apertado.pecas, d.p.larguraMax);
  ok(v > 1, `Controle: folga negativa colide (${v.toFixed(1)} mm³)`);
  Object.values(apertado.pecas).forEach((m) => m.delete());
}

if (salvar) {
  mkdirSync(new URL('../saida/', import.meta.url), { recursive: true });
  const objs = [];
  let dx = 0;
  for (const [k, m] of Object.entries(pecas)) {
    const ms = malha(m);
    writeFileSync(new URL(`../saida/carretel_${k}.stl`, import.meta.url), stlBinario(ms, k));
    objs.push({ nome: `Carretel ${k}`, malha: ms, dx, dy: 0 });
    dx += k === 'C' ? 2 * d.rFemea + 15 : 2 * d.R + 8;
  }
  writeFileSync(new URL('../saida/carretel.3mf', import.meta.url), tresMF(objs));
  console.log('Arquivos gravados em saida/');
}
Object.values(pecas).forEach((m) => m.delete());

if (varredura) {
  console.log('\nVarredura de variações:');
  const casos = [
    ...Object.values(PRESETS_NUCLEO),
    { padrao: 'raios' }, { padrao: 'furos' }, { padrao: 'solido' },
    { qualidade: 'fina' }, { passo: 4 }, { diamExterno: 140, diamNucleo: 80 },
    { larguraMin: 20, larguraMax: 60 }, { encaixe: 'interno' },
  ];
  for (const c of casos) {
    const r = validar({ ...base, ...c }, false);
    Object.values(r.pecas).forEach((m) => m.delete());
  }
}
console.log(falhas ? `\n${falhas} falha(s)` : '\nTudo certo');
process.exit(falhas ? 1 : 0);
