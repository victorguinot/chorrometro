/* Chorrómetro · notificaciones push al móvil
   - Cada minuto mira las liadas en curso y avisa a quien tenga activadas las notificaciones:
     ⏰ "Te toca" y 😬 "Llevas mucho sin tomar" (una sola vez por cada último chorro).
   - Al pulsar "Enviar prueba" en la app se manda una notificación de prueba. */
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { onDocumentWritten } = require('firebase-functions/v2/firestore');
const { onRequest } = require('firebase-functions/v2/https');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');
const { getMessaging } = require('firebase-admin/messaging');
const { getStorage } = require('firebase-admin/storage');
initializeApp();
const db = getFirestore();
const REGION = 'europe-west1';
const URL = 'https://victorguinot.github.io/chorrometro/';

const nrm = (t) => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
function dur(ms) { const m = Math.round(ms / 60000); if (m < 60) return m + ' min'; const h = Math.floor(m / 60), r = m % 60; return h + ' h' + (r ? ' ' + r + ' min' : ''); }

async function send(uid, tokens, msg) {
  if (!tokens || !tokens.length) return;
  const res = await getMessaging().sendEachForMulticast({
    tokens,
    data: { title: msg.title, body: msg.body || '', tag: msg.tag || 'chorro', url: msg.url || URL },
    webpush: { headers: { Urgency: 'high', TTL: '1800' }, notification: { title: msg.title, body: msg.body || '', icon: URL + 'icon-192.png', tag: msg.tag || 'chorro' }, fcmOptions: { link: msg.url || URL } }
  });
  console.log('push', uid, 'ok', res.successCount, 'fail', res.failureCount, res.responses.filter((r) => !r.success).map((r) => r.error && r.error.code));
  const bad = [];
  res.responses.forEach((r, i) => {
    if (!r.success) {
      const c = r.error && r.error.code;
      if (c === 'messaging/registration-token-not-registered' || c === 'messaging/invalid-registration-token' || c === 'messaging/invalid-argument') bad.push(tokens[i]);
    }
  });
  if (bad.length) await db.doc('push/' + uid).update({ tokens: FieldValue.arrayRemove(...bad) });
}

/* Resumen compacto por liada (lasts/{sid}): último chorro de cada persona (l) y datos de cada persona (p).
   Lo mantienen los disparadores de logs y people, así «avisos» lee 1 documento por liada y minuto en vez de todos los chorros. */
const pick = (x) => ({ name: x.name || '', at: x.at || 0, gone: x.gone || null, away: x.away || [], moves: x.moves || [], fijo: x.fijo || null });
async function rebuildLasts(sid) {
  const [pSnap, lSnap] = await Promise.all([db.collection('people').where('sid', '==', sid).get(), db.collection('logs').where('sid', '==', sid).select('pid', 'ts').get()]);
  const l = {}, p = {}, now = Date.now();
  lSnap.docs.forEach((d) => { const x = d.data(); if (x.pid && x.ts && x.ts <= now + 60000 && (!l[x.pid] || x.ts > l[x.pid])) l[x.pid] = x.ts; });
  pSnap.docs.forEach((d) => { p[d.id] = pick(d.data()); });
  await db.doc('lasts/' + sid).set({ l, p, at: now });
  return { l, p };
}
exports.avisos = onSchedule({ schedule: 'every 1 minutes', region: REGION, timeZone: 'Europe/Madrid', retryCount: 0 }, async () => {
  const sesSnap = await db.collection('sessions').where('end', '==', null).get();
  const active = sesSnap.docs.map((d) => ({ id: d.id, ...d.data() })).filter((s) => !s.deleted);
  if (!active.length) return;
  const pushSnap = await db.collection('push').get();
  const subs = pushSnap.docs.map((d) => ({ uid: d.id, ...d.data() })).filter((x) => (x.tokens || []).length && (x.toca !== false || x.mucho !== false));
  const acc = {}; let al = {};
  if (subs.length) {
    const [accDocs, alSnap] = await Promise.all([db.getAll(...subs.map((x) => db.doc('accounts/' + x.uid))), db.doc('aliases/map').get()]);
    accDocs.forEach((d) => { if (d.exists && d.data().name) acc[d.id] = d.data().name; });
    al = alSnap.exists ? alSnap.data() : {};
  }
  const canon = (n) => { const k = nrm(n); return al[k] ? nrm(al[k]) : k; };
  const now = Date.now();
  for (const S of active) {
    const want = subs.filter((x) => acc[x.uid]);
    const sn = await db.doc('lasts/' + S.id).get();
    const L = sn.exists && sn.data().p ? sn.data() : await rebuildLasts(S.id);
    const last = L.l || {};
    const people = Object.keys(L.p || {}).map((id) => ({ id, ...L.p[id] }));
    // Salida automática: 4 h sin apuntar nada → se fue media hora después de su último chorro
    // (no se aplica a quien el organizador ha colocado a mano en un sitio: people.fijo)
    for (const p of people) {
      if (p.gone || p.fijo || (p.away || []).some((a) => a.f <= now && !a.t)) continue;
      const back = Math.max(0, ...(p.away || []).map((a) => a.t || 0));
      const ref = Math.max(last[p.id] || Math.max(p.at || 0, S.start || 0), back);
      if (now - ref < 4 * 3600000) continue;
      const g = Math.min(ref + 30 * 60000, now);
      await db.doc('people/' + p.id).update({ gone: g, autoGone: g });
      p.gone = g;
      await db.collection('activity').add({ act: 'gone', pname: p.name, sid: S.id, auto: true, at: now, by: null });
    }
    if (!want.length) continue;
    const locs = (S.locs || []).slice().sort((a, b) => a.at - b.at);
    const groupLoc = (t) => { let l = S.loc || ''; locs.forEach((x) => { if (x.at <= t + 60000) l = x.loc; }); return l; };
    for (const x of want) {
      const k = canon(acc[x.uid]);
      const p = people.find((q) => q.name && canon(q.name) === k);
      if (!p || p.gone) continue;
      if ((p.away || []).some((a) => a.f <= now && !a.t)) continue;
      const back = Math.max(0, ...(p.away || []).map((a) => a.t || 0));
      const ref = Math.max(last[p.id] || Math.max(p.at || 0, S.start || 0), back);
      const el = now - ref, sent = x.sent || {}, upd = {};
      let mv = null; (p.moves || []).slice().sort((a, b) => a.at - b.at).forEach((m) => { if (m.at <= now + 60000) mv = m; });
      const loc = (mv && mv.loc) || groupLoc(now);
      const minT = (x.min || 60) * 60000, minM = (x.muchoMin || 120) * 60000;
      if (x.mucho !== false && el >= minM && sent.mucho !== ref && el < minM + 6 * 3600000) {
        await send(x.uid, x.tokens, { title: '😬 ' + p.name + ', llevas ' + dur(el) + ' sin tomar', body: (loc ? 'En ' + loc + '. ' : '') + 'Toca para apuntar tu chorro.', tag: 'mucho', url: URL + '?anotar' });
        upd['sent.mucho'] = ref; upd['sent.toca'] = ref;
      } else if (x.toca !== false && el >= minT && sent.toca !== ref && el < minT + 3 * 3600000) {
        await send(x.uid, x.tokens, { title: '⏰ ¡Te toca, ' + p.name + '!', body: 'Hace ' + dur(el) + ' de tu último chorro' + (loc ? ' · ' + loc : '') + '. Toca para apuntarlo.', tag: 'toca', url: URL + '?anotar' });
        upd['sent.toca'] = ref;
      }
      if (Object.keys(upd).length) await db.doc('push/' + x.uid).update(upd);
    }
  }
});

