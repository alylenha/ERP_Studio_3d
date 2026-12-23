// Exportação de malhas do manifold-3d para STL binário e 3MF (zip sem compressão).

/** Extrai posições e triângulos de um Manifold. */
export function malha(manifold) {
  const m = manifold.getMesh();
  const np = m.numProp;
  const n = m.vertProperties.length / np;
  const pos = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    pos[i * 3] = m.vertProperties[i * np];
    pos[i * 3 + 1] = m.vertProperties[i * np + 1];
    pos[i * 3 + 2] = m.vertProperties[i * np + 2];
  }
  return { pos, tri: new Uint32Array(m.triVerts) };
}

export function stlBinario({ pos, tri }, nome = 'carretel') {
  const nt = tri.length / 3;
  const buf = new ArrayBuffer(84 + nt * 50);
  const dv = new DataView(buf);
  const cab = `Carretel parametrico - ${nome}`.slice(0, 79);
  for (let i = 0; i < cab.length; i++) dv.setUint8(i, cab.charCodeAt(i) & 0x7f);
  dv.setUint32(80, nt, true);
  let o = 84;
  for (let t = 0; t < nt; t++) {
    const a = tri[t * 3] * 3, b = tri[t * 3 + 1] * 3, c = tri[t * 3 + 2] * 3;
    const ux = pos[b] - pos[a], uy = pos[b + 1] - pos[a + 1], uz = pos[b + 2] - pos[a + 2];
    const vx = pos[c] - pos[a], vy = pos[c + 1] - pos[a + 1], vz = pos[c + 2] - pos[a + 2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.hypot(nx, ny, nz) || 1;
    nx /= l; ny /= l; nz /= l;
    for (const v of [nx, ny, nz]) { dv.setFloat32(o, v, true); o += 4; }
    for (const i of [a, b, c]) {
      dv.setFloat32(o, pos[i], true); dv.setFloat32(o + 4, pos[i + 1], true); dv.setFloat32(o + 8, pos[i + 2], true);
      o += 12;
    }
    dv.setUint16(o, 0, true); o += 2;
  }
  return new Uint8Array(buf);
}

// ---------- 3MF ----------
const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(b) { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }

function zipStore(arquivos) {
  const enc = new TextEncoder();
  const partes = [], central = [];
  let off = 0;
  for (const { nome, dados } of arquivos) {
    const nb = enc.encode(nome), crc = crc32(dados);
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(8, 0, true);
    h.setUint32(14, crc, true); h.setUint32(18, dados.length, true); h.setUint32(22, dados.length, true);
    h.setUint16(26, nb.length, true);
    partes.push(new Uint8Array(h.buffer), nb, dados);
    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true);
    c.setUint32(16, crc, true); c.setUint32(20, dados.length, true); c.setUint32(24, dados.length, true);
    c.setUint16(28, nb.length, true); c.setUint32(42, off, true);
    central.push(new Uint8Array(c.buffer), nb);
    off += 30 + nb.length + dados.length;
  }
  const tamC = central.reduce((s, x) => s + x.length, 0);
  const fim = new DataView(new ArrayBuffer(22));
  fim.setUint32(0, 0x06054b50, true); fim.setUint16(8, arquivos.length, true); fim.setUint16(10, arquivos.length, true);
  fim.setUint32(12, tamC, true); fim.setUint32(16, off, true);
  const tudo = [...partes, ...central, new Uint8Array(fim.buffer)];
  const out = new Uint8Array(tudo.reduce((s, x) => s + x.length, 0));
  let p = 0; for (const x of tudo) { out.set(x, p); p += x.length; }
  return out;
}

/**
 * 3MF com várias peças, já espalhadas lado a lado na mesa.
 * objetos: [{ nome, malha, dx, dy }]
 */
export function tresMF(objetos) {
  const f = (v) => +v.toFixed(4);
  let recursos = '', itens = '';
  objetos.forEach((o, k) => {
    const id = k + 1;
    const { pos, tri } = o.malha;
    const vs = [];
    for (let i = 0; i < pos.length; i += 3) vs.push(`<vertex x="${f(pos[i])}" y="${f(pos[i + 1])}" z="${f(pos[i + 2])}"/>`);
    const ts = [];
    for (let i = 0; i < tri.length; i += 3) ts.push(`<triangle v1="${tri[i]}" v2="${tri[i + 1]}" v3="${tri[i + 2]}"/>`);
    recursos += `<object id="${id}" name="${o.nome}" type="model"><mesh><vertices>${vs.join('')}</vertices><triangles>${ts.join('')}</triangles></mesh></object>`;
    itens += `<item objectid="${id}" transform="1 0 0 0 1 0 0 0 1 ${f(o.dx || 0)} ${f(o.dy || 0)} 0"/>`;
  });
  const modelo = `<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter" xml:lang="pt-BR" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources>${recursos}</resources><build>${itens}</build></model>`;
  const tipos = `<?xml version="1.0" encoding="UTF-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>`;
  const rels = `<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>`;
  const enc = new TextEncoder();
  return zipStore([
    { nome: '[Content_Types].xml', dados: enc.encode(tipos) },
    { nome: '_rels/.rels', dados: enc.encode(rels) },
    { nome: '3D/3dmodel.model', dados: enc.encode(modelo) },
  ]);
}
