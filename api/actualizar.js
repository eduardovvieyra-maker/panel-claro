// Botón "Actualizar" del Panel Claro. Lee las carpetas de Drive con una cuenta de servicio
// (solo lectura), interpreta las facturas Claro y los extractos del Banco Patagonia nuevos
// y devuelve JSON. No escribe nada en Drive ni en el repo: el panel lo suma en pantalla.
// Variable de entorno: GOOGLE_SERVICE_ACCOUNT_JSON (contenido completo del JSON de la clave).
'use strict';
const crypto = require('crypto');
const { parseFactura, parseExtracto, KEY } = require('../lib/claro.js');
const cfg = require('../tools/pagadores.json');

// "Facturas Claro" (donde Eduardo guarda las facturas) y "Guardado desde Chrome" (descargas del teléfono)
const CARPETAS_FACTURAS = ['1fTGQppB5FFlWfM9eC14pqD0rxRej_28z', '1W7ybqyJfYCCmrsU34GSk-hE-t2t859Zv'];
const CARPETA_PATAGONIA = '1xpcteaJQCKqXp0vali-hxauVPq5XFZ3Q';
const MESES_ES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

const b64u = b => Buffer.from(b).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');

async function token(sa) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const body = b64u(JSON.stringify({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/drive.readonly', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3000 }));
  const firma = crypto.createSign('RSA-SHA256').update(head + '.' + body).sign(sa.private_key);
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=' + head + '.' + body + '.' + b64u(firma)
  });
  const j = await r.json();
  if (!j.access_token) throw new Error('Google no dio acceso: ' + (j.error_description || j.error || r.status));
  return j.access_token;
}

async function listar(tk, carpeta, quien) {
  const q = encodeURIComponent(`'${carpeta}' in parents and trashed=false and mimeType='application/pdf'`);
  const r = await fetch(`https://www.googleapis.com/drive/v3/files?q=${q}&orderBy=modifiedTime desc&pageSize=100&fields=files(id,name,modifiedTime)&supportsAllDrives=true&includeItemsFromAllDrives=true`, { headers: { Authorization: 'Bearer ' + tk } });
  const j = await r.json();
  if (!r.ok) throw new Error('No puedo listar la carpeta (' + (j.error && j.error.message || r.status) + '). Compartí la carpeta (Lector) con ' + (quien || 'la cuenta de servicio'));
  return j.files || [];
}

async function bajar(tk, id) {
  const r = await fetch(`https://www.googleapis.com/drive/v3/files/${id}?alt=media&supportsAllDrives=true`, { headers: { Authorization: 'Bearer ' + tk } });
  if (!r.ok) throw new Error('no pude bajar el PDF (' + r.status + ')');
  return new Uint8Array(await r.arrayBuffer());
}

