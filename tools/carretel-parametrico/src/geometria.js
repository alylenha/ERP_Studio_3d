// Geometria do carretel paramétrico de amostra (unidades: mm).
// Funciona no navegador e no Node: recebe o módulo wasm do manifold-3d já inicializado.
//
// Peças:
//   A  - lateral com tubo MACHO rosqueado longo (imprime com a lateral na mesa)
//   B  - lateral com bucha FÊMEA curta; a rosca atravessa a lateral, então o macho
//        pode sair pelo lado de fora quando a largura é pequena
//   C  - contraporca opcional, trava a largura escolhida por fora da lateral B

export const PADRAO = {
  encaixe: 'nucleo',     // nucleo: rosca no diâmetro do núcleo, bucha de B para fora
                         // interno: rosca fina dentro do núcleo, bucha de B para dentro (mais curto)
  diamExterno: 100,      // diâmetro das laterais
  diamNucleo: 56,        // diâmetro do núcleo onde o rolo assenta (mínimo é calculado)
  diamFuro: 40,          // furo central (eixo/suporte)
  larguraMin: 30,        // menor largura interna entre laterais
  larguraMax: 80,        // maior largura interna entre laterais
  espLateral: 2.4,       // espessura das laterais
  aro: 5,                // aro maciço na borda externa da lateral
  paredeTubo: 1.6,       // parede do tubo macho (entre furo e raiz da rosca)
  paredeBucha: 2.0,      // parede da bucha fêmea (fora da rosca)
  passo: 3,              // passo da rosca
  folga: 0.35,           // folga radial da rosca
  engajamentoMin: 12,    // rosca mínima engatada na largura máxima
  padrao: 'hex',         // solido | hex | furos | raios
  celula: 9,             // tamanho do furo da trama
  nervura: 2.2,          // largura das nervuras entre furos
  numRaios: 6,           // janelas do padrão "raios"
  etiqueta: true,        // setor liso para escrever/colar etiqueta
  furosPonta: true,      // furos para prender a ponta do filamento
  fendaBorda: true,      // fenda na borda que segura o filamento por atrito
  larguraFenda: 1.6,
  contraporca: true,
  alturaPorca: 8,
  densidade: 1.24,       // g/cm³ (PLA)
  diamFilamento: 1.75,
  fatorEmpacotamento: 0.8,
  margemRolo: 4,         // folga entre o rolo cheio e a borda da lateral
  qualidade: 'normal',   // rascunho | normal | fina
};

export const PRESETS_NUCLEO = {
  'Furo 40 mm / núcleo 56 mm (padrão)': { diamFuro: 40, diamNucleo: 56 },
  'Eixo fino: furo 30 mm / núcleo 48 mm': { diamFuro: 30, diamNucleo: 48 },
  'Furo largo 52 mm / núcleo 68 mm (suporte de carretel comum)': { diamFuro: 52, diamNucleo: 68 },
};

// flecha = quanto a corda entre duas fatias da extrusão torcida pode afundar no raio (mm).
// Esse afundamento come folga da rosca, então nos arquivos exportados ele fica bem abaixo da folga.
// "rascunho" serve só para a prévia na tela.
const QUALIDADE = {
  rascunho: { segCirc: 64, pontosRosca: 72, flecha: 0.4 },
  normal: { segCirc: 128, pontosRosca: 96, flecha: 0.03 },
  fina: { segCirc: 200, pontosRosca: 144, flecha: 0.015 },
};
function divisoesPorVolta(r, flecha) {
  const ang = Math.acos(Math.max(-1, 1 - flecha / r));   // meio ângulo entre fatias
  return Math.max(8, Math.ceil(Math.PI / ang));
}

// Perfil trapezoidal da rosca ao longo de um passo (u em [0,1)): raiz, flanco, crista, flanco.
// Flancos com 30% do passo e profundidade = 0,3 * passo -> flanco a 45°, imprime sem suporte.
const RAIZ = 0.25, FLANCO = 0.3, CRISTA = 0.15;
function perfil(u) {
  if (u < RAIZ) return 0;
  if (u < RAIZ + FLANCO) return (u - RAIZ) / FLANCO;
  if (u < RAIZ + FLANCO + CRISTA) return 1;
  return (1 - u) / FLANCO;
}

