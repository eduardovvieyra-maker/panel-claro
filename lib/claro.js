// Lectura de facturas Claro y extractos Banco Patagonia a partir del TEXTO del PDF.
// Usado por api/actualizar.js (botón Actualizar). Solo devuelve lo que dicen los PDF:
// si algo no cierra devuelve un aviso en vez de datos.
'use strict';

const num = s => parseFloat(String(s).replace(/\$/g, '').replace(/\./g, '').replace(',', '.'));
const r2 = n => Math.round(n * 100) / 100;
const MES = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
const KEY = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
const clean = t => String(t).replace(/\\_/g, '_').replace(/\s+/g, ' ');
const AMT = '-?\\$[\\d.]+,\\d{2}';

function titulo(s) {
  return s.split(/\s*,\s*/).reverse().join(' ').toLowerCase().replace(/(^|\s)([a-záéíóúñ])/g, (m, a, b) => a + b.toUpperCase()).trim();
}

/* ───────── FACTURA CLARO ───────── */
// grupos: array GRUPOS del panel ([{n, ls:[...]}]) para detectar líneas nuevas/que faltan
function parseFactura(raw, grupos) {
  const t = clean(raw);
  const av = []; // avisos
  const nro = t.match(/Factura N° (\d{4}-\d{8}) Fecha de Factura (\d{2})\/(\d{2})\/(\d{4})/);
  if (!nro) return { error: 'no encuentro "Factura N° … Fecha de Factura" (¿es una factura de Claro?)' };
  const [, nroFact, dd, mm, yyyy] = nro;
  const total = (t.match(/Total Factura: (\$[\d.]+,\d{2})/) || [])[1];
  if (!total) return { nroFact, error: 'no encuentro "Total Factura"' };
  const vv = t.match(/Vencimiento: (\d{2}\/\d{2}\/\d{4}) Próximo Vencimiento: (\d{2}\/\d{2}\/\d{4})/);
  const pp = t.match(/Período Facturado desde (\d{2})\/(\d{2})\/(\d{4}) hasta (\d{2})\/(\d{2})\/(\d{4})/);
  const periodo = pp ? (pp[3] === pp[6] ? `${pp[1]}/${pp[2]} al ${pp[4]}/${pp[5]}/${pp[6]}` : `${pp[1]}/${pp[2]}/${pp[3]} al ${pp[4]}/${pp[5]}/${pp[6]}`) : '';

  // Impuestos: bloque entre "Impuestos Monto" y el siguiente "Subtotal"
  const ib = t.indexOf('Impuestos Monto');
  if (ib < 0) return { nroFact, error: 'no encuentro el bloque de impuestos' };
  const bloqueImp = t.slice(ib + 15, t.indexOf('Subtotal', ib));
  const imp = {};
  const reImp = /(IVA 21\.0%|IVA 27\.0%|Iva Percepción 3%|Perc\. IIBB[^$]*?|Impuesto[s]? Internos?[^$]*?|[A-Za-zÁ-ú][^$]*?) (?:\(Neto gravado \$ [\d.]+\) )?(\$[\d.]+,\d{2})/g;
  let m;
  while ((m = reImp.exec(bloqueImp))) {
    const lab = m[1].trim(), v = num(m[2]);
    const k = /^IVA 21/.test(lab) ? 'iva21' : /^IVA 27/.test(lab) ? 'iva27' : /^Iva Percepci/i.test(lab) ? 'p3' : /^Perc\. IIBB/i.test(lab) ? 'ib' : /^Impuesto/i.test(lab) ? 'ii' : null;
    if (!k) return { nroFact, error: 'impuesto desconocido en la factura: "' + lab + '"' };
    imp[k] = r2((imp[k] || 0) + v);
  }
  ['iva21', 'iva27', 'p3', 'ib'].forEach(k => { if (imp[k] === undefined) imp[k] = 0; });

  // Servicios de "Otros cargos" (nombre -> monto) para poner nombre a los extras
  const otros = {};
  const io = t.indexOf('Otros cargos Cantidad Precio Unit. Monto');
  if (io >= 0) {
    const sec = t.slice(io, io + 600);
    const re = /(House of Comics|Teatrix|Internet Roaming[^$]*?)\b[^$]*?(\$[\d.]+,\d{2})(?: (\$[\d.]+,\d{2}))?/g;
    let k;
    while ((k = re.exec(sec))) {
      const nom = /House/.test(k[1]) ? 'House of Comics' : /Teatrix/.test(k[1]) ? 'Teatrix' : 'Roaming';
      const monto = k[3] ? k[3] : k[2]; // "mensual 1 $precio $monto": el último es el monto
      otros[r2(num(monto))] = nom;
    }
  }

  // Líneas: tel + usuario + plan + 10 columnas (valor, adic., bonif., llam., intern., roaming, mensajes, datos, otros, total)
  const reL = new RegExp('(?:^| )(\\d{10}) ([A-ZÁÉÍÓÚÑ][A-ZÁÉÍÓÚÑ ,.\'&-]{1,60}?) ([A-Z]{2}\\d{2}[A-Z]) ((?:(?:' + AMT + '|\\.) ){9}' + AMT + ')', 'g');
  const lineas = [], extras = [];
  while ((m = reL.exec(t))) {
    const cols = m[4].split(' ').map(x => x === '.' ? 0 : num(x));
    const [valor, adic, bonif, llam, intern, roam, mens, datos, otr, tot] = cols;
    if (Math.abs(valor + adic + bonif + llam + intern + roam + mens + datos + otr - tot) > 0.05)
      return { nroFact, error: 'la línea ' + m[1] + ' no suma (columnas ≠ total por línea)' };
    const base = r2(valor + bonif);
    const quien = titulo(m[2]);
    const ex = [];
    if (datos) ex.push({ nom: 'Datos internet', quien, v: r2(datos) });
    if (roam) ex.push({ nom: 'Roaming', quien, v: r2(roam) });
    if (llam || intern) ex.push({ nom: 'Llamadas excedentes', quien, v: r2(llam + intern) });
    if (mens) ex.push({ nom: 'Mensajes excedentes', quien, v: r2(mens) });
    if (adic) ex.push({ nom: 'Servicios adicionales', quien, v: r2(adic) });
    if (otr) { const nom = otros[r2(otr)]; if (!nom) av.push('Línea ' + m[1] + ' (' + m[2] + '): "otros cargos" $' + otr + ' sin nombre claro'); ex.push({ nom: nom || 'Otros cargos', quien, v: r2(otr) }); }
    const extra = r2(ex.reduce((s, e) => s + e.v, 0));
    extras.push(...ex);
    lineas.push({ linea: m[1], usuario: m[2], plan: m[3], base, extra, _tot: tot });
  }
  const nLin = +((t.match(/Total Lineas: (\d+)/) || [])[1] || 0);
  if (!lineas.length) return { nroFact, error: 'no pude leer las líneas del detalle' };
  if (nLin && lineas.length !== nLin) return { nroFact, error: 'leí ' + lineas.length + ' líneas pero la factura dice ' + nLin };
  const sinImp = (t.match(/Total sin Impuestos (\$[\d.]+,\d{2})/) || [])[1];
  const sumLin = r2(lineas.reduce((s, l) => s + l._tot, 0));
  if (sinImp && Math.abs(sumLin - num(sinImp)) > 0.05) return { nroFact, error: 'líneas ($' + sumLin + ') ≠ "Total sin impuestos" ($' + num(sinImp) + ')' };
  const sumImp = r2(Object.values(imp).reduce((s, v) => s + v, 0));
  if (Math.abs(sumLin + sumImp - num(total)) > 0.05) return { nroFact, error: 'líneas + impuestos ($' + r2(sumLin + sumImp) + ') ≠ total ($' + num(total) + ')' };
  lineas.forEach(l => delete l._tot);

  // Contra grupos conocidos (si se pasan)
  if (grupos) {
    const conocidas = new Set(grupos.flatMap(g => g.ls)), leidas = new Set(lineas.map(l => l.linea));
    const nuevas = lineas.filter(l => !conocidas.has(l.linea));
    if (nuevas.length) return { nroFact, error: 'línea(s) nueva(s) sin grupo: ' + nuevas.map(l => l.linea + ' ' + l.usuario).join('; ') + '. Decime de quién son.' };
    const faltan = [...conocidas].filter(l => !leidas.has(l));
    if (faltan.length) return { nroFact, error: 'faltan líneas que antes estaban: ' + faltan.join(', ') };
  }
  const tExtras = r2(extras.reduce((s, e) => s + e.v, 0));
  const entry = {
    mesLabel: MES[+mm - 1] + ' ' + yyyy, nroFact, fechaStr: `${dd}/${mm}/${yyyy}`, fechaISO: `${yyyy}-${mm}-${dd}`, anio: yyyy,
    total: num(total), venc: vv ? vv[1] : '', proxVenc: vv ? vv[2] : '', periodo, totalExtras: tExtras, imp, extras, lineas
  };
  return { entry, avisos: av };
}

