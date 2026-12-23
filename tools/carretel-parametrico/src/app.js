import * as THREE from 'three';
import { OrbitControls } from '../vendor/OrbitControls.js';
import { PADRAO, PRESETS_NUCLEO, capacidade, metros, posicao } from './geometria.js';

// ---------- esquema de parâmetros da interface ----------
const GRUPOS = [
  ['Medidas', [
    { k: 'diamExterno', r: 'Diâmetro externo', u: 'mm', min: 70, max: 200, s: 1 },
    { k: 'larguraMin', r: 'Largura interna mínima', u: 'mm', min: 10, max: 80, s: 1, d: 'Rolo mais estreito que o carretel aceita' },
    { k: 'larguraMax', r: 'Largura interna máxima', u: 'mm', min: 20, max: 120, s: 1, d: 'Rolo mais largo; define o comprimento do tubo macho' },
    { k: 'espLateral', r: 'Espessura das laterais', u: 'mm', min: 1.6, max: 5, s: 0.2 },
    { k: 'aro', r: 'Aro maciço na borda', u: 'mm', min: 3, max: 12, s: 0.5 },
  ]],
  ['Núcleo e eixo', [
    { k: 'encaixe', r: 'Encaixe', tipo: 'sel', op: [['nucleo', 'Rosca no núcleo (apoio total)'], ['interno', 'Bucha interna (mais curto)']] },
    { k: 'preset', r: 'Preset', tipo: 'preset' },
    { k: 'diamFuro', r: 'Furo central (eixo)', u: 'mm', min: 15, max: 80, s: 0.5 },
    { k: 'diamNucleo', r: 'Diâmetro do núcleo', u: 'mm', min: 20, max: 110, s: 0.5, d: 'Na rosca no núcleo é a crista da rosca: use 0,5 a 1 mm a menos que o furo do rolo' },
    { k: 'paredeTubo', r: 'Parede do tubo macho', u: 'mm', min: 1, max: 4, s: 0.1 },
    { k: 'paredeBucha', r: 'Parede da bucha fêmea', u: 'mm', min: 1.2, max: 5, s: 0.1 },
  ]],
  ['Rosca', [
    { k: 'passo', r: 'Passo', u: 'mm', min: 2, max: 6, s: 0.5 },
    { k: 'folga', r: 'Folga radial', u: 'mm', min: 0.1, max: 0.8, s: 0.05, d: '0,30–0,40 para a maioria das impressoras' },
    { k: 'engajamentoMin', r: 'Rosca engatada na largura máx.', u: 'mm', min: 6, max: 30, s: 1 },
    { k: 'contraporca', r: 'Gerar contraporca', tipo: 'bool' },
    { k: 'alturaPorca', r: 'Altura da contraporca', u: 'mm', min: 4, max: 15, s: 0.5 },
  ]],
  ['Laterais', [
    { k: 'padrao', r: 'Trama', tipo: 'sel', op: [['hex', 'Hexagonal'], ['furos', 'Grade de furos'], ['raios', 'Raios (janelas)'], ['solido', 'Sólido']] },
    { k: 'celula', r: 'Tamanho do furo', u: 'mm', min: 4, max: 20, s: 0.5 },
    { k: 'nervura', r: 'Nervura entre furos', u: 'mm', min: 1.2, max: 6, s: 0.1 },
    { k: 'numRaios', r: 'Número de raios', min: 3, max: 12, s: 1 },
    { k: 'etiqueta', r: 'Área lisa para etiqueta', tipo: 'bool' },
    { k: 'furosPonta', r: 'Furos para a ponta do filamento', tipo: 'bool' },
    { k: 'fendaBorda', r: 'Fendas de trava na borda', tipo: 'bool' },
    { k: 'larguraFenda', r: 'Largura da fenda', u: 'mm', min: 1.2, max: 2.2, s: 0.05 },
  ]],
  ['Material e malha', [
    { k: 'densidade', r: 'Densidade', u: 'g/cm³', min: 0.9, max: 1.6, s: 0.01, d: 'PLA 1,24 · PETG 1,27 · ABS 1,04' },
    { k: 'diamFilamento', r: 'Filamento', tipo: 'sel', op: [['1.75', '1,75 mm'], ['2.85', '2,85 mm']] },
    { k: 'fatorEmpacotamento', r: 'Empacotamento do rolo', min: 0.5, max: 0.9, s: 0.01 },
    { k: 'qualidade', r: 'Resolução do arquivo', tipo: 'sel', op: [['normal', 'Normal'], ['fina', 'Fina (arquivo maior)']], d: 'A prévia na tela usa resolução reduzida; os arquivos não.' },
  ]],
];