exports.prueba = onDocumentWritten({ document: 'push/{uid}', region: REGION }, async (ev) => {
  const a = ev.data && ev.data.after && ev.data.after.exists ? ev.data.after.data() : null;
  const b = ev.data && ev.data.before && ev.data.before.exists ? ev.data.before.data() : null;
  if (!a || !a.test || (b && b.test === a.test)) return;
  if (Date.now() - a.test > 120000) return;
  await send(ev.params.uid, a.tokens || [], { title: '🔔 Prueba del Chorrómetro', body: 'Las notificaciones funcionan en este móvil 💧', tag: 'prueba' });
});

/* ✏️ Colaboradores: solo ven cada liada hasta que se van */
async function colabRoles() { const o = {}; (await db.collection('members').get()).docs.forEach((d) => { o[d.id] = d.data().role || ''; }); return o; }
function leftBefore(rows, end) { return rows.length > 0 && rows.every((q) => q.gone) && Math.max(...rows.map((q) => q.gone)) < (end || Date.now()) - 60000; }

/* Al finalizar una liada: resumen a cada participante con notificaciones activadas */
const { onDocumentUpdated } = require('firebase-functions/v2/firestore');
exports.resumen = onDocumentUpdated({ document: 'sessions/{sid}', region: REGION }, async (ev) => {
  const b = ev.data.before.data(), a = ev.data.after.data(), sid = ev.params.sid;
  if (!a || !b || b.end || !a.end || a.deleted) return;
  const [pSnap, lSnap, pushSnap, accSnap, alSnap] = await Promise.all([
    db.collection('people').where('sid', '==', sid).get(), db.collection('logs').where('sid', '==', sid).get(),
    db.collection('push').get(), db.collection('accounts').get(), db.doc('aliases/map').get()]);
  const al = alSnap.exists ? alSnap.data() : {}; const canon = (n) => { const k = nrm(n); return al[k] ? nrm(al[k]) : k; };
  const acc = {}; accSnap.docs.forEach((d) => { if (d.data().name) acc[d.id] = d.data().name; });
  const roles = await colabRoles();
  const people = pSnap.docs.map((d) => ({ id: d.id, ...d.data() })), logs = lSnap.docs.map((d) => d.data());
  const title = await liadaTitle(a);
  let totMl = 0; logs.forEach((l) => { totMl += l.amt || 0; });
  for (const d of pushSnap.docs) {
    const x = d.data(); if (!(x.tokens || []).length || x.resumen === false || !acc[d.id]) continue;
    const k = canon(acc[d.id]); const p = people.find((q) => q.name && canon(q.name) === k); if (!p) continue;
    if (roles[d.id] === 'colab' && leftBefore(people.filter((q) => q.name && canon(q.name) === k), a.end)) continue; // ✏️ colaborador que se fue antes: no sabe cuándo acaba
    const mine = logs.filter((l) => l.pid === p.id); const ml = mine.reduce((s, l) => s + (l.amt || 0), 0);
    const hh = Math.max(0, ((p.gone || a.end) - Math.max(p.at || a.start, a.start)) / 3600000);
    const f = (n) => String(Math.round(n * 100) / 100).replace('.', ',');
    await send(d.id, x.tokens, { title: '🏁 ' + title + ' ha terminado', body: 'Tú: ' + mine.length + ' chorros · ' + f(ml) + ' ml · ' + f(Math.round(hh * 10) / 10) + ' h (de ' + f(totMl) + ' ml en total). Toca para ver el resumen y tus medallas.', tag: 'fin-' + sid, url: URL + '?resumen=' + sid });
  }
});

/* ☀️ Resumen de la mañana (11:00): de cada liada terminada desde ayer, aviso a cada participante con el ranking;
   al tocarlo se abre la imagen del resumen lista para compartir en el grupo */
exports.manana = onSchedule({ schedule: '0 11 * * *', region: REGION, timeZone: 'Europe/Madrid', retryCount: 1 }, async () => {
  const now = Date.now();
  const ses = await db.collection('sessions').where('end', '>=', now - 30 * 3600000).get();
  const todo = ses.docs.filter((d) => { const x = d.data(); return x.end && x.end <= now - 20 * 60000 && !x.deleted && !x.manana; });
  if (!todo.length) return;
  const [pushSnap, accSnap, alSnap] = await Promise.all([db.collection('push').get(), db.collection('accounts').get(), db.doc('aliases/map').get()]);
  const al = alSnap.exists ? alSnap.data() : {}; const canon = (n) => { const k = nrm(n); return al[k] ? nrm(al[k]) : k; };
  const acc = {}; accSnap.docs.forEach((d) => { if (d.data().name) acc[d.id] = d.data().name; });
  const roles = await colabRoles();
  const f = (n) => String(Math.round(n * 100) / 100).replace('.', ',');
  for (const sd of todo) {
    const sid = sd.id, S = sd.data();
    await db.doc('sessions/' + sid).update({ manana: now });
    const [pSnap, lSnap] = await Promise.all([db.collection('people').where('sid', '==', sid).get(), db.collection('logs').where('sid', '==', sid).get()]);
    const people = pSnap.docs.map((d) => ({ id: d.id, ...d.data() })), logs = lSnap.docs.map((d) => d.data());
    if (!logs.length) continue;
    const by = {}; let tot = 0; logs.forEach((l) => { const p = people.find((q) => q.id === l.pid); if (!p || !p.name) return; const k = canon(p.name); by[k] = by[k] || { name: p.name, ml: 0, n: 0 }; by[k].ml += l.amt || 0; by[k].n++; tot += l.amt || 0; });
    const rk = Object.keys(by).map((k) => ({ k, ...by[k] })).sort((a, b) => b.ml - a.ml || b.n - a.n);
    const med = ['🥇', '🥈', '🥉'], podio = rk.slice(0, 3).map((x, i) => med[i] + ' ' + x.name + ' ' + f(x.ml)).join(' · ');
    const title = await liadaTitle(S), ayer = (now - S.end) < 18 * 3600000 ? 'anoche' : 'ayer';
    for (const d of pushSnap.docs) {
      const x = d.data(); if (!(x.tokens || []).length || x.manana === false || !acc[d.id]) continue;
      const k = canon(acc[d.id]), pos = rk.findIndex((r) => r.k === k); if (pos < 0 && !people.some((p) => p.name && canon(p.name) === k)) continue;
      if (roles[d.id] === 'colab' && leftBefore(people.filter((p) => p.name && canon(p.name) === k), S.end)) continue;
      const yo = pos >= 0 ? ' Tú: ' + f(rk[pos].ml) + ' ml (' + (pos + 1) + 'º de ' + rk.length + ').' : '';
      await send(d.id, x.tokens, { title: '☀️ Resumen de ' + ayer + ' · ' + title, body: f(tot) + ' ml entre ' + rk.length + '. ' + podio + '.' + yo + ' Toca para ver la imagen y mandarla al grupo.', tag: 'manana-' + sid, url: URL + '?resumen=' + sid });
    }
  }
});