/** Calcula todas as cotas derivadas e avisos a partir dos parâmetros. */
export function derivar(entrada) {
  const p = { ...PADRAO, ...entrada };
  const prof = +(0.3 * p.passo).toFixed(3);
  const rFuro = p.diamFuro / 2;
  const R = p.diamExterno / 2;
  const t = p.espLateral;
  const nucleo = p.encaixe !== 'interno';
  const avisos = [];
  let rRaiz, rMaior, rFemea, rLuva, rNucleo, rNucleoMin, rInterno, nucleoOco, compBucha, compMacho, engajMax, sobraMin;
  if (nucleo) {
    // a crista do macho É o núcleo: o rolo apoia na rosca em toda a largura.
    // A bucha de B fica do lado de fora, então não precisa caber dentro do rolo.
    rNucleoMin = rFuro + 1.2 + prof;
    rMaior = Math.max(p.diamNucleo / 2, rNucleoMin);
    rRaiz = rMaior - prof;
    rInterno = Math.max(rFuro, rRaiz - p.paredeTubo);   // tubo vira casca fina
    rFemea = rMaior + p.folga;
    rLuva = rFemea + p.paredeBucha;
    rNucleo = rMaior;
    nucleoOco = false;
    compBucha = Math.max(p.engajamentoMin - t, 0);       // bucha externa: lateral + bucha = engajamento
    compMacho = p.larguraMax + t + compBucha;            // da face interna de A até a ponta
    engajMax = t + compBucha;
    sobraMin = p.larguraMax - p.larguraMin;              // quanto o macho sai além da bucha em larguraMin
  } else {
    rRaiz = rFuro + p.paredeTubo;                       // raiz da rosca macho
    rMaior = rRaiz + prof;                              // crista da rosca macho
    rFemea = rMaior + p.folga;                          // crista do furo fêmea
    rLuva = rFemea + p.paredeBucha;                     // luva rosqueada mínima
    rNucleoMin = rLuva;
    rNucleo = Math.max(p.diamNucleo / 2, rNucleoMin);
    rInterno = rFuro;
    nucleoOco = rNucleo - rLuva > 3;                    // núcleo maior que a luva: casca + nervuras
    compBucha = Math.max(p.larguraMin - 1, 5);
    compMacho = p.larguraMax - compBucha + p.engajamentoMin;
    engajMax = compMacho - (p.larguraMax - compBucha);  // = engajamentoMin
    sobraMin = compMacho - (p.larguraMin + t);          // quanto o macho sai por fora em larguraMin
    avisos.push(`O rolo só apoia no núcleo ao longo da bucha (${compBucha.toFixed(0)} mm); no resto fica sobre a rosca de Ø${(2 * rMaior).toFixed(1)}.`);
  }
  const zTopo = t + compMacho;
  // fim do furo rosqueado de B e base da contraporca, em função da largura w (referencial de A)
  const zFimB = (w) => (nucleo ? 2 * t + w + compBucha : 2 * t + w);
  const wMaxPorca = zTopo - zFimB(0) - 0.3 - p.alturaPorca;   // maior largura em que a contraporca cabe
  if (nucleo && rRaiz - p.paredeTubo < rFuro) avisos.push('Furo central grande para esse núcleo: o tubo fica com parede mais grossa e mais pesado.');
  if (R - p.aro < rNucleo + 8) avisos.push('Diâmetro externo pequeno demais para o núcleo e o aro.');
  if (engajMax < 3 * p.passo) avisos.push(`Engajamento na largura máxima (${engajMax.toFixed(1)} mm) é menor que 3 passos.`);
  if (p.larguraMax <= p.larguraMin) avisos.push('Largura máxima precisa ser maior que a mínima.');
  if (p.paredeTubo < 1.2) avisos.push('Parede do tubo abaixo de 1,2 mm fica frágil.');
  if (p.folga < 0.15) avisos.push('Folga abaixo de 0,15 mm costuma travar a rosca em FDM.');
  if (p.diamNucleo / 2 < rNucleoMin - 0.01) avisos.push(`Núcleo ajustado para o mínimo de ${(2 * rNucleoMin).toFixed(1)} mm (rosca + parede).`);
  return { p, nucleo, prof, rFuro, rRaiz, rMaior, rFemea, rLuva, rNucleo, rNucleoMin, rInterno, nucleoOco, R, t,
    compBucha, compMacho, engajMax, sobraMin, zTopo, wMaxPorca, avisos };
}