const CHAVE_LS = 'carretel-parametrico:v1';
let params = { ...PADRAO };
try { Object.assign(params, JSON.parse(localStorage.getItem(CHAVE_LS) || '{}')); } catch { /* sem armazenamento */ }

const $ = (s) => document.querySelector(s);
const fmt = (v, c = 1) => Number(v).toLocaleString('pt-BR', { minimumFractionDigits: c, maximumFractionDigits: c });

function montarPainel() {
  const painel = $('#parametros');
  painel.innerHTML = '';
  for (const [titulo, campos] of GRUPOS) {
    const fs = document.createElement('details');
    fs.open = titulo !== 'Material e malha';
    fs.innerHTML = `<summary>${titulo}</summary>`;
    for (const c of campos) {
      const linha = document.createElement('label');
      linha.className = 'campo';
      linha.dataset.k = c.k;
      if (c.tipo === 'bool') {
        linha.classList.add('bool');
        linha.innerHTML = `<input type="checkbox" ${params[c.k] ? 'checked' : ''}><span>${c.r}</span>`;
        linha.querySelector('input').onchange = (e) => mudar(c.k, e.target.checked);
      } else if (c.tipo === 'sel' || c.tipo === 'preset') {
        const ops = c.tipo === 'preset'
          ? [['', 'Personalizado'], ...Object.keys(PRESETS_NUCLEO).map((n) => [n, n])]
          : c.op;
        linha.innerHTML = `<span class="rot">${c.r}</span><select>${ops.map(([v, n]) => `<option value="${v}">${n}</option>`).join('')}</select>`;
        const sel = linha.querySelector('select');
        if (c.tipo === 'preset') {
          sel.value = '';
          sel.onchange = () => { if (sel.value) { Object.assign(params, PRESETS_NUCLEO[sel.value]); montarPainel(); agendar(); } };
        } else {
          sel.value = String(params[c.k]);
          sel.onchange = () => mudar(c.k, c.k === 'diamFilamento' ? +sel.value : sel.value);
        }
      } else {
        linha.innerHTML = `<span class="rot">${c.r}${c.u ? ` <em>${c.u}</em>` : ''}</span>
          <span class="par"><input type="range" min="${c.min}" max="${c.max}" step="${c.s}" value="${params[c.k]}">
          <input type="number" min="${c.min}" max="${c.max}" step="${c.s}" value="${params[c.k]}"></span>
          ${c.d ? `<small>${c.d}</small>` : ''}`;
        const [rg, nb] = linha.querySelectorAll('input');
        rg.oninput = () => { nb.value = rg.value; mudar(c.k, +rg.value); };
        nb.onchange = () => { rg.value = nb.value; mudar(c.k, +nb.value); };
      }
      fs.appendChild(linha);
    }
    painel.appendChild(fs);
  }
  visibilidade();
}

function visibilidade() {
  const mostra = (k, v) => { const el = document.querySelector(`.campo[data-k="${k}"]`); if (el) el.hidden = !v; };
  mostra('alturaPorca', params.contraporca);
  mostra('larguraFenda', params.fendaBorda);
  mostra('numRaios', params.padrao === 'raios');
  mostra('celula', params.padrao === 'hex' || params.padrao === 'furos');
  mostra('nervura', params.padrao !== 'solido');
}