/* 🏠 Mi casa: aviso al organizador cuando alguien entra o sale (se puede quitar en sus avisos) */
exports.avisoCasa = onDocumentWritten({ document: 'casa/{id}', region: REGION }, async (ev) => {
  const b = ev.data.before.exists ? ev.data.before.data() : null, a = ev.data.after.exists ? ev.data.after.data() : null;
  if (!a) return;
  const entra = !b && !a.out, sale = b && !b.out && a.out;
  if (!entra && !sale) return;
  if (Date.now() - (sale ? a.out : a.in) > 15 * 60000) return; // apuntes antiguos: sin aviso
  const ow = await db.doc('meta/owner').get(); const uid = ow.exists && ow.data().uid; if (!uid) return;
  const pu = await db.doc('push/' + uid).get(); const x = pu.exists ? pu.data() : null;
  if (!x || !(x.tokens || []).length || x.casa === false) return;
  const hm = (t) => new Date(t).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Madrid' });
  const dur = (ms) => { const m = Math.round(ms / 60000); return m < 60 ? m + ' min' : Math.floor(m / 60) + ' h ' + (m % 60) + ' min'; };
  await send(uid, x.tokens, entra
    ? { title: '🏠 ' + a.name + ' ha entrado', body: 'A las ' + hm(a.in) + '.', tag: 'casa-' + ev.params.id, url: URL + '?tab=casa' }
    : { title: '👋 ' + a.name + ' se ha ido', body: 'A las ' + hm(a.out) + ' · ha estado ' + dur(a.out - a.in) + '.', tag: 'casa-' + ev.params.id, url: URL + '?tab=casa' });
});

/* Copia de seguridad automática cada noche (04:00) en Firebase Storage: backups/chorrometro-AAAA-MM-DD.json. Se guardan 45 días.
   Después vuelca los chorros a la pestaña Liadas_chorros del Google Sheet G Safe (liadas.js). */
exports.copia = onSchedule({ schedule: '0 4 * * *', region: REGION, timeZone: 'Europe/Madrid', retryCount: 1, memory: '512MiB' }, async () => {
  const cols = ['sessions', 'people', 'logs', 'activity', 'trash', 'places', 'colors', 'aliases', 'accounts', 'regnames', 'members', 'meta', 'casa'];
  const out = { app: 'Chorrómetro', exportado: new Date().toISOString() };
  for (const c of cols) { const s = await db.collection(c).get(); out[c] = s.docs.map((d) => ({ ...d.data(), _id: d.id })); }
  const day = new Date().toISOString().slice(0, 10), bucket = getStorage().bucket();
  await bucket.file('backups/chorrometro-' + day + '.json').save(JSON.stringify(out), { contentType: 'application/json', resumable: false });
  const [files] = await bucket.getFiles({ prefix: 'backups/' }); const lim = Date.now() - 45 * 86400000;
  for (const f of files) { const m = f.name.match(/(\d{4}-\d{2}-\d{2})\.json$/); if (m && new Date(m[1]).getTime() < lim) await f.delete().catch(() => {}); }
  console.log('copia', day, Object.keys(out).map((k) => k + ':' + (Array.isArray(out[k]) ? out[k].length : '')).join(' '));
  // Después de la copia: volcar los chorros a la pestaña Liadas_chorros de G Safe (si falla, la copia ya está hecha)
  try {
    const { construirFilas, escribirEnSheet, PESTANA } = require('./liadas');
    const r = construirFilas(out);
    await escribirEnSheet(r.filas);
    console.log('sheet', PESTANA, 'chorros', r.filas.length, 'descartados', r.descartados, 'sin asociar', r.sinAsociar.length, JSON.stringify(r.sinAsociar.slice(0, 20)));
  } catch (e) {
    console.error('sheet: no se pudo volcar a G Safe', e && e.message);
  }
});