/**
 * Posição de montagem de B e C sobre A na largura w (referencial de A).
 * Toda rosca segue r = F(θ/360 − z/p) no próprio referencial.
 * - Encaixe interno: B é virada (θ→−θ, z→Z0−z); o perfil é simétrico, F(1,25 − u) = F(u),
 *   daí a fase fechada 360·(1,25 + Z0/p).
 * - Encaixe no núcleo: B não vira (a face da mesa fica para dentro e a bucha para fora),
 *   então basta deslocar a fase como na contraporca: 360·Z/p.
 */
export function posicao(d, w) {
  const p = d.p.passo, t = d.t;
  const mod = (x) => ((x % 360) + 360) % 360;
  let B;
  if (d.nucleo) {
    const z = t + w;               // face da mesa de B encostada no rolo
    B = { virar: false, z, fase: mod((360 * z) / p), z0: z, z1: Math.min(2 * t + w + d.compBucha, d.zTopo) };
  } else {
    const z = 2 * t + w;           // face externa de B
    B = { virar: true, z, fase: mod(360 * (1.25 + z / p)), z0: Math.max(t + w - d.compBucha, 0), z1: Math.min(z, d.zTopo) };
  }
  const zc = (d.nucleo ? 2 * t + w + d.compBucha : 2 * t + w) + 0.3;
  const C = { z: zc, fase: mod((360 * zc) / p), z0: zc, z1: Math.min(zc + d.p.alturaPorca, d.zTopo), cabe: d.zTopo - zc >= d.p.alturaPorca };
  return { B, C };
}

/** Ângulos (graus) que B e C giram para os filetes casarem com A na largura w. */
export function faseEncaixe(d, w) {
  const { B, C } = posicao(d, w);
  return { B: B.fase, C: C.fase };
}

/** Capacidade estimada de filamento (g) numa largura interna w. */
export function capacidade(d, w) {
  const { p, rNucleo, R } = d;
  const rRolo = R - p.margemRolo;
  if (rRolo <= rNucleo) return 0;
  const vol = Math.PI * (rRolo ** 2 - rNucleo ** 2) * w * p.fatorEmpacotamento; // mm³
  return (vol / 1000) * p.densidade;
}

/** Comprimento (m) de filamento correspondente a uma massa (g). */
export function metros(d, g) {
  const a = Math.PI * (d.p.diamFilamento / 2) ** 2; // mm²
  return ((g / d.p.densidade) * 1000) / a / 1000;
}