function mudar(k, v) {
  params[k] = v;
  visibilidade();
  if (k === 'larguraMin' || k === 'larguraMax') ajustarSlider();
  try { localStorage.setItem(CHAVE_LS, JSON.stringify(params)); } catch { /* ignora */ }
  agendar();
}

// ---------- worker ----------
const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
let seq = 0;
const pendentes = new Map();
worker.onmessage = ({ data }) => { const r = pendentes.get(data.id); pendentes.delete(data.id); r?.(data); };
function pedir(msg) { const id = ++seq; return new Promise((res) => { pendentes.set(id, res); worker.postMessage({ ...msg, id }); }); }

let timer = null, ultimo = 0;
function agendar() {
  clearTimeout(timer);
  $('#estado').textContent = 'Gerando…';
  timer = setTimeout(atualizar, 250);
}

async function atualizar() {
  const meu = ++ultimo;
  const r = await pedir({ tipo: 'previa', params: { ...params, qualidade: 'rascunho' } });
  if (meu !== ultimo) return;   // chegou outra mudança no meio
  if (r.erro) { $('#estado').textContent = `Erro: ${r.erro}`; return; }
  ultimoResultado = r;
  desenhar(r);
  estatisticas(r);
  $('#estado').textContent = `Prévia gerada em ${fmt(r.ms / 1000, 1)} s`;
}

// ---------- 3D ----------
const cena = new THREE.Scene();
const visor = $('#visor');
const render = new THREE.WebGLRenderer({ antialias: true, alpha: true });
render.setPixelRatio(Math.min(devicePixelRatio, 2));
visor.appendChild(render.domElement);
const cam = new THREE.PerspectiveCamera(35, 1, 1, 5000);
cam.up.set(0, 0, 1);
cam.position.set(180, -220, 160);
const ctl = new OrbitControls(cam, render.domElement);
ctl.enableDamping = true;
cena.add(new THREE.HemisphereLight(0xffffff, 0x445566, 1.6));
const sol = new THREE.DirectionalLight(0xffffff, 1.6);
sol.position.set(150, -100, 300);
cena.add(sol);
const grade = new THREE.GridHelper(400, 40, 0x888888, 0x444444);
grade.rotation.x = Math.PI / 2;
grade.material.transparent = true; grade.material.opacity = 0.35;
cena.add(grade);
const grupo = new THREE.Group();
cena.add(grupo);

const CORES = { A: 0xf2b134, B: 0x3aa6a0, C: 0xd9534f };
let ultimoResultado = null;
let modo = 'montado';

function geo(peca) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(peca.pos, 3));
  g.setIndex(new THREE.BufferAttribute(peca.idx, 1));
  g.computeVertexNormals();
  return g;
}
function material(cor) { return new THREE.MeshStandardMaterial({ color: cor, roughness: 0.55, metalness: 0.05, flatShading: false }); }