/* Acceso por liada: access/{uid} = { sids: liadas que puede leer, mine: liadas en las que estuvo } */
async function recomputeAccess(withLogs) {
  const [mSnap, sSnap, pSnap, aSnap, alSnap] = await Promise.all([db.collection('members').get(), db.collection('sessions').get(), db.collection('people').get(), db.collection('accounts').get(), db.doc('aliases/map').get()]);
  const al = alSnap.exists ? alSnap.data() : {}; const canon = (n) => { const k = nrm(n); return al[k] ? nrm(al[k]) : k; };
  const sess = sSnap.docs.filter((d) => !d.data().deleted), active = sess.filter((d) => !d.data().end).map((d) => d.id), valid = new Set(sess.map((d) => d.id));
  const byName = {}; pSnap.docs.forEach((d) => { const x = d.data(); if (!x.name || !x.sid || !valid.has(x.sid)) return; const k = canon(x.name); (byName[k] = byName[k] || new Set()).add(x.sid); });
  const byUid = {}; if (withLogs) { const lSnap = await db.collection('logs').select('by', 'sid').get(); lSnap.docs.forEach((d) => { const x = d.data(); if (x.by && x.sid && valid.has(x.sid)) (byUid[x.by] = byUid[x.by] || new Set()).add(x.sid); }); }
  const acc = {}; aSnap.docs.forEach((d) => { if (d.data().name) acc[d.id] = d.data().name; });
  const prev = {}; (await db.collection('access').get()).docs.forEach((d) => { prev[d.id] = d.data(); });
  const batch = db.batch(); let n = 0;
  mSnap.docs.forEach((d) => {
    const m = d.data(); if (m.status !== 'approved' || m.role === 'owner') return;
    const mine = new Set([...(acc[d.id] ? (byName[canon(acc[d.id])] || []) : []), ...(withLogs ? (byUid[d.id] || []) : ((prev[d.id] && prev[d.id].byLogs) || []))]);
    const sids = [...new Set([...mine, ...active])].sort(), mineA = [...mine].sort();
    const p = prev[d.id] || {}; const byLogs = withLogs ? [...(byUid[d.id] || [])] : (p.byLogs || []);
    if (JSON.stringify(p.sids) === JSON.stringify(sids) && JSON.stringify(p.mine) === JSON.stringify(mineA)) return;
    batch.set(db.doc('access/' + d.id), { sids, mine: mineA, byLogs, at: Date.now() }); n++;
  });
  if (n) await batch.commit();
  return n;
}
exports.accesoPersonas = onDocumentWritten({ document: 'people/{id}', region: REGION }, async (ev) => {
  const id = ev.params.id, b = ev.data.before.exists ? ev.data.before.data() : null, a = ev.data.after.exists ? ev.data.after.data() : null;
  // resumen para «avisos»
  if (a && a.sid && !(b && b.sid === a.sid && JSON.stringify(pick(a)) === JSON.stringify(pick(b)))) await db.doc('lasts/' + a.sid).set({ p: { [id]: pick(a) } }, { mergeFields: ['p.' + id] });
  if (b && b.sid && (!a || a.sid !== b.sid)) await db.doc('lasts/' + b.sid).update({ ['p.' + id]: FieldValue.delete() }).catch(() => {});
  // 🤖 salida automática recién marcada → aviso a esa persona
  if (a && a.gone && a.autoGone === a.gone && !(b && b.autoGone === a.autoGone)) { try { await avisoAutoFin(id, a); } catch (e) { console.log('autofin', e.message); } }
  // 📍 si cambian sus movimientos, se recolocan sus chorros
  if (a && a.sid && b && JSON.stringify(a.moves || []) !== JSON.stringify(b.moves || [])) { try { await fixLocs(a.sid, id); } catch (e) { console.log('sitios', e.message); } }
  // 🏠 Mi casa: quien está en una liada en tu casa entra (y sale) solo
  if (a || b) { try { await casaSync(id, a, b); } catch (e) { console.log('casa', e.message); } }
  if (a || b) { try { await sitioFin((b || a).sid); } catch (e) { console.log('sitio', e.message); } }
  // el acceso solo cambia si cambia el nombre o la liada de la persona (no con horas, sitios o salidas)
  if (!a || !b || a.name !== b.name || a.sid !== b.sid) await recomputeAccess(false);
});
async function avisoAutoFin(pid, p) {
  if (!p.name || Date.now() - (p.gone || 0) > 12 * 3600000) return;
  const [accSnap, alSnap] = await Promise.all([db.collection('accounts').get(), db.doc('aliases/map').get()]);
  const al = alSnap.exists ? alSnap.data() : {}; const canon = (n) => { const k = nrm(n); return al[k] ? nrm(al[k]) : k; };
  const k = canon(p.name), owners = accSnap.docs.filter((d) => d.data().name && canon(d.data().name) === k).map((d) => d.id);
  const hh = new Date(p.gone).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Madrid' });
  for (const uid of owners) {
    const pd = await db.doc('push/' + uid).get(); if (!pd.exists) continue; const P = pd.data();
    await send(uid, P.tokens, { title: '🤖 Fin automático', body: 'Parece que hace rato que te has ido, se ha marcado tu salida a las ' + hh + '. Pulsa para más opciones.', tag: 'autofin-' + pid, url: URL + '?autofin=' + pid });
  }
}
async function avisoApuntado(l) {
  if (!l.ts || Math.abs(Date.now() - l.ts) > 6 * 3600000) return; // solo chorros recientes
  const pd = await db.doc('people/' + l.pid).get(); if (!pd.exists) return;
  const pname = pd.data().name || ''; if (!pname) return;
  const [accSnap, alSnap] = await Promise.all([db.collection('accounts').get(), db.doc('aliases/map').get()]);
  const al = alSnap.exists ? alSnap.data() : {}; const canon = (n) => { const k = nrm(n); return al[k] ? nrm(al[k]) : k; };
  const k = canon(pname), owners = accSnap.docs.filter((d) => d.data().name && canon(d.data().name) === k).map((d) => d.id).filter((uid) => uid !== l.by);
  if (!owners.length) return;
  let who = 'Alguien'; if (l.by) { const ad = accSnap.docs.find((d) => d.id === l.by); if (ad && ad.data().name) who = ad.data().name; else { const md = await db.doc('members/' + l.by).get(); if (md.exists && md.data().name) who = md.data().name; } }
  const hh = new Date(l.ts).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Madrid' });
  const amt = String(l.amt).replace('.', ',');
  for (const uid of owners) {
    const pd2 = await db.doc('push/' + uid).get(); if (!pd2.exists) continue; const P = pd2.data();
    if (P.apuntado === false) continue;
    await send(uid, P.tokens, { title: '💧 Te han apuntado ' + amt + ' ml', body: who + ' lo apuntó a las ' + hh + (l.loc ? ' · ' + l.loc : '') + '. Si no es tuyo, ábrelo y bórralo.', tag: 'apuntado-' + l.pid, url: URL });
  }
}
/* 📍 Cada chorro lleva como sitio el sitio donde estaba esa persona a esa hora (sus movimientos o, si no, el de la liada).
   Misma regla que plocAt() en la app. */
function tlOf(S) { if (S.locs && S.locs.length) return S.locs.slice().sort((a, b) => a.at - b.at); const l = S.loc || (/^Chill de /.test(S.name || '') ? S.name.slice(9) : ''); return l ? [{ loc: l, at: S.start }] : []; }
function locAt(p, S, ts) {
  let m = null; (p.moves || []).forEach((x) => { if (x && x.at <= ts + 60000 && (!m || x.at >= m.at)) m = x; }); if (m && m.loc) return m.loc;
  const tl = tlOf(S); let l = null; tl.forEach((x) => { if (x.at <= ts + 60000) l = x.loc; }); return l || (tl[0] && tl[0].loc) || S.loc || null;
}
/* 🔔 Cualquier cosa que alguien haga sobre otra persona (editar o borrar sus chorros, moverla, marcarla como ida o de vuelta,
   cambiarle horas o nombre, añadirla o quitarla…) se le avisa a esa persona. Sale del registro de actividad (activity), que dice quién lo hizo.
   No se avisa de lo que uno se hace a sí mismo ni de lo automático. «add» ya lo avisa ultimoChorro (avisoApuntado). */