export function criarGerador(wasm) {
  const { Manifold, CrossSection } = wasm;
  const lixo = [];
  const g = (x) => { lixo.push(x); return x; };   // guarda objetos wasm para liberar no fim

  function limpar() { while (lixo.length) { const x = lixo.pop(); try { x.delete(); } catch { /* já liberado */ } } }

  function circulo(r, seg) { return g(CrossSection.circle(r, seg)); }
  function anel(rOut, rIn, seg) { return g(circulo(rOut, seg).subtract(circulo(rIn, seg))); }
  function cil(h, r1, r2, seg) { return g(Manifold.cylinder(h, r1, r2 ?? r1, seg)); }

  /** Seção transversal da rosca: raio varia com o ângulo seguindo o perfil. */
  function secaoRosca(rBase, prof, nPts, extra = 0) {
    const us = new Set();
    for (let i = 0; i < nPts; i++) us.add(i / nPts);
    [RAIZ, RAIZ + FLANCO, RAIZ + FLANCO + CRISTA].forEach((u) => us.add(u));
    const pts = [...us].sort((a, b) => a - b).map((u) => {
      const r = rBase + extra + prof * perfil(u);
      const a = 2 * Math.PI * u;
      return [r * Math.cos(a), r * Math.sin(a)];
    });
    return g(new CrossSection([pts]));
  }

  /** Sólido rosqueado (macho) entre z0 e z0+h; `extra` aumenta o raio (ferramenta fêmea). */
  function roscaSolida(d, q, z0, h, extra = 0) {
    const sec = secaoRosca(d.rRaiz, d.prof, q.pontosRosca, extra);
    const voltas = h / d.p.passo;
    const div = Math.max(1, Math.round(voltas * divisoesPorVolta(d.rFemea + 1, q.flecha)));
    // a fase depende do z absoluto para que macho e fêmea gerados separadamente casem
    const giro0 = (360 * z0) / d.p.passo;
    return g(g(g(Manifold.extrude(sec, h, div, 360 * voltas)).rotate([0, 0, giro0])).translate([0, 0, z0]));
  }

  // setor liso de ~55° no topo (eixo +Y) para etiqueta
  function emEtiqueta(cx, cy, raio) {
    const meia = (27.5 * Math.PI) / 180;
    const ang = Math.atan2(cx, cy);                // 0 no eixo +Y
    const rc = Math.hypot(cx, cy);
    const folgaAng = Math.asin(Math.min(1, raio / Math.max(rc, 1)));
    return Math.abs(ang) < meia + folgaAng;
  }

  /** Furos da trama aliviadora na lateral. */
  function trama(d, q, rIn, rOut) {
    const { p } = d;
    if (p.padrao === 'solido' || rOut - rIn < p.celula * 0.6) return null;
    if (p.padrao === 'raios') {
      const n = Math.max(3, Math.round(p.numRaios));
      const janela = anel(rOut, rIn, q.segCirc);
      const raios = [];
      for (let k = 0; k < n; k++) {
        raios.push(g(g(g(CrossSection.square([rOut * 2.2, p.nervura * 1.6], true)).translate([rOut * 1.1, 0])).rotate((360 * k) / n + 90 / n)));
      }
      const tudo = g(janela.subtract(g(CrossSection.union(raios))));
      return g(g(tudo.offset(-1.5, 'Round', 2, 24)).offset(1.5, 'Round', 2, 24));
    }
    const ri = p.celula / 2;                       // "raio interno" do furo
    const s = 2 * ri + p.nervura;                  // passo da malha hexagonal
    const hexR = ri / Math.cos(Math.PI / 6);
    const forma = p.padrao === 'hex'
      ? Array.from({ length: 6 }, (_, k) => { const a = Math.PI / 6 + (k * Math.PI) / 3; return [hexR * Math.cos(a), hexR * Math.sin(a)]; })
      : Array.from({ length: 24 }, (_, k) => { const a = (2 * Math.PI * k) / 24; return [ri * Math.cos(a), ri * Math.sin(a)]; });
    const raioForma = p.padrao === 'hex' ? hexR : ri;
    const n = Math.ceil(rOut / s) + 2;
    const furos = [];
    for (let j = -n; j <= n; j++) {
      for (let i = -n; i <= n; i++) {
        const cx = i * s + (Math.abs(j) % 2 ? s / 2 : 0);
        const cy = (j * s * Math.sqrt(3)) / 2;
        const rc = Math.hypot(cx, cy);
        if (rc - raioForma < rIn || rc + raioForma > rOut) continue;
        if (p.etiqueta && emEtiqueta(cx, cy, raioForma)) continue;
        furos.push(forma.map(([x, y]) => [x + cx, y + cy]));
      }
    }
    if (!furos.length) return null;
    return g(CrossSection.ofPolygons(furos, 'NonZero'));
  }

  /** Lateral 2D: disco com furo central, trama, furos para a ponta e fenda na borda. */
  function lateral2D(d, q, rFuroCentral, girarExtras) {
    const { p, R, rNucleo } = d;
    let s = g(circulo(R, q.segCirc).subtract(circulo(rFuroCentral, q.segCirc)));
    const rIn = rNucleo + 5, rOut = R - p.aro;
    let furos = trama(d, q, rIn, rOut);
    if (furos && p.padrao === 'raios' && p.etiqueta) {
      const meia = 27.5;
      const setor = [[0, 0]];
      for (let k = 0; k <= 12; k++) { const a = ((90 - meia + (2 * meia * k) / 12) * Math.PI) / 180; setor.push([R * 1.5 * Math.cos(a), R * 1.5 * Math.sin(a)]); }
      furos = g(furos.subtract(g(new CrossSection([setor]))));
    }
    if (furos) s = g(s.subtract(furos));
    const extras = [];
    if (p.furosPonta) {
      // furos Ø2,2 perto do núcleo e no aro, dos dois lados da etiqueta
      for (const [r, a] of [[rNucleo + 2.5, 55], [rNucleo + 2.5, 125], [R - p.aro / 2, 55], [R - p.aro / 2, 125]]) {
        const ar = ((a + girarExtras) * Math.PI) / 180;
        extras.push(g(circulo(1.1, 20).translate([r * Math.cos(ar), r * Math.sin(ar)])));
      }
    }
    if (p.fendaBorda) {
      const comp = Math.min(p.aro + 2, 8);
      for (const a of [-90, 30, 150]) {
        extras.push(g(g(g(CrossSection.square([comp * 2, p.larguraFenda], true)).translate([R, 0])).rotate(a + girarExtras)));
      }
    }
    if (extras.length) s = g(s.subtract(g(CrossSection.union(extras))));
    return s;
  }

  function pecaA(d, q) {
    const { t, rFuro, rMaior, rRaiz, compMacho } = d;
    const lat = g(Manifold.extrude(lateral2D(d, q, rFuro, 0), t));
    // tubo macho de z=0 até z=t+compMacho (atravessa a lateral), chanfro na ponta
    const zTopo = t + compMacho;
    let rosca = roscaSolida(d, q, 0, zTopo);
    const ch = d.prof + 0.4;
    const envelope = g(Manifold.union([
      cil(zTopo - ch, rMaior + 1, rMaior + 1, q.segCirc),
      g(cil(ch, rMaior, rRaiz - 0.4, q.segCirc).translate([0, 0, zTopo - ch])),
    ]));
    rosca = g(rosca.intersect(envelope));
    let corpo = g(Manifold.union([lat, rosca]));
    corpo = g(corpo.subtract(g(cil(zTopo + 2, rFuro, rFuro, q.segCirc).translate([0, 0, -1]))));
    if (d.nucleo && d.rInterno > rFuro + 0.01) {
      // tubo vira casca: a lateral mantém o furo do eixo e serve de fundo
      corpo = g(corpo.subtract(g(cil(zTopo - t + 1, d.rInterno, d.rInterno, q.segCirc).translate([0, 0, t]))));
    }
    return corpo;
  }

  function pecaB(d, q) {
    const { p, t, rFemea, rLuva, rNucleo, nucleoOco, compBucha } = d;
    const lat = g(Manifold.extrude(lateral2D(d, q, rFemea - 0.5, 180), t));
    // bucha: luva rosqueada + (casca externa e nervuras se o núcleo for bem maior)
    let secBucha = null;
    if (d.nucleo) {
      // bucha externa: fica do lado de fora do rolo, só precisa da parede da rosca
      if (compBucha > 0) secBucha = anel(rLuva, rFemea - 0.5, q.segCirc);
    } else if (nucleoOco) {
      const luva = anel(rLuva, rFemea - 0.5, q.segCirc);
      const casca = anel(rNucleo, rNucleo - 1.2, q.segCirc);
      const nerv = [];
      for (let k = 0; k < 6; k++) {
        nerv.push(g(g(g(CrossSection.square([rNucleo - rLuva + 1.2, 1.6], true)).translate([(rNucleo + rLuva) / 2 - 0.3, 0])).rotate(30 + 60 * k)));
      }
      secBucha = g(CrossSection.union([luva, casca, ...nerv]));
    } else {
      secBucha = anel(rNucleo, rFemea - 0.5, q.segCirc);
    }
    let corpo = lat;
    if (secBucha) {
      const bucha = g(g(Manifold.extrude(secBucha, compBucha)).translate([0, 0, t - 0.01]));
      corpo = g(Manifold.union([lat, bucha]));
    }
    const hTot = t + compBucha;
    corpo = g(corpo.subtract(roscaSolida(d, q, -1, hTot + 2, p.folga)));
    // chanfros de entrada nas duas faces
    const c = d.prof + 0.6;
    corpo = g(corpo.subtract(g(cil(c, rFemea - 0.2, rFemea + c, q.segCirc).translate([0, 0, hTot - c + 0.001]))));
    corpo = g(corpo.subtract(g(cil(c, rFemea + c, rFemea - 0.2, q.segCirc).translate([0, 0, -0.001]))));
    return corpo;
  }

  function pecaC(d, q) {
    const { p, rFemea } = d;
    const h = p.alturaPorca;
    const rExt = rFemea + 4;
    // contorno serrilhado para apertar com a mão
    const n = 24, pts = [];
    for (let k = 0; k < n * 4; k++) {
      const a = (2 * Math.PI * k) / (n * 4);
      const r = rExt + (k % 4 < 2 ? 1.2 : 0);
      pts.push([r * Math.cos(a), r * Math.sin(a)]);
    }
    let corpo = g(Manifold.extrude(g(new CrossSection([pts])), h));
    corpo = g(corpo.subtract(roscaSolida(d, q, -1, h + 2, p.folga)));
    const c = d.prof + 0.6;
    corpo = g(corpo.subtract(g(cil(c, rFemea - 0.2, rFemea + c, q.segCirc).translate([0, 0, h - c + 0.001]))));
    corpo = g(corpo.subtract(g(cil(c, rFemea + c, rFemea - 0.2, q.segCirc).translate([0, 0, -0.001]))));
    return corpo;
  }

  /**
   * Gera as peças. Retorna Manifolds "donos" (o chamador chama .delete() quando
   * não precisar mais) e as cotas derivadas.
   */
  function gerar(entrada) {
    const d = derivar(entrada);
    const q = QUALIDADE[d.p.qualidade] || QUALIDADE.normal;
    try {
      const pecas = { A: pecaA(d, q), B: pecaB(d, q) };
      if (d.p.contraporca) pecas.C = pecaC(d, q);
      for (const k of Object.keys(pecas)) {
        pecas[k].numTri();   // força a avaliação (o manifold é preguiçoso) antes de liberar intermediários
        const i = lixo.indexOf(pecas[k]);
        if (i >= 0) lixo.splice(i, 1);
      }
      return { d, pecas };
    } finally {
      limpar();
    }
  }

  /**
   * Posiciona B (e C) montados sobre A numa largura interna w, no referencial de A.
   * `fase`/`faseC` giram B/C em torno do eixo (graus) para casar os filetes.
   * Retorna Manifolds novos (o chamador libera B e C).
   */
  function montar(d, pecas, w, fase, faseC) {
    const pos = posicao(d, w);
    fase ??= pos.B.fase; faseC ??= pos.C.fase;
    const out = { A: pecas.A };
    // rotate([x,y,z]) aplica X, depois Y, depois Z: vira B (se preciso) e gira em torno do eixo
    const b1 = pecas.B.rotate([pos.B.virar ? 180 : 0, 0, fase]);
    out.B = b1.translate([0, 0, pos.B.z]);
    out.B.numTri();
    b1.delete();
    if (pecas.C) {
      const c1 = pecas.C.rotate([0, 0, faseC]);
      out.C = c1.translate([0, 0, pos.C.z]);
      out.C.numTri();
      c1.delete();
    }
    return out;
  }

  /**
   * Interferência (mm³) entre A e B (ou C) montados na largura w, medida só na zona
   * rosqueada engatada: recorta as duas peças com um cilindro antes do booleano,
   * o que permite testar na resolução real de exportação sem estourar a memória do wasm.
   */
  function interferencia(d, pecas, w, chave = 'B', desvio = 0) {
    const pos = posicao(d, w)[chave];
    const z1 = pos.z1;
    const z0 = Math.max(pos.z0, z1 - 3 * d.p.passo);
    // monta só a peça testada e avalia cada passo antes de liberar o anterior
    // (o manifold é preguiçoso; com a malha fina, encadear tudo estoura a memória do wasm)
    const vivos = [];
    const v_ = (x) => { x.numTri(); vivos.push(x); return x; };
    try {
      const corte = v_(v_(Manifold.cylinder(z1 - z0, d.rFemea + 1.5, d.rFemea + 1.5, 128)).translate([0, 0, z0]));
      const peca = v_(v_(pecas[chave].rotate([pos.virar ? 180 : 0, 0, pos.fase + desvio])).translate([0, 0, pos.z]));
      const b = v_(peca.intersect(corte));
      const a = v_(pecas.A.intersect(corte));
      return v_(a.intersect(b)).volume();
    } finally {
      vivos.forEach((x) => x.delete());
    }
  }

  return { gerar, montar, interferencia };
}

export function inicializar(wasm) {
  wasm.setup();
  return criarGerador(wasm);
}