function desenhar(r) {
  grupo.traverse((o) => { o.geometry?.dispose(); o.material?.dispose?.(); });
  grupo.clear();
  const d = r.d;
  const larg = +$('#largura').value;
  const objs = {};
  for (const [k, p] of Object.entries(r.pecas)) objs[k] = new THREE.Mesh(geo(p), material(CORES[k]));
  if (modo === 'montado') {
    const pos = posicao(d, larg);
    grupo.add(objs.A);
    // mesma transformação do manifold: vira em X (se preciso), gira em Z para casar o filete, sobe até a largura
    const m = new THREE.Matrix4().makeRotationZ(THREE.MathUtils.degToRad(pos.B.fase));
    if (pos.B.virar) m.multiply(new THREE.Matrix4().makeRotationX(Math.PI));
    m.setPosition(0, 0, pos.B.z);
    objs.B.matrixAutoUpdate = false; objs.B.matrix.copy(m);
    grupo.add(objs.B);
    if (objs.C && pos.C.cabe) {
      objs.C.rotation.z = THREE.MathUtils.degToRad(pos.C.fase);
      objs.C.position.z = pos.C.z;
      grupo.add(objs.C);
    }
    if ($('#mostrarRolo').checked) {
      const rOut = d.R - d.p.margemRolo, rIn = d.rNucleo + 0.3;
      const forma = new THREE.Shape().absarc(0, 0, rOut, 0, Math.PI * 2);
      forma.holes.push(new THREE.Path().absarc(0, 0, rIn, 0, Math.PI * 2, true));
      const rolo = new THREE.Mesh(new THREE.ExtrudeGeometry(forma, { depth: larg - 0.6, bevelEnabled: false, curveSegments: 64 }),
        new THREE.MeshStandardMaterial({ color: 0x8e6cf0, transparent: true, opacity: 0.35, depthWrite: false }));
      rolo.position.z = d.t + 0.3;
      grupo.add(rolo);
    }
  } else {
    let x = 0;
    for (const k of Object.keys(objs)) {
      const raio = k === 'C' ? d.rFemea + 5.2 : d.R;
      x += raio;
      objs[k].position.x = x;
      x += raio + 10;
      grupo.add(objs[k]);
    }
    grupo.children.forEach((o) => { o.position.x -= x / 2 - 5; });
  }
}

function enquadrar() {
  const caixa = new THREE.Box3().setFromObject(grupo);
  const c = caixa.getCenter(new THREE.Vector3());
  const t = caixa.getSize(new THREE.Vector3()).length();
  ctl.target.copy(c);
  cam.position.copy(c).add(new THREE.Vector3(0.55, -0.75, 0.6).normalize().multiplyScalar(t * 1.35));
}

function redimensionar() {
  const { clientWidth: w, clientHeight: h } = visor;
  render.setSize(w, h, false);
  cam.aspect = w / h; cam.updateProjectionMatrix();
}
new ResizeObserver(redimensionar).observe(visor);
(function loop() { ctl.update(); render.render(cena, cam); requestAnimationFrame(loop); })();

// ---------- estatísticas ----------
function estatisticas(r) {
  const d = r.d;
  const larg = +$('#largura').value;
  let total = 0;
  const linhas = Object.entries(r.pecas).map(([k, p]) => {
    const g = (p.volume / 1000) * d.p.densidade;
    total += g;
    const nome = { A: 'A · lateral com tubo macho', B: 'B · lateral com bucha fêmea', C: 'C · contraporca' }[k];
    return `<tr><td><i style="background:#${CORES[k].toString(16).padStart(6, '0')}"></i>${nome}</td><td>${fmt(g)} g</td></tr>`;
  });
  const capW = capacidade(d, larg);
  $('#tabelaPecas').innerHTML = `${linhas.join('')}<tr class="tot"><td>Carretel completo</td><td>${fmt(total)} g</td></tr>`;
  $('#pesoTotal').textContent = `${fmt(total, 0)} g`;
  $('#pesoTotal').className = total > 100 ? 'ruim' : 'bom';
  $('#capAtual').textContent = `${fmt(capW, 0)} g`;
  $('#capMetros').textContent = `${fmt(metros(d, capW), 0)} m`;
  $('#cotas').innerHTML = `
    <li>Núcleo Ø${fmt(2 * d.rNucleo)} mm, furo Ø${fmt(d.p.diamFuro)} mm</li>
    <li>Rosca Ø${fmt(2 * d.rMaior)} × passo ${fmt(d.p.passo)} mm, folga ${fmt(d.p.folga, 2)} mm</li>
    ${d.nucleo
    ? `<li>Tubo macho ${fmt(d.compMacho)} mm · bucha externa ${fmt(d.compBucha)} mm · comprimento total ${fmt(d.zTopo)} mm</li>
    <li>O rolo apoia na rosca em toda a largura. Rosca engatada: ${fmt(d.engajMax)} mm (lateral + bucha de B)</li>
    <li>Em ${d.p.larguraMin} mm o tubo sai ${fmt(d.sobraMin)} mm além da bucha${d.p.contraporca ? `; a contraporca trava até ${fmt(d.wMaxPorca, 0)} mm de largura` : ''}</li>`
    : `<li>Tubo macho ${fmt(d.compMacho)} mm · bucha ${fmt(d.compBucha)} mm</li>
    <li>Rosca engatada: ${fmt(d.engajMax)} mm em ${d.p.larguraMax} mm e toda a bucha em ${d.p.larguraMin} mm</li>
    <li>Em ${d.p.larguraMin} mm o tubo sai ${fmt(Math.max(0, d.sobraMin))} mm por fora da lateral B${d.p.contraporca ? `; a contraporca trava até ${fmt(d.wMaxPorca, 0)} mm de largura` : ''}</li>`}
    <li>Capacidade: ${fmt(capacidade(d, d.p.larguraMin), 0)} g em ${d.p.larguraMin} mm até ${fmt(capacidade(d, d.p.larguraMax), 0)} g em ${d.p.larguraMax} mm</li>`;
  const avisos = [...d.avisos];
  if (total > 100) avisos.push('Carretel acima de 100 g. Reduza o diâmetro externo, a largura máxima ou use uma trama mais aberta.');
  $('#avisos').innerHTML = avisos.map((a) => `<li>${a}</li>`).join('');
}