exports.avisoCambios = onDocumentWritten({ document: 'activity/{id}', region: REGION }, async (ev) => {
  if (ev.data.before.exists || !ev.data.after.exists) return;
  const a = ev.data.after.data(); if (!a || !a.by || a.auto || a.act === 'add' || Date.now() - (a.at || 0) > 3600000) return;
  const hm = (t) => new Date(t).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Madrid' });
  const ml = (x) => String(x).replace('.', ',') + ' ml';
  const split = (n) => String(n || '').split(/, | y /).map((x) => x.trim()).filter(Boolean);
  let targets = [], msg = null;
  const T = (names, f) => { targets = names; msg = f; };
  switch (a.act) {
    case 'edit': T([a.pname].concat(a.ch && a.ch.p ? [a.ch.p[1]] : []), (w) => { const c = a.ch || {}, d = []; if (c.t) d.push('hora ' + hm(c.t[0]) + ' → ' + hm(c.t[1])); if (c.a) d.push(ml(c.a[0]) + ' → ' + ml(c.a[1])); if (c.p) d.push('de ' + c.p[0] + ' a ' + c.p[1]); return ['✏️ ' + w + ' ha cambiado un chorro tuyo', 'El de las ' + hm(a.ts) + (d.length ? ': ' + d.join(' · ') : '') + '.']; }); break;
    case 'del': case 'undo': T([a.pname], (w) => ['🗑️ ' + w + ' ha borrado un chorro tuyo', 'El de ' + ml(a.amt) + ' de las ' + hm(a.ts) + '. Si no estaba mal, díselo.']); break;
    case 'bulk': T([a.pname], (w) => ['💧 ' + w + ' te ha apuntado ' + a.n + ' chorros', (a.amt ? ml(a.amt) + ' en total. ' : '') + 'Si no son tuyos, ábrelo y bórralos.']); break;
    case 'gone': T([a.pname], (w) => ['🚪 ' + w + ' ha marcado que te has ido', 'Si sigues en la liada, ábrela y pulsa «He vuelto».']); break;
    case 'back': T([a.pname], (w) => ['👋 ' + w + ' ha marcado que has vuelto', 'Vuelves a contar en la liada.']); break;
    case 'times': T([a.pname], (w) => ['🕒 ' + w + ' ha cambiado tus horas', 'Tu hora de llegada o de salida en la liada.']); break;
    case 'mymove': T(split(a.pname), (w) => ['📍 ' + w + ' te ha movido' + (a.loc ? ' a ' + a.loc : ''), 'Tus próximos chorros se apuntarán allí.']); break;
    case 'loc': {
      // «Cambiar ubicación» de la liada: a los que se movieron (o a todos los presentes si se mueve toda la liada)
      let names = split(a.who);
      if (!names.length && a.sid) { const ps = await db.collection('people').where('sid', '==', a.sid).get(); names = ps.docs.map((d) => d.data()).filter((x) => !x.gone && x.name).map((x) => x.name); }
      T(names, (w) => ['📍 ' + w + ' te ha movido a ' + (a.loc || 'otro sitio'), (a.who ? '' : 'Toda la liada se ha movido' + (a.from ? ' desde ' + a.from : '') + '. ') + 'Tus próximos chorros se apuntarán allí.']); break;
    }
    case 'rec': T([a.pname], (w) => ['📍 ' + w + ' ha cambiado tu recorrido', (Array.isArray(a.loc) ? a.loc.join(' → ') : a.loc || '') + '']); break;
    case 'pren': T([a.from, a.pname], (w) => ['✏️ ' + w + ' te ha cambiado el nombre', (a.from || '') + ' → ' + (a.pname || '') + (a.all ? ' en todas las liadas.' : ' en esta liada.')]); break;
    case 'merge': T([a.from, a.pname], (w) => ['🔗 ' + w + ' ha juntado dos personas', '«' + a.from + '» ahora es «' + a.pname + '»' + (a.n ? ' (' + a.n + ' chorros)' : '') + '.']); break;
    case 'delp': T([a.pname], (w) => ['🗑️ ' + w + ' te ha quitado de la liada', a.n ? 'Con tus ' + a.n + ' chorros.' : '']); break;
    case 'addp': T([a.pname], (w) => ['🎉 ' + w + ' te ha añadido a la liada', '']); break;
    default: return;
  }
  targets = targets.filter(Boolean); if (!targets.length) return;
  const [accSnap, alSnap] = await Promise.all([db.collection('accounts').get(), db.doc('aliases/map').get()]);
  const al = alSnap.exists ? alSnap.data() : {}; const canon = (n) => { const k = nrm(n); return al[k] ? nrm(al[k]) : k; };
  const ks = targets.map(canon), uids = [...new Set(accSnap.docs.filter((d) => d.data().name && ks.includes(canon(d.data().name))).map((d) => d.id))].filter((u) => u !== a.by);
  if (!uids.length) return;
  let who = 'Alguien'; const ad = accSnap.docs.find((d) => d.id === a.by); if (ad && ad.data().name) who = ad.data().name; else { const md = await db.doc('members/' + a.by).get(); if (md.exists && md.data().name) who = md.data().name; }
  const [title, body] = msg(who);
  for (const uid of uids) {
    const pd = await db.doc('push/' + uid).get(); if (!pd.exists) continue; const P = pd.data();
    if (P.cambios === false || !(P.tokens || []).length) continue;
    await send(uid, P.tokens, { title, body: body || 'Pulsa para verlo.', tag: 'cambio-' + ev.params.id, url: URL });
  }
});
/* 📍 Se acabó un sitio: cuando ya no queda nadie en una ubicación de la liada (todos se han movido o se han ido)
   se avisa a los que siguen en la liada. Se guarda en sessions/{sid}.liveLocs qué sitios tienen gente ahora. */
async function sitioFin(sid) {
  if (!sid) return;
  const sref = db.doc('sessions/' + sid), now = Date.now();
  const ps = (await db.collection('people').where('sid', '==', sid).get()).docs.map((d) => d.data());
  const gone = await db.runTransaction(async (tx) => {
    const sd = await tx.get(sref); if (!sd.exists) return null; const S = sd.data(); if (S.end || S.deleted) return null;
    const here = {}; ps.forEach((p) => { if (p.gone || !p.name || (p.at && p.at > now + 60000)) return; const l = locAt(p, S, now); if (!l) return; const k = nrm(l); (here[k] = here[k] || { loc: l, n: [] }).n.push(p.name); });
    const prev = S.liveLocs || null, cur = Object.keys(here).map((k) => here[k].loc).sort();
    if (JSON.stringify(prev) === JSON.stringify(cur)) return null;
    tx.update(sref, { liveLocs: cur });
    if (!prev || !cur.length) return null; // primera vez o ya no queda nadie (eso es el final de la liada)
    const ks = cur.map(nrm), fin = prev.filter((l) => !ks.includes(nrm(l)));
    return fin.length ? { fin, here, S } : null;
  });
  if (!gone) return;
  const where = Object.keys(gone.here).map((k) => gone.here[k]).sort((x, y) => y.n.length - x.n.length);
  const title = '📍 Se acabó ' + gone.fin.join(' y ');
  const body = 'Ya no queda nadie allí. Ahora estáis en ' + where.map((x) => x.loc + ' (' + x.n.length + ')').join(', ') + '.';
  const names = [].concat(...where.map((x) => x.n));
  const [accSnap, alSnap] = await Promise.all([db.collection('accounts').get(), db.doc('aliases/map').get()]);
  const al = alSnap.exists ? alSnap.data() : {}; const canon = (n) => { const k = nrm(n); return al[k] ? nrm(al[k]) : k; };
  const ks = names.map(canon), uids = [...new Set(accSnap.docs.filter((d) => d.data().name && ks.includes(canon(d.data().name))).map((d) => d.id))];
  for (const uid of uids) {
    const pd = await db.doc('push/' + uid).get(); if (!pd.exists) continue; const P = pd.data();
    if (P.cambios === false || !(P.tokens || []).length) continue;
    await send(uid, P.tokens, { title, body, tag: 'sitiofin-' + sid, url: URL });
  }
}
/* 🏠 Mi casa automático: quien está en una liada en curso en una casa del organizador queda dentro de «Mi casa»
   (casa/{id} con by:'auto', pid y sid) y sale cuando se va, cambia de sitio o termina la liada. Misma idea que casaDerived() en la app. */
