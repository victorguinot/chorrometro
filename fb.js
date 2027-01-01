/* Chorrómetro · capa Firebase: sustituye window.claude (db + user) y gestiona el acceso */
(function () {
  'use strict';
  window.CHORRO_STANDALONE = true;
  /* Firestore a veces se queda roto por un fallo interno («INTERNAL ASSERTION FAILED») y deja de leer: se recarga la página sola */
  function fsBroken(m) { return /INTERNAL ASSERTION FAILED/.test(String(m || '')); }
  function fsRecover() { try { var k = 'chorro-fsreload', t = +sessionStorage.getItem(k) || 0; if (Date.now() - t < 120000) return; sessionStorage.setItem(k, Date.now()); } catch (e) {} setTimeout(function () { location.reload(); }, 300); }
  window.addEventListener('error', function (e) { if (fsBroken(e && (e.message || (e.error && e.error.message)))) fsRecover(); });
  window.addEventListener('unhandledrejection', function (e) { if (fsBroken(e && e.reason && (e.reason.message || e.reason))) fsRecover(); });
  var cfg = window.CHORRO_FIREBASE;
  firebase.initializeApp(cfg);
  /* App Check: demuestra que las peticiones vienen de esta web (invisible para el usuario) */
  try {
    var ac = window.CHORRO_APPCHECK;
    /* sin conexión no se activa: reCAPTCHA no puede cargar y dejaría colgado el inicio de sesión; se activa al volver la cobertura */
    var acOn = function () { if (acOn.done) return; acOn.done = true; firebase.appCheck().activate(ac.ent ? new firebase.appCheck.ReCaptchaEnterpriseProvider(ac.key) : new firebase.appCheck.ReCaptchaV3Provider(ac.key), true); };
    if (ac && ac.key && firebase.appCheck && /^https:$/.test(location.protocol)) {
      if (navigator.onLine) acOn(); else window.addEventListener('online', function () { try { acOn(); } catch (e) {} });
    }
  } catch (e) { console.warn('App Check', e); }
  var auth = firebase.auth(), fs = firebase.firestore();
  try { fs.settings({ ignoreUndefinedProperties: true, merge: true }); } catch (e) {}
  try { fs.enablePersistence({ synchronizeTabs: true }).catch(function () {}); } catch (e) {}

  var resolveReady, ready = new Promise(function (r) { resolveReady = r; });
  var me = null, member = null, members = {}, unMem = null;

  /* ---------- pantalla de acceso ---------- */
  var css = document.createElement('style');
  css.textContent =
    '#fbgate{position:fixed;inset:0;z-index:100;background:var(--bg,#eef2f3);display:flex;align-items:center;justify-content:center;padding:24px}' +
    '#fbgate .g{max-width:380px;width:100%;background:var(--surf,#fff);border:1px solid var(--line,#d3dde0);border-radius:16px;padding:28px 24px;text-align:center;font-family:"IBM Plex Sans",system-ui,sans-serif;color:var(--ink,#14262b)}' +
    '#fbgate h1{font-size:26px;margin:0 0 4px}#fbgate p{color:var(--mut,#5d7176);margin:8px 0 18px;line-height:1.45}' +
    '#fbgate button{font:600 16px "IBM Plex Sans",system-ui,sans-serif;padding:12px 18px;border-radius:10px;border:0;background:var(--acc,#0b6e7f);color:var(--acc-ink,#fff);cursor:pointer;width:100%;margin-top:8px}' +
    '#fbgate a{display:block;text-decoration:none}#fbgate button.s{background:transparent;color:var(--mut,#5d7176);border:1px solid var(--line,#d3dde0)}' +
    '#memModal{position:fixed;inset:0;z-index:90;background:rgba(0,0,0,.45);display:flex;align-items:flex-start;justify-content:center;padding:calc(env(safe-area-inset-top,0px) + 16px) 12px calc(env(safe-area-inset-bottom,0px) + 16px)}' +
    '#memModal .mc{background:var(--surf,#fff);border-radius:12px;max-width:560px;width:100%;max-height:100%;display:flex;flex-direction:column;overflow:hidden;font-family:"IBM Plex Sans",system-ui,sans-serif;color:var(--ink,#14262b)}' +
    '#memModal .mh{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:12px 16px;border-bottom:1px solid var(--line,#d3dde0);flex:none}#memModal .mb{overflow-y:auto;-webkit-overflow-scrolling:touch;padding:4px 16px 16px;flex:1;min-height:0}' +
    '#memInline button,#memInline select{width:auto!important;margin:0!important;font-size:14px}#memInline .mr .ctl{display:flex;gap:6px;align-items:center;flex-wrap:wrap}#memInline .mr{display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:8px 0;border-bottom:1px solid var(--line,#d3dde0)}#memInline .mr .nm{flex:1;min-width:150px}#memInline .em{font-size:12px;color:var(--mut,#5d7176)}#memInline h4{margin:10px 0 4px;font-size:14px}' +
    '#memModal button,#memModal select{width:auto!important;margin:0!important;font-size:14px}#memModal .mr .ctl{display:flex;gap:6px;align-items:center;flex-wrap:wrap}#memModal #memClose{font-size:15px;padding:6px 14px}#memModal #memClose2{width:100%!important;margin-top:16px!important}' +
    '#memModal .mr{display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:8px 0;border-bottom:1px solid var(--line,#d3dde0)}#memModal .mr .nm{flex:1;min-width:150px}' +
    '#memModal .em{font-size:12px;color:var(--mut,#5d7176)}#memModal h3{margin:16px 0 6px;font-size:15px}#memModal select{font-size:14px;padding:4px}';
  document.head.appendChild(css);
  var gate = document.createElement('div'); gate.id = 'fbgate';
  function show(html) { gate.innerHTML = '<div class="g"><h1>💧 Chorrómetro</h1>' + html + '</div>'; if (!gate.parentNode) document.body.appendChild(gate); }
  function hide() { if (gate.parentNode) gate.parentNode.removeChild(gate); }
  function esc(t) { return String(t == null ? '' : t).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  /* navegadores dentro de apps (WhatsApp, Instagram…): Google no deja entrar ahí */
  var UA = navigator.userAgent || '', isIOS = /iPhone|iPad|iPod/.test(UA) || (/Macintosh/.test(UA) && navigator.maxTouchPoints > 1), isAnd = /Android/.test(UA);
  function inApp() {
    if (window.navigator.standalone === true) return false;
    if (/FBAN|FBAV|FB_IAB|Instagram|WhatsApp|Line\/|Telegram|Snapchat|TikTok|musical_ly|Twitter|LinkedInApp|GSA\//i.test(UA)) return true;
    if (isIOS && !/Safari\//.test(UA)) return true;
    if (isAnd && /; wv\)/.test(UA)) return true;
    return false;
  }
  function openOutside() {
    var url = location.href.split('#')[0];
    var h = '<p><b>Estás dentro de otra app</b> (WhatsApp, Instagram…). Google no deja iniciar sesión desde ahí.</p>' +
      '<p>Ábrelo en ' + (isAnd ? 'Chrome' : 'Safari') + ':</p>';
    if (isIOS) h += '<a href="x-safari-' + esc(url) + '"><button type="button">🧭 Abrir en Safari</button></a>';
    if (isAnd) h += '<a href="intent://' + esc(url.replace(/^https?:\/\//, '')) + '#Intent;scheme=https;package=com.android.chrome;end"><button type="button">🌐 Abrir en Chrome</button></a>';
    h += '<button type="button" class="s" id="gCopy">📋 Copiar enlace</button>' +
      '<p style="font-size:13px;opacity:.8;margin-top:10px">Si el botón no funciona: toca ' + (isIOS ? 'el icono de compartir o «···» y elige «Abrir en Safari»' : 'los tres puntos «⋮» y elige «Abrir en Chrome»') + ', o pega el enlace en el navegador.</p>' +
      '<button type="button" class="s" id="gTry">Intentar aquí igualmente</button>';
    show(h); bind();
    var c = document.getElementById('gCopy'); if (c) c.onclick = function () { var done = function () { c.textContent = '✅ Enlace copiado'; }; try { navigator.clipboard.writeText(url).then(done, function () { prompt('Copia este enlace:', url); }); } catch (e) { prompt('Copia este enlace:', url); } };
    var t = document.getElementById('gTry'); if (t) t.onclick = function () { login(true); };
  }
  function login(force) {
    if (force !== true && inApp()) { openOutside(); return; }
    var p = new firebase.auth.GoogleAuthProvider();
    auth.signInWithPopup(p).catch(function (e) {
      if (e && e.code === 'auth/popup-closed-by-user') return;
      if (e && (e.code === 'auth/popup-blocked' || e.code === 'auth/operation-not-supported-in-this-environment' || e.code === 'auth/web-storage-unsupported')) {
        show('<p>El navegador ha bloqueado la ventana de Google.</p><p style="font-size:14px">Vuelve a pulsar el botón. Si sigue sin salir, permite las ventanas emergentes ' + (isIOS ? '(Ajustes → Safari → desactiva «Bloquear ventanas»)' : 'para esta web') + ' o ábrelo en ' + (isAnd ? 'Chrome' : 'Safari') + '.</p><button id="gIn">Entrar con Google</button>'); bind(); return;
      }
      show('<p>No se pudo entrar: ' + esc(e && e.message) + '</p><button id="gIn">Probar otra vez</button>'); bind();
    });
  }
  function bind() {
    var b = document.getElementById('gIn'); if (b) b.onclick = function () { login(); };
    var o = document.getElementById('gOut'); if (o) o.onclick = function () { auth.signOut(); };
    var c = document.getElementById('gClaim'); if (c) c.onclick = claimOwner;
  }
  function claimOwner() {
    var u = auth.currentUser; if (!u) return;
    var bt = fs.batch();
    bt.set(fs.doc('meta/owner'), { uid: u.uid, at: Date.now() });
    bt.set(fs.doc('members/' + u.uid), { name: u.displayName || u.email, email: u.email || '', photo: u.photoURL || '', role: 'owner', status: 'approved', at: Date.now() });
    bt.commit().catch(function (e) { show('<p>No se pudo: ' + esc(e.message) + '</p><button class="s" id="gOut">Salir</button>'); bind(); });
  }

  if (!gate.parentNode) show('<p>Cargando…</p>');
  /* si se queda en «Cargando…» (normalmente otra pestaña o la app instalada con una versión anterior bloquea la base de datos local) */
  setTimeout(function () {
    if (!gate.parentNode || !/Cargando…/.test(gate.textContent || '')) return;
    show('<p>Está tardando más de la cuenta.<br>Suele pasar si tienes el Chorrómetro abierto en <b>otra pestaña o en la app instalada</b> con una versión anterior. Ciérralas y recarga.</p><button id="gRl">🔄 Recargar</button><button class="s" id="gFix">🧹 Limpiar datos locales y recargar</button>');
    document.getElementById('gRl').onclick = function () { location.reload(); };
    document.getElementById('gFix').onclick = function () { this.disabled = true; this.textContent = 'Limpiando…'; var done = function () { location.reload(); }; try { fs.terminate().then(function () { return fs.clearPersistence(); }).then(done, done); } catch (e) { done(); } setTimeout(done, 6000); };
  }, 12000);

  /* 📴 sin conexión: si la sesión no termina de arrancar, se entra con la cuenta guardada en el móvil; lo apuntado se sube al volver la cobertura */
  var authFired = false;
  setTimeout(function () {
    if (authFired || me) return;
    var saved = null, okUid = null, rl = 'viewer';
    try { saved = JSON.parse(localStorage.getItem('chorro-me') || 'null'); okUid = localStorage.getItem('chorro-ok'); rl = localStorage.getItem('chorro-role') || 'viewer'; } catch (e) {}
    if (!saved || !saved.uid || saved.uid !== okUid) return;
    me = saved; member = { status: 'approved', role: rl, name: saved.displayName || '' }; hide(); resolveReady(); addMembersBtn();
    if (!navigator.onLine) netShow();
  }, navigator.onLine ? 8000 : 2500);
  auth.onAuthStateChanged(function (u) {
    authFired = true;
    if (unMem) { unMem(); unMem = null; }
    if (u) { try { localStorage.setItem('chorro-me', JSON.stringify({ uid: u.uid, displayName: u.displayName || '', email: u.email || '', photoURL: u.photoURL || '' })); } catch (e) {} }
    if (!u && me && !navigator.onLine) return; /* sin conexión no se echa a quien ya estaba dentro */
    me = u;
    if (!u) { if (inApp()) { openOutside(); return; } show('<p>Registro de chorros del grupo. Entra con tu cuenta de Google; el organizador aprobará tu acceso.</p><button id="gIn">Entrar con Google</button>'); bind(); return; }
    var ref = fs.doc('members/' + u.uid);
    unMem = ref.onSnapshot({ includeMetadataChanges: true }, function (d) {
      var okUid = null; try { okUid = localStorage.getItem('chorro-ok'); } catch (e) {}
      if (!d.exists && d.metadata && d.metadata.fromCache) {
        if (okUid === u.uid) { var rl = 'viewer'; try { rl = localStorage.getItem('chorro-role') || 'viewer'; } catch (e) {} member = { status: 'approved', role: rl, name: u.displayName || '' }; hide(); resolveReady(); addMembersBtn(); return; }
        if (!navigator.onLine) { show('<p>📴 Sin conexión.<br>La primera vez necesitas cobertura para entrar. Luego podrás usarlo sin conexión.</p>'); return; }
        return;
      }
      if (!d.exists) {
        fs.doc('meta/owner').get().then(function (o) {
          if (!o.exists) { show('<p>Hola, ' + esc(u.displayName) + '. Todavía no hay organizador.</p><button id="gClaim">Soy el organizador</button><button class="s" id="gOut">Salir</button>'); bind(); return; }
          ref.set({ name: u.displayName || u.email, email: u.email || '', photo: u.photoURL || '', status: 'pending', at: Date.now() });
        }, function (e) { show('<p>Error: ' + esc(e.message) + '</p><button class="s" id="gOut">Salir</button>'); bind(); });
        return;
      }
      member = d.data();
      if (member.status === 'approved') { try { localStorage.setItem('chorro-ok', u.uid); localStorage.setItem('chorro-role', member.role || 'viewer'); } catch (e) {} hide(); resolveReady(); addMembersBtn(); return; }
      if (member.status !== 'approved') { try { localStorage.removeItem('chorro-ok'); } catch (e) {} }
      if (member.status === 'blocked') { show('<p>Tu acceso al Chorrómetro está desactivado. Habla con el organizador.</p><button class="s" id="gOut">Salir</button>'); bind(); return; }
      show('<p>Hola, ' + esc(u.displayName) + '. Tu solicitud está enviada.<br>En cuanto el organizador la acepte, entrarás automáticamente.</p><button class="s" id="gOut">Salir</button>'); bind();
    }, function (e) { show('<p>Error: ' + esc(e.message) + '</p><button class="s" id="gOut">Salir</button>'); bind(); });
  });

  /* aviso de conexión */
  var net = document.createElement('div'); net.id = 'netBar';
  net.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);bottom:14px;z-index:120;padding:8px 14px;border-radius:999px;font:600 13px "IBM Plex Sans",system-ui,sans-serif;box-shadow:0 4px 14px rgba(0,0,0,.25);display:none;max-width:92vw;text-align:center';
  var netT = null;
  function netShow() {
    if (!net.parentNode) document.body.appendChild(net);
    clearTimeout(netT);
    if (!navigator.onLine) { net.style.background = '#7a3b00'; net.style.color = '#fff'; net.textContent = '📴 Sin conexión · lo que apuntes se guarda en el móvil y se subirá al volver la cobertura'; net.style.display = 'block'; }
    else { net.style.background = '#0b6e7f'; net.style.color = '#fff'; net.textContent = '✅ Conectado · sincronizando'; net.style.display = 'block'; netT = setTimeout(function () { net.style.display = 'none'; }, 3500); }
  }
  window.addEventListener('offline', netShow); window.addEventListener('online', netShow);
  if (!navigator.onLine) document.addEventListener('DOMContentLoaded', netShow);

  /* miembros (para nombres y para el panel) */
  function watchMembers() {
    fs.collection('members').onSnapshot(function (s) {
      var o = {}; s.docs.forEach(function (d) { o[d.id] = d.data(); }); members = o;
      var n = Object.keys(o).filter(function (k) { return o[k].status === 'pending'; }).length;
      var b = document.getElementById('memBtn'); if (b) b.textContent = '👥 Miembros' + (n ? ' (' + n + ')' : '');
      var t = document.querySelector('#tabs [data-tab="cfg"]'); if (t && member && member.role === 'owner') t.textContent = '⚙️ Ajustes' + (n ? ' 🔴' + n : '');
      if (document.getElementById('memModal') || document.getElementById('memInline')) renderMembers();
      try { if (window.chorroMembersChanged) window.chorroMembersChanged(); } catch (e) {}
    }, function () {});
  }
  ready.then(watchMembers);

  /* ---------- notificaciones push ---------- */
  var UA2 = navigator.userAgent || '', IOS = /iPhone|iPad|iPod/.test(UA2) || (/Macintosh/.test(UA2) && navigator.maxTouchPoints > 1);
  var STANDALONE = window.navigator.standalone === true || (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
  function pushReg() { return navigator.serviceWorker.getRegistration('sw.js').then(function (r) { return r || navigator.serviceWorker.register('sw.js'); }).then(function () { return navigator.serviceWorker.ready; }); }
  window.chorroPush = {
    info: function () {
      var sup = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && !!(firebase.messaging) && location.protocol === 'https:';
      return { supported: sup, ios: IOS, standalone: STANDALONE, needsInstall: IOS && !STANDALONE, perm: ('Notification' in window) ? Notification.permission : 'unsupported', vapid: !!window.CHORRO_VAPID };
    },
    load: function () { return ready.then(function () { return fs.doc('push/' + me.uid).get().then(function (d) { return d.exists ? d.data() : null; }); }); },
    enable: function (prefs) {
      if (!window.CHORRO_VAPID) return Promise.reject(new Error('Falta configurar la clave de notificaciones (VAPID).'));
      var permP = Notification.requestPermission();
      return Promise.resolve(permP).then(function (p) {
        if (p !== 'granted') throw new Error(p === 'denied' ? (IOS ? 'Has bloqueado las notificaciones. Actívalas en Ajustes del iPhone → Notificaciones → Chorrómetro.' : 'El navegador tiene bloqueadas las notificaciones de esta web. Pulsa el icono que hay a la izquierda de la dirección (victorguinot.github.io) → Notificaciones → Permitir, recarga la página y vuelve a pulsar Activar.') : 'No se dio permiso.');
        return pushReg();
      }).then(function (reg) { return firebase.messaging().getToken({ vapidKey: window.CHORRO_VAPID, serviceWorkerRegistration: reg }); })
        .then(function (tok) {
          if (!tok) throw new Error('No se pudo obtener el identificador del dispositivo.');
          try { localStorage.setItem('chorro-push-tok', tok); } catch (e) {}
          var o = Object.assign({}, prefs || {}, { tokens: firebase.firestore.FieldValue.arrayUnion(tok), at: Date.now(), name: me.displayName || '' });
          return fs.doc('push/' + me.uid).set(o, { merge: true }).then(function () { return tok; });
        });
    },
    save: function (prefs) { return ready.then(function () { return fs.doc('push/' + me.uid).set(prefs, { merge: true }); }); },
    test: function () { return ready.then(function () { return fs.doc('push/' + me.uid).set({ test: Date.now() }, { merge: true }); }); },
    disable: function () {
      var tok = null; try { tok = localStorage.getItem('chorro-push-tok'); } catch (e) {}
      return ready.then(function () {
        var p = tok ? fs.doc('push/' + me.uid).set({ tokens: firebase.firestore.FieldValue.arrayRemove(tok) }, { merge: true }) : Promise.resolve();
        return p.then(function () { try { localStorage.removeItem('chorro-push-tok'); return firebase.messaging().deleteToken(); } catch (e) {} });
      });
    },
    hasThisDevice: function () { try { return !!localStorage.getItem('chorro-push-tok'); } catch (e) { return false; } }
  };

  /* ---------- window.claude ---------- */
  var userNs = {
    isOwner: function () { return ready.then(function () { return member.role === 'owner'; }); },
    canEdit: function () { return ready.then(function () { return member.role === 'owner'; }); },
    can: function (n) { return ready.then(function () { return n === 'data.write' ? (member.role === 'owner' || member.role === 'coord' || member.role === 'colab') : null; }); },
    role: function () { return ready.then(function () { return member.role || 'viewer'; }); },
    id: function () { return ready.then(function () { return me.uid; }); },
    me: function () { return ready.then(function () { return { id: me.uid, name: me.displayName || '', isMe: true }; }); },
    members: function () { return ready.then(function () { if (member.role !== 'owner') return null; var o = {}; Object.keys(members).forEach(function (k) { var x = members[k]; o[k] = { name: x.name || '', email: x.email || '', role: x.status === 'approved' ? (x.role || 'viewer') : x.status, at: x.at || 0 }; }); return o; }); },
    memberAction: function (uid, a, rl) { return ready.then(function () { if (member.role !== 'owner') throw new Error('Solo el organizador'); var ref = fs.doc('members/' + uid);
      if (a === 'approve') { memLog('dio acceso (' + (ROLES[rl] || rl) + ')', uid); return ref.update({ status: 'approved', role: rl || 'colab' }); }
      if (a === 'block') { memLog(members[uid] && members[uid].status === 'pending' ? 'rechazó la solicitud' : 'quitó el acceso', uid); return ref.update({ status: 'blocked' }); }
      if (a === 'delete') { memLog('borró', uid); return ref.delete(); }
      if (a === 'role') { memLog('cambió el rol a ' + (ROLES[rl] || rl), uid); return ref.update({ role: rl }); }
    }); },
    profiles: function (ids) { return ready.then(function () { var o = {}; (ids || []).forEach(function (i) { var m = members[i]; o[i] = { id: i, name: m ? m.name : '', isMe: me && i === me.uid }; }); return o; }); }
  };
  window.claude = {
    use: function (n) {
      if (n === 'db') return ready.then(function () { return fs; });
      if (n === 'user') return ready.then(function () { return userNs; });
      return Promise.resolve(null);
    }
  };

  /* ---------- panel de miembros (solo organizador) ---------- */
  function addMembersBtn() {
    if (!document.getElementById('outBtn')) {
      var acc = document.getElementById('cfgAcc') || document.querySelector('.tools');
      if (acc) { var o = document.createElement('button'); o.className = 's'; o.id = 'outBtn'; o.textContent = '🚪 Salir' + (me && me.email ? ' (' + me.email + ')' : ''); o.onclick = function () { auth.signOut(); location.reload(); }; acc.appendChild(o); }
    }
    if (member.role !== 'owner' || document.getElementById('memBtn')) return;
    var ci = document.getElementById('cfgImp');
    if (ci && !document.getElementById('impF')) { ci.innerHTML = '<div class="em" style="margin:8px 0 4px">Importar una copia <code>chorrometro-AAAA-MM-DD.json</code>:</div><input type="file" id="impF" accept=".json,application/json"><div class="em" id="impMsg"></div>'; document.getElementById('impF').onchange = function () { var f = this.files[0]; if (f) importFile(f); }; }
    if (document.getElementById('memInline')) { renderMembers(); return; }
    var tools = document.querySelector('.tools'); if (!tools) return;
    var b = document.createElement('button'); b.className = 's'; b.id = 'memBtn'; b.textContent = '👥 Miembros';
    b.onclick = openMembers; tools.appendChild(b);
  }
  function openMembers() {
    var m = document.createElement('div'); m.id = 'memModal';
    m.innerHTML = '<div class="mc"></div>'; document.body.appendChild(m);
    var close = function () { m.remove(); document.body.style.overflow = ''; document.removeEventListener('keydown', esc1); };
    var esc1 = function (e) { if (e.key === 'Escape') close(); };
    m.onclick = function (e) { if (e.target === m) close(); }; m._close = close;
    document.addEventListener('keydown', esc1); document.body.style.overflow = 'hidden';
    renderMembers();
  }
  function memLog(what, i) { try { fs.collection('activity').add({ act: 'member', what: what, pname: (members[i] && members[i].name) || '', sid: '_', at: Date.now(), by: me.uid }); } catch (e) {} }
  function renderInline(box) {
    var ids = Object.keys(members), pend = ids.filter(function (i) { return members[i].status === 'pending'; }),
      ok = ids.filter(function (i) { return members[i].status === 'approved'; }), bl = ids.filter(function (i) { return members[i].status === 'blocked'; });
    ok.sort(function (a, b) { return (members[a].role === 'owner' ? -1 : 0) - (members[b].role === 'owner' ? -1 : 0) || String(members[a].name).localeCompare(String(members[b].name)); });
    function row(i) {
      var x = members[i], h = '<div class="mr"><div class="nm"><b>' + esc(x.name) + '</b>' + (i === me.uid ? ' (tú)' : '') + '<div class="em">' + esc(x.email) + '</div></div><div class="ctl">';
      if (x.status === 'pending') h += '<select data-r="' + i + '"><option value="colab">Colaborador</option><option value="viewer">Solo lectura</option></select><button class="go" data-ok="' + i + '">Aceptar</button><button class="s" data-no="' + i + '">Rechazar</button>';
      else if (x.status === 'approved' && x.role !== 'owner') h += '<select data-role="' + i + '">' + ['coord', 'colab', 'viewer'].map(function (r) { return '<option value="' + r + '"' + (x.role === r ? ' selected' : '') + '>' + ROLES[r] + '</option>'; }).join('') + '</select><button class="s" data-no="' + i + '">Quitar acceso</button>';
      else if (x.status === 'approved') h += '<span class="em">Organizador</span>';
      else h += '<button class="s" data-ok="' + i + '">Volver a dar acceso</button><button class="s" data-del="' + i + '">Borrar</button>';
      return h + '</div></div>';
    }
    box.innerHTML = (pend.length ? '<h4>⏳ Solicitudes (' + pend.length + ')</h4>' + pend.map(row).join('') : '<div class="em">No hay solicitudes pendientes. Comparte la dirección de la web: quien entre con Google aparecerá aquí.</div>') +
      '<h4>✅ Con acceso (' + ok.length + ')</h4>' + ok.map(row).join('') + (bl.length ? '<h4>🚫 Sin acceso (' + bl.length + ')</h4>' + bl.map(row).join('') : '');
    box.querySelectorAll('[data-ok]').forEach(function (b) { b.onclick = function () { var i = b.dataset.ok, s = box.querySelector('[data-r="' + i + '"]'); var rl = s ? s.value : (members[i].role || 'colab'); memLog('dio acceso (' + (ROLES[rl] || rl) + ')', i); fs.doc('members/' + i).update({ status: 'approved', role: rl }); }; });
    box.querySelectorAll('[data-no]').forEach(function (b) { b.onclick = function () { var i = b.dataset.no, was = members[i].status; if (was === 'approved' && !confirm('¿Quitar el acceso a ' + members[i].name + '?')) return; memLog(was === 'pending' ? 'rechazó la solicitud' : 'quitó el acceso', i); fs.doc('members/' + i).update({ status: 'blocked' }); }; });
    box.querySelectorAll('[data-del]').forEach(function (b) { b.onclick = function () { memLog('borró', b.dataset.del); fs.doc('members/' + b.dataset.del).delete(); }; });
    box.querySelectorAll('[data-role]').forEach(function (s) { s.onchange = function () { memLog('cambió el rol a ' + (ROLES[s.value] || s.value), s.dataset.role); fs.doc('members/' + s.dataset.role).update({ role: s.value }); }; });
  }
  var ROLES = { owner: 'Organizador', coord: 'Coordinador', colab: 'Colaborador', viewer: 'Solo lectura' };
  function renderMembers() {
    var inl = document.getElementById('memInline'), box = document.querySelector('#memModal .mc') || inl; if (!box) return;
    if (box === inl) return renderInline(inl);
    var ids = Object.keys(members), pend = ids.filter(function (i) { return members[i].status === 'pending'; }),
      ok = ids.filter(function (i) { return members[i].status === 'approved'; }), bl = ids.filter(function (i) { return members[i].status === 'blocked'; });
    function row(i) {
      var x = members[i], h = '<div class="mr"><div class="nm"><b>' + esc(x.name) + '</b>' + (i === me.uid ? ' (tú)' : '') + '<div class="em">' + esc(x.email) + '</div></div><div class="ctl">';
      if (x.status === 'pending') h += '<select data-r="' + i + '"><option value="colab">Colaborador</option><option value="viewer">Solo lectura</option></select><button class="go" data-ok="' + i + '">Aceptar</button><button class="s" data-no="' + i + '">Rechazar</button>';
      else if (x.status === 'approved' && x.role !== 'owner') h += '<select data-role="' + i + '">' + ['coord', 'colab', 'viewer'].map(function (r) { return '<option value="' + r + '"' + (x.role === r ? ' selected' : '') + '>' + ROLES[r] + '</option>'; }).join('') + '</select><button class="s" data-no="' + i + '">Quitar acceso</button>';
      else if (x.status === 'approved') h += '<span class="em">Organizador</span>';
      else h += '<button class="s" data-ok="' + i + '">Volver a dar acceso</button><button class="s" data-del="' + i + '">Borrar</button>';
      return h + '</div></div>';
    }
    var sc = box.querySelector('.mb'), st = sc ? sc.scrollTop : 0;
    box.innerHTML = '<div class="mh"><b style="font-size:17px">👥 Miembros</b><button class="s" id="memClose">✕ Cerrar</button></div><div class="mb">' +
      '<p class="em" style="margin:6px 0 0">Comparte la dirección de esta web. Quien entre con Google aparecerá aquí para que lo aceptes.</p>' +
      (pend.length ? '<h3>Solicitudes (' + pend.length + ')</h3>' + pend.map(row).join('') : '') +
      '<h3>Con acceso (' + ok.length + ')</h3>' + ok.map(row).join('') +
      (bl.length ? '<h3>Sin acceso</h3>' + bl.map(row).join('') : '') +
      '<h3>Importar datos</h3><p class="em">Sube una copia <code>chorrometro-AAAA-MM-DD.json</code> para cargar chills, personas y chorros.</p><input type="file" id="impF" accept=".json,application/json"><div class="em" id="impMsg"></div><button class="s" id="memClose2">Cerrar</button></div>';
    var mm = document.getElementById('memModal'), cl = function () { if (mm._close) mm._close(); else mm.remove(); };
    document.getElementById('memClose').onclick = cl; document.getElementById('memClose2').onclick = cl;
    if (st) box.querySelector('.mb').scrollTop = st;
    box.querySelectorAll('[data-ok]').forEach(function (b) { b.onclick = function () { var i = b.dataset.ok, s = box.querySelector('[data-r="' + i + '"]'); fs.doc('members/' + i).update({ status: 'approved', role: s ? s.value : (members[i].role || 'colab') }); }; });
    box.querySelectorAll('[data-no]').forEach(function (b) { b.onclick = function () { fs.doc('members/' + b.dataset.no).update({ status: 'blocked' }); }; });
    box.querySelectorAll('[data-del]').forEach(function (b) { b.onclick = function () { fs.doc('members/' + b.dataset.del).delete(); }; });
    box.querySelectorAll('[data-role]').forEach(function (s) { s.onchange = function () { fs.doc('members/' + s.dataset.role).update({ role: s.value }); }; });
    document.getElementById('impF').onchange = function () { var f = this.files[0]; if (f) importFile(f); };
  }

  /* ---------- importar una copia del Chorrómetro ---------- */
  var SKIP = { app: 1, artefacto: 1, exportado: 1, members: 1 };
  function importFile(f) {
    var msg = document.getElementById('impMsg');
    f.text().then(function (t) {
      var d = JSON.parse(t), oldOwner = d.owner || 'u_5ghsBA6FuCzjoBiTKbhxXA', writes = [];
      Object.keys(d).forEach(function (c) {
        if (SKIP[c] || !Array.isArray(d[c])) return;
        d[c].forEach(function (x) {
          var o = {}, id = x._id; if (!id) return;
          for (var k in x) if (k !== '_id') o[k] = x[k];
          if (o.by === oldOwner) o.by = me.uid; if (o.delBy === oldOwner) o.delBy = me.uid;
          if (c === 'accounts' && id === oldOwner) id = me.uid;
          if (c === 'meta' && id === 'owner') return;
          writes.push([c + '/' + id, o]);
        });
      });
      if (!confirm('Se van a importar ' + writes.length + ' documentos. ¿Seguir?')) return;
      var i = 0;
      (function next() {
        if (i >= writes.length) { msg.textContent = 'Importados ' + writes.length + ' documentos. Recargando…'; setTimeout(function () { location.reload(); }, 1200); return; }
        var bt = fs.batch(); writes.slice(i, i + 400).forEach(function (w) { bt.set(fs.doc(w[0]), w[1]); });
        bt.commit().then(function () { i += 400; msg.textContent = 'Importando… ' + Math.min(i, writes.length) + '/' + writes.length; next(); }, function (e) { msg.textContent = 'Error: ' + e.message; });
      })();
    }).catch(function (e) { msg.textContent = 'Archivo no válido: ' + e.message; });
  }
})();
