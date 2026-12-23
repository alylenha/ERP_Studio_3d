// Web Worker: roda o manifold-3d fora da thread da interface.
import Module from '../vendor/manifold.js';
import { inicializar } from './geometria.js';
import { malha, stlBinario, tresMF } from './exportar.js';

let ger = null;
const pronto = Module().then((w) => { ger = inicializar(w); });

self.onmessage = async ({ data }) => {
  const { id, tipo, params } = data;
  try {
    await pronto;
    const t0 = performance.now();
    // arquivos exportados nunca saem em "rascunho": a malha grossa come a folga da rosca
    const p = tipo === 'previa' || params.qualidade === 'fina' ? params : { ...params, qualidade: 'normal' };
    const { d, pecas } = ger.gerar(p);
    const res = { id, ms: 0, d: { ...d }, pecas: {} };
    const transf = [];
    try {
      for (const [k, m] of Object.entries(pecas)) {
        const ms = malha(m);
        res.pecas[k] = { volume: m.volume(), tri: ms.tri.length / 3 };
        if (tipo === 'previa') {
          res.pecas[k].pos = ms.pos; res.pecas[k].idx = ms.tri;
          transf.push(ms.pos.buffer, ms.tri.buffer);
        } else {
          res.pecas[k].malha = ms;
        }
      }
      if (tipo === 'stl') {
        const k = data.peca;
        res.arquivo = stlBinario(res.pecas[k].malha, k);
      } else if (tipo === '3mf') {
        let dx = 0;
        const objs = Object.entries(res.pecas).map(([k, v]) => {
          const o = { nome: `Carretel ${k}`, malha: v.malha, dx, dy: 0 };
          dx += k === 'C' ? 2 * d.rFemea + 15 : 2 * d.R + 8;
          return o;
        });
        res.arquivo = tresMF(objs);
      }
      if (tipo !== 'previa') for (const v of Object.values(res.pecas)) delete v.malha;
    } finally {
      Object.values(pecas).forEach((m) => m.delete());
    }
    res.ms = performance.now() - t0;
    if (res.arquivo) transf.push(res.arquivo.buffer);
    self.postMessage(res, transf);
  } catch (e) {
    self.postMessage({ id, erro: String(e?.message || e) });
  }
};