async function casaHouses() {
  const ow = await db.doc('meta/owner').get(); const uid = ow.exists && ow.data().uid; if (!uid) return null;
  const [ad, pl, al] = await Promise.all([db.doc('accounts/' + uid).get(), db.collection('places').get(), db.doc('aliases/map').get()]);
  const A = al.exists ? al.data() : {}, canon = (n) => { const k = nrm(n); return A[k] ? nrm(A[k]) : k; };
  const me = ad.exists && ad.data().name ? canon(ad.data().name) : null; if (!me) return null;
  const M = {}; pl.docs.forEach((d) => { M[d.id] = d.data(); });
  const is = (loc) => { if (!loc) return false; const m = M[plKey(loc)]; if (m && m.owners && m.owners.length) return m.owners.some((n) => canon(n) === me); if (m && m.type && m.type !== 'casa') return false; return canon(loc) === me; };
  return { is, canon };
}
async function casaSync(pid, p, before, S0, H0) {
  const sid = (p && p.sid) || (before && before.sid); if (!sid) return;
  const H = H0 || await casaHouses(); if (!H) return;
  const S = S0 || (await db.doc('sessions/' + sid).get().then((d) => (d.exists ? d.data() : null)));
  const now = Date.now(), open = (await db.collection('casa').where('pid', '==', pid).get()).docs.filter((d) => !d.data().out);
  const here = p && S && !S.end && !S.deleted && !p.gone && p.name && H.is(locAt(p, S, now));
  if (!here) {
    if (!open.length) return;
    // si ya no estaba: hora de salida = cuando se fue, cuando cambió de sitio o cuando acabó la liada
    let out = now; if (p && p.gone) out = p.gone; else if (S && S.end) out = S.end;
    else if (p && S) { const pts = (p.moves || []).map((x) => x.at).concat(tlOf(S).map((x) => x.at)).filter((t) => t && t <= now).sort((x, y) => y - x); for (const t of pts) { if (!H.is(locAt(p, S, t))) { out = t; break; } } }
    const bt = db.batch(); open.forEach((d) => { const x = d.data(); if (!p && before && x.by === 'auto' && now - x.in < 10 * 60000) bt.delete(d.ref); else bt.update(d.ref, { out: Math.max(out, x.in + 60000), at: now }); }); await bt.commit(); return;
  }
  if (open.length) { if (open.some((d) => d.data().name !== p.name)) { const bt = db.batch(); open.forEach((d) => bt.update(d.ref, { name: p.name })); await bt.commit(); } return; }
  // ¿ya está apuntado a mano?
  const k = H.canon(p.name), man = (await db.collection('casa').where('out', '==', null).get()).docs.some((d) => H.canon(d.data().name) === k);
  if (man) return;
  // hora de entrada en casa: desde que llegó (o volvió) y está en la casa sin interrupción
  let st = Math.max(p.at || S.start || now, ...((p.away || []).map((x) => x.t || 0)));
  const pts = (p.moves || []).map((x) => x.at).concat(tlOf(S).map((x) => x.at)).filter((t) => t && t > st && t <= now).sort((x, y) => y - x);
  for (const t of pts) { if (!H.is(locAt(p, S, t - 120000))) { st = t; break; } }
  const id = 'a_' + pid + '_' + Math.floor(st / 60000);
  await db.doc('casa/' + id).create({ name: p.name, in: st, out: null, by: 'auto', pid, sid, at: now }).catch(() => {});
}
/* Título de una liada con la misma regla que la app: «Chill de X» solo si X es una casa;
   discoteca → «Fiesta en X», transporte → «Viaje en X», el resto → «Liada en X» */
const plKey = (n) => nrm(n).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'x';
async function liadaTitle(S) {
  const tl = tlOf(S), l = (tl[0] && tl[0].loc) || '';
  // un título puesto a mano se respeta; solo se ignora si es el «Chill de <sitio>» automático de un sitio que no es casa
  if (S.title && !(l && nrm(S.title) === nrm('Chill de ' + l))) return S.title;
  if (!l) return S.name || 'La liada';
  try {
    const pd = await db.doc('places/' + plKey(l)).get(), m = pd.exists ? pd.data() : {};
    let k = m.type === 'disco' ? 'fiesta' : m.type === 'transp' ? 'viaje' : (m.type === 'casa' || (m.owners && m.owners.length)) ? 'chill' : m.type ? 'visita' : null;
    if (!k) { const acc = await db.collection('accounts').get(); k = acc.docs.some((d) => d.data().name && nrm(d.data().name) === nrm(l)) ? 'chill' : 'visita'; }
    return { chill: 'Chill de ', fiesta: 'Fiesta en ', viaje: 'Viaje en ', visita: 'Liada en ' }[k] + l;
  } catch (e) { return S.name || 'La liada'; }
}
async function fixLocs(sid, pid) {
  const sd = await db.doc('sessions/' + sid).get(); if (!sd.exists) return 0; const S = sd.data();
  let q = db.collection('logs').where('sid', '==', sid); if (pid) q = q.where('pid', '==', pid);
  const [ls, ps] = await Promise.all([q.get(), pid ? db.doc('people/' + pid).get().then((d) => (d.exists ? [{ id: d.id, d: d.data() }] : [])) : db.collection('people').where('sid', '==', sid).get().then((x) => x.docs.map((d) => ({ id: d.id, d: d.data() })))]);
  const P = {}; ps.forEach((x) => { P[x.id] = x.d; });
  const ch = ls.docs.filter((d) => { const l = d.data(), p = P[l.pid]; return p && l.ts && (l.loc || null) !== locAt(p, S, l.ts); });
  for (let i = 0; i < ch.length; i += 400) { const bt = db.batch(); ch.slice(i, i + 400).forEach((d) => { const l = d.data(); bt.update(d.ref, { loc: locAt(P[l.pid], S, l.ts) }); }); await bt.commit(); }
  if (ch.length) console.log('sitios corregidos', sid, pid || '*', ch.length);
  return ch.length;
}
/* 📍 Repaso único de los sitios de todos los chorros antiguos: se ejecuta solo una vez tras desplegar
   (luego cada hora solo comprueba la marca meta/sitios, 1 lectura) */