// Devuelve { flujo, filas }: texto en orden de lectura del PDF y texto agrupado por renglón (misma altura Y)
async function textoPdf(data) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const pdf = await pdfjs.getDocument({ data, useSystemFonts: true, disableFontFace: true, verbosity: 0 }).promise;
  let flujo = '', filas = '';
  for (let p = 1; p <= pdf.numPages; p++) {
    const tc = await (await pdf.getPage(p)).getTextContent();
    const it = tc.items.filter(i => i.str && i.str.trim());
    flujo += it.map(i => i.str).join(' ') + '\n';
    const rows = [];
    it.forEach(i => {
      const y = i.transform[5], x = i.transform[4];
      let row = rows.find(r => Math.abs(r.y - y) < 2.5);
      if (!row) rows.push(row = { y, items: [] });
      row.items.push({ x, s: i.str });
    });
    rows.sort((a, b) => b.y - a.y);
    filas += rows.map(r => r.items.sort((a, b) => a.x - b.x).map(i => i.s).join(' ')).join('\n') + '\n';
  }
  return { flujo, filas };
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const out = { ok: true, facturas: [], conciliacion: {}, avisos: [], sinAsignar: [], sinConfirmar: [], revisados: { facturas: 0, extractos: 0 } };
  try {
    // La clave viene de Vercel o, si no está ahí, la manda el teléfono (pegada en "Conectar Drive"; no se guarda en el servidor)
    let body = req.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
    const crudo = process.env.GOOGLE_SERVICE_ACCOUNT_JSON || (body && body.sa) || '';
    if (!crudo) { out.sinClave = true; throw new Error('Falta pegar la clave de Google. Tocá Más → Conectar Drive'); }
    let sa;
    try { sa = typeof crudo === 'string' ? JSON.parse(crudo) : crudo; } catch (e) { throw new Error('La clave pegada no es un JSON válido. Copiala completa, desde la primera { hasta la última }'); }
    if (!sa || sa.type !== 'service_account' || !sa.client_email || !sa.private_key) throw new Error('Eso no es una clave de cuenta de servicio de Google (falta client_email o private_key)');
    out.email = sa.client_email;
    const q = req.query || {};
    const conoce = String(q.conoce || '').split(',').filter(Boolean);
    const meses = String(q.meses || '').split(',').filter(Boolean);
    const tk = await token(sa);
    if (q.probar) {
      // Solo probar la clave y si las carpetas están compartidas
      out.carpetas = [];
      for (const [nombre, id] of [['Facturas Claro', CARPETAS_FACTURAS[0]], ['Guardado desde Chrome', CARPETAS_FACTURAS[1]], ['Patagonia', CARPETA_PATAGONIA]]) {
        try { await listar(tk, id, sa.client_email); out.carpetas.push({ nombre, id, ok: true }); }
        catch (e) { out.carpetas.push({ nombre, id, ok: false }); }
      }
      return res.status(200).json(out);
    }

    // ── Facturas Claro
    const fa = [], vistos = new Set();
    for (const c of CARPETAS_FACTURAS) {
      for (const f of await listar(tk, c, sa.client_email)) if (/^Factura_\d+\.pdf$/i.test(f.name) && !vistos.has(f.name)) { vistos.add(f.name); fa.push(f); }
    }
    fa.sort((a, b) => String(b.modifiedTime).localeCompare(String(a.modifiedTime)));
    for (const f of fa.slice(0, 8)) {
      const sufijo = f.name.match(/\d+/)[0].padStart(8, '0');
      if (conoce.some(n => n.endsWith('-' + sufijo))) continue;
      out.revisados.facturas++;
      try {
        const t = await textoPdf(await bajar(tk, f.id));
        let r = parseFactura(t.filas);
        if (r.error) { const r2 = parseFactura(t.flujo); if (!r2.error) r = r2; }
        if (r.error) { out.avisos.push({ tipo: 'factura', archivo: f.name, msg: 'No cargué la factura ' + (r.nroFact || f.name) + ': ' + r.error }); continue; }
        if (conoce.includes(r.entry.nroFact)) continue;
        out.facturas.push(r.entry);
        r.avisos.forEach(a => out.avisos.push({ tipo: 'factura', archivo: f.name, msg: a }));
      } catch (e) { out.avisos.push({ tipo: 'factura', archivo: f.name, msg: 'No pude leer ' + f.name + ': ' + e.message }); }
    }

    // ── Extractos Banco Patagonia ("<mes> 2026.pdf")
    const pa = await listar(tk, CARPETA_PATAGONIA, sa.client_email);
    for (const f of pa) {
      const m = f.name.match(new RegExp('^(' + MESES_ES.join('|') + ') (\\d{4})\\.pdf$', 'i'));
      if (!m) continue;
      const i = MESES_ES.indexOf(m[1].toLowerCase()), anio = +m[2];
      const key = KEY[i] + (anio === 2026 ? '' : String(anio).slice(2));
      if (meses.includes(key) || out.conciliacion[key]) continue;
      out.revisados.extractos++;
      try {
        const t = await textoPdf(await bajar(tk, f.id));
        let r = parseExtracto(t.flujo, cfg);
        if (r.error) { const r2 = parseExtracto(t.filas, cfg); if (!r2.error) r = r2; }
        if (r.error) { out.avisos.push({ tipo: 'extracto', archivo: f.name, msg: 'No cargué el extracto ' + f.name + ': ' + r.error }); continue; }
        if (r.key !== key) { out.avisos.push({ tipo: 'extracto', archivo: f.name, msg: 'El archivo ' + f.name + ' es del período ' + r.label + '. No lo cargué.' }); continue; }
        if (meses.includes(r.key)) continue;
        out.conciliacion[r.key] = r.bloque;
        r.sinAsignar.forEach(s => out.sinAsignar.push({ mes: r.label, ...s }));
        r.sinConfirmar.forEach(s => out.sinConfirmar.push({ mes: r.label, regla: s }));
      } catch (e) { out.avisos.push({ tipo: 'extracto', archivo: f.name, msg: 'No pude leer ' + f.name + ': ' + e.message }); }
    }
  } catch (e) {
    out.ok = false; out.error = e.message;
  }
  res.status(200).json(out);
};