/* ───────── EXTRACTO BANCO PATAGONIA ───────── */
// cfg = tools/pagadores.json
function parseExtracto(raw, cfg) {
  const txt = clean(raw);
  const per = txt.match(/ESTADO DE CUENTAS UNIFICADO CLIENTE N°: 373006047 AL (\d{1,2})\/(\d{2})\/(\d{2})/);
  if (!per) return { error: 'no es un extracto de la cuenta 373006047 (no encuentro "ESTADO DE CUENTAS UNIFICADO … AL dd/mm/aa")' };
  const m = +per[2] - 1, anio = 2000 + +per[3];
  const label = MES[m] + ' ' + anio, key = KEY[m] + (anio === 2026 ? '' : String(anio).slice(2));
  const pc = txt.match(/(\d{1,2}\/\d{2})\/(\d{2}) PAGO DE SERVICIOS CLARO ([\d.]+,\d{2})/);
  const pagoClaro = pc ? { fecha: pc[1].replace(/^(\d)\//, '0$1/') + '/' + anio, monto: num(pc[3]) } : null;
  const i0 = txt.indexOf('TRANSFERENCIAS RECIBIDAS');
  if (i0 < 0) return { key, label, error: 'el extracto no tiene sección TRANSFERENCIAS RECIBIDAS' };
  let sec = txt.slice(i0 + 24);
  const i1 = sec.search(/TRANSFERENCIAS ENVIADAS|TARJETAS DE CREDITO|DETALLE - COMISION/);
  if (i1 >= 0) sec = sec.slice(0, i1);
  const re = /(\d{1,2}\/\d{2})\/\d{2} (.+?) VARIOS .*?(\d[\d.]*,\d{2}) CA (\$|USD) 373/g;
  let r; const recibidas = [];
  while ((r = re.exec(sec))) if (r[4] !== 'USD') recibidas.push({ f: r[1].replace(/^(\d)\//, '0$1/'), nombre: r[2].trim(), m: num(r[3]) });
  const nCred = (sec.match(/ CA \$ 373/g) || []).length;
  if (recibidas.length !== nCred) return { key, label, error: 'leí ' + recibidas.length + ' transferencias pero el extracto marca ' + nCred };
  const norm = s => s.toUpperCase().replace(/\s+/g, ' ');
  const grupos = cfg.grupos.map(g => ({ id: g.base + '_' + key, n: g.n, rec: g.rec, metodo: g.metodo, cobros: [] }));
  const sinAsignar = [], sinConfirmar = new Set();
  recibidas.forEach(tr => {
    if ((cfg.ignorar || []).some(i => norm(tr.nombre).startsWith(norm(i.banco)) && (i.monto === undefined || i.monto === tr.m) && (i.mes === undefined || i.mes === key))) return;
    const p = cfg.pagadores.find(p => norm(tr.nombre).startsWith(norm(p.banco)) && (p.monto === undefined || p.monto === tr.m) && (p.mes === undefined || p.mes === key));
    if (!p) { sinAsignar.push(tr); return; }
    if (p.confirmar) sinConfirmar.add(p.banco + ' → ' + p.grupo);
    grupos.find(g => g.n === p.grupo).cobros.push({ f: tr.f, q: p.q, m: tr.m });
  });
  grupos.forEach(g => g.cobros.sort((a, b) => (a.f.slice(3) + a.f.slice(0, 2)) < (b.f.slice(3) + b.f.slice(0, 2)) ? -1 : 1));
  return { key, label, bloque: { label, pagoClaro, grupos }, sinAsignar, sinConfirmar: [...sinConfirmar], nRecibidas: recibidas.length };
}

module.exports = { parseFactura, parseExtracto, KEY, MES, clean };