const SITIOS_V = 2; // 2: repasar otra vez tras renombrar sitios
exports.revisaSitios = onSchedule({ schedule: 'every 60 minutes', region: REGION, timeZone: 'Europe/Madrid', retryCount: 0, timeoutSeconds: 540, memory: '512MiB' }, async () => {
  const mk = await db.doc('meta/sitios').get();
  if (mk.exists && (mk.data().v || 0) >= SITIOS_V) return;
  const ses = await db.collection('sessions').get(); let n = 0;
  for (const d of ses.docs) { try { n += await fixLocs(d.id); } catch (e) { console.log('sitios', d.id, e.message); } }
  await db.doc('meta/sitios').set({ v: SITIOS_V, at: Date.now(), corregidos: n });
  console.log('repaso de sitios hecho', ses.size, 'liadas', n, 'chorros corregidos');
});

exports.ultimoChorro = onDocumentWritten({ document: 'logs/{id}', region: REGION }, async (ev) => {
  const b = ev.data.before.exists ? ev.data.before.data() : null, a = ev.data.after.exists ? ev.data.after.data() : null;
  const pairs = new Set(); [b, a].forEach((x) => { if (x && x.sid && x.pid) pairs.add(x.sid + '|' + x.pid); });
  // marca qué liadas han cambiado para que la app solo relea esas (estadísticas con memoria)
  { const rv = {}; [b, a].forEach((x) => { if (x && x.sid) rv[x.sid] = Date.now(); }); if (Object.keys(rv).length) { for (let t = 0; t < 3; t++) { try { await db.doc('meta/logrev').set(rv, { merge: true }); break; } catch (e) { if (t === 2) console.log('logrev', e.message); else await new Promise((r) => setTimeout(r, 300 * (t + 1))); } } } }
  // 📍 el sitio del chorro tiene que ser el sitio donde estaba la persona a esa hora
  if (a && a.sid && a.pid && a.ts) { try { const [pd, sd] = await Promise.all([db.doc('people/' + a.pid).get(), db.doc('sessions/' + a.sid).get()]); if (pd.exists && sd.exists) { const want = locAt(pd.data(), sd.data(), a.ts); if ((a.loc || null) !== want) await db.doc('logs/' + ev.params.id).update({ loc: want }); } } catch (e) { console.log('sitio', e.message); } }
  if (a && b && a.sid === b.sid && a.pid === b.pid && a.ts === b.ts) return;
  // aviso a la persona cuando otro le apunta un chorro
  if (a && !b && a.pid && !a.imp && !a.bulk) { try { await avisoApuntado(a); } catch (e) { console.log('apuntado', e.message); } }
  for (const k of pairs) {
    const [sid, pid] = k.split('|');
    const q = await db.collection('logs').where('sid', '==', sid).where('pid', '==', pid).select('ts').get();
    let m = 0; const now = Date.now(); q.docs.forEach((d) => { const t = d.data().ts; if (t && t <= now + 60000 && t > m) m = t; });
    if (m) await db.doc('lasts/' + sid).set({ l: { [pid]: m } }, { mergeFields: ['l.' + pid] }); else await db.doc('lasts/' + sid).update({ ['l.' + pid]: FieldValue.delete() }).catch(() => {});
  }
});
exports.accesoLiadas = onDocumentWritten({ document: 'sessions/{id}', region: REGION }, async (ev) => {
  const b = ev.data.before.exists ? ev.data.before.data() : null, a = ev.data.after.exists ? ev.data.after.data() : null;
  // 📍 si cambian los sitios de la liada, se recolocan todos sus chorros
  if (a && b && (JSON.stringify(a.locs || []) !== JSON.stringify(b.locs || []) || (a.loc || '') !== (b.loc || ''))) { try { await fixLocs(ev.params.id); } catch (e) { console.log('sitios', e.message); } }
  // 🏠 Mi casa: si la liada cambia de sitio o termina, se ajustan las entradas automáticas
  if (a && b && (JSON.stringify(a.locs || []) !== JSON.stringify(b.locs || []) || (a.loc || '') !== (b.loc || '') || (a.end || null) !== (b.end || null) || (a.deleted || null) !== (b.deleted || null))) {
    try { const ps = await db.collection('people').where('sid', '==', ev.params.id).get(); const H = await casaHouses(); for (const d of ps.docs) await casaSync(d.id, d.data(), null, a, H); } catch (e) { console.log('casa', e.message); }
  }
  if (a && b && (a.end || null) === (b.end || null) && (a.deleted || null) === (b.deleted || null)) return; // cambios de nombre o sitio no afectan al acceso
  await recomputeAccess(false);
});
exports.accesoCuentas = onDocumentWritten({ document: 'accounts/{id}', region: REGION }, async () => { await recomputeAccess(false); });
exports.accesoMiembros = onDocumentWritten({ document: 'members/{id}', region: REGION }, async () => { await recomputeAccess(false); });
exports.accesoRevision = onSchedule({ schedule: 'every 6 hours', region: REGION, timeZone: 'Europe/Madrid', retryCount: 0 }, async () => { const n = await recomputeAccess(true); console.log('acceso actualizado', n); });

