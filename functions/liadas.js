/* Volcado de chorros a la pestaña «Liadas_chorros» del Google Sheet G Safe.
   Misma lógica que GSafe/python/volcar_liadas.py: una fila por chorro, sin liadas borradas
   ni nada de la papelera, horas en Europe/Madrid ("YYYY-MM-DD HH:MM"), ordenado por fecha.
   Solo escribe en esa pestaña: la crea si no existe, la vacía y la reescribe entera (RAW). */
const { GoogleAuth } = require('google-auth-library');

const SPREADSHEET_ID = '1DX6go__OVWRYbTngcBR5Bx1VyE20WkT2g35CfLq3fuc'; // G Safe
const PESTANA = 'Liadas_chorros';
const CABECERA = ['liada_id', 'liada', 'inicio_liada', 'fin_liada', 'persona', 'fecha_hora', 'ml', 'lugar', 'temperatura'];
const MI_NOMBRE = 'Víctor';

const normaliza = (t) => String(t || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().split(/\s+/).filter(Boolean).join(' ');

const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
function horaMadrid(ms) {
  if (ms === null || ms === undefined) return '';
  const p = {}; fmt.formatToParts(new Date(ms)).forEach((x) => { p[x.type] = x.value; });
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

/* «Nombre que le pusiste (o el automático), dd/mm/aaaa» con la fecha de inicio, como en la app. */
function nombreLiada(sesion) {
  if (!sesion) return '';
  const nombre = sesion.title || sesion.name || 'Liada', ini = horaMadrid(sesion.start);
  return ini ? `${nombre}, ${ini.slice(8, 10)}/${ini.slice(5, 7)}/${ini.slice(0, 4)}` : nombre;
}

function numero(x) {
  if (x === null || x === undefined || x === '') return '';
  const v = Number(String(x).replace(',', '.'));
  return Number.isFinite(v) ? v : '';
}

function lugarEn(historial, ts) {
  let mejor = null;
  (historial || []).forEach((h) => { if (h && h.loc && (h.at || 0) <= ts && (!mejor || h.at > mejor.at)) mejor = h; });
  return mejor ? mejor.loc : null;
}

/* datos = { sessions, people, logs, trash } con _id en cada documento (como la copia). */
function construirFilas(datos) {
  const sesiones = {}; (datos.sessions || []).forEach((s) => { if (s._id) sesiones[s._id] = s; });
  const personas = {}; (datos.people || []).forEach((p) => { if (p._id) personas[p._id] = p; });
  const papelera = datos.trash || [];

  // deleted puede ser true o la fecha (ms) en que se borró
  const liadasBorradas = new Set(Object.keys(sesiones).filter((id) => sesiones[id].deleted));
  papelera.forEach((t) => { if (t.type === 'session' || t.type === 'liada') liadasBorradas.add(t.sid); });
  const personasBorradas = new Set(papelera.filter((t) => t.type === 'person').map((t) => t.pid));

  const huella = (l) => JSON.stringify([l.pid ?? null, l.sid ?? null, l.ts ?? null, numero(l.amt)]);
  const logsBorradosId = new Set(), logsBorradosHuella = new Set();
  papelera.forEach((t) => {
    const ls = (t.log && typeof t.log === 'object' ? [t.log] : []).concat((t.logs || []).filter((x) => x && typeof x === 'object'));
    ls.forEach((l) => { if (l._id) logsBorradosId.add(l._id); logsBorradosHuella.add(huella(l)); });
  });

  const nombrePersona = (p) => { const n = String(p.name || '').trim(); return normaliza(n) === normaliza(MI_NOMBRE) ? MI_NOMBRE : n; };
  function nombreLugar(loc, log, persona, sesion) {
    const ts = log.ts || 0;
    if (loc && typeof loc === 'object') loc = loc.name || loc.loc;
    if (loc && sesiones[loc]) { const s = sesiones[loc]; loc = lugarEn(s.locs, ts) || s.loc; }
    else if (loc && personas[loc]) loc = personas[loc].name;
    if (!loc && persona) loc = lugarEn(persona.moves, ts);
    if (!loc && sesion) loc = lugarEn(sesion.locs, ts) || sesion.loc;
    return String(loc || '').trim();
  }

  const filas = [], sinAsociar = []; let descartados = 0;
  (datos.logs || []).forEach((log) => {
    const sid = log.sid, pid = log.pid;
    if (liadasBorradas.has(sid) || personasBorradas.has(pid) || logsBorradosId.has(log._id) || logsBorradosHuella.has(huella(log))) { descartados++; return; }
    const sesion = sesiones[sid], persona = personas[pid];
    if (!sesion || !persona || log.ts === null || log.ts === undefined) {
      sinAsociar.push({ id: log._id, ts: log.ts, pid, sid });
      if (log.ts === null || log.ts === undefined) return;
    }
    filas.push([
      sid || '', nombreLiada(sesion),
      horaMadrid(sesion ? sesion.start : null), horaMadrid(sesion ? sesion.end : null),
      persona ? nombrePersona(persona) : '', horaMadrid(log.ts),
      numero(log.amt), nombreLugar(log.loc, log, persona, sesion), numero(log.temp)
    ]);
  });
  filas.sort((a, b) => (a[5] < b[5] ? -1 : a[5] > b[5] ? 1 : 0));
  return { filas, sinAsociar, descartados };
}

async function escribirEnSheet(filas) {
  const auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/spreadsheets'] });
  const client = await auth.getClient();
  const base = 'https://sheets.googleapis.com/v4/spreadsheets/' + SPREADSHEET_ID;
  const rango = encodeURIComponent(`'${PESTANA}'`); // todas las escrituras van solo a esta pestaña
  const meta = await client.request({ url: base, params: { fields: 'sheets.properties.title' } });
  const titulos = (meta.data.sheets || []).map((s) => s.properties.title);
  if (!titulos.includes(PESTANA)) {
    await client.request({ url: base + ':batchUpdate', method: 'POST', data: { requests: [{ addSheet: { properties: { title: PESTANA } } }] } });
  }
  await client.request({ url: `${base}/values/${rango}:clear`, method: 'POST', data: {} });
  await client.request({ url: `${base}/values/${encodeURIComponent(`'${PESTANA}'!A1`)}`, method: 'PUT', params: { valueInputOption: 'RAW' }, data: { values: [CABECERA].concat(filas) } });
}

module.exports = { construirFilas, escribirEnSheet, PESTANA };