// ---------- controles ----------
function ajustarSlider() {
  const s = $('#largura');
  s.min = params.larguraMin; s.max = params.larguraMax;
  if (+s.value < params.larguraMin || +s.value > params.larguraMax) s.value = Math.round((params.larguraMin + params.larguraMax) / 2);
  $('#larguraTxt').textContent = `${s.value} mm`;
}
$('#largura').oninput = () => { $('#larguraTxt').textContent = `${$('#largura').value} mm`; if (ultimoResultado) { desenhar(ultimoResultado); estatisticas(ultimoResultado); } };
$('#mostrarRolo').onchange = () => ultimoResultado && desenhar(ultimoResultado);
for (const b of document.querySelectorAll('[data-modo]')) {
  b.onclick = () => {
    modo = b.dataset.modo;
    document.querySelectorAll('[data-modo]').forEach((x) => x.setAttribute('aria-pressed', x === b));
    $('#controleLargura').hidden = modo !== 'montado';
    if (ultimoResultado) { desenhar(ultimoResultado); enquadrar(); }
  };
}
$('#enquadrar').onclick = enquadrar;
$('#restaurar').onclick = () => { params = { ...PADRAO }; try { localStorage.removeItem(CHAVE_LS); } catch { /* ignora */ } montarPainel(); agendar(); };

function baixar(bytes, nome, mime) {
  const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
  const a = Object.assign(document.createElement('a'), { href: url, download: nome });
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
function nomeBase() { return `carretel_${params.diamExterno}mm_${params.larguraMin}-${params.larguraMax}`; }
async function exportar(tipo, peca) {
  const btns = document.querySelectorAll('.exportar button');
  btns.forEach((b) => { b.disabled = true; });
  $('#estado').textContent = `Gerando arquivo (${params.qualidade})…`;
  const r = await pedir({ tipo, peca, params });
  btns.forEach((b) => { b.disabled = false; });
  if (r.erro) { $('#estado').textContent = `Erro: ${r.erro}`; return; }
  if (tipo === 'stl') baixar(r.arquivo, `${nomeBase()}_${peca}.stl`, 'model/stl');
  else baixar(r.arquivo, `${nomeBase()}.3mf`, 'model/3mf');
  $('#estado').textContent = `Arquivo pronto em ${fmt(r.ms / 1000, 1)} s`;
}
document.querySelectorAll('[data-stl]').forEach((b) => { b.onclick = () => exportar('stl', b.dataset.stl); });
$('#b3mf').onclick = () => exportar('3mf');

montarPainel();
ajustarSlider();
atualizar().then(enquadrar);