/* Widget del iPhone (Scriptable): ?k=<enlace personal> → cuándo te toca el próximo chorro */
exports.proximo = onRequest({ region: REGION, invoker: 'public', cors: true, maxInstances: 3 }, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const k = String(req.query.k || '');
  if (k.length < 20) { res.status(400).json({ error: 'falta el enlace' }); return; }
  const w = await db.doc('widget/' + k).get();
  if (!w.exists) { res.status(404).json({ error: 'enlace no válido' }); return; }
  const uid = w.data().uid;
  const [acc, pu, st, alSnap, ses, mem] = await Promise.all([db.doc('accounts/' + uid).get(), db.doc('push/' + uid).get(), db.doc('meta/settings').get(), db.doc('aliases/map').get(), db.collection('sessions').where('end', '==', null).get(), db.doc('members/' + uid).get()]);
  const isColab = mem.exists && mem.data().role === 'colab';
  const me = acc.exists ? acc.data().name : '';
  if (!me) { res.json({ active: false, msg: 'Vincula tu cuenta a tu nombre («Soy yo»)' }); return; }
  const al = alSnap.exists ? alSnap.data() : {}; const canon = (n) => { const x = nrm(n); return al[x] ? nrm(al[x]) : x; };
  const sett = st.exists ? st.data() : {}; const min = (pu.exists && pu.data().min) || (sett.notif && sett.notif.min) || 60;
  const now = Date.now();
  let fallback = null;
  for (const d of ses.docs) {
    const S = d.data(); if (S.deleted) continue;
    const ls = await db.doc('lasts/' + d.id).get(); const L = ls.exists && ls.data().p ? ls.data() : await rebuildLasts(d.id);
    // Dónde está cada uno ahora (último movimiento de la persona o, si no, el sitio de la liada)
    const tl = (S.locs && S.locs.length) ? S.locs : (S.loc ? [{ loc: S.loc, at: S.start }] : []);
    const sLoc = (tl.filter((x) => x.at <= now + 60000).pop() || tl[0] || {}).loc || S.loc || '';
    const locOf = (q) => { const m = (q.moves || []).filter((x) => x.at <= now + 60000).sort((a, b) => a.at - b.at).pop(); return (m && m.loc) || sLoc; };
    const here = (q) => (q.at || S.start || 0) <= now + 60000 && !(q.gone && q.gone <= now) && !(q.away || []).some((a) => a.f <= now && (!a.t || a.t > now));
    const g = {};
    Object.keys(L.p || {}).forEach((id) => { const q = L.p[id]; if (!q || !q.name || !here(q)) return; const l = locOf(q) || '¿?'; const k = nrm(l); (g[k] = g[k] || { loc: l, names: [] }).names.push(q.name); });
    const sitios = Object.values(g).sort((a, b) => b.names.length - a.names.length).map((x) => ({ loc: x.loc, names: x.names.sort((a, b) => a.localeCompare(b, 'es')) }));
    const liada = await liadaTitle(S);
    const pid = Object.keys(L.p || {}).find((id) => canon(L.p[id].name) === canon(me));
    if (!pid) { if (!fallback) fallback = { active: false, name: me, msg: 'No estás en esta liada', liada, sitios: isColab ? [] : sitios, now }; continue; }
    const p = L.p[pid];
    if (p.gone) { res.json({ active: false, name: me, msg: 'Ya te fuiste de la liada', liada, sitios: isColab ? [] : sitios, now }); return; }
    const back = Math.max(0, ...(p.away || []).map((a) => a.t || 0));
    const last = (L.l || {})[pid] || 0;
    const ref = Math.max(last || Math.max(p.at || 0, S.start || 0), back);
    res.json({ active: true, name: me, due: ref + min * 60000, last: last || null, min, loc: locOf(p), liada, sitios, now });
    return;
  }
  if (fallback) { res.json(fallback); return; }
  res.json({ active: false, name: me, msg: 'No estás en ninguna liada en curso' });
});

// ⚡ Atajo «Enchorrarse»: apunta un chorro a quien tiene el enlace personal, en la liada en curso, a esta hora y en su sitio
exports.anotar = onRequest({ region: REGION, invoker: 'public', cors: true, maxInstances: 3 }, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const out = (o, code) => res.status(code || 200).json(o);
  const k = String((req.query.k || (req.body && req.body.k) || '')).trim();
  if (k.length < 20) return out({ ok: false, msg: 'Falta tu código personal (Ajustes → Widget y atajo)' }, 400);
  const w = await db.doc('widget/' + k).get();
  if (!w.exists) return out({ ok: false, msg: 'Código no válido: crea uno nuevo en Ajustes' }, 404);
  const uid = w.data().uid;
  let amt = parseFloat(String(req.query.a || (req.body && req.body.a) || '0.75').replace(',', '.').replace(/[^0-9.]/g, ''));
  if (!(amt >= 0.25 && amt <= 2)) return out({ ok: false, msg: 'Cantidad no válida' }, 400);
  amt = Math.round(amt * 4) / 4;
  const [mem, acc, pu, st, alSnap, ses] = await Promise.all([db.doc('members/' + uid).get(), db.doc('accounts/' + uid).get(), db.doc('push/' + uid).get(), db.doc('meta/settings').get(), db.doc('aliases/map').get(), db.collection('sessions').where('end', '==', null).get()]);
  const M = mem.exists ? mem.data() : {};
  if (M.status !== 'approved' || !(M.role === 'owner' || M.role === 'coord' || M.role === 'colab')) return out({ ok: false, msg: 'Tu cuenta no tiene permiso para apuntar' }, 403);
  const me = acc.exists ? acc.data().name : '';
  if (!me) return out({ ok: false, msg: 'Vincula tu cuenta a tu nombre en la app («Soy yo»)' });
  const al = alSnap.exists ? alSnap.data() : {}; const canon = (n) => { const x = nrm(n); return al[x] ? nrm(al[x]) : x; };
  const sett = st.exists ? st.data() : {}; const min = (pu.exists && pu.data().min) || (sett.notif && sett.notif.min) || 60;
  const now = Date.now();
  for (const d of ses.docs) {
    const S = d.data(); if (S.deleted) continue;
    const ps = await db.collection('people').where('sid', '==', d.id).get();
    const pd = ps.docs.find((x) => canon(x.data().name) === canon(me));
    if (!pd) continue;
    const p = pd.data(), ref = db.doc('people/' + pd.id);
    const mine = await db.collection('logs').where('pid', '==', pd.id).get();
    const last = mine.docs.reduce((m, x) => Math.max(m, x.data().ts || 0), 0);
    if (last && now - last < 60000) return out({ ok: false, msg: 'Ya tienes un chorro apuntado hace un momento' });
    // si estaba marcado como ido, vuelve (con una ausencia entre medias si hace más de 30 min)
    if (p.gone && p.gone < now) {
      const upd = { gone: null, autoGone: FieldValue.delete() };
      if (now - p.gone > 30 * 60000) upd.away = FieldValue.arrayUnion({ f: p.gone, t: now });
      await ref.update(upd);
    }
    const tl = (S.locs && S.locs.length) ? S.locs : (S.loc ? [{ loc: S.loc, at: S.start }] : []);
    const sLoc = (tl.filter((x) => x.at <= now).pop() || tl[0] || {}).loc || S.loc || '';
    const mv = (p.moves || []).filter((x) => x.at <= now).sort((a, b) => a.at - b.at).pop();
    const loc = (mv && mv.loc) || sLoc;
    await db.collection('logs').add({ pid: pd.id, ts: now, amt, by: uid, sid: d.id, loc, via: 'atajo' });
    await db.collection('activity').add({ act: 'add', amt, at: now, by: uid, pname: p.name, sid: d.id, ts: now });
    const hh = (t) => new Date(t).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Madrid' });
    const f = (x) => String(x).replace('.', ',');
    return out({ ok: true, name: p.name, amt, loc, at: now, next: now + min * 60000, min, liada: await liadaTitle(S),
      msg: '💧 ' + f(amt) + ' ml apuntado a las ' + hh(now) + (loc ? ' · ' + loc : '') + '. Próximo a las ' + hh(now + min * 60000) + '.' });
  }
  return out({ ok: false, msg: 'No estás en ninguna liada en curso' });
});
