'use strict';

/* Control 9 — télécommande du PC. Un seul protocole WebSocket, des gestes
   accumulés par image, un catalogue d’actions rendu côté client, et une
   « île » en haut qui porte à la fois l’état du lien et chaque retour. */

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

const pad = $('#pad'), padhint = $('#padhint'), trail = $('#trail'), text = $('#text'),
      dot = $('#dot'), statusEl = $('#status'), statusSub = $('#statusSub'), statusBtn = $('#statusBtn'),
      islandMsg = $('#toast'), out = $('#out'), outbar = $('#outbar'), outlast = $('#outlast'),
      outgrip = $('#outgrip'), pin = $('#pin'), scrim = $('#scrim');

const FILE = location.protocol === 'file:';
const LONGPRESS = 430, HOLD_CONFIRM = 800, FAV_PRESS = 520;
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};
const fmt = (n, d) => Number(n).toFixed(d).replace('.', ',');
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

/* réglages persistants */
const TUNE_KEY = 'ctl_tune';
const TUNE_DEF = { sens: 1.9, scroll: 1.15, hap: true, accel: 1, invert: false, theme: 'signal', autoKb: true, dock: 'solid', speak: true, leaks: true, game: 'pad', volKeys: false };
let tune = { ...TUNE_DEF };
try { Object.assign(tune, JSON.parse(localStorage.getItem(TUNE_KEY) || '{}')); } catch {}
function saveTune() { store.set(TUNE_KEY, tune); }


/* Thèmes : « Signal » (défaut) ou « Verre liquide ». Le verre ne fait de vraie réfraction
   que sur un vrai GPU : un rendu logiciel (SwiftShader…) se bloque sur le flou d'arrière-plan. */
let SOFT_GPU = null;
function softwareGpu() {
  if (SOFT_GPU !== null) return SOFT_GPU;
  try {
    const c = document.createElement('canvas');
    const gl = c.getContext('webgl') || c.getContext('experimental-webgl');
    if (!gl) return (SOFT_GPU = true);
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const r = String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
    const lose = gl.getExtension('WEBGL_lose_context'); if (lose) lose.loseContext();
    SOFT_GPU = /swiftshader|llvmpipe|softpipe|software/i.test(r);
  } catch { SOFT_GPU = true; }
  return SOFT_GPU;
}
function applyTheme() {
  // 10.14 : Verre et Matrice n'existent plus, on revient à Signal
  if (tune.theme === 'glass' || tune.theme === 'matrix') { tune.theme = 'signal'; saveTune(); }
  try { if (window.appPrefs) appPrefs.setTheme(tune.theme || 'signal'); } catch {}
  const glass = tune.theme === 'glass';
  const b = document.body.classList;
  b.toggle('theme-glass', glass);
  b.toggle('theme-emerald', tune.theme === 'emerald');
  b.toggle('theme-matrix', tune.theme === 'matrix');
  b.toggle('theme-halo', tune.theme === 'halo');
  b.toggle('theme-neon', tune.theme === 'neon');
  try { kick(); } catch {}                         // retrace la trame du pavé (pas encore prête au démarrage)
  b.toggle('fx', glass && !softwareGpu());
  b.toggle('lite', glass && softwareGpu());
  b.toggle('gpu', !softwareGpu());
  b.toggle('dock-glass', tune.dock === 'glass');
  b.toggle('no-leaks', tune.leaks === false);          // flou d'arrière-plan (dock en verre liquide) seulement avec un vrai GPU

}
applyTheme();

/* ================= cible (pc) ================= */
let target = null;                       // { ws, token, http }
function parseLink(link) {
  try {
    const u = new URL(link.trim());
    if (!u.host || !['http:', 'https:'].includes(u.protocol)) return null;
    const k = u.searchParams.get('k') || '';
    // Un QR mal décodé peut produire une URL sans token : la refuser.
    if (!/^[A-Za-z0-9_-]{20,64}$/.test(k)) return null;
    const ws = (u.protocol === 'https:' ? 'wss://' : 'ws://') + u.host + '/ws?k=' + encodeURIComponent(k);
    return { ws, token: k, http: (u.protocol === 'https:' ? 'https://' : 'http://') + u.host };
  } catch { return null; }
}
const hostOf = (link) => {
  if (/^bt:\/\//i.test(link || '')) return 'Bluetooth';
  try { const h = new URL(link).hostname; return h === '127.0.0.1' ? 'câble USB' : h; } catch { return '?'; }
};
/* lien Bluetooth du PC : bt://AA:BB:CC:DD:EE:FF/4?k=… (phone-remote bt) */
function parseBtLink(link) {
  const m = /^bt:\/\/([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5})\/(\d{1,2})\?k=([A-Za-z0-9_-]{20,64})$/.exec(String(link || '').trim());
  if (!m) return null;
  const mac = m[1].toUpperCase();
  return { bt: true, mac, ch: +m[2], token: m[3], ws: 'bt://' + mac + '/' + m[2], http: null };
}
function parseAny(link) { return parseLink(link) || parseBtLink(link); }
const transportOf = (link) => (/^bt:\/\//i.test(link || '') ? 'bt' : /\/\/127\.0\.0\.1[:/]/.test(link || '') ? 'usb'
  : /\/\/100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(link || '') ? 'remote' : 'wifi');
const btLinkFor = (b, token) => `bt://${b.mac}/${b.ch}?k=${token}`;

/* Le pont Bluetooth (Java) imite un WebSocket : connect() n'a rien d'autre à savoir. */
class BtSock {
  constructor(t) {
    this.t = t; this.readyState = 0; BtSock.cur = this;
    const st = window.appBt ? window.appBt.ensure() : 'unsupported';
    if (st !== 'ok') { setTimeout(() => this._fail(st), 0); return; }
    window.appBt.connect(t.mac, t.ch);
  }
  _fail(why) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    btWhy(why);
    if (this.onclose) this.onclose();
  }
  send(s) { if (this.readyState === 1) window.appBt.send(s); }
  close() { if (this.readyState < 3) { this.readyState = 3; try { window.appBt.close(); } catch {} } }
}
function btWhy(why) {
  const msg = { off: 'Active le Bluetooth du téléphone', ask: 'Autorise le Bluetooth pour Control', unsupported: 'Bluetooth indisponible sur ce téléphone',
    badtoken: 'Le PC refuse la clé Bluetooth : rescanne le QR', error: 'Bluetooth : PC injoignable (jumelé ? à portée ?)' }[why];
  if (msg) toast(msg, 'bad');
}
window.appBtEvent = (type, data) => {
  const s = BtSock.cur;
  if (!s || s.readyState === 3) return;
  if (type === 'open') { window.appBt.send(JSON.stringify({ t: 'hello', k: s.t.token })); return; }
  if (type === 'data') {
    let m; try { m = JSON.parse(data); } catch { return; }
    if (m.t === 'hello') {
      if (m.ok) { s.readyState = 1; if (s.onopen) s.onopen(); } else { s._fail('badtoken'); try { window.appBt.close(); } catch {} }
      return;
    }
    if (s.onmessage) s.onmessage({ data });
    return;
  }
  if (type === 'error' || type === 'close') s._fail(type === 'error' && s.readyState === 0 ? 'error' : '');
};
window.appBtPerm = (ok) => { if (ok && target && target.bt) connect(true); else if (!ok) toast('Bluetooth refusé', 'bad'); };

/* plusieurs PC mémorisés ; ctl_link reste le PC courant (compatible 8.x) */
const PCS_KEY = 'ctl_pcs';
let pcs = store.get(PCS_KEY, []).filter((p) => p && parseAny(p.link || ''));
function savePcs() { store.set(PCS_KEY, pcs); renderPcs(); }
function curLink() { return localStorage.getItem('ctl_link') || ''; }
function upsertPc(link, name) {
  const t = parseAny(link);
  if (!t) return;
  // un PC se reconnaît à sa clé : s'il change d'adresse, on met à jour la même entrée
  let p = pcs.find((x) => parseAny(x.link)?.token === t.token);
  if (!p) { p = { link: link.trim(), name: name || hostOf(link) }; pcs.unshift(p); }
  else { p.link = link.trim(); if (name) p.name = name; }
  savePcs();
}

function loadTarget() {
  const saved = curLink();
  if (saved) target = parseAny(saved);
  if (!target && !FILE && location.search.includes('k=')) {
    target = parseAny(location.href);
    if (target) localStorage.setItem('ctl_link', location.href);
  }
  if (!target && !FILE) target = parseAny(location.origin + '/?k=');
  if (target && curLink()) upsertPc(curLink());
}
function saveTarget(link) {
  const t = parseAny(link);
  if (!t) return false;
  const changed = !target || target.ws !== t.ws;
  target = t;
  localStorage.setItem('ctl_link', link.trim());
  upsertPc(link);
  closePin();
  stopScan();
  if (changed) { lastInfo = null; renderInfo(); const p = curPc(); setOs((p && p.os) || 'linux'); }
  connect(true);
  return true;
}

/* ================= île : état du lien + retours ================= */
let stateKind = 'bad', stateLabel = 'Hors ligne', stateSubText = '';
let saying = false, sayTimer = null, flow = null;
const islandIc = $('#islandIc');

/* Chiffres glissants : chaque chiffre est une colonne 0-9 qui défile (transform seul). */
function slideNum(el, text) {
  text = String(text || '');
  if (el.dataset.v === text) return;
  const prev = el.dataset.v || '';
  el.dataset.v = text;
  el.setAttribute('aria-label', text);
  const isD = (c) => c >= '0' && c <= '9';
  const same = prev.length === text.length && [...prev].every((c, i) => isD(c) === isD(text[i]) && (isD(c) || c === text[i]));
  if (!same) {
    el.innerHTML = [...text].map((c) => isD(c)
      ? `<span class="sn" aria-hidden="true"><span class="sn-c" style="transform:translateY(-${+c * 10}%)">0<br>1<br>2<br>3<br>4<br>5<br>6<br>7<br>8<br>9</span></span>`
      : `<span class="sn-t" aria-hidden="true">${c === ' ' ? '&nbsp;' : c.replace(/[<>&]/g, '')}</span>`).join('');
    return;
  }
  [...text].forEach((c, i) => { if (isD(c)) el.children[i].firstChild.style.transform = `translateY(-${+c * 10}%)`; });
}
function setIc(kind) {
  islandIc.className = 'island-ic' + (kind ? ' ' + kind : '');
  islandIc.innerHTML = kind === 'ok' ? '<svg viewBox="0 0 24 24"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>'
    : kind === 'bad' ? '<svg viewBox="0 0 24 24"><path d="m7 7 10 10M17 7 7 17"/></svg>' : '';
  statusBtn.classList.toggle('has-ic', !!kind);
}

function morph(change) {
  const w0 = statusBtn.getBoundingClientRect().width;
  change();
  statusBtn.style.width = 'auto';
  const w1 = statusBtn.getBoundingClientRect().width;
  if (Math.abs(w1 - w0) < 1) { statusBtn.style.width = ''; return; }
  statusBtn.style.width = w0 + 'px';
  void statusBtn.offsetWidth;
  statusBtn.style.width = w1 + 'px';
}
/* île : lien utilisé (icône), nom du PC, qualité en barres (4 = excellente) et latence colorée */
const VIA_IC = { wifi: 'i-wifi', usb: 'i-usb', bt: 'i-bt', remote: 'i-globe' };
function linkQuality(ms) {
  const n = parseInt(ms, 10);
  if (!(n >= 0)) return 0;
  return n <= 30 ? 4 : n <= 80 ? 3 : n <= 200 ? 2 : 1;
}
function islandName() {
  try {
    const p = curPc();
    return (lastInfo && lastInfo.host) || (p && p.name) || '';
  } catch { return ''; }
}
function paintState() {
  dot.className = 'orb' + (stateKind === 'on' ? ' on' : stateKind === 'bad' ? ' bad' : '');
  statusBtn.dataset.kind = stateKind;
  statusBtn.dataset.q = stateKind === 'on' ? linkQuality(stateSubText) : 0;
  try {
    const via = transportOf(curLink());
    $('#islVia use').setAttribute('href', '#' + (VIA_IC[via] || 'i-wifi'));
    statusBtn.setAttribute('aria-label', stateKind === 'on'
      ? `Lié à ${islandName() || 'ton PC'}${stateSubText ? ', latence ' + stateSubText : ''}` : stateLabel);
  } catch {}
  const shown = stateKind === 'on' ? (islandName() || stateLabel) : stateLabel;
  if (saying) return;
  // l'icône du lien et les barres n'existent qu'à l'état « lié » : la largeur doit suivre aussi l'état
  const sig = stateKind + '|' + shown + '|' + stateSubText;
  if (statusBtn._sig === sig) return;
  statusBtn._sig = sig;
  morph(() => {
    statusEl.textContent = shown;
    slideNum(statusSub, stateSubText);
    statusSub.hidden = !stateSubText;
  });
}
function setState(kind, label, sub = '') {
  stateKind = kind; stateLabel = label; stateSubText = sub;
  paintState();
  const hs = $('#homeState'), hm = $('#homeMeta');
  hs.dataset.kind = kind;
  hs.textContent = kind === 'on' ? 'Connecté' : label;
  const via = { usb: ' par câble USB', bt: ' en Bluetooth', wifi: ' sur le Wi-Fi', remote: ' à distance (Tailscale)' }[transportOf(curLink())];
  if (kind === 'on') hm.textContent = sub ? 'Latence ' + sub + via : 'Lien établi' + via;
  else if (kind === 'bad') hm.textContent = target ? 'Le PC ne répond pas à ' + hostOf(curLink() || target.http) + '.' : 'Aucun PC appairé.';
  else hm.textContent = 'Ouverture du lien…';
  const hf = $('#heroFind');
  if (hf) hf.hidden = kind !== 'bad';
}
/* L'île parle : message seul (toast), ou suivi d'une action (roue -> coche ou croix). */
function say(msg, o = {}) {
  if (o.buzz !== false) buzz(o.kind === 'bad' ? 24 : 8);
  clearTimeout(sayTimer);
  morph(() => {
    saying = true;
    statusBtn.classList.add('say');
    statusBtn.classList.toggle('say-bad', o.kind === 'bad');
    setIc(o.ic || '');
    islandMsg.textContent = msg;
  });
  islandMsg.classList.remove('in'); void islandMsg.offsetWidth; islandMsg.classList.add('in');
  sayTimer = setTimeout(() => {
    flow = null;
    morph(() => {
      saying = false;
      statusBtn.classList.remove('say', 'say-bad');
      setIc('');
      const shown = stateKind === 'on' ? (islandName() || stateLabel) : stateLabel;
      statusEl.textContent = shown;
      slideNum(statusSub, stateSubText);
      statusSub.hidden = !stateSubText;
      statusBtn._sig = stateKind + '|' + shown + '|' + stateSubText;
    });
  }, o.ms || (o.kind === 'bad' ? 2800 : 1700));
}
function toast(msg, kind) { flow = null; say(msg, { kind }); }
function progress(uid, label) {
  flow = { uid, label };
  say(label + '…', { ic: 'spin', ms: 15000, buzz: false });
}
function settle(uid, ok) {
  if (!flow || flow.uid !== uid) return false;
  const label = flow.label;
  flow = null;
  say(ok ? label : label + ' : échec', { ic: ok ? 'ok' : 'bad', kind: ok ? '' : 'bad', ms: ok ? 1400 : 2800, buzz: !ok });
  return true;
}

/* ================= websocket + latence ================= */
let ws = null, ready = false, backoff = 600, retryTimer = null, pingTimer = null;
let rtt = 0, pongWait = null, pingAt = 0, connectAt = 0, openTimer = null;
const PING_EVERY = 3000;
let misses = 0, rtts = [], fails = 0;

function closeSocket() {
  clearTimeout(openTimer);
  if (ws) {
    try { ws.onopen = ws.onclose = ws.onerror = ws.onmessage = null; ws.close(); } catch {}
  }
  ws = null; ready = false;
}
function connect(now) {
  if (!target) { setState('bad', 'Hors ligne'); return; }
  clearTimeout(retryTimer);
  if (now) backoff = 600;
  // Une socket bloquée en CONNECTING ne doit pas empêcher toute reconnexion.
  if (ws && (ws.readyState === 0 || ws.readyState === 1)) {
    if (!now && performance.now() - connectAt < 6000) return;
    closeSocket();
  }
  connectAt = performance.now();
  let sock;
  try { sock = target.bt ? new BtSock(target) : new WebSocket(target.ws); } catch { return retry(); }
  ws = sock; ready = false;
  setState('', 'Connexion…');
  clearTimeout(openTimer);
  let opened = false;
  openTimer = setTimeout(() => {
    if (sock === ws && ws.readyState === 0) {
      fails += 1;
      closeSocket(); setState('bad', 'Lien bloqué'); retry(); maybeHeal();
    }
  }, 7000);
  sock.onopen = () => {
    if (sock !== ws) return;
    clearTimeout(openTimer);
    opened = true; fails = 0;
    ready = true; backoff = 600; rtt = 0;
    rtts = []; misses = 0;
    setState('on', 'Lié au PC');
    clearInterval(pingTimer);
    pingTimer = setInterval(ping, PING_EVERY);
    ping();
    infoOk = null;
    askInfo();
    fileTarget();
    askFiles();
    fieldWatch();
    try { gameResume(); } catch {}
    try { netResume(); } catch {}
    if (!pin.classList.contains('on')) buzz(6);
  };
  sock.onclose = () => {
    if (sock !== ws) return;
    clearTimeout(openTimer);
    ready = false; clearInterval(pingTimer); clearTimeout(pongWait);
    if (!opened) fails += 1;
    setState('bad', 'Hors ligne'); retry(); maybeHeal();
  };
  sock.onerror = () => { try { sock.close(); } catch {} };
  sock.onmessage = (e) => {
    if (sock !== ws) return;
    let m; try { m = JSON.parse(e.data); } catch { return; }
    if (m.t === 'q' && latResolve) { const f = latResolve; latResolve = null; f(); return; }
    if (m.t === 'q') {
      clearTimeout(pongWait);
      misses = 0;
      rtt = Math.max(0, Math.round(performance.now() - pingAt));
      rtts.push(rtt);
      if (rtts.length > 5) rtts.shift();
      if (ready) setState('on', 'Lié', medianRtt() + ' ms');
      return;
    }
    if (m.t === 'out') { showOut(m); return; }
    if (m.t === 'tasks') { onTasks(m); return; }
    if (m.t === 'agent-step' || m.t === 'agent-done') { onAgent(m); return; }
    if (m.t === 'info') { infoOk = true; clearTimeout(infoWait); lastInfo = m; renderInfo(); infoExtra(m); try { paintWs(); } catch {} return; }
    if (m.t === 'files') { onFiles(m); return; }
    if (m.t === 'field') { onField(m); return; }
    if (m.t === 'agent-sessions') { onSessions(m); return; }
    if (m.t === 'agent-session') { onSessionMsgs(m); return; }
    if (m.t === 'cam-snap') {
      if (m.ok) { toast('Photo enregistrée sur le PC et le téléphone'); askFiles(); saveOnPhone(m.name); }
      else toast('Photo impossible : caméra occupée ou absente', 'bad');
      return;
    }
    if (m.t === 'cam-rec') {
      capRecOn = !!(m.ok && m.rec);
      try { paintCapRec(); } catch {}
      if (!m.ok) toast('Vidéo impossible : ' + (m.err || 'caméra occupée'), 'bad');
      else if (capRecOn) toast('Enregistrement vidéo…');
      else { toast('Vidéo enregistrée sur le PC et le téléphone'); askFiles(); saveOnPhone(m.name); }
      return;
    }
    if (m.t === 'hover') { hoverText = !!m.text; return; }
    if (m.t === 'agent-limits') { onLimits(m); return; }
    if (m.t === 'bt-ready') { onBtReady(m); return; }
    if (m.t === 'files-new') { onFilesNew(m); return; }
    if (m.t === 'gp') { onGp(m); return; }
    if (m.t === 'devs' || m.t === 'dev-state' || m.t === 'dev-msg' || m.t === 'dev-pair') { onDev(m); return; }
    if (m.t === 'cliphist' || m.t === 'cliphist-item') { onClipHist(m); return; }
    if (m.t === 'wifi' || m.t === 'wifi-wait' || m.t === 'wifi-done') { onWifi(m); return; }
    if (m.t === 'btd' || m.t === 'btd-wait' || m.t === 'btd-done') { onBtDev(m); return; }
    if (m.t === 'clip') {
      if (m.mode === 'get') {
        const txt = m.text || '';
        $('#homeClip').value = txt;
        toast(txt ? 'Presse-papiers récupéré' : 'Le presse-papiers du PC est vide');
      } else {
        toast(m.ok ? 'Copié sur le PC' : 'La copie a échoué', m.ok ? '' : 'bad');
      }
    }
  };
}
function retry() {
  clearTimeout(retryTimer);
  let left = Math.ceil(backoff / 1000);
  const tick = () => {
    if (ready || !target) return;
    if (left <= 0) { retryTimer = setTimeout(() => connect(true), 0); return; }
    setState('bad', 'Reconnexion', left + ' s');
    left -= 1;
    retryTimer = setTimeout(tick, 1000);
  };
  tick();
  backoff = Math.min(backoff * 1.7, 8000);
}
function medianRtt() {
  if (!rtts.length) return 0;
  const s = [...rtts].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}
function ping() {
  if (!ready) return;
  pingAt = performance.now();
  send({ t: 'p' });
  clearTimeout(pongWait);
  pongWait = setTimeout(() => {
    if (!ready) return;
    misses += 1;
    if (misses >= 3) {
      setState('bad', 'Lien instable');
      closeSocket();
      retry();
    } else {
      setState('', 'Lent', misses + '/3');
    }
  }, 2500);
}
function send(msg) {
  if (ready && ws && ws.readyState === 1) { ws.send(JSON.stringify(msg)); return true; }
  return false;
}
const buzz = (ms = 7) => { if (tune.hap && navigator.vibrate && (!navigator.userActivation || navigator.userActivation.hasBeenActive)) navigator.vibrate(ms); };
function sendOrSay(msg) {
  if (send(msg)) return true;
  toast('PC hors ligne', 'bad');
  return false;
}

/* ================= état du PC (serveur 9+) ================= */
let infoOk = null, infoWait = null, lastInfo = null;
function askInfo() {
  if (!ready || infoOk === false) return;
  if (!send({ t: 'info' })) return;
  if (infoOk === null) {
    clearTimeout(infoWait);
    infoWait = setTimeout(() => { if (infoOk === null) { infoOk = false; renderInfo(); } }, 2500);
  }
}
setInterval(() => {
  if (view === 'home' && document.visibilityState === 'visible' && !volSlider.dragging) askInfo();
}, 3000);

function cleanTitle(title, cls) {
  let t = String(title || '').replace(/^\(\d+\)\s*/, '').trim();
  const parts = t.split(' - ');
  const app = String(cls || '').toLowerCase().replace(/[-_.]/g, ' ');
  if (parts.length > 1) {
    const last = parts[parts.length - 1].toLowerCase();
    if (app && app.split(' ').some((w) => w.length > 3 && last.includes(w))) parts.pop();
  }
  return parts.join(' - ') || t;
}
function renderInfo() {
  const m = infoOk ? lastInfo : null;
  const nowCard = $('#nowCard');
  $('#volRow').hidden = !m;
  $('#volSteps').hidden = !!m;
  if (!m) {
    nowCard.hidden = true;
    $('#mTitle').textContent = 'Lecture sur le PC';
    $('#mArtist').textContent = 'Les touches média du PC';
    $('#media').classList.remove('playing');
    setPlayIcon(false);
    return;
  }
  if (Array.isArray(m.addrs) && m.addrs.length) {
    const p = curPc();
    if (p && JSON.stringify(p.addrs) !== JSON.stringify(m.addrs)) { p.addrs = m.addrs.slice(0, 8); savePcs(); }
  }
  if (m.bt && m.bt.mac) {
    const p = curPc();
    if (p && (!p.bt || p.bt.mac !== m.bt.mac || p.bt.ch !== m.bt.ch)) { p.bt = { mac: m.bt.mac, ch: m.bt.ch }; savePcs(); }
  }
  if (m.os && CATALOG[m.os]) {
    const p = curPc();
    if (p && !p.osManual && p.os !== m.os) { p.os = m.os; savePcs(); }
    if (!p || !p.osManual) setOs(m.os);
  }
  if (m.host) {
    $('#homeHost').textContent = m.host;
    try { updPairAddr(); } catch {}
    const link = curLink();
    const p = pcs.find((x) => x.link === link);
    if (p && p.name !== m.host && (p.name === hostOf(link) || !p.name)) { p.name = m.host; savePcs(); }
  }
  if (m.win && m.win.title) {
    nowCard.hidden = false;
    $('#nowTitle').textContent = cleanTitle(m.win.title, m.win.cls);
    $('#nowWs').textContent = m.win.ws ? 'Fenêtre active, bureau ' + m.win.ws : 'Fenêtre active';
  } else {
    nowCard.hidden = !m.ws;
    $('#nowTitle').textContent = 'Aucune fenêtre';
    $('#nowWs').textContent = 'Bureau ' + (m.ws || '');
  }
  const md = m.media;
  if (md && (md.title || md.artist)) {
    $('#mTitle').textContent = md.title || 'Sans titre';
    $('#mArtist').textContent = md.artist || md.player || 'Lecture en cours';
  } else {
    $('#mTitle').textContent = 'Rien en lecture';
    $('#mArtist').textContent = 'Lance une vidéo ou de la musique sur le PC';
  }
  const playing = !!(md && md.status === 'Playing');
  $('#media').classList.toggle('playing', playing);
  setPlayIcon(playing);
  if (typeof m.vol === 'number' && !volSlider.dragging && Date.now() > volQuiet) { volSlider.set(m.vol); setVolPct(m.vol); }
  const mute = $('#mMute');
  mute.classList.toggle('off', !!m.muted);
  swapIcon(mute, m.muted ? '#i-mute' : '#i-vol');
  mute.setAttribute('aria-label', m.muted ? 'Rétablir le son' : 'Couper le son');
}
function swapIcon(btn, href) {
  const use = btn.querySelector('use');
  if (use.getAttribute('href') === href) return;
  use.setAttribute('href', href);
  const svg = btn.querySelector('svg');
  svg.classList.remove('pop'); void svg.offsetWidth; svg.classList.add('pop');
}
function setPlayIcon(playing) { swapIcon($('#mPlay'), playing ? '#i-pause' : '#i-play'); }

/* ================= retours d’actions ================= */
function showOut(m) {
  const raw = (m.text || '').trim() || '(ok)';
  const bad = !/^ok/i.test(raw);
  outbar.hidden = false;
  outbar.classList.toggle('bad', bad);
  outbar.classList.toggle('ok', !bad);
  outlast.textContent = raw.split('\n').filter(Boolean).pop().slice(0, 90);
  out.textContent = raw.slice(-2000);
  out.scrollTop = out.scrollHeight;
  if (bad) { outbar.classList.add('open'); outgrip.setAttribute('aria-expanded', 'true'); }
  if (m.id) {
    $$(`[data-uid="${m.id}"]`).forEach((el) => {
      el.classList.remove('busy');
      el.classList.remove('done'); void el.offsetWidth; el.classList.add('done');
    });
    for (const [key, st] of pending) if (st.uid === m.id) pending.delete(key);
  }
  const followed = m.id ? settle(m.id, !bad) : false;
  if (bad && !followed && view !== 'acts') toast('La commande a échoué, voir Actions', 'bad');
}
outgrip.addEventListener('click', () => {
  const open = outbar.classList.toggle('open');
  outgrip.setAttribute('aria-expanded', String(open));
});

/* ================= onglets ================= */
let view = 'home';
const dockInd = $('#dockInd');
function placeDockInd() {
  const t = $('.tab.on');
  if (!t) return;
  dockInd.style.width = t.offsetWidth + 'px';
  dockInd.style.transform = `translateX(${t.offsetLeft}px)`;
}
let prevView = 'home';                                             // la page d'où l'on vient (pour « Détacher »)
function goTab(v, focusField) {
  if (view !== 'screen' && view !== v) prevView = view;
  if (v === view && $('#view-' + v).classList.contains('on')) {
    if (v === 'keys') text.focus({ preventScroll: true });
    return;
  }
  view = v;
  $$('.tab').forEach((x) => {
    const on = x.dataset.view === v;
    x.classList.toggle('on', on);
    x.setAttribute('aria-selected', String(on));
  });
  $$('.view').forEach((sec) => sec.classList.toggle('on', sec.id === 'view-' + v));
  // entrée de la vue : ses blocs montent l'un après l'autre (une seule fois, rien ne tourne en continu)
  const sec = $('#view-' + v);
  sec.classList.remove('enter'); void sec.offsetWidth; sec.classList.add('enter');
  // arrivée par glissement : la page entre du côté où va le doigt
  sec.classList.remove('from-right', 'from-left');
  if (window.__swipeDir) { sec.classList.add(window.__swipeDir > 0 ? 'from-right' : 'from-left'); window.__swipeDir = 0; setTimeout(() => sec.classList.remove('from-right', 'from-left'), 420); }
  clearTimeout(sec._enter); sec._enter = setTimeout(() => sec.classList.remove('enter'), 1100);
  placeDockInd();
  if (v === 'keys') setTimeout(() => text.focus({ preventScroll: true }), focusField ? 160 : 60);
  if (v === 'pad') requestAnimationFrame(sizeDots);
  if (v === 'acts') requestAnimationFrame(placeRailInd);
  if (v === 'home') askInfo();
  if (v === 'agent') { askLimits(false); try { if (window.appNotify && appNotify.ensure) appNotify.ensure(); } catch {} }
  screenLoop(v === 'screen');
  try { showTuto(v); } catch {}
  if (v === 'screen') pipShow(false);                 // 10.66 : le détachement est manuel (bouton « Détacher »)
  try { afterTab(v); } catch {}
  try { orbLive(v === 'agent'); } catch {}
  try { if (v !== 'agent') dockAway(false); } catch {}
  buzz(5);
}
$$('.tab').forEach((t) => t.addEventListener('click', () => goTab(t.dataset.view, true)));
statusBtn.addEventListener('click', () => {
  if (ready) { ping(); toast('Latence ' + medianRtt() + ' ms'); }
  else if (!target) openPin();
  else { backoff = 500; connect(true); toast('Nouvelle tentative'); }
});

/* ================= pavé ================= */
const live = new Map();
const strip = $('#strip');
const STRIP_W = 36;
const ACCEL_K = [0, 0.45, 0.95];
let tapInfo = null, longTimer = null, dragging = false, liveTimer = null;
let accX = 0, accY = 0, accSX = 0, accSY = 0, queued = false, ticker = null, multiX = 0;
let stripId = null, precise = false;

function markLive() {
  pad.classList.add('live');
  clearTimeout(liveTimer);
  liveTimer = setTimeout(() => pad.classList.remove('live'), 900);
}
function flushPointer() {
  queued = false;
  if (accX || accY) { send({ t: 'm', dx: accX, dy: accY }); accX = 0; accY = 0; }
  if (accSX || accSY) { send({ t: 's', dx: accSX, dy: accSY }); accSX = 0; accSY = 0; }
}
function queue() {
  if (queued) return;
  queued = true;
  requestAnimationFrame(flushPointer);
  if (!ticker) ticker = setInterval(() => { if (queued) flushPointer(); else { clearInterval(ticker); ticker = null; } }, 16);
  if (Math.abs(accX) + Math.abs(accY) + Math.abs(accSX) + Math.abs(accSY) > 14) flushPointer();
}
function step(e, p) {
  const d = [e.clientX - p.x, e.clientY - p.y, Math.max(1, (e.timeStamp || 0) - (p.t || 0))];
  p.x = e.clientX; p.y = e.clientY; p.t = e.timeStamp || p.t;
  return d;
}
function gain(dx, dy, dt) {
  const v = Math.hypot(dx, dy) / dt;                 // px par ms
  const boost = 1 + (ACCEL_K[tune.accel] || 0) * clamp(v - 0.3, 0, 2.2);
  return tune.sens * boost * (precise ? 0.38 : 1);
}

pad.addEventListener('pointerdown', (e) => {
  if (e.target.closest('.click,.pill-btn')) return;
  try { pad.setPointerCapture(e.pointerId); } catch {}
  const r = pad.getBoundingClientRect();
  const p = { x: e.clientX, y: e.clientY, t: e.timeStamp, rx: e.clientX - r.left, ry: e.clientY - r.top };
  live.set(e.pointerId, p);
  markLive();
  padhint.classList.add('off');
  lensOn();
  if (live.size === 1 && e.clientX > r.right - STRIP_W && e.clientY > r.top + 12 && e.clientY < r.bottom - 12) {
    stripId = e.pointerId; strip.classList.add('on'); kick(); tapInfo = null; clearTimeout(longTimer);
    return;
  }
  if (live.size === 1) {
    multiX = 0;
    if (dragging) {
      send({ t: 'c', b: 'l', a: 'up' });
      dragging = false; pad.classList.remove('drag'); buzz();
      clearTimeout(longTimer); tapInfo = { release: true };
      return;
    }
    tapInfo = { t0: Date.now(), x: e.clientX, y: e.clientY, moved: false, n: 1 };
    clearTimeout(longTimer);
    longTimer = setTimeout(() => {
      if (!tapInfo || tapInfo.moved) return;
      send({ t: 'c', b: 'l', a: 'down' });
      dragging = true; pad.classList.add('drag'); buzz(16); tapInfo.long = true;
      toast('Glisser-déposer : tape pour relâcher');
    }, LONGPRESS);
  } else {
    clearTimeout(longTimer);
    if (tapInfo) { tapInfo.moved = true; tapInfo.n = Math.max(tapInfo.n, live.size); }
  }
});

function onPadMove(e) {
  const p = live.get(e.pointerId);
  if (!p) return;
  const pts = (e.getCoalescedEvents && e.getCoalescedEvents().length) ? e.getCoalescedEvents() : [e];
  const last = pts[pts.length - 1] || e;
  const r = pad.getBoundingClientRect();
  p.rx = last.clientX - r.left; p.ry = last.clientY - r.top;
  trail.style.transform = `translate3d(${p.rx}px,${p.ry}px,0)`;
  markLive();
  lensOn();
  const inv = tune.invert ? -1 : 1;
  for (const ev of pts) {
    const [dx, dy, dt] = step(ev, p);
    if (!dx && !dy) continue;
    if (e.pointerId === stripId) { accSY += dy * tune.scroll * 1.6 * inv; continue; }
    if (live.size >= 3) multiX += dx;
    if (tapInfo && live.size >= 2) tapInfo.travel = (tapInfo.travel || 0) + Math.abs(dx) + Math.abs(dy);
    if (tapInfo && !tapInfo.moved && Math.hypot(ev.clientX - tapInfo.x, ev.clientY - tapInfo.y) > 10) {
      tapInfo.moved = true; clearTimeout(longTimer);
    }
    if (live.size === 1) { const g = gain(dx, dy, dt); accX += dx * g; accY += dy * g; }
    else { accSX += dx * tune.scroll * inv; accSY += dy * tune.scroll * inv; }
  }
  // Envoi immédiat : attendre l'image suivante ajoutait jusqu'à 16 ms à chaque déplacement.
  flushPointer();
}
const RAW_POINTER = 'onpointerrawupdate' in window;
pad.addEventListener(RAW_POINTER ? 'pointerrawupdate' : 'pointermove', onPadMove);

function endPointer(e) {
  if (!live.has(e.pointerId)) return;
  live.delete(e.pointerId);
  if (e.pointerId === stripId) { stripId = null; strip.classList.remove('on'); kick(); }
  if (live.size) return;
  flushPointer();
  clearTimeout(longTimer);
  lensOff();
  const tapped = tapInfo; tapInfo = null;
  if (tapped && tapped.n >= 3 && Math.abs(multiX) > 70) {
    const next = multiX > 0;
    multiX = 0;
    send({ t: 'a', id: next ? 'ws.next' : 'ws.prev' });
    toast(next ? 'Bureau suivant' : 'Bureau précédent');
    return;
  }
  multiX = 0;
  if (!tapped || tapped.release || tapped.long || dragging) return;
  // un doigt : tout déplacement annule le clic ; plusieurs doigts : seul un vrai défilement l'annule
  if (tapped.n < 2 ? tapped.moved : (tapped.travel || 0) > 26) return;
  if (Date.now() - tapped.t0 > 320) return;
  // Taper deux fois de suite fait deux clics gauches : le PC y voit un double-clic.
  if (tapped.n >= 3) send({ t: 'c', b: 'm', a: 'click' });
  else if (tapped.n === 2) send({ t: 'c', b: 'r', a: 'click' });
  else { send({ t: 'c', b: 'l', a: 'click' }); if (WEB_IOS && hoverText) iosKbArm(); }
  buzz();
}
function cancelPointer(e) {
  if (!live.has(e.pointerId)) return;
  live.delete(e.pointerId);
  if (e.pointerId === stripId) { stripId = null; strip.classList.remove('on'); kick(); }
  clearTimeout(longTimer);
  tapInfo = null;
  multiX = 0;
  flushPointer();
  if (dragging) {
    send({ t: 'c', b: 'l', a: 'up' });
    dragging = false;
    pad.classList.remove('drag');
  }
  if (!live.size) lensOff();
}
pad.addEventListener('pointerup', endPointer);
pad.addEventListener('pointercancel', cancelPointer);
pad.addEventListener('contextmenu', (e) => e.preventDefault());


/* Boutons comme sur un pavé de PC : clic gauche et clic droit restent enfoncés tant que le doigt
   appuie (un autre doigt sur le pavé fait alors glisser-déposer) ; la molette défile quand on la
   fait glisser et donne un clic milieu quand on la touche. */
$$('.click').forEach((b) => {
  const btn = b.dataset.btn;
  const wheel = b.querySelector('.mwheel');
  let held = false, y0 = 0, travel = 0, rolled = false, roll = 0;
  b.addEventListener('pointerdown', (e) => {
    e.preventDefault(); e.stopPropagation();
    try { b.setPointerCapture(e.pointerId); } catch {}
    if (btn === 'm') { held = true; y0 = e.clientY; travel = 0; rolled = false; b.classList.add('on'); return; }
    if (!sendOrSay({ t: 'c', b: btn, a: 'down' })) return;
    held = true; b.classList.add('on'); buzz();
  });
  b.addEventListener('pointermove', (e) => {
    if (!held || btn !== 'm') return;
    // molette de souris : glisser vers le bas fait défiler vers le bas, un tic à chaque cran
    const dy = e.clientY - y0;
    y0 = e.clientY;
    travel += dy;
    if (!rolled && Math.abs(travel) < 6) return;
    if (!rolled) { rolled = true; buzz(4); }
    send({ t: 's', dx: 0, dy: dy * tune.scroll * 1.6 * (tune.invert ? -1 : 1) });
    const before = Math.floor(roll / 8);
    roll += dy;
    if (wheel) wheel.style.setProperty('--roll', (((roll % 8) + 8) % 8) + 'px');
    if (Math.floor(roll / 8) !== before) buzz(3);
  });
  const release = (e) => {
    if (!held) return;
    held = false; b.classList.remove('on');
    if (btn === 'm') {
      if (!rolled && e.type === 'pointerup' && sendOrSay({ t: 'c', b: 'm', a: 'click' })) buzz();
      return;
    }
    send({ t: 'c', b: btn, a: 'up' });
  };
  ['pointerup', 'pointercancel', 'lostpointercapture'].forEach((ev) => b.addEventListener(ev, release));
  b.addEventListener('contextmenu', (e) => e.preventDefault());
});
const preciseBtn = $('#precise');
preciseBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
preciseBtn.addEventListener('click', () => {
  precise = !precise;
  preciseBtn.setAttribute('aria-pressed', String(precise));
  toast(precise ? 'Mode précis : pointeur ralenti' : 'Vitesse normale');
});

/* trame de points qui grossit sous le doigt */
const dots = $('#dots'), dctx = dots.getContext('2d');
let dotsW = 0, dotsH = 0, dpr = 1, lens = 0, lensTarget = 0, dotsRaf = 0, lensPts = [];
const GAP = 17, LENS_R = 105;
const C1 = [142, 123, 255], C2 = [70, 214, 255], C3 = [140, 255, 201];
function mix(a, b, t) { return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]; }
const G1 = [31, 143, 69], G2 = [60, 207, 110], G3 = [170, 240, 195];
function hue(t) {
  const cl = document.body.classList;
  const [a, b, c] = cl.contains('theme-emerald') ? [G1, G2, G3]
    : cl.contains('theme-matrix') ? [[255, 61, 36], [255, 106, 61], [255, 176, 138]]
    : cl.contains('theme-halo') ? [[255, 122, 47], [255, 246, 230], [106, 170, 255]]
    : cl.contains('theme-neon') ? [[255, 45, 85], [255, 255, 255], [77, 140, 255]] : [C1, C2, C3];
  return t < 0.5 ? mix(a, b, t * 2) : mix(b, c, (t - 0.5) * 2);
}
/* 10.60 : la grille et la bande lumineuse ne changent pas pendant un geste : dessinées une fois dans une couche
   à part (refaite si la taille, le thème ou l'état de la bande changent), puis simplement recopiées à chaque image */
let dotsBase = null, dotsBaseKey = '', dotsPal = null;
function themePal() {
  const cl = document.body.classList;
  return cl.contains('theme-emerald') ? [G1, G2, G3]
    : cl.contains('theme-matrix') ? [[255, 61, 36], [255, 106, 61], [255, 176, 138]]
    : cl.contains('theme-halo') ? [[255, 122, 47], [255, 246, 230], [106, 170, 255]]
    : cl.contains('theme-neon') ? [[255, 45, 85], [255, 255, 255], [77, 140, 255]] : [C1, C2, C3];
}
function huePal(pal, t) { const [a, b, c] = pal; return t < 0.5 ? mix(a, b, t * 2) : mix(b, c, (t - 0.5) * 2); }
function sizeDots() {
  const r = pad.getBoundingClientRect();
  if (!r.width || !r.height) return;
  const ndpr = Math.min(2, window.devicePixelRatio || 1);
  const w = Math.round(r.width * ndpr), h = Math.round(r.height * ndpr);
  dpr = ndpr; dotsW = r.width; dotsH = r.height;
  if (dots.width !== w || dots.height !== h) { dots.width = w; dots.height = h; }
  drawDots();
}
function dotsLayer(ox, oy, gw) {
  const stripOn = strip.classList.contains('on');
  const key = [dots.width, dots.height, dpr, document.body.className, stripOn].join('|');
  if (dotsBase && dotsBaseKey === key) return dotsBase;
  const cv = dotsBase || document.createElement('canvas');
  cv.width = dots.width; cv.height = dots.height;
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, dotsW, dotsH);
  ctx.fillStyle = 'rgba(255,255,255,.11)';
  ctx.beginPath();
  for (let y = oy; y < dotsH; y += GAP) for (let x = ox; x < gw; x += GAP) { ctx.moveTo(x + 0.9, y); ctx.arc(x, y, 0.9, 0, 6.2832); }
  ctx.fill();
  if (!stripOn) {
    const sx = dotsW - STRIP_W / 2, pal = themePal();
    ctx.save();
    ctx.shadowBlur = 7;
    for (let y = oy; y < dotsH - 12; y += GAP) {
      if (y < 60) continue;
      const c = huePal(pal, clamp(y / dotsH, 0, 1));
      ctx.fillStyle = `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},.75)`;
      ctx.shadowColor = `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},.9)`;
      ctx.beginPath(); ctx.arc(sx, y, 1.7, 0, 6.2832); ctx.fill();
    }
    ctx.restore();
  }
  dotsBase = cv; dotsBaseKey = key;
  return cv;
}
function lensOn() { lensTarget = 1; lensPts = [...live.values()].map((p) => [p.rx, p.ry]); kick(); }
function lensOff() { lensTarget = 0; kick(); }
function kick() { if (!dotsRaf) dotsRaf = requestAnimationFrame(drawDots); }
function drawDots() {
  dotsRaf = 0;
  if (!dotsW) return;
  lens += (lensTarget - lens) * (lensTarget ? 0.5 : 0.16);
  if (Math.abs(lensTarget - lens) < 0.01) lens = lensTarget;
  const ctx = dctx;
  const gw = dotsW - STRIP_W;                     // la bande de défilement à droite n'a pas de points
  const ox = (gw % GAP) / 2 + GAP / 2, oy = (dotsH % GAP) / 2 + GAP / 2;
  const base = dotsLayer(ox, oy, gw);             // grille + bande lumineuse, déjà dessinées
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, dots.width, dots.height);
  ctx.drawImage(base, 0, 0);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  if (lens > 0.01 && lensPts.length) {
    dotsPal = themePal();
    for (const [px, py] of lensPts) {
      const x0 = Math.max(ox, ox + Math.ceil((px - LENS_R - ox) / GAP) * GAP);
      const y0 = Math.max(oy, oy + Math.ceil((py - LENS_R - oy) / GAP) * GAP);
      for (let y = y0; y < Math.min(dotsH, py + LENS_R); y += GAP) {
        for (let x = x0; x < Math.min(gw, px + LENS_R); x += GAP) {
          const d = Math.hypot(x - px, y - py);
          if (d >= LENS_R) continue;
          const k = (1 - d / LENS_R) * lens;
          const c = huePal(dotsPal, clamp(x / dotsW, 0, 1));
          ctx.fillStyle = `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${0.18 + k * 0.72})`;
          ctx.beginPath(); ctx.arc(x, y, 0.9 + k * k * 2.7, 0, 6.2832); ctx.fill();
        }
      }
    }
  }
  if (lens !== lensTarget) kick();
}
if ('ResizeObserver' in window) new ResizeObserver(() => { if (view === 'pad') sizeDots(); }).observe(pad);

/* ================= clavier ================= */
let fieldTarget = null;
function put(s) {
  if (fieldTarget) { fieldTarget.value += s; return; }
  const cp = Array.from(s);                                     // par caractères : un émoji n'est jamais coupé en deux
  for (let i = 0; i < cp.length; i += 60) send({ t: 'x', s: cp.slice(i, i + 60).join('') });
}
/* 10.54 : un texte collé dans le champ part tel quel, d'un bloc : retours à la ligne, ponctuation, apostrophes,
   arabe, émojis. Le champ d'une ligne enlevait les retours à la ligne, et la saisie lettre à lettre pouvait en perdre. */
function sendPaste(s) {
  s = String(s || '').replace(/\r\n?/g, '\n');
  if (!s) return;
  if (!ready) { toast('PC hors ligne', 'bad'); return; }
  const cp = Array.from(s).slice(0, 200000);
  const n = Math.max(1, Math.ceil(cp.length / 4000));
  for (let i = 0; i < n; i++) send({ t: 'paste', s: cp.slice(i * 4000, (i + 1) * 4000).join(''), last: i === n - 1 });
  buzz(8);
  toast(cp.length > 1 ? 'Collé sur le PC (' + cp.length + ' caractères)' : 'Collé sur le PC');
}
function del() { if (fieldTarget) fieldTarget.value = fieldTarget.value.slice(0, -1); else send({ t: 'k', k: 'backspace' }); }
function openField(input) {
  fieldTarget = input;
  const chip = $('#ftarget');
  chip.hidden = false;
  chip.textContent = 'Champ « ' + (input.placeholder || 'texte') + ' » : terminer';
  goTab('keys');
  const grab = () => {
    if (fieldTarget !== input) return;
    resetField();
    text.focus({ preventScroll: true });
    goTab('keys');
  };
  requestAnimationFrame(grab);
  setTimeout(grab, 110);
}
let closing = false;
function closeField() {
  const t = fieldTarget;
  fieldTarget = null;
  closing = true;
  $('#ftarget').hidden = true;
  resetField();
  goTab('acts');
  if (t) setTimeout(() => { t.focus({ preventScroll: true }); closing = false; }, 90);
  else closing = false;
}
$('#ftarget').addEventListener('click', closeField);

/* Saisie par comparaison : le champ garde ce qu'on tape, et chaque changement est comparé à
   l'état d'avant. On envoie exactement les caractères ajoutés, et autant d'effacements que de
   caractères retirés. Ça marche avec tous les claviers (Gboard, Samsung, SwiftKey…), y compris
   quand la correction automatique remplace un mot et ajoute l'espace d'un seul coup — c'est ce
   cas que l'ancienne méthode perdait (l'espace ne partait pas). Le champ commence par un
   caractère invisible pour qu'un effacement sur un champ « vide » soit quand même vu. */
const BASE = '​';
let prevVal = BASE, composing = false;
function resetField() { text.value = BASE; prevVal = BASE; try { text.setSelectionRange(1, 1); } catch {} }
function syncField() {
  const cur = text.value;
  if (cur === prevVal) return;
  const a = [...prevVal], b = [...cur];               // par caractères (emojis compris)
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  for (let k = 0; k < a.length - i; k++) del();
  const added = b.slice(i).join('').replace(/​/g, '');
  if (pasteGuard !== null) {                                     // collage déjà envoyé tel quel : on ne le tape pas en double
    const g = pasteGuard; pasteGuard = null;
    if (added && added.replace(/[\r\n]/g, '') === g) { resetField(); return; }
  }
  if (added && (/[\r\n]/.test(added) || Array.from(added).length >= 25) && !composing) { sendPaste(added); prevVal = cur; resetField(); return; }
  if (added) put(added);
  prevVal = cur;
  if (!composing && (!cur.startsWith(BASE) || b.length > 160)) resetField();
}
function enterKey() {
  if (fieldTarget) closeField(); else send({ t: 'k', k: 'enter' });
  resetField();
}
text.addEventListener('beforeinput', (e) => {
  if (e.inputType === 'insertLineBreak' || e.inputType === 'insertParagraph') { e.preventDefault(); enterKey(); }
});
text.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); enterKey(); }
});
text.addEventListener('input', syncField);
let pasteGuard = null;                                          // texte déjà collé, au cas où le champ l'insère quand même
text.addEventListener('beforeinput', (e) => {
  if (fieldTarget || e.defaultPrevented) return;
  let d = null;
  if (e.inputType === 'insertFromPaste' || e.inputType === 'insertFromDrop' || e.inputType === 'insertFromPasteAsQuotation') {
    d = e.dataTransfer && (e.dataTransfer.getData('text/plain') || e.dataTransfer.getData('text'));
    if (!d && e.data) d = e.data;
  } else if (e.inputType === 'insertText' && e.data && (/[\r\n]/.test(e.data) || Array.from(e.data).length >= 25)) {
    d = e.data;                                                  // le presse-papiers du clavier Android arrive ainsi
  }
  if (!d) return;
  e.preventDefault();
  pasteGuard = d.replace(/[\r\n]/g, '');
  sendPaste(d);
});
text.addEventListener('paste', (e) => {
  if (fieldTarget) return;                                       // champ du téléphone : collage normal
  const cd = e.clipboardData || window.clipboardData;
  const s = cd && (cd.getData('text/plain') || cd.getData('text'));
  if (!s) return;
  e.preventDefault();
  pasteGuard = s.replace(/[\r\n]/g, '');
  sendPaste(s);
});
text.addEventListener('compositionstart', () => { composing = true; });
text.addEventListener('compositionend', () => { composing = false; setTimeout(syncField, 0); });
text.addEventListener('focus', () => { if (!text.value.startsWith(BASE)) resetField(); });
resetField();
$('#sendbtn').addEventListener('click', () => {
  if (fieldTarget) { closeField(); return; }
  // le texte est déjà parti en direct : ce bouton valide (Entrée)
  sendOrSay({ t: 'k', k: 'enter' });
  resetField();
  buzz();
});

/* modificateurs + combos */
const mods = new Set();
const comboEl = $('#combo');
const PRETTY = { ctrl: 'Ctrl', shift: 'Maj', alt: 'Alt', super: 'Super' };
function renderCombo() {
  const m = [...mods].map((k) => PRETTY[k] || k);
  comboEl.textContent = m.length ? m.join(' + ') + ' + la touche suivante' : 'Aucun modificateur';
  comboEl.classList.toggle('on', m.length > 0);
}
$$('.mod[data-mod]').forEach((b) => {
  b.addEventListener('click', () => {
    const m = b.dataset.mod;
    if (mods.has(m)) mods.delete(m); else mods.add(m);
    b.classList.toggle('on', mods.has(m));
    b.setAttribute('aria-pressed', String(mods.has(m)));
    renderCombo(); buzz();
  });
});
function clearMods() {
  mods.clear();
  $$('.mod[data-mod]').forEach((b) => { b.classList.remove('on'); b.setAttribute('aria-pressed', 'false'); });
  renderCombo();
}

/* catalogue clavier : selon le système du PC (« super » = Super, Win ou ⌘ Cmd) */
const OS_NAMES = { linux: 'Linux', windows: 'Windows', macos: 'macOS' };
const MODNAMES = {
  linux: { super: 'Super', alt: 'Alt', ctrl: 'Ctrl', shift: 'Maj' },
  windows: { super: 'Win', alt: 'Alt', ctrl: 'Ctrl', shift: 'Maj' },
  macos: { super: '⌘ Cmd', alt: '⌥ Option', ctrl: '⌃ Ctrl', shift: '⇧ Maj' },
};
let OS = (() => { const p = pcs.find((x) => x.link === curLink()); return (p && p.os) || 'linux'; })();
const cmdKey = () => (OS === 'macos' ? 'super' : 'ctrl');      // la touche des raccourcis d'édition
function kgroups() {
  const M = MODNAMES[OS], c = cmdKey();
  const win = {
    linux: [
      { k: 'super+q', label: 'Fermer' }, { k: 'alt+tab', label: 'Alt + Tab' }, { k: 'super+k', label: 'Super + K' },
      { k: 'super+enter', label: 'Super + Entrée', span: 2 }, { k: 'super+ctrl+l', label: 'Verrouiller' }, { k: 'ctrl+q', label: 'Quitter l’app', span: 3 },
    ],
    windows: [
      { k: 'alt+f4', label: 'Fermer' }, { k: 'alt+tab', label: 'Alt + Tab' }, { k: 'super+d', label: 'Bureau' },
      { k: 'super+tab', label: 'Vue des tâches', span: 2 }, { k: 'super+l', label: 'Verrouiller' },
      { k: 'ctrl+shift+esc', label: 'Gestionnaire des tâches', span: 3 },
    ],
    macos: [
      { k: 'super+w', label: 'Fermer' }, { k: 'super+tab', label: '⌘ + Tab' }, { k: 'super+q', label: 'Quitter' },
      { k: 'super+space', label: 'Spotlight', span: 2 }, { k: 'ctrl+up', label: 'Mission Control' },
      { k: 'ctrl+super+q', label: 'Verrouiller l’écran', span: 3 },
    ],
  }[OS];
  const fnLast = { linux: { k: 'super+print', label: 'Pipette de couleur' }, windows: { k: 'print', label: 'Impr. écran' },
    macos: { k: 'super+shift+4', label: 'Capture d’une zone' } }[OS];
  return [
    { id: 'base', label: 'Système', keys: [
      { k: 'super', label: M.super, span: 2 }, { k: 'esc', label: 'Échap' },
      { k: 'tab', label: 'Tab' }, { k: 'enter', label: 'Entrée', span: 2 }, { k: 'space', label: 'Espace', span: 3 },
    ] },
    { id: 'fleches', label: 'Flèches', keys: [
      { ghost: true }, { k: 'up', label: 'Haut', icon: 'i-up', repeat: true }, { ghost: true },
      { k: 'left', label: 'Gauche', icon: 'i-left', repeat: true }, { k: 'down', label: 'Bas', icon: 'i-down', repeat: true },
      { k: 'right', label: 'Droite', icon: 'i-right', repeat: true },
    ] },
    { id: 'edit', label: 'Édition et navigation', keys: [
      { k: 'backspace', label: 'Retour arrière', repeat: true, span: 2 }, { k: 'delete', label: 'Suppr', repeat: true },
      { k: 'home', label: 'Début' }, { k: 'end', label: 'Fin' }, { k: 'insert', label: 'Inser' },
      { k: 'pgup', label: 'Page préc.' }, { k: 'pgdn', label: 'Page suivante', span: 2 },
    ] },
    { id: 'media', label: 'Média et volume', keys: [
      { k: 'mute', label: 'Muet' }, { k: 'volume_down', label: 'Vol −', repeat: true }, { k: 'volume_up', label: 'Vol +', repeat: true },
      { k: 'prev', label: 'Précédent' }, { k: 'play', label: 'Lecture' }, { k: 'next', label: 'Suivant' },
    ] },
    { id: 'win', label: 'Fenêtres et raccourcis', keys: win },
    { id: 'fn', label: 'Touches de fonction', keys: [
      { k: 'f1', label: 'F1' }, { k: 'f2', label: 'F2' }, { k: 'f3', label: 'F3' },
      { k: 'f4', label: 'F4' }, { k: 'f5', label: 'F5' }, { k: 'f6', label: 'F6' },
      { k: 'f10', label: 'F10' }, { k: 'f11', label: 'F11' }, { k: 'f12', label: 'F12' },
      { ...fnLast, span: 3 },
    ] },
  ];
}
const deck = $('#deck');
function buildDeck() {
  deck.textContent = '';
  for (const g of kgroups()) {
    const h = document.createElement('h2');
    h.textContent = g.label;
    deck.appendChild(h);
    for (const key of g.keys) {
      if (key.ghost) {
        const ghost = document.createElement('span');
        ghost.className = 'key ghost';
        ghost.setAttribute('aria-hidden', 'true');
        deck.appendChild(ghost);
        continue;
      }
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'key' + (key.span ? ' span' + key.span : '');
      b.dataset.k = key.k;
      if (key.repeat) b.dataset.repeat = '1';
      if (key.icon) b.innerHTML = `<svg aria-hidden="true"><use href="#${key.icon}"/></svg>`;
      else b.textContent = key.label;
      b.setAttribute('aria-label', key.label);
      b.addEventListener('click', () => pressKey(b.dataset.k));
      if (key.repeat) attachRepeat(b);
      deck.appendChild(b);
    }
  }
  renderQuick();
}
function labelMods() {
  const M = MODNAMES[OS];
  Object.assign(PRETTY, M);
  $$('.mod[data-mod]').forEach((b) => { b.textContent = M[b.dataset.mod] || b.dataset.mod; });
  renderCombo();
}
buildDeck();
labelMods();
function pressKey(combo) {
  const parts = combo.split('+');
  const k = parts.pop();
  if (!sendOrSay({ t: 'k', k, mods: [...new Set([...mods, ...parts])], n: 1 })) return;
  buzz(); clearMods();
}
function attachRepeat(b) {
  let t = null, iv = null, held = false;
  const stop = () => {
    clearTimeout(t); clearInterval(iv); t = iv = null;
    if (held) { held = false; b.classList.remove('on'); }
  };
  b.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    held = true; b.classList.add('on');
    t = setTimeout(() => {
      iv = setInterval(() => {
        const parts = b.dataset.k.split('+');
        const k = parts.pop();
        send({ t: 'k', k, mods: [...new Set([...mods, ...parts])], n: 3 });
      }, 90);
    }, 380);
  });
  b.addEventListener('pointerup', stop);
  b.addEventListener('pointercancel', stop);
  b.addEventListener('pointerleave', stop);
}

/* textes rapides */
const SNIP_KEY = 'ctl_snips';
let snips = store.get(SNIP_KEY, []).filter((s) => s && typeof s.t === 'string' && s.t);
let snipEdit = -1;
function sendText(s) {
  // 10.55 : sur plusieurs lignes ou long, le texte rapide est collé tel quel ; sinon tapé, par caractères
  if (/[\r\n]/.test(s) || Array.from(s).length >= 40) { sendPaste(s); return; }
  const cp = Array.from(s);
  for (let i = 0; i < cp.length; i += 60) send({ t: 'x', s: cp.slice(i, i + 60).join('') });
}
function renderSnips() {
  const box = $('#snips');
  box.textContent = '';
  snips.forEach((s, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'snip';
    b.innerHTML = `<svg aria-hidden="true"><use href="#${s.e ? 'i-enter' : 'i-text'}"/></svg><span></span>`;
    b.querySelector('span').textContent = s.t.replace(/\s+/g, ' ').slice(0, 40);
    b.setAttribute('aria-label', 'Taper : ' + s.t.slice(0, 60));
    let lp = null, long = false;
    b.addEventListener('pointerdown', () => { long = false; lp = setTimeout(() => { long = true; buzz(14); openSnip(i); }, FAV_PRESS); });
    const cancel = () => clearTimeout(lp);
    b.addEventListener('pointerup', cancel); b.addEventListener('pointerleave', cancel); b.addEventListener('pointercancel', cancel);
    b.addEventListener('click', () => {
      if (long) return;
      if (!ready) return toast('PC hors ligne', 'bad');
      sendText(s.t);
      if (s.e) setTimeout(() => send({ t: 'k', k: 'enter' }), 120);
      buzz(); toast('Texte envoyé');
    });
    box.appendChild(b);
  });
  const add = document.createElement('button');
  add.type = 'button';
  add.className = 'snip add';
  add.innerHTML = '<svg aria-hidden="true"><use href="#i-plus"/></svg><span>Texte rapide</span>';
  add.addEventListener('click', () => openSnip(-1));
  box.appendChild(add);
}
function openSnip(i) {
  snipEdit = i;
  const s = snips[i] || { t: '', e: false };
  $('#snipTitle').textContent = i < 0 ? 'Nouveau texte rapide' : 'Modifier le texte';
  $('#snipText').value = s.t;
  setSwitch($('#snipEnter'), !!s.e);
  $('#snipDel').hidden = i < 0;
  openSheet($('#snipSheet'));
  setTimeout(() => $('#snipText').focus(), 280);
}
$('#snipSave').addEventListener('click', () => {
  const t = $('#snipText').value;
  if (!t.trim()) return toast('Écris d’abord le texte', 'bad');
  const s = { t, e: $('#snipEnter').getAttribute('aria-checked') === 'true' };
  if (snipEdit >= 0) snips[snipEdit] = s; else snips.push(s);
  store.set(SNIP_KEY, snips); renderSnips(); closeSheet(); toast('Texte rapide enregistré');
});
$('#snipDel').addEventListener('click', () => {
  if (snipEdit < 0) return;
  snips.splice(snipEdit, 1);
  store.set(SNIP_KEY, snips); renderSnips(); closeSheet(); toast('Texte rapide supprimé');
});
$('#snipX').addEventListener('click', () => closeSheet());

/* ================= catalogue d’actions ================= */
const SECS_LINUX = [
  { id: 'appareils', label: 'Télés et enceintes', icon: 'i-tv', items: [
    { id: 'tvremote', label: 'Télécommande des télés et enceintes', icon: 'i-tv', wide: true },
  ] },
  { id: 'systeme', label: 'Système', icon: 'i-bolt', items: [
    { a: 'cc.menu', label: 'Menu système', icon: 'i-grid' }, { a: 'menu.apps', label: 'Lanceur d’apps', icon: 'i-apps' },
    { a: 'cc.notif', label: 'Vider les notifications', icon: 'i-bell' }, { a: 'cc.clipboard', label: 'Historique du presse-papiers', icon: 'i-clip' },
    { a: 'cc.network', label: 'Panneau réseau', icon: 'i-wifi' }, { a: 'cc.bluetooth', label: 'Panneau Bluetooth', icon: 'i-bt' },
    { a: 'cc.audio', label: 'Panneau audio', icon: 'i-vol' }, { a: 'cc.monitor', label: 'Panneau écran', icon: 'i-monitor' },
    { a: 'cc.power', label: 'Panneau alimentation', icon: 'i-power' }, { a: 'cc.emoji', label: 'Émojis', icon: 'i-spark' },
    { a: 'cc.theme', label: 'Thèmes', icon: 'i-palette' }, { a: 'sys.lock', label: 'Verrouiller', icon: 'i-lock' },
    { a: 'in.mute', label: 'Couper le micro', icon: 'i-mic' }, { a: 'dict.toggle', label: 'Dicter', icon: 'i-mic' },
    { k: 'super+print', label: 'Pipette de couleur', icon: 'i-target' },
    { k: 'ctrl+alt+delete', label: 'Fermer toutes les fenêtres', icon: 'i-x', confirm: true },
    { id: 'gamemode', label: 'Mode jeu', icon: 'i-game' }, { id: 'pair', label: 'Changer de PC', icon: 'i-swap' },
  ] },
  { id: 'reseau', label: 'Réseau', icon: 'i-wifi', items: [
    { id: 'wifipick', label: 'Choisir le Wi-Fi', icon: 'i-wifi' }, { id: 'btpick', label: 'Appareils Bluetooth', icon: 'i-bt' },
    { a: 'cc.wifi.on', label: 'Activer le Wi-Fi', icon: 'i-wifi' }, { a: 'cc.wifi.off', label: 'Couper le Wi-Fi', icon: 'i-wifi', confirm: true },
    { a: 'cc.bt.on', label: 'Activer le Bluetooth', icon: 'i-bt' }, { a: 'cc.bt.off', label: 'Couper le Bluetooth', icon: 'i-bt' },
  ] },
  { id: 'ecran', label: 'Écran et son', icon: 'i-sun', items: [
    { a: 'disp.up', label: 'Luminosité +', icon: 'i-sun' }, { a: 'disp.down', label: 'Luminosité −', icon: 'i-sun' },
    { a: 'disp.off', label: 'Éteindre l’écran', icon: 'i-moon' }, { a: 'disp.on', label: 'Rallumer l’écran', icon: 'i-monitor' },
    { a: 'cc.vol.up', label: 'Volume +', icon: 'i-vol' }, { a: 'cc.vol.down', label: 'Volume −', icon: 'i-vol' },
    { a: 'cc.vol.mute', label: 'Muet', icon: 'i-mute' }, { a: 'out.switch', label: 'Changer de sortie audio', icon: 'i-swap' },
    { a: 'nightlight', label: 'Lumière nocturne', icon: 'i-moon', wide: true },
  ] },
  { id: 'affichage', label: 'Affichage', icon: 'i-type', items: [
    { a: 'txt.up', label: 'Texte plus grand', icon: 'i-type' }, { a: 'txt.down', label: 'Texte plus petit', icon: 'i-type' },
    { a: 'scale.up', label: 'Agrandir l’écran', icon: 'i-expand' }, { a: 'scale.down', label: 'Réduire l’écran', icon: 'i-expand' },
    { a: 'txt.reset', label: 'Texte par défaut', icon: 'i-type' }, { a: 'scale.reset', label: 'Échelle par défaut', icon: 'i-expand' },
  ] },
  { id: 'apps', label: 'Applications', icon: 'i-apps', items: [
    { a: 'app.terminal', label: 'Terminal', icon: 'i-term' }, { a: 'app.browser', label: 'Navigateur', icon: 'i-globe' },
    { a: 'app.files', label: 'Fichiers', icon: 'i-folder' }, { a: 'app.editor', label: 'Éditeur', icon: 'i-pen' },
    { a: 'app.shot', label: 'Capture d’écran', icon: 'i-shot' }, { a: 'app.ocr', label: 'Lire le texte à l’écran', icon: 'i-scan' },
    { a: 'app.rec', label: 'Enregistrer l’écran', icon: 'i-rec', wide: true },
  ] },
  { id: 'fenetre', label: 'Fenêtre', icon: 'i-win', items: [
    { a: 'win.close', label: 'Fermer', icon: 'i-x' }, { a: 'win.full', label: 'Plein écran', icon: 'i-expand' },
    { a: 'win.max', label: 'Pleine largeur', icon: 'i-win' }, { a: 'win.float', label: 'Flottante', icon: 'i-win' },
    { a: 'win.pseudo', label: 'Pseudo-tuile', icon: 'i-grid' }, { a: 'focus.l', label: 'Focus à gauche', icon: 'i-left' },
    { a: 'focus.r', label: 'Focus à droite', icon: 'i-right' }, { a: 'focus.u', label: 'Focus en haut', icon: 'i-up' },
    { a: 'focus.d', label: 'Focus en bas', icon: 'i-down' },
  ] },
  { id: 'bureaux', label: 'Bureaux', icon: 'i-grid', items: [
    { a: 'ws.1', label: '1', num: true }, { a: 'ws.2', label: '2', num: true }, { a: 'ws.3', label: '3', num: true },
    { a: 'ws.4', label: '4', num: true }, { a: 'ws.5', label: '5', num: true }, { a: 'ws.6', label: '6', num: true },
    { a: 'ws.7', label: '7', num: true }, { a: 'ws.8', label: '8', num: true }, { a: 'ws.9', label: '9', num: true },
    { a: 'ws.10', label: '10', num: true }, { a: 'ws.prev', label: 'Bureau précédent', icon: 'i-left' },
    { a: 'ws.next', label: 'Bureau suivant', icon: 'i-right' },
    { a: 'ws.move', label: 'Envoyer la fenêtre à…', wide: true, id: 'wsmove', icon: 'i-swap' },
  ] },
  { id: 'agents', label: 'Agents', icon: 'i-spark', items: [
    { a: 'agent.default', label: 'Ouvrir l’agent', icon: 'i-spark' }, { a: 'agent.pick', label: 'Choisir un agent', icon: 'i-spark' },
    { a: 'agent.hermes', label: 'Hermes par défaut', icon: 'i-spark' }, { a: 'agent.claude', label: 'Claude par défaut', icon: 'i-spark' },
  ], field: { id: 'prompt', placeholder: 'Consigne pour l’agent', btn: 'Envoyer', act: 'agentsend' } },
  { id: 'installer', label: 'Installer', icon: 'i-dl', items: [
    { a: 'pkg.browse', label: 'Chercher un paquet', icon: 'i-search' }, { a: 'pkg.remove', label: 'Désinstaller', icon: 'i-trash', confirm: true },
  ], field: { id: 'pkg', placeholder: 'Nom du paquet', btn: 'Installer', act: 'pkgadd' } },
  { id: 'raccourcis', label: 'Raccourcis', icon: 'i-key', items: [
    { k: 'super+k', label: 'Liste des raccourcis', icon: 'i-key' }, { k: 'super+enter', label: 'Nouveau terminal', icon: 'i-term' },
    { k: 'alt+tab', label: 'Alt + Tab', icon: 'i-swap' }, { k: 'super+q', label: 'Fermer la fenêtre', icon: 'i-x' },
    { k: 'ctrl+c', label: 'Copier', icon: 'i-clip' }, { k: 'ctrl+v', label: 'Coller', icon: 'i-clip' },
    { k: 'ctrl+z', label: 'Annuler', icon: 'i-left' }, { k: 'super+ctrl+l', label: 'Verrouiller', icon: 'i-lock' },
  ] },
];

/* raccourcis communs : navigateur, édition, médias (mod = ctrl sous Windows/Linux, ⌘ sur Mac) */
const NAV = (m, reload) => [
  { k: m + '+t', label: 'Nouvel onglet', icon: 'i-plus' }, { k: m + '+w', label: 'Fermer l’onglet', icon: 'i-x' },
  { k: m + '+shift+t', label: 'Rouvrir l’onglet fermé', icon: 'i-swap' }, { k: m + '+l', label: 'Barre d’adresse', icon: 'i-search' },
  { k: 'ctrl+shift+tab', label: 'Onglet précédent', icon: 'i-left' }, { k: 'ctrl+tab', label: 'Onglet suivant', icon: 'i-right' },
  { k: reload, label: 'Actualiser', icon: 'i-swap' }, { k: m + '+0', label: 'Zoom 100 %', icon: 'i-search' },
  { k: m + '+minus', label: 'Zoom −', icon: 'i-search' }, { k: m + '+equal', label: 'Zoom +', icon: 'i-search' },
];
const EDIT = (m, redo) => [
  { k: m + '+c', label: 'Copier', icon: 'i-clip' }, { k: m + '+v', label: 'Coller', icon: 'i-clip' },
  { k: m + '+x', label: 'Couper', icon: 'i-clip' }, { k: m + '+a', label: 'Tout sélectionner', icon: 'i-text' },
  { k: m + '+z', label: 'Annuler', icon: 'i-left' }, { k: redo, label: 'Rétablir', icon: 'i-right' },
  { k: m + '+f', label: 'Rechercher', icon: 'i-search' }, { k: m + '+s', label: 'Enregistrer', icon: 'i-dl' },
  { k: m + '+p', label: 'Imprimer', icon: 'i-text', wide: true },
];
const MEDIA = [
  { k: 'play', label: 'Lecture / pause', icon: 'i-play' }, { k: 'mute', label: 'Muet', icon: 'i-mute' },
  { k: 'prev', label: 'Piste précédente', icon: 'i-prev' }, { k: 'next', label: 'Piste suivante', icon: 'i-next' },
  { k: 'volume_down', label: 'Volume −', icon: 'i-vol' }, { k: 'volume_up', label: 'Volume +', icon: 'i-vol' },
];
const TASKS_ITEM = { id: 'tasks', label: 'Tâches en cours', icon: 'i-grid' };
SECS_LINUX[0].items.unshift({ ...TASKS_ITEM });

const SECS_WINDOWS = [
  { id: 'systeme', label: 'Système', icon: 'i-bolt', items: [
    { ...TASKS_ITEM }, { k: 'super', label: 'Menu Démarrer', icon: 'i-grid' },
    { k: 'super+s', label: 'Rechercher', icon: 'i-search' }, { k: 'super+i', label: 'Paramètres', icon: 'i-sliders' },
    { k: 'super+a', label: 'Paramètres rapides', icon: 'i-wifi' }, { k: 'super+n', label: 'Notifications', icon: 'i-bell' },
    { k: 'super+v', label: 'Historique du presse-papiers', icon: 'i-clip' }, { k: 'super+dot', label: 'Émojis', icon: 'i-spark' },
    { k: 'super+h', label: 'Dicter', icon: 'i-mic' }, { k: 'super+r', label: 'Exécuter', icon: 'i-term' },
    { k: 'ctrl+shift+esc', label: 'Gestionnaire des tâches Windows', icon: 'i-monitor' },
    { id: 'gamemode', label: 'Mode jeu', icon: 'i-game' }, { id: 'pair', label: 'Changer de PC', icon: 'i-swap' },
  ] },
  { id: 'fenetre', label: 'Fenêtres', icon: 'i-win', items: [
    { k: 'alt+f4', label: 'Fermer la fenêtre', icon: 'i-x' }, { k: 'alt+tab', label: 'Changer de fenêtre', icon: 'i-swap' },
    { k: 'super+tab', label: 'Vue des tâches', icon: 'i-grid' }, { k: 'super+d', label: 'Afficher le bureau', icon: 'i-monitor' },
    { k: 'super+up', label: 'Agrandir', icon: 'i-up' }, { k: 'super+down', label: 'Réduire', icon: 'i-down' },
    { k: 'super+left', label: 'Ancrer à gauche', icon: 'i-left' }, { k: 'super+right', label: 'Ancrer à droite', icon: 'i-right' },
    { k: 'super+z', label: 'Dispositions d’ancrage', icon: 'i-grid' }, { k: 'super+m', label: 'Tout réduire', icon: 'i-down' },
    { k: 'f11', label: 'Plein écran', icon: 'i-expand', wide: true },
  ] },
  { id: 'bureaux', label: 'Bureaux virtuels', icon: 'i-grid', items: [
    { k: 'super+ctrl+left', label: 'Bureau précédent', icon: 'i-left' }, { k: 'super+ctrl+right', label: 'Bureau suivant', icon: 'i-right' },
    { k: 'super+ctrl+d', label: 'Nouveau bureau', icon: 'i-plus' }, { k: 'super+ctrl+f4', label: 'Fermer ce bureau', icon: 'i-x', confirm: true },
  ] },
  { id: 'apps', label: 'Applications', icon: 'i-apps', items: [
    { a: 'app.browser', label: 'Navigateur', icon: 'i-globe' }, { k: 'super+e', label: 'Explorateur de fichiers', icon: 'i-folder' },
    { a: 'app.terminal', label: 'Terminal', icon: 'i-term' }, { a: 'app.settings', label: 'Paramètres Windows', icon: 'i-sliders' },
  ] },
  { id: 'capture', label: 'Capture d’écran', icon: 'i-shot', items: [
    { k: 'super+shift+s', label: 'Capturer une zone', icon: 'i-scan' }, { k: 'print', label: 'Capturer l’écran', icon: 'i-shot' },
    { k: 'super+print', label: 'Enregistrer dans Images', icon: 'i-dl' }, { k: 'super+alt+r', label: 'Enregistrer la vidéo', icon: 'i-rec' },
    { k: 'super+g', label: 'Xbox Game Bar', icon: 'i-grid', wide: true },
  ] },
  { id: 'nav', label: 'Navigateur', icon: 'i-globe', items: NAV('ctrl', 'f5') },
  { id: 'edition', label: 'Édition', icon: 'i-pen', items: EDIT('ctrl', 'ctrl+y') },
  { id: 'medias', label: 'Médias et volume', icon: 'i-vol', items: MEDIA },
  { id: 'access', label: 'Accessibilité', icon: 'i-expand', items: [
    { k: 'super+equal', label: 'Loupe : zoomer', icon: 'i-search' }, { k: 'super+minus', label: 'Loupe : dézoomer', icon: 'i-search' },
    { k: 'super+esc', label: 'Quitter la loupe', icon: 'i-x' }, { k: 'super+ctrl+enter', label: 'Narrateur', icon: 'i-vol' },
    { k: 'super+ctrl+c', label: 'Filtres de couleur', icon: 'i-palette' }, { k: 'super+u', label: 'Réglages d’accessibilité', icon: 'i-sliders' },
  ] },
  { id: 'session', label: 'Session', icon: 'i-power', items: [
    { k: 'super+l', label: 'Verrouiller', icon: 'i-lock' }, { a: 'disp.off', label: 'Éteindre l’écran', icon: 'i-moon' },
    { k: 'super+x', label: 'Arrêter ou redémarrer (Win + X)', icon: 'i-power' },
    { k: 'ctrl+alt+delete', label: 'Écran de sécurité', icon: 'i-power', confirm: true },
  ] },
];

const SECS_MAC = [
  { id: 'systeme', label: 'Système', icon: 'i-bolt', items: [
    { ...TASKS_ITEM }, { k: 'super+space', label: 'Spotlight', icon: 'i-search' },
    { k: 'super+f3', label: 'Afficher le bureau', icon: 'i-monitor' }, { k: 'ctrl+super+space', label: 'Émojis', icon: 'i-spark' },
    { k: 'super+alt+esc', label: 'Forcer à quitter', icon: 'i-x' }, { k: 'super+comma', label: 'Réglages de l’app', icon: 'i-sliders' },
    { id: 'gamemode', label: 'Mode jeu', icon: 'i-game' },
    { id: 'pair', label: 'Changer de PC', icon: 'i-swap', wide: true },
  ] },
  { id: 'fenetre', label: 'Fenêtres', icon: 'i-win', items: [
    { k: 'super+w', label: 'Fermer la fenêtre', icon: 'i-x' }, { k: 'super+q', label: 'Quitter l’app', icon: 'i-power', confirm: true },
    { k: 'super+tab', label: 'Changer d’app', icon: 'i-swap' }, { k: 'super+grave', label: 'Fenêtre suivante', icon: 'i-right' },
    { k: 'super+m', label: 'Réduire', icon: 'i-down' }, { k: 'super+h', label: 'Masquer l’app', icon: 'i-moon' },
    { k: 'ctrl+super+f', label: 'Plein écran', icon: 'i-expand' }, { k: 'super+n', label: 'Nouvelle fenêtre', icon: 'i-plus' },
    { k: 'ctrl+down', label: 'Fenêtres de l’app', icon: 'i-grid', wide: true },
  ] },
  { id: 'bureaux', label: 'Bureaux (Spaces)', icon: 'i-grid', items: [
    { k: 'ctrl+up', label: 'Mission Control', icon: 'i-grid', wide: true },
    { k: 'ctrl+left', label: 'Bureau précédent', icon: 'i-left' }, { k: 'ctrl+right', label: 'Bureau suivant', icon: 'i-right' },
  ] },
  { id: 'apps', label: 'Applications', icon: 'i-apps', items: [
    { a: 'app.browser', label: 'Safari', icon: 'i-globe' }, { a: 'app.files', label: 'Finder', icon: 'i-folder' },
    { a: 'app.terminal', label: 'Terminal', icon: 'i-term' }, { a: 'app.settings', label: 'Réglages Système', icon: 'i-sliders' },
    { a: 'app.taskmgr', label: 'Moniteur d’activité', icon: 'i-monitor', wide: true },
  ] },
  { id: 'capture', label: 'Capture d’écran', icon: 'i-shot', items: [
    { k: 'super+shift+3', label: 'Capturer l’écran', icon: 'i-shot' }, { k: 'super+shift+4', label: 'Capturer une zone', icon: 'i-scan' },
    { k: 'super+shift+5', label: 'Outil de capture et vidéo', icon: 'i-rec' }, { k: 'ctrl+super+shift+4', label: 'Zone dans le presse-papiers', icon: 'i-clip' },
  ] },
  { id: 'nav', label: 'Navigateur', icon: 'i-globe', items: NAV('super', 'super+r') },
  { id: 'edition', label: 'Édition', icon: 'i-pen', items: EDIT('super', 'super+shift+z') },
  { id: 'medias', label: 'Médias et volume', icon: 'i-vol', items: MEDIA },
  { id: 'access', label: 'Accessibilité', icon: 'i-expand', items: [
    { k: 'super+alt+8', label: 'Zoom de l’écran', icon: 'i-search' }, { k: 'super+f5', label: 'VoiceOver', icon: 'i-vol' },
    { k: 'ctrl+alt+super+8', label: 'Inverser les couleurs', icon: 'i-palette', wide: true },
  ] },
  { id: 'session', label: 'Session', icon: 'i-power', items: [
    { k: 'ctrl+super+q', label: 'Verrouiller l’écran', icon: 'i-lock' }, { a: 'disp.off', label: 'Éteindre l’écran', icon: 'i-moon' },
    { k: 'super+shift+q', label: 'Fermer la session', icon: 'i-power', confirm: true, wide: true },
  ] },
];
const CATALOG = { linux: SECS_LINUX, windows: SECS_WINDOWS, macos: SECS_MAC };
let SECS = CATALOG[OS] || SECS_LINUX;
const keyOf = (it) => it.a || it.k || it.id;
let ALL = [], BYKEY = new Map();
function rebuildCatalog() {
  ALL = SECS.flatMap((s) => s.items.map((i) => ({ ...i, sec: s.id, secIcon: s.icon, secLabel: s.label })));
  BYKEY = new Map(ALL.map((i) => [keyOf(i), i]));
}
rebuildCatalog();
function itemById(id) { return BYKEY.get(id) || null; }
const iconOf = (it) => it.icon || it.secIcon || 'i-bolt';

const acts = $('#acts'), rail = $('#rail'), empty = $('#empty');
const RECENT_KEY = 'ctl_recent', FAV_KEY = 'ctl_favs';
const FAV_DEFS = {
  linux: ['gamemode', 'app.terminal', 'app.shot', 'sys.lock', 'win.full', 'cc.notif', 'ws.next'],
  windows: ['gamemode', 'tasks', 'super+shift+s', 'super+l', 'super+d', 'alt+tab', 'super+e'],
  macos: ['gamemode', 'tasks', 'super+shift+4', 'ctrl+super+q', 'super+space', 'super+tab', 'ctrl+up'],
};
const favKey = () => (OS === 'linux' ? FAV_KEY : FAV_KEY + '_' + OS);
const loadFavs = () => {
  let f = store.get(favKey(), FAV_DEFS[OS] || []);
  const mark = favKey() + '_gamemode';
  if (!store.get(mark, 0)) {
    f = ['gamemode', ...f.filter((k) => k !== 'gamemode')];
    store.set(favKey(), f); store.set(mark, 1);
  }
  return f.filter((k) => BYKEY.has(k));
};
let favs = loadFavs();
const pending = new Map();          // clé d'action → {état, uid}
let filter = 'all', query = '';
const norm = (s) => s.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();

function recents() { return store.get(RECENT_KEY, []).filter((k) => BYKEY.has(k)).slice(0, 8); }
function remember(id) {
  if (!BYKEY.has(id)) return;
  const list = recents().filter((x) => x !== id);
  list.unshift(id);
  store.set(RECENT_KEY, list.slice(0, 8));
  renderHomeRecent();
}
function isFav(id) { return favs.includes(id); }
function toggleFav(id) {
  if (!itemById(id)) return;
  if (isFav(id)) favs = favs.filter((x) => x !== id);
  else favs.push(id);
  store.set(favKey(), favs);
  renderFavs(); renderActs(); renderFavPick();
  toast(isFav(id) ? 'Ajouté aux favoris' : 'Retiré des favoris');
}

/* exécution commune (rangée, favori, palette, récents) */
function run(it, el) {
  if (!it) return;
  if (it.id === 'wsmove') return moveWindow();
  if (it.id === 'pair') return openPin();
  if (it.id === 'tasks') return openTasks();
  if (it.id === 'gamemode') return gameOpen();
  if (it.id === 'tvremote') return openDevs();
  if (it.id === 'wifipick') return openWifi();
  if (it.id === 'btpick') return openBtDev();
  if (it.k) return shortcut(it.k, el);
  if (it.a) return fire(it.a, el);
}
function shortcut(combo, el) {
  const parts = combo.split('+');
  const k = parts.pop();
  if (!sendOrSay({ t: 'k', k, mods: parts, n: 1 })) return;
  buzz(); remember(combo);
  if (el) { el.classList.remove('done'); void el.offsetWidth; el.classList.add('done'); }
}
let lastWs = '';
function matchMove() {
  const m = $('#wsmove');
  if (m) m.lastChild.textContent = lastWs ? 'Envoyer la fenêtre au bureau ' + lastWs : 'Envoyer la fenêtre à…';
}
function moveWindow() {
  if (!/^\d+$/.test(lastWs)) return toast('Choisis d’abord un bureau', 'bad');
  fire('ws.move.' + lastWs, $('#wsmove'));
}
function fire(id, el) {
  const uid = 'a' + Math.random().toString(36).slice(2, 8);
  let msg;
  if (['pkg.browse', 'pkg.remove'].includes(id)) msg = { t: 'pkg', mode: id.split('.')[1], uid };
  else if (id.startsWith('agent.') && id !== 'agent.default' && id !== 'agent.pick') msg = { t: 'agent', mode: 'named', agent: id.split('.')[1], uid };
  else msg = { t: 'a', id, uid };
  if (id.startsWith('ws.') && /^\d+$/.test(id.slice(3))) { lastWs = id.slice(3); matchMove(); }
  if (!sendOrSay(msg)) return;
  remember(id);
  const it = itemById(id);
  progress(uid, id.startsWith('ws.move.') ? 'Fenêtre vers le bureau ' + id.slice(8)
    : it ? (it.num ? 'Bureau ' + it.label : it.label) : id);
  const key = el ? el.dataset.key : id;
  if (key) pending.set(key, { state: 'busy', uid });
  $$(`[data-key="${CSS.escape(key || id)}"]`).forEach((x) => { x.dataset.uid = uid; x.classList.add('busy'); });
  if (el) { el.dataset.uid = uid; el.classList.add('busy'); }
  // garde-fou : un serveur muet ne laisse pas la rangée en attente à vie
  setTimeout(() => $$(`[data-uid="${uid}"].busy`).forEach((x) => x.classList.remove('busy')), 20000);
  buzz();
}

/* appui long = favori ; actions sensibles = maintenir pour confirmer */
function bindPress(el, it) {
  let timer = null, fired = false, sx = 0, sy = 0;
  el.addEventListener('pointerdown', (e) => {
    fired = false; sx = e.clientX; sy = e.clientY;
    if (it.confirm) {
      el.classList.add('hold');
      timer = setTimeout(() => { fired = true; el.classList.remove('hold'); buzz(20); run(it, el); }, HOLD_CONFIRM);
    } else if (it.sec !== undefined && it.id !== 'pair' && it.id !== 'wsmove') {
      timer = setTimeout(() => { fired = true; buzz(14); toggleFav(keyOf(it)); }, FAV_PRESS);
    }
  });
  el.addEventListener('pointermove', (e) => {
    if (timer && Math.hypot(e.clientX - sx, e.clientY - sy) > 10) { clearTimeout(timer); timer = null; el.classList.remove('hold'); }
  });
  const cancel = () => { clearTimeout(timer); timer = null; el.classList.remove('hold'); };
  el.addEventListener('pointerup', cancel);
  el.addEventListener('pointerleave', cancel);
  el.addEventListener('pointercancel', cancel);
  el.addEventListener('contextmenu', (e) => e.preventDefault());
  el.addEventListener('click', () => {
    if (fired) return;
    if (it.confirm) return toast('Maintiens pour confirmer');
    run(it, el);
  });
}

function rowEl(item) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'row' + (item.wide ? ' wide' : '') + (item.num ? ' num' : '') + (item.confirm ? ' confirm' : '');
  if (item.id) b.id = item.id;
  b.dataset.key = keyOf(item);
  if (!item.num) b.insertAdjacentHTML('afterbegin', `<svg aria-hidden="true"><use href="#${iconOf(item)}"/></svg>`);
  b.appendChild(document.createTextNode(item.label));
  if (item.num) b.setAttribute('aria-label', 'Bureau ' + item.label);
  if (isFav(keyOf(item))) b.insertAdjacentHTML('beforeend', '<svg class="fav-mark" aria-hidden="true"><use href="#i-star-f"/></svg>');
  const st = pending.get(keyOf(item));
  if (st) { b.classList.add(st.state); b.dataset.uid = st.uid; }
  bindPress(b, item);
  return b;
}
function renderActs() {
  acts.textContent = '';
  const q = query ? norm(query) : '';
  let shown = 0;
  const sections = query
    ? [{ id: 'all', label: 'Résultats', icon: 'i-search', items: ALL.filter((i) => norm(i.label + ' ' + i.secLabel).includes(q)) }]
    : filter === 'recent'
      ? [{ id: 'recent', label: 'Récents', icon: 'i-dots', items: recents().map((k) => BYKEY.get(k)).filter(Boolean) }]
      : filter === 'favs'
        ? [{ id: 'favs', label: 'Favoris', icon: 'i-star', items: favs.map((k) => BYKEY.get(k)).filter(Boolean) }]
        : SECS.filter((s) => filter === 'all' || s.id === filter).map((s) => ({ ...s, items: s.items.map((i) => BYKEY.get(keyOf(i))) }));

  for (const s of sections) {
    if (!s.items.length) continue;
    shown += s.items.length;
    const art = document.createElement('article');
    const h = document.createElement('h2');
    h.innerHTML = `<svg aria-hidden="true"><use href="#${s.icon}"/></svg><span></span>`;
    h.lastChild.textContent = s.label;
    art.appendChild(h);
    const grid = document.createElement('div');
    grid.className = 'rows' + (s.id === 'bureaux' ? ' nums' : '');
    for (const item of s.items) {
      const r = rowEl(item);
      if (s.id === 'bureaux' && !item.num) r.style.gridColumn = item.wide ? '1/-1' : 'span ' + (item.a === 'ws.prev' ? 2 : 3);
      grid.appendChild(r);
    }
    art.appendChild(grid);
    if (s.field) {
      const f = document.createElement('div');
      f.className = 'field';
      f.innerHTML = `<input id="${s.field.id}" type="text" autocapitalize="off" spellcheck="false" placeholder="${s.field.placeholder}"><button class="btn" id="${s.field.act}" type="button">${s.field.btn}</button>`;
      art.appendChild(f);
    }
    acts.appendChild(art);
  }
  empty.hidden = shown > 0;
  empty.textContent = filter === 'recent' ? 'Aucune commande récente. Lance-en une, elle apparaîtra ici.'
    : filter === 'favs' ? 'Aucun favori. Fais un appui long sur une commande pour l’ajouter.'
    : 'Aucune commande ne correspond à « ' + query + ' ».';
  bindFields();
  matchMove();
}
function bindFields() {
  // 10.6 : on écrit directement dans les champs de l'appli (plus de détour par la page Clavier) ;
  // Entrée valide comme le bouton voisin.
  $$('input', acts).forEach((i) => {
    i.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.isComposing) return;
      e.preventDefault();
      const btn = i.parentElement && i.parentElement.querySelector('button');
      if (btn) btn.click();
      i.blur();
    });
  });
  const pkgadd = $('#pkgadd');
  if (pkgadd) pkgadd.addEventListener('click', () => {
    const p = $('#pkg').value.trim();
    if (!p) return toast('Écris le nom du paquet', 'bad');
    if (!sendOrSay({ t: 'pkg', mode: 'add', pkg: p, uid: 'a' + Date.now().toString(36) })) return;
    toast('Installation de ' + p);
    $('#pkg').value = '';
  });
  const agentsend = $('#agentsend');
  if (agentsend) agentsend.addEventListener('click', () => {
    const p = $('#prompt').value.trim();
    if (!p) return toast('Écris d’abord la consigne', 'bad');
    if (!sendOrSay({ t: 'agent', mode: 'prompt', text: p, uid: 'a' + Date.now().toString(36) })) return;
    toast('Consigne envoyée');
    $('#prompt').value = '';
    if (fieldTarget) closeField();
  });
}

/* rail de filtres avec pastille glissante */
const railInd = $('#railInd');
const railList = () => [{ id: 'all', label: 'Tout' }, { id: 'favs', label: 'Favoris' }, { id: 'recent', label: 'Récents' },
  ...SECS.map((s) => ({ id: s.id, label: s.label }))];
function placeRailInd() {
  const b = $('#rail button.on');
  railInd.style.opacity = b ? '1' : '0';
  if (!b) return;
  railInd.style.width = b.offsetWidth + 'px';
  railInd.style.transform = `translateX(${b.offsetLeft}px)`;
}
function setFilter(id) {
  filter = id; query = '';
  $('#find').value = '';
  $('#findclear').hidden = true;
  $$('#rail button').forEach((x) => x.classList.toggle('on', x.dataset.sec === filter));
  const b = $(`#rail button[data-sec="${id}"]`);
  if (b) b.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' });
  placeRailInd();
  acts.scrollTop = 0;
  renderActs();
}
function buildRail() {
  $$('#rail button').forEach((b) => b.remove());
  for (const r of railList()) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = r.label;
    b.dataset.sec = r.id;
    b.setAttribute('role', 'tab');
    b.addEventListener('click', () => { setFilter(r.id); buzz(); });
    rail.appendChild(b);
  }
  $('#rail button').classList.add('on');
  filter = 'all';
}
buildRail();

/* système du PC : détecté (message info du serveur) ou choisi dans les réglages */
function setOs(os) {
  if (!CATALOG[os] || os === OS) return;
  OS = os;
  SECS = CATALOG[os];
  rebuildCatalog();
  favs = loadFavs();
  buildRail(); renderActs(); renderFavs(); renderHomeRecent();
  buildDeck(); labelMods(); clearMods();
  KEYNAMES.super = MODNAMES[os].super; KEYNAMES.alt = MODNAMES[os].alt; KEYNAMES.ctrl = MODNAMES[os].ctrl;
  if (view === 'acts') requestAnimationFrame(placeRailInd);
  if (typeof osSeg !== 'undefined') osSeg.set(OS);
}
function curPc() { return pcs.find((x) => x.link === curLink()); }

let searchTimer = null;
$('#find').addEventListener('input', (e) => {
  const v = e.target.value;
  $('#findclear').hidden = !v;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    query = v.trim();
    if (query) { filter = 'all'; $$('#rail button').forEach((x) => x.classList.remove('on')); placeRailInd(); }
    else setFilter(filter);
    renderActs();
  }, 70);
});
$('#findclear').addEventListener('click', () => {
  $('#find').value = ''; query = ''; $('#findclear').hidden = true;
  setFilter('all'); $('#find').focus();
});

/* ================= console ================= */
function renderFavs() {
  const box = $('#favs');
  box.textContent = '';
  if (!favs.length) {
    const p = document.createElement('p');
    p.className = 'fav-empty';
    p.textContent = 'Aucun favori. Touche « Modifier » pour choisir tes commandes.';
    box.appendChild(p);
    return;
  }
  for (const id of favs) {
    const it = itemById(id);
    if (!it) continue;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'fav' + (it.confirm ? ' confirm' : '');
    b.dataset.key = id;
    b.innerHTML = `<svg aria-hidden="true"><use href="#${iconOf(it)}"/></svg><span></span>`;
    b.lastChild.textContent = it.num ? 'Bureau ' + it.label : it.label;
    const st = pending.get(id);
    if (st) { b.classList.add('busy'); b.dataset.uid = st.uid; }
    let timer = null, done = false;
    if (it.confirm) {
      b.addEventListener('pointerdown', () => { done = false; b.classList.add('hold'); timer = setTimeout(() => { done = true; b.classList.remove('hold'); run(it, b); }, HOLD_CONFIRM); });
      const c = () => { clearTimeout(timer); b.classList.remove('hold'); };
      b.addEventListener('pointerup', c); b.addEventListener('pointerleave', c); b.addEventListener('pointercancel', c);
    }
    b.addEventListener('click', () => {
      if (it.confirm) { if (!done) toast('Maintiens pour confirmer'); return; }
      run(it, b);
    });
    box.appendChild(b);
  }
}
function renderFavPick() {
  const box = $('#favPick');
  box.textContent = '';
  for (const s of SECS) {
    const items = s.items.filter((i) => i.id !== 'pair' && i.id !== 'wsmove');
    if (!items.length) continue;
    const h = document.createElement('h3');
    h.className = 'group-t';
    h.textContent = s.label;
    box.appendChild(h);
    const grid = document.createElement('div');
    grid.className = 'rows';
    for (const i of items) {
      const id = keyOf(i);
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'row';
      b.setAttribute('aria-pressed', String(isFav(id)));
      b.innerHTML = `<svg aria-hidden="true"><use href="#${isFav(id) ? 'i-star-f' : 'i-star'}"/></svg><span></span>`;
      if (isFav(id)) b.firstChild.style.color = 'var(--amber)';
      b.lastChild.textContent = i.num ? 'Bureau ' + i.label : i.label;
      b.addEventListener('click', () => { buzz(); toggleFav(id); });
      grid.appendChild(b);
    }
    box.appendChild(grid);
  }
}
$('#favEdit').addEventListener('click', () => { renderFavPick(); openSheet($('#favSheet')); });
$('#favX').addEventListener('click', () => closeSheet());

function renderHomeRecent() {
  const box = $('#homeRecent');
  box.textContent = '';
  const ids = recents().slice(0, 6);
  $('#recentBlock').hidden = !ids.length;
  for (const id of ids) {
    const it = itemById(id);
    if (!it) continue;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'recent-item';
    b.dataset.key = id;
    b.textContent = it.num ? 'Bureau ' + it.label : it.label;
    b.addEventListener('click', () => { if (it.confirm) { setFilter(it.sec); goTab('acts'); toast('Maintiens pour confirmer'); } else run(it, b); });
    box.appendChild(b);
  }
}

/* média */
function mediaOp(op) {
  if (!ready) return toast('PC hors ligne', 'bad');
  if (infoOk) send({ t: 'media', op });
  else send({ t: 'k', k: { toggle: 'play', next: 'next', prev: 'prev' }[op], mods: [], n: 1 });
  buzz();
  if (op === 'toggle' && lastInfo && lastInfo.media) {
    const playing = lastInfo.media.status !== 'Playing';
    lastInfo.media.status = playing ? 'Playing' : 'Paused';
    renderInfo();
  }
  setTimeout(askInfo, 400);
}
$$('[data-media]').forEach((b) => b.addEventListener('click', () => mediaOp(b.dataset.media)));
$('#mMute').addEventListener('click', () => {
  if (!ready) return toast('PC hors ligne', 'bad');
  if (infoOk) send({ t: 'vol', mute: 'toggle' }); else send({ t: 'k', k: 'mute', mods: [], n: 1 });
  buzz(); setTimeout(askInfo, 250);
});


/* presse-papiers */
$('#homeClipGet').addEventListener('click', () => {
  if (!sendOrSay({ t: 'clip', mode: 'get' })) return;
  toast('Lecture du presse-papiers…');
});
$('#homeClipSet').addEventListener('click', () => {
  const v = $('#homeClip').value.trim();
  if (!v) return toast('Le champ est vide', 'bad');
  if (!sendOrSay({ t: 'clip', mode: 'set', text: v })) return;
  toast('Envoi au presse-papiers…');
});

/* ================= composants : curseur élastique, interrupteur, segments ================= */
function eslider(el, o) {
  el.innerHTML = '<div class="es-track"><div class="es-fill"></div></div>';
  el.setAttribute('role', 'slider');
  el.tabIndex = 0;
  el.setAttribute('aria-valuemin', o.min); el.setAttribute('aria-valuemax', o.max);
  const track = el.firstElementChild, fill = track.firstElementChild;
  let v = o.value, drag = false, lastEmit = 0;
  const snap = (x) => Math.round(clamp(x, o.min, o.max) / o.step) * o.step;
  function paint() {
    fill.style.width = ((v - o.min) / (o.max - o.min) * 100) + '%';
    el.setAttribute('aria-valuenow', String(v));
    el.setAttribute('aria-valuetext', o.format ? o.format(v) : String(v));
  }
  function setV(x, emit) {
    const nv = +snap(x).toFixed(4);
    if (nv === v) return;
    v = nv; paint();
    if (emit && o.onInput) {
      const now = performance.now();
      if (!o.throttle || now - lastEmit > o.throttle) { lastEmit = now; o.onInput(v); }
    }
  }
  function at(e) {
    const r = track.getBoundingClientRect();
    const t = (e.clientX - r.left) / r.width;
    setV(o.min + clamp(t, 0, 1) * (o.max - o.min), true);
    const over = t < 0 ? t * r.width : t > 1 ? (t - 1) * r.width : 0;
    if (over) {
      const s = 14 * (1 - 1 / (1 + Math.abs(over) / 50));
      track.style.transformOrigin = over < 0 ? 'right center' : 'left center';
      track.style.transform = `scaleX(${1 + s / r.width}) scaleY(${1 - s / 60})`;
    } else track.style.transform = '';
  }
  el.addEventListener('pointerdown', (e) => {
    drag = true; el.classList.add('drag');
    try { el.setPointerCapture(e.pointerId); } catch {}
    at(e);
  });
  el.addEventListener('pointermove', (e) => { if (drag) at(e); });
  const end = () => {
    if (!drag) return;
    drag = false; el.classList.remove('drag'); track.style.transform = '';
    if (o.onInput) o.onInput(v);
    if (o.onChange) o.onChange(v);
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
  el.addEventListener('keydown', (e) => {
    const d = e.key === 'ArrowRight' || e.key === 'ArrowUp' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    setV(v + d * o.step, true);
    if (o.onChange) o.onChange(v);
  });
  paint();
  return { set(x) { if (!drag) { v = +snap(x).toFixed(4); paint(); } }, get dragging() { return drag; }, get value() { return v; } };
}
function setSwitch(el, on) { el.setAttribute('aria-checked', String(!!on)); }
function bindSwitch(el, onChange) {
  el.addEventListener('click', () => {
    const on = el.getAttribute('aria-checked') !== 'true';
    setSwitch(el, on); buzz(6);
    if (onChange) onChange(on);
  });
}
function bindSeg(el, onChange) {
  const ind = $('.seg-ind', el), btns = $$('button', el);
  const set = (val) => {
    btns.forEach((b, i) => {
      const on = b.dataset.v === String(val);
      b.setAttribute('aria-checked', String(on));
      if (on) ind.style.transform = `translateX(${i * 100}%)`;
    });
  };
  btns.forEach((b) => b.addEventListener('click', () => { set(b.dataset.v); buzz(6); onChange(+b.dataset.v); }));
  return { set };
}

let volQuiet = 0, volAsk = null;
function setVolPct(v) { slideNum($('#volPct'), Math.round(v * 100) + ' %'); }
const volSlider = eslider($('#vol'), {
  min: 0, max: 1, step: 0.01, value: 0.5, throttle: 110,
  format: (v) => Math.round(v * 100) + ' %',
  onInput: (v) => { setVolPct(v); volQuiet = Date.now() + 800; if (infoOk) send({ t: 'vol', v }); },
  onChange: () => setTimeout(askInfo, 300),
});
function volStep(d) {
  if (!ready) return toast('PC hors ligne', 'bad');
  if (infoOk) {
    const v = clamp(Math.round((volSlider.value + d * 0.05) * 100) / 100, 0, 1);
    volSlider.set(v); setVolPct(v);
    volQuiet = Date.now() + 900;
    send({ t: 'vol', v });
    clearTimeout(volAsk); volAsk = setTimeout(askInfo, 500);
  } else send({ t: 'k', k: d > 0 ? 'volume_up' : 'volume_down', mods: [], n: 1 });
  buzz(4);
}
/* maintenir = répéter (après 380 ms, toutes les 120 ms) */
function holdRepeat(btn, fn) {
  let t = null, iv = null;
  const stop = () => { clearTimeout(t); clearInterval(iv); t = iv = null; btn.classList.remove('on'); };
  btn.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    btn.classList.add('on'); fn();
    t = setTimeout(() => { iv = setInterval(fn, 120); }, 380);
  });
  ['pointerup', 'pointercancel', 'pointerleave'].forEach((ev) => btn.addEventListener(ev, stop));
  btn.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fn(); } });
  btn.addEventListener('contextmenu', (e) => e.preventDefault());
}
$$('[data-vstep]').forEach((b) => holdRepeat(b, () => volStep(+b.dataset.vstep)));

/* ================= réglages ================= */
const sensSlider = eslider($('#sens'), {
  min: 0.6, max: 3.2, step: 0.1, value: tune.sens, format: (v) => fmt(v, 1) + '×',
  onInput: (v) => { tune.sens = v; $('#sensv').textContent = fmt(v, 1) + '×'; },
  onChange: saveTune,
});
const scrollSlider = eslider($('#scroll'), {
  min: 0.5, max: 2.5, step: 0.05, value: tune.scroll, format: (v) => fmt(v, 2) + '×',
  onInput: (v) => { tune.scroll = v; $('#scrollv').textContent = fmt(v, 2) + '×'; },
  onChange: saveTune,
});
const accelSeg = bindSeg($('#accel'), (v) => { tune.accel = v; saveTune(); });
const osSeg = bindSeg($('#osSeg'), () => {});
$$('#osSeg button').forEach((b) => b.addEventListener('click', () => {
  const p = curPc();
  if (p) { p.os = b.dataset.v; p.osManual = true; savePcs(); }
  setOs(b.dataset.v);
  toast('Raccourcis ' + OS_NAMES[b.dataset.v]);
}));
const themeSeg = bindSeg($('#theme'), () => {});
$$('#theme button').forEach((b) => b.addEventListener('click', () => { tune.theme = b.dataset.v; saveTune(); applyTheme(); }));
const dockSeg = bindSeg($('#dockSeg'), () => {});
$$('#dockSeg button').forEach((b) => b.addEventListener('click', () => { tune.dock = b.dataset.v; saveTune(); applyTheme(); }));
bindSwitch($('#invert'), (on) => { tune.invert = on; saveTune(); });
bindSwitch($('#hap'), (on) => { tune.hap = on; saveTune(); if (on) buzz(10); });
bindSwitch($('#snipEnter'));
function applyTune() {
  sensSlider.set(tune.sens); scrollSlider.set(tune.scroll);
  $('#sensv').textContent = fmt(tune.sens, 1) + '×';
  $('#scrollv').textContent = fmt(tune.scroll, 2) + '×';
  accelSeg.set(tune.accel);
  showLink();
  osSeg.set(OS);
  themeSeg.set(tune.theme || 'signal');
  dockSeg.set(tune.dock || 'solid');
  setSwitch($('#invert'), tune.invert);
  setSwitch($('#hap'), tune.hap);
  setSwitch($('#autoKb'), tune.autoKb !== false);
  setSwitch($('#volKeys'), !!tune.volKeys);
  setSwitch($('#tutoSw'), tune.tutos !== false);
  try { if (window.appPrefs && appPrefs.setVolKeys) appPrefs.setVolKeys(!!tune.volKeys); } catch {}
  setSwitch($('#speakSw'), tune.speak !== false);
  setSwitch($('#leakSw'), tune.leaks !== false);
}
$('#tuneBtn').addEventListener('click', () => { applyTune(); renderPcs(); try { btPairState(); } catch {} openSheet($('#tune')); });
$('#tuneX').addEventListener('click', () => closeSheet());
$('#tuneReset').addEventListener('click', () => {
  tune = { ...TUNE_DEF }; applyTune(); saveTune(); toast('Réglages réinitialisés');
});
$('#addPc').addEventListener('click', () => { closeSheet(); openPin(); });

function renderPcs() {
  const cur = curLink();
  for (const box of [$('#pcs'), $('#pinPcs')]) {
    box.textContent = '';
    if (!pcs.length) {
      const p = document.createElement('p');
      p.className = 'pcs-empty';
      p.textContent = 'Aucun PC enregistré pour l’instant.';
      box.appendChild(p);
      continue;
    }
    pcs.forEach((p, i) => {
      const isCur = p.link === cur;
      const row = document.createElement('div');
      row.className = 'pc' + (isCur ? ' cur' : '');
      row.innerHTML = `<button class="pc-main" type="button"><span class="tile-ic"><svg aria-hidden="true"><use href="#i-monitor"/></svg></span><span class="pc-t"><b></b><small></small></span></button>
        <button class="icon-btn" type="button" aria-label="Oublier ce PC"><svg aria-hidden="true"><use href="#i-trash"/></svg></button>`;
      $('b', row).textContent = p.name || hostOf(p.link);
      $('small', row).textContent = (isCur ? (ready ? 'Connecté' : 'PC actuel') : hostOf(p.link)) + (p.os ? ', ' + OS_NAMES[p.os] : '');
      $('.pc-main', row).addEventListener('click', () => {
        if (isCur) { closeSheet(); closePin(); return; }
        saveTarget(p.link); closeSheet(); toast('Connexion à ' + (p.name || hostOf(p.link)));
      });
      $('.icon-btn', row).addEventListener('click', () => forgetPc(i));
      box.appendChild(row);
    });
  }
  $('#pinPcsWrap').hidden = !pcs.length;
}
function forgetPc(i) {
  const p = pcs[i];
  if (!p) return;
  pcs.splice(i, 1); savePcs();
  if (p.link === curLink()) {
    localStorage.removeItem('ctl_link');
    target = null; closeSocket(); clearTimeout(retryTimer);
    lastInfo = null; infoOk = null; renderInfo();
    $('#homeHost').textContent = 'Ton PC';
    setState('bad', 'Hors ligne');
    closeSheet(); openPin();
  }
  toast('PC oublié');
}

/* ================= surfaces : feuilles, palette ================= */
let sheetOpen = null;
function openSheet(el) {
  if (sheetOpen && sheetOpen !== el) sheetOpen.classList.remove('on');
  sheetOpen = el;
  el.classList.add('on');
  scrim.classList.add('on');
}
function closeSheet() {
  if (sheetOpen) sheetOpen.classList.remove('on');
  sheetOpen = null;
  if (!$('#palette').classList.contains('on')) scrim.classList.remove('on');
  if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
}
scrim.addEventListener('click', () => { closePalette(); closeSheet(); });
$$('.sheet').forEach((sh) => {
  const grab = $('.sheet-grab', sh);
  let y0 = null;
  sh.addEventListener('pointerdown', (e) => { if (e.target === grab || e.target.closest('.sheet-h')) y0 = e.clientY; });
  sh.addEventListener('pointerup', (e) => { if (y0 !== null && e.clientY - y0 > 50) closeSheet(); y0 = null; });
});

const palette = $('#palette'), palIn = $('#palIn'), palList = $('#palList');
const SCREENS = [['home', 'Console', 'i-monitor'], ['pad', 'Pavé', 'i-pad'], ['keys', 'Clavier', 'i-key'], ['screen', 'Écran du PC', 'i-cast'], ['agent', 'Agent', 'i-spark'], ['acts', 'Actions', 'i-bolt']];
function palEntries() {
  const list = [];
  for (const [v, l, i] of SCREENS) list.push({ g: 'Écrans', label: l, icon: i, go: () => goTab(v, true) });
  list.push({ g: 'Écrans', label: 'Tâches en cours', icon: 'i-grid', go: () => openTasks() });
  list.push({ g: 'Connexion', label: 'Appairer en Bluetooth', icon: 'i-bt', go: () => btPair() });
  list.push({ g: 'Connexion', label: 'Guide Tailscale : Control partout', icon: 'i-globe', go: () => openTsGuide() });
  list.push({ g: 'Jeu', label: 'Mode jeu : manette plein écran', icon: 'i-game', go: () => gameOpen() });
  list.push({ g: 'Appareils', label: 'Télés et enceintes : télécommande', icon: 'i-tv', go: () => openDevs() });
  list.push({ g: 'Clavier', label: 'Presse-papiers du PC (copies)', icon: 'i-cliphist', go: () => openClipHist() });
  list.push({ g: 'Connexion', label: 'Wi-Fi du PC : choisir le réseau', icon: 'i-wifi', go: () => openWifi() });
  if (WEB_IOS) list.push({ g: 'Connexion', label: 'Installer sur l’écran d’accueil', icon: 'i-share', go: () => openIosGuide() });
  else if (!IS_WEB) list.push({ g: 'Connexion', label: 'Installer Control sur un iPhone', icon: 'i-phone', go: () => openToIos() });
  list.push({ g: 'Connexion', label: 'Bluetooth du PC : appareils', icon: 'i-bt', go: () => openBtDev() });
  list.push({ g: 'Écrans', label: 'Réglages', icon: 'i-sliders', go: () => { applyTune(); renderPcs(); openSheet($('#tune')); } });
  for (const it of ALL) list.push({ g: it.secLabel, label: it.num ? 'Bureau ' + it.label : it.label, icon: iconOf(it), item: it, combo: it.k });
  for (const g of kgroups()) for (const k of g.keys) if (!k.ghost) list.push({ g: 'Touches', label: k.label, icon: 'i-key', key: k.k, combo: k.k });
  for (const s of snips) list.push({ g: 'Textes rapides', label: s.t.replace(/\s+/g, ' ').slice(0, 50), icon: 'i-text', snip: s });
  return list;
}
const KEYNAMES = { super: 'Super', ctrl: 'Ctrl', shift: 'Maj', alt: 'Alt', enter: 'Entrée', print: 'Impr', tab: 'Tab',
  esc: 'Échap', space: 'Espace', backspace: 'Retour', delete: 'Suppr', up: '↑', down: '↓', left: '←', right: '→',
  pgup: 'Pg préc', pgdn: 'Pg suiv', home: 'Début', end: 'Fin', insert: 'Inser', volume_up: 'Vol +', volume_down: 'Vol −',
  mute: 'Muet', play: 'Lecture', next: 'Suivant', prev: 'Précédent' };
Object.assign(KEYNAMES, { super: MODNAMES[OS].super, alt: MODNAMES[OS].alt, ctrl: MODNAMES[OS].ctrl, grave: '`', comma: ',', equal: '=', minus: '−', dot: '.' });
const keyName = (k) => KEYNAMES[k] || k.toUpperCase();
function renderPalette() {
  const q = norm(palIn.value.trim());
  palList.textContent = '';
  let entries;
  if (!q) {
    const rec = recents().map((k) => BYKEY.get(k)).filter(Boolean)
      .map((it) => ({ g: 'Récents', label: it.num ? 'Bureau ' + it.label : it.label, icon: iconOf(it), item: it }));
    entries = [...rec, ...palEntries().filter((e) => e.g === 'Écrans')];
  } else {
    const words = q.split(/\s+/);
    entries = palEntries().filter((e) => { const h = norm(e.label + ' ' + e.g); return words.every((w) => h.includes(w)); }).slice(0, 40);
  }
  if (!entries.length) {
    const p = document.createElement('p');
    p.className = 'pal-none';
    p.textContent = 'Rien ne correspond à « ' + palIn.value.trim() + ' ».';
    palList.appendChild(p);
    return;
  }
  let g = '';
  entries.forEach((e, i) => {
    if (e.g !== g) {
      g = e.g;
      const h = document.createElement('p');
      h.className = 'pal-g';
      h.textContent = g;
      palList.appendChild(h);
    }
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'pal-it' + (i === 0 && q ? ' sel' : '');
    b.setAttribute('role', 'option');
    const chips = e.combo ? '<span class="kbds" aria-hidden="true">' + e.combo.split('+').map((p) => '<kbd>' + keyName(p) + '</kbd>').join('') + '</span>' : '';
    b.innerHTML = `<svg aria-hidden="true"><use href="#${e.icon}"/></svg><span></span>${e.item && e.item.confirm ? '<small>maintenir</small>' : chips}`;
    $('span', b).textContent = e.label;
    b.addEventListener('click', () => palRun(e, b));
    palList.appendChild(b);
  });
}
function palRun(e) {
  closePalette();
  if (e.go) return e.go();
  if (e.key) return pressKey(e.key);
  if (e.snip) { if (!ready) return toast('PC hors ligne', 'bad'); sendText(e.snip.t); if (e.snip.e) setTimeout(() => send({ t: 'k', k: 'enter' }), 120); return toast('Texte envoyé'); }
  if (e.item) {
    if (e.item.confirm) { setFilter(e.item.sec); goTab('acts'); return toast('Maintiens la commande pour confirmer'); }
    run(e.item);
  }
}
function openPalette() {
  closeSheet();
  palIn.value = '';
  renderPalette();
  palette.classList.add('on');
  scrim.classList.add('on');
  setTimeout(() => palIn.focus(), 60);
}
function closePalette() {
  if (!palette.classList.contains('on')) return;
  palette.classList.remove('on');
  palIn.blur();
  if (!sheetOpen) scrim.classList.remove('on');
}
$('#paletteBtn').addEventListener('click', openPalette);
$('#palX').addEventListener('click', closePalette);
palIn.addEventListener('input', renderPalette);
palIn.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { const first = $('.pal-it', palList); if (first) first.click(); }
  if (e.key === 'Escape') closePalette();
});
palette.addEventListener('click', (e) => { if (e.target === palette) closePalette(); });

/* ================= appairage ================= */
const cam = $('#cam'), vf = $('#vf'), vfn = $('#vfn'), pinOrb = $('#pinOrb');
const VF_IDLE = vfn.innerHTML;
let stream = null, scanning = false, scanSeen = '', scanHits = 0;
function openPin() {
  closeSheet(); closePalette();
  trackReset(false);
  $('#pinClose').hidden = !target;
  $('#forget').hidden = !target;
  renderPcs();
  pin.classList.add('on');
  document.body.classList.add('pinning');
}
function closePin() {
  if (!pin.classList.contains('on')) return;
  pin.classList.remove('on');
  document.body.classList.remove('pinning');
  stopScan();
}
$('#pinClose').addEventListener('click', () => { closePin(); });
$('#connectbtn').addEventListener('click', () => pairWith($('#link').value));
$('#forget').addEventListener('click', () => {
  const i = pcs.findIndex((p) => p.link === curLink());
  if (i >= 0) forgetPc(i);
  else {
    localStorage.removeItem('ctl_link');
    target = null; closeSocket();
    setState('bad', 'Hors ligne');
  }
  $('#pinClose').hidden = true; $('#forget').hidden = true;
});
/* 10.59 : le lecteur de QR (250 Ko) n'est chargé qu'au premier scan, pendant que la caméra s'ouvre */
let qrLoading = null;
function loadQr() {
  if (typeof window.jsQR === 'function') return Promise.resolve();
  if (!qrLoading) {
    qrLoading = new Promise((ok, ko) => {
      const s = document.createElement('script');
      s.src = 'qr.js?v=93';
      s.onload = () => ok();
      s.onerror = () => { qrLoading = null; ko(new Error('qr')); };
      document.head.appendChild(s);
    });
  }
  return qrLoading;
}
async function scan() {
  if (scanning) { stopScan(); return; }
  const qrReady = loadQr();
  qrReady.catch(() => {});
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } }
    });
  } catch { pinNote('Caméra refusée. Autorise-la dans les réglages Android de Control, ou colle le lien ci-dessous.'); toast('Caméra refusée', 'bad'); return; }
  try { await qrReady; } catch {
    try { stream.getTracks().forEach((tr) => tr.stop()); } catch {}
    stream = null;
    toast('Scanner indisponible, colle le lien', 'bad');
    return;
  }
  cam.srcObject = stream;
  vf.classList.add('scan');
  try { await cam.play(); } catch {}
  scanning = true;
  scanSeen = ''; scanHits = 0;
  $('#scanbtn').textContent = 'Arrêter le scan';
  vfn.textContent = 'Place le code dans le cadre.';
  const c = document.createElement('canvas');
  const ctx = c.getContext('2d', { willReadFrequently: true });
  const tick = () => {
    if (!scanning) return;
    if (cam.readyState === cam.HAVE_ENOUGH_DATA) {
      c.width = cam.videoWidth; c.height = cam.videoHeight;
      ctx.drawImage(cam, 0, 0, c.width, c.height);
      const d = ctx.getImageData(0, 0, c.width, c.height);
      const code = window.jsQR(d.data, d.width, d.height, { inversionAttempts: 'attemptBoth' });
      if (code && code.data) {
        const raw = code.data.trim();
        if (!parseAny(raw)) {
          vfn.textContent = 'Code illisible, rapproche le téléphone.';
          scanSeen = ''; scanHits = 0;
        } else if (raw === scanSeen) {
          scanHits += 1;
          if (scanHits >= 2) {
            stopScan();
            pairWith(raw);
            return;
          }
          vfn.textContent = 'Code lu, tiens-le encore…';
        } else {
          scanSeen = raw; scanHits = 1;
          vfn.textContent = 'Code lu, tiens-le encore…';
        }
      }
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
function stopScan() {
  scanning = false;
  vf.classList.remove('scan');
  $('#scanbtn').textContent = 'Scanner le QR code';
  vfn.innerHTML = VF_IDLE;
  if (stream) stream.getTracks().forEach((t) => t.stop());
  stream = null;
}
$('#scanbtn').addEventListener('click', scan);

/* ================= trouver le PC ================= */
/* Trois chemins mènent au PC : le QR, le lien collé, et la recherche sur le réseau
   (réponse UDP du serveur, ou balayage TCP de /healthz qui ne livre aucun secret).
   Chaque lien candidat est essayé en parallèle ; le premier qui ouvre le WebSocket gagne. */
const PORT = 8765;
const linkFor = (host, token) => `http://${host}:${PORT}/?k=${token}`;
function pinNote(t) { vfn.textContent = t; }
/* suivi d'appairage : réseau du téléphone -> PC trouvé -> clé acceptée */
function trackReset(show) {
  const tr = $('#track');
  tr.hidden = !show;
  $$('li', tr).forEach((li) => { li.className = ''; $('small', li).textContent = ''; });
}
function track(step, state, detail) {
  const li = $(`#track li[data-step="${step}"]`);
  if (!li) return;
  li.className = state || '';
  if (detail !== undefined) $('small', li).textContent = detail;
}
window.appCameraDenied = () => pinNote('Caméra refusée. Autorise-la dans les réglages Android de Control, ou colle le lien ci-dessous.');

function probe(link, ms = 4000) {
  const t = parseAny(link);
  if (!t) return Promise.resolve(false);
  return new Promise((resolve) => {
    let done = false, sock;
    const end = (ok) => { if (done) return; done = true; clearTimeout(timer); try { sock.onopen = sock.onclose = sock.onerror = null; sock.close(); } catch {} resolve(ok); };
    const timer = setTimeout(() => end(false), ms);
    try { sock = new WebSocket(t.ws); } catch { return end(false); }
    sock.onopen = () => end(true);
    sock.onerror = () => end(false);
    sock.onclose = () => end(false);
  });
}
function firstOk(links) {
  return new Promise((resolve) => {
    if (!links.length) return resolve(null);
    let left = links.length;
    links.forEach((l) => probe(l).then((ok) => {
      if (ok) { resolve(l); resolve = () => {}; }
      else if (--left === 0) resolve(null);
    }));
  });
}

const checks = new Map();
window.appCheckEvent = (id, res) => { const f = checks.get(id); checks.delete(id); if (f) f(res); };
function checkLink(link) {
  const t = parseAny(link);
  if (!t || !window.appDisc || !window.appDisc.check) return Promise.resolve('unknown');
  return new Promise((resolve) => {
    const id = 'c' + Math.random().toString(36).slice(2, 8);
    checks.set(id, resolve);
    setTimeout(() => { if (checks.has(id)) { checks.delete(id); resolve('unreachable'); } }, 8000);
    window.appDisc.check(id, t.http, t.token);
  });
}

let pendingDisc = null;
window.appDiscoverEvent = (json) => {
  let r = {};
  try { r = JSON.parse(json) || {}; } catch {}
  if (Array.isArray(r)) r = { urls: r };          // ancien format (8.x)
  const f = pendingDisc; pendingDisc = null;
  if (f) f({ urls: r.urls || [], hosts: r.hosts || [], nets: r.nets || [] });
};
function scanNetwork() {
  if (!window.appDisc) return Promise.resolve(null);
  return new Promise((resolve) => {
    pendingDisc = resolve;
    try { window.appDisc.discover(); } catch { pendingDisc = null; return resolve(null); }
    setTimeout(() => { if (pendingDisc === resolve) { pendingDisc = null; resolve({ urls: [], hosts: [], nets: [] }); } }, 9000);
  });
}
function knownTokens(prefer) {
  const out = [];
  if (prefer) out.push(prefer);
  if (target) out.push(target.token);
  for (const p of pcs) { const t = parseAny(p.link); if (t) out.push(t.token); }
  return [...new Set(out)];
}

let finding = false, lastHeal = 0;
/* mode : 'pair' (écran d'appairage), 'heal' (automatique, silencieux), 'manual' (bouton de la console) */
async function findPc(mode, preferToken) {
  if (finding) return false;
  if (!window.appDisc) {
    if (mode !== 'heal') { toast('Recherche indisponible ici, scanne le QR', 'bad'); pinNote('Recherche indisponible : scanne le QR ou colle le lien.'); }
    return false;
  }
  finding = true;
  pinOrb.classList.add('think');
  $('#findbtn').textContent = 'Recherche sur le réseau…';
  const tracked = mode === 'pair';
  if (mode !== 'pair') setState('', 'Recherche du PC…');
  else { pinNote('Recherche du PC sur le réseau…'); trackReset(true); track('net', 'run', 'lecture des réseaux du téléphone'); }
  const r = await scanNetwork();
  if (tracked) {
    const nets = r && r.nets ? r.nets : [];
    track('net', nets.length ? 'ok' : 'bad', nets.length ? nets.join(', ') : 'aucun Wi-Fi actif');
    const seen = [...new Set([...(r ? r.hosts : []), ...(r ? r.urls : []).map(hostOf)])];
    track('pc', seen.length ? 'ok' : 'bad', seen.length ? 'trouvé à ' + seen[0] : 'aucun PC ne répond');
    if (seen.length) track('key', 'run', 'essai de la clé');
  }
  const tokens = knownTokens(preferToken);
  const sameToken = mode === 'heal' && target ? target.token : null;
  let links = [];
  for (const u of (r ? r.urls : [])) {
    const t = parseAny(u);
    if (t && (!sameToken || t.token === sameToken)) links.push(u);
  }
  for (const h of (r ? r.hosts : [])) for (const tk of (sameToken ? [sameToken] : tokens)) links.push(linkFor(h, tk));
  for (const tk of (sameToken ? [sameToken] : tokens)) links.unshift(linkFor('127.0.0.1', tk));
  for (const p of pcs) {                       // toutes les adresses connues du PC (maison, Tailscale…)
    const t = parseAny(p.link);
    if (!t || (sameToken && t.token !== sameToken)) continue;
    for (const ad of p.addrs || []) links.push(linkFor(ad, t.token));
  }
  links = [...new Map(links.map((l) => [parseAny(l).ws, l])).values()];
  const win = await firstOk(links);
  finding = false;
  pinOrb.classList.remove('think');
  $('#findbtn').textContent = 'Rechercher le PC';
  if (tracked) {
    const anyPc = r && (r.hosts.length || r.urls.length);
    if (win) track('key', 'ok', 'connecté à ' + hostOf(win));
    else if (anyPc) track('key', 'bad', 'inconnue : scanne le QR du PC');
  }
  if (win) {
    const moved = target && hostOf(win) !== hostOf(curLink());
    saveTarget(win);
    toast(mode === 'pair' ? 'PC appairé' : moved ? 'PC retrouvé à ' + hostOf(win) : 'PC retrouvé');
    return true;
  }
  const pcBt = curPc() && curPc().bt;
  if (mode !== 'pair' && pcBt && target && !target.bt && window.appBt) {
    saveTarget(btLinkFor(pcBt, target.token));
    toast('Wi-Fi injoignable : passage en Bluetooth');
    return true;
  }
  const hosts = r ? r.hosts : [];
  const nets = r && r.nets && r.nets.length ? r.nets.join(', ') : 'aucun réseau Wi-Fi';
  if (hosts.length) {
    // le PC est là, mais aucune clé connue n'est acceptée (première fois, ou clé changée)
    const msg = 'PC trouvé à ' + hosts[0] + ', mais il faut sa clé : sur le PC, lance phone-remote qr et scanne le code.';
    if (mode === 'pair') { pinNote(msg); toast('Scanne le QR pour finir', 'bad'); }
    else if (mode === 'manual') { toast('Clé du PC refusée : rescanne le QR', 'bad'); openPin(); pinNote(msg); }
  } else if (mode === 'pair') {
    pinNote('Aucun PC trouvé (téléphone sur ' + nets + '). Vérifie que le PC est sur le même Wi-Fi et que phone-remote tourne.');
    toast('Aucun PC trouvé', 'bad');
  } else if (mode === 'manual') {
    toast('PC introuvable sur ce réseau', 'bad');
  }
  if (mode !== 'pair' && !ready && target) setState('bad', 'Hors ligne');
  return false;
}
function maybeHeal() {
  // Deux échecs de suite : le PC a peut-être changé d'adresse (un point d'accès Android
  // change de plage à chaque activation). On le cherche avec la clé déjà connue.
  if (fails < 2 || finding || !target || !window.appDisc) return;
  if (Date.now() - lastHeal < 25000) return;
  lastHeal = Date.now();
  findPc('heal');
}

async function pairWith(raw) {
  const link = (raw || '').trim();
  const t = parseAny(link);
  if (!t) { toast('Lien invalide : il doit contenir ?k=', 'bad'); pinNote('Ce lien ne contient pas de clé (?k=…). Recopie-le depuis phone-remote url.'); return; }
  if (t.bt) { saveTarget(link); toast('Connexion Bluetooth…'); return; }
  const host = hostOf(link);
  pinNote('Connexion à ' + host + '…');
  trackReset(true);
  track('net', 'ok', 'lien du QR ou collé');
  track('pc', 'run', 'essai de ' + host);
  if (await probe(link)) { track('pc', 'ok', 'à ' + host); track('key', 'ok', 'connecté'); saveTarget(link); toast('PC appairé'); return; }
  const why = await checkLink(link);
  if (why === 'badtoken') track('pc', 'ok', 'à ' + host), track('key', 'bad', 'refusée : rescanne le QR');
  else if (why !== 'ok') track('pc', 'bad', 'ne répond pas à ' + host);
  if (why === 'badtoken') {
    pinNote('Le PC à ' + host + ' refuse cette clé : elle a changé. Sur le PC, relance phone-remote qr puis rescanne.');
    toast('Clé refusée par le PC', 'bad');
    return;
  }
  if (why === 'ok') { saveTarget(link); return; }      // HTTP passe, le WebSocket suivra
  // Injoignable à cette adresse : c'est souvent une adresse périmée. On cherche le PC avec cette clé.
  pinNote('Le PC ne répond pas à ' + host + '. Je le cherche sur le réseau…');
  const ok = await findPc('pair', t.token);
  if (!ok && !$('#vfn').textContent.startsWith('PC trouvé')) {
    pinNote('Le PC ne répond pas à ' + host + ' et reste introuvable. Le téléphone et le PC doivent être sur le même Wi-Fi.');
  }
}
$('#findbtn').addEventListener('click', () => findPc('pair'));


/* ================= lien : câble USB, Wi-Fi, Bluetooth ================= */
setInterval(async () => {
  // le câble USB est le plus rapide : on y passe dès qu'il répond
  if (!ready || !target || transportOf(curLink()) === 'usb' || document.visibilityState !== 'visible' || finding) return;
  const usb = linkFor('127.0.0.1', target.token);
  if (await probe(usb, 1200)) { saveTarget(usb); toast('Câble USB détecté : connexion directe'); }
}, 6000);
const linkSeg = bindSeg($('#linkSeg'), () => {});
function showLink() { linkSeg.set(transportOf(curLink())); }
const LINK_NOTE = $('#linkNote').textContent;
let linkBusy = false;
$$('#linkSeg button').forEach((b) => b.addEventListener('click', async () => {
  if (!target) { showLink(); return toast('Aucun PC appairé', 'bad'); }
  const want = b.dataset.v, tok = target.token, p = curPc();
  if (want === transportOf(curLink()) && ready) return;          // déjà sur ce lien, et relié
  if (linkBusy) { showLink(); return toast('Changement de lien en cours…'); }
  linkBusy = true;
  const note = $('#linkNote');
  note.textContent = LINK_NOTE;
  try {
    if (want === 'usb') {
      toast('Câble USB : vérification…');
      const usb = linkFor('127.0.0.1', tok);
      if (await probe(usb, 2000)) { saveTarget(usb); toast('Lié par le câble USB'); }
      else {
        toast('Câble USB non détecté', 'bad');
        note.textContent = 'Branche le téléphone au PC avec un câble, active le débogage USB et accepte « Toujours autoriser cet ordinateur ». Le PC prépare le lien tout seul en quelques secondes.';
      }
    } else if (want === 'remote') {
      // données mobiles : la seule route vers le PC est son adresse Tailscale (100.64.0.0/10)
      const ts = ((p && p.addrs) || []).filter((a) => TS_RE.test(a));
      if (!ts.length) {
        toast('Adresse Tailscale du PC encore inconnue', 'bad');
        note.textContent = 'Connecte-toi une fois au PC en Wi-Fi ou par câble : l’appli apprend alors son adresse Tailscale.';
      } else {
        toast('Données mobiles : passage par Tailscale…');
        const ok = await firstOk(ts.map((a) => linkFor(a, tok)));
        if (ok) { saveTarget(ok); toast('Lié en données mobiles (Tailscale)'); }
        else {
          toast('PC injoignable par Tailscale', 'bad');
          note.textContent = 'Active Tailscale sur le téléphone (appli Tailscale, même compte que le PC), puis réessaie. Ça marche en 4G/5G, sans Wi-Fi.';
        }
      }
    } else if (want === 'bt') {
      if (!p || !p.bt) { toast('Bluetooth du PC encore inconnu', 'bad'); note.textContent = 'Connecte-toi une fois en Wi-Fi ou par câble (l’app apprend alors l’adresse Bluetooth), ou scanne le QR de « phone-remote bt ».'; }
      else { saveTarget(btLinkFor(p.bt, tok)); toast('Connexion Bluetooth…'); }
    } else {
      // Wi-Fi : les adresses réseau local connues du PC, puis la recherche sur le réseau du téléphone
      toast('Recherche du PC sur le Wi-Fi…');
      try { if (ready) send({ t: 'wifi', op: 'list' }); } catch {}         // pour nommer le réseau du PC en cas d'échec
      const local = (h) => h && h !== '127.0.0.1' && !TS_RE.test(h);
      const known = [...new Set(((p && p.addrs) || []).filter(local))];
      let ok = await firstOk(known.map((a) => linkFor(a, tok)));
      if (!ok && window.appDisc && !finding) {
        finding = true;
        let r = null;
        try { r = await scanNetwork(); } finally { finding = false; }
        const cand = [];
        for (const u of (r ? r.urls : [])) { const t = parseAny(u); if (t && t.token === tok && local(hostOf(u))) cand.push(linkFor(hostOf(u), tok)); }
        for (const h of (r ? r.hosts : [])) if (local(h)) cand.push(linkFor(h, tok));
        ok = await firstOk([...new Set(cand)]);
      }
      if (ok) { saveTarget(ok); toast('Lié en Wi-Fi (' + hostOf(ok) + ')'); }
      else {
        toast('PC injoignable en Wi-Fi', 'bad');
        const net = wifiData && wifiData.cur ? ' (« ' + wifiData.cur + ' »)' : '';
        note.textContent = 'Le téléphone doit être sur le même Wi-Fi que le PC' + net + '. Sinon, choisis « Mobile » (Tailscale) ou « Bluetooth ».';
      }
    }
  } finally {
    linkBusy = false;
    showLink();
  }
}));


/* ================= écran du PC en direct, caméra du PC ================= */
const shot = $('#shot'), shotMsg = $('#shotMsg'), shotWrap = $('#shotWrap'), shotView = $('#view-screen');
let shotOn = false, shotPaused = false, shotW = 720, shotT0 = 0, shotTimer = null, shotTimes = [];
const shotPref = (() => { try { return JSON.parse(localStorage.getItem('ctl_shot') || '{}'); } catch { return {}; } })();
let shotSrc = shotPref.src === 'cam' ? 'cam' : 'screen';
let shotRate = [4, 30, 60].includes(+shotPref.fps) ? +shotPref.fps : 30;   // images/s voulues pour l'écran
const shotRot = { screen: +shotPref.rs || 0, cam: +shotPref.rc || 0 };
function saveShot() {
  localStorage.setItem('ctl_shot', JSON.stringify({ src: shotSrc, rs: shotRot.screen % 360, rc: shotRot.cam % 360, tip: shotPref.tip, fps: shotRate }));
}
function shotSay(t) { shotMsg.textContent = t; shotMsg.hidden = false; }

/* visionneuse : rotation par quarts de tour, zoom à deux doigts autour du point pincé, déplacement */
const vw = { rot: shotRot[shotSrc], z: 1, x: 0, y: 0, fit: 1, iw: 0, ih: 0 };
const vwSide = () => Math.round(vw.rot / 90) % 2 !== 0;
function vwLayout(anim) {
  // pendant le chargement de l'image suivante naturalWidth vaut 0 : on garde la taille connue
  const iw = shot.naturalWidth || vw.iw, ih = shot.naturalHeight || vw.ih, W = shotWrap.clientWidth, H = shotWrap.clientHeight;
  if (!iw || !ih || !W || !H) return;
  const s = vwSide();
  vw.iw = iw; vw.ih = ih; vw.fit = Math.min(W / (s ? ih : iw), H / (s ? iw : ih));
  shotWrap.classList.toggle('anim', !!anim);
  shot.style.width = (iw * vw.fit).toFixed(1) + 'px';
  shot.style.height = (ih * vw.fit).toFixed(1) + 'px';
  vwApply(anim);
}
function vwApply(anim) {
  const W = shotWrap.clientWidth, H = shotWrap.clientHeight, s = vwSide();
  const dw = (s ? vw.ih : vw.iw) * vw.fit * vw.z, dh = (s ? vw.iw : vw.ih) * vw.fit * vw.z;
  const mx = Math.max(0, (dw - W) / 2), my = Math.max(0, (dh - H) / 2);
  vw.x = Math.max(-mx, Math.min(mx, vw.x));
  vw.y = Math.max(-my, Math.min(my, vw.y));
  shotWrap.classList.toggle('anim', !!anim);
  shot.style.transform = `translate(-50%,-50%) translate(${vw.x.toFixed(1)}px,${vw.y.toFixed(1)}px) scale(${vw.z.toFixed(3)}) rotate(${vw.rot}deg)`;
  const zoomed = vw.z > 1.04, zb = $('#shotZoom');
  zb.hidden = !zoomed;
  if (zoomed) $('span', zb).textContent = fmt(vw.z, 1) + '×';
  shotWrap.classList.toggle('zoomed', zoomed);
}
function vwRel(p) {
  const r = shotWrap.getBoundingClientRect();
  return { x: p.x - r.left - r.width / 2, y: p.y - r.top - r.height / 2 };
}
function vwZoomAt(p, z, anim) {
  z = Math.max(1, Math.min(8, z));
  const k = z / vw.z;
  vw.x = p.x - (p.x - vw.x) * k;
  vw.y = p.y - (p.y - vw.y) * k;
  vw.z = z;
  if (z === 1) vw.x = vw.y = 0;
  vwApply(anim);
}
function vwReset(anim) { vw.z = 1; vw.x = vw.y = 0; vwApply(anim); }
function shotTipDone() {
  if (shotPref.tip) return;
  shotPref.tip = 1; saveShot();
  $('#shotHint').classList.add('gone');
}
if (shotPref.tip) $('#shotHint').classList.add('gone');

const vwPtrs = new Map();
let vwG = null, vwMoved = false, vwMulti = false, tapAt = 0, tapP = null, tapTimer = null;
function vwStart() {
  const ps = [...vwPtrs.values()].map(vwRel);
  if (ps.length >= 2) {
    const [a, b] = ps;
    vwG = { two: true, d: Math.hypot(b.x - a.x, b.y - a.y) || 1, m: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, z: vw.z, x: vw.x, y: vw.y };
  } else if (ps.length === 1) {
    vwG = { two: false, p: ps[0], x: vw.x, y: vw.y };
  } else vwG = null;
}
shotWrap.addEventListener('pointerdown', (e) => {
  if (e.target.closest('#shotZoom,#shotOrb,#shotCap')) return;
  if (!vwPtrs.size) { vwMoved = false; vwMulti = false; }
  try { shotWrap.setPointerCapture(e.pointerId); } catch {}
  vwPtrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (vwPtrs.size > 1) vwMulti = true;
  shotWrap.classList.remove('anim');
  vwStart();
});
shotWrap.addEventListener('pointermove', (e) => {
  if (!vwPtrs.has(e.pointerId)) return;
  vwPtrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (!vwG) return;
  const ps = [...vwPtrs.values()].map(vwRel);
  if (vwG.two && ps.length >= 2) {
    const [a, b] = ps, m = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    const z = Math.max(1, Math.min(8, vwG.z * Math.hypot(b.x - a.x, b.y - a.y) / vwG.d)), k = z / vwG.z;
    vw.z = z;
    vw.x = m.x - (vwG.m.x - vwG.x) * k;
    vw.y = m.y - (vwG.m.y - vwG.y) * k;
    vwMoved = true;
    vwApply(false);
  } else if (!vwG.two && ps.length) {
    const dx = ps[0].x - vwG.p.x, dy = ps[0].y - vwG.p.y;
    if (Math.hypot(dx, dy) > 9) vwMoved = true;
    if (vw.z > 1) { vw.x = vwG.x + dx; vw.y = vwG.y + dy; vwApply(false); }
  }
});
function vwEnd(e) {
  if (!vwPtrs.has(e.pointerId)) return;
  const last = vwRel({ x: e.clientX, y: e.clientY });
  vwPtrs.delete(e.pointerId);
  if (vwPtrs.size) { vwStart(); return; }
  const g = vwG;
  vwG = null;
  if (vw.z < 1.04 && vw.z !== 1) vwReset(true);
  if (vwMulti || (g && g.two)) shotTipDone();
  if (e.type === 'pointerup' && !vwMoved && !vwMulti) vwTap(last);
}
shotWrap.addEventListener('pointerup', vwEnd);
shotWrap.addEventListener('pointercancel', vwEnd);
function vwTap(p) {
  const now = performance.now();
  if (tapP && now - tapAt < 300 && Math.hypot(p.x - tapP.x, p.y - tapP.y) < 40) {
    clearTimeout(tapTimer); tapP = null;
    if (vw.z > 1.04) vwReset(true); else vwZoomAt(p, 2.5, true);
    shotTipDone();
    buzz(6);
    return;
  }
  tapAt = now; tapP = p;
  clearTimeout(tapTimer);
  tapTimer = setTimeout(() => { tapP = null; shotView.classList.toggle('full'); }, 300);
}
shotWrap.addEventListener('wheel', (e) => {
  e.preventDefault();
  shotWrap.classList.remove('anim');
  vwZoomAt(vwRel({ x: e.clientX, y: e.clientY }), vw.z * Math.exp(-e.deltaY * 0.0015), false);
}, { passive: false });
$('#shotZoom').addEventListener('click', (e) => { e.stopPropagation(); vwReset(true); buzz(5); });
$('#shotRot').addEventListener('click', () => {
  vw.rot += 90; shotRot[shotSrc] = vw.rot; saveShot();
  vw.z = 1; vw.x = vw.y = 0;
  vwLayout(true);
  const ic = $('#shotRot svg');
  ic.classList.remove('turn'); void ic.getBoundingClientRect(); ic.classList.add('turn');
  buzz(6);
});
try { new ResizeObserver(() => vwLayout(true)).observe(shotWrap); } catch {}

function shotNext() {
  clearTimeout(shotTimer);
  if (!shotOn || shotPaused) return;
  if (capRecOn) return;                           // la caméra du PC enregistre : on ne la relit pas
  if (!target || !ready) { shotSay('PC hors ligne.'); shotTimer = setTimeout(shotNext, 1000); return; }
  if (target.bt) { shotSay('Aperçu indisponible en Bluetooth : passe par le Wi-Fi ou le câble USB.'); return; }
  if (shotSrc === 'screen' && shotRate > 4 && !noStream) { if (!streamCtl) streamStart(); return; }
  shotT0 = performance.now();
  const path = shotSrc === 'cam' ? 'cam.jpg' : 'shot.jpg';
  shot.src = `${target.http}/${path}?k=${encodeURIComponent(target.token)}&w=${shotW}&t=${Date.now()}`;
}
shot.addEventListener('load', () => {
  shotMsg.hidden = true;
  shotWrap.classList.remove('swap');
  if (shot.naturalWidth && (shot.naturalWidth !== vw.iw || shot.naturalHeight !== vw.ih)) vwLayout(false);
  const now = performance.now();
  shotTimes.push(now); if (shotTimes.length > (streamCtl ? 30 : 6)) shotTimes.shift();
  if (shotTimes.length > 1) $('#shotFps').textContent = fmt((shotTimes.length - 1) * 1000 / (now - shotTimes[0]), streamCtl ? 0 : 1) + ' img/s';
  if (streamCtl) { streamShown(); return; }
  // la caméra attend elle-même l'image suivante côté PC : on peut redemander tout de suite
  shotTimer = setTimeout(shotNext, shotSrc === 'cam' ? 0 : 40);
});
shot.addEventListener('error', () => {
  if (!shotOn) return;
  if (streamCtl) { streamShown(); return; }            // une image du flux illisible : on passe à la suivante
  shotSay(shotSrc === 'cam'
    ? 'La caméra du PC ne répond pas : prise par une autre appli, absente, ou serveur du PC pas à jour. Nouvel essai…'
    : 'Le PC ne renvoie pas d’image (serveur à jour ?). Nouvel essai…');
  shotTimer = setTimeout(shotNext, shotSrc === 'cam' ? 2500 : 1500);
});
function screenLoop(on) {
  shotOn = on; shotTimes = [];
  try { if (window.appPrefs && appPrefs.setPip) appPrefs.setPip(!!on); } catch {}
  if (on) { try { paintCap(); } catch {} shotNext(); }
  else {
    clearTimeout(shotTimer); streamStop();
    try { fpsMenuShow(false); } catch {}
    if (capRecOn) { capRecOn = false; send({ t: 'cam-rec', op: 'stop' }); try { paintCapRec(); } catch {} }
  }
}

/* 10.48 : aperçu en direct à 30 ou 60 images/s. Le PC envoie un flux continu d'images JPEG ; l'appli le lit
   elle-même pour toujours afficher la plus récente (une image qui arrive pendant qu'une autre se dessine
   remplace l'attente : jamais de retard qui s'accumule) et compter les vraies images par seconde. */
var streamCtl = null, streamUrl = null, streamPrev = null, streamPending = null, streamBusy = false, noStream = false;
function streamStop() {
  if (streamCtl) { try { streamCtl.abort(); } catch {} }
  streamCtl = null; streamPending = null; streamBusy = false;
}
function crlf2(b) {
  for (let i = b.indexOf(13); i >= 0 && i + 3 < b.length && i < 400; i = b.indexOf(13, i + 1)) {
    if (b[i + 1] === 10 && b[i + 2] === 13 && b[i + 3] === 10) return i;
  }
  return -1;
}
async function streamStart() {
  streamStop();
  const ctl = new AbortController();
  streamCtl = ctl;
  shotTimes = [];
  const url = `${target.http}/stream.mjpg?k=${encodeURIComponent(target.token)}&w=${shotW}&fps=${shotRate}&t=${Date.now()}`;
  let resp = null;
  try { resp = await fetch(url, { signal: ctl.signal, cache: 'no-store' }); } catch {}
  if (streamCtl !== ctl) return;
  if (!resp || !resp.ok || !resp.body) return streamFail(ctl, resp ? resp.status : 0);
  const rd = resp.body.getReader(), dec = new TextDecoder();
  // 10.60 : un tampon qui grandit au besoin et se vide par décalage, au lieu de tout recopier à chaque morceau reçu
  let cap = 1 << 18, buf = new Uint8Array(cap), len = 0;
  const drop = (k) => { buf.copyWithin(0, k, len); len -= k; };
  try {
    for (;;) {
      const { value, done } = await rd.read();
      if (done || streamCtl !== ctl) break;
      if (len + value.length > cap) {
        while (len + value.length > cap) cap *= 2;
        const nb = new Uint8Array(cap); nb.set(buf.subarray(0, len)); buf = nb;
      }
      buf.set(value, len); len += value.length;
      for (;;) {
        const view = buf.subarray(0, len);
        const he = crlf2(view);
        if (he < 0) { if (len > 400) len = 0; break; }
        const m = /Content-Length:\s*(\d+)/i.exec(dec.decode(view.subarray(0, he)));
        if (!m) { drop(he + 4); continue; }
        const st = he + 4, n = +m[1];
        if (len < st + n + 2) break;
        streamShow(view.subarray(st, st + n));
        drop(st + n + 2);
      }
    }
  } catch {}
  if (streamCtl === ctl) streamFail(ctl, -1);
}
function streamShow(bytes) {
  if (streamBusy) { streamPending = bytes.slice(); return; }  // on gardera la plus récente (copie : le tampon est réutilisé)
  streamBusy = true;
  const u = URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' }));
  // 10.61 : l'image est décodée AVANT de remplacer la précédente (qui reste affichée jusque-là) : plus de cadre vide
  // entre deux images. Le décodage de la suivante démarre dès l'échange, sans attendre l'affichage : 60 img/s tenus.
  const im = new Image();
  im.src = u;
  const next = () => {
    streamBusy = false;
    if (streamPending) { const q = streamPending; streamPending = null; streamShow(q); }
  };
  const swap = () => {
    if (!streamCtl) { URL.revokeObjectURL(u); streamBusy = false; return; }
    if (streamPrev) URL.revokeObjectURL(streamPrev);          // l'avant-dernière : plus affichée nulle part
    streamPrev = streamUrl; streamUrl = u; shot.src = u;
    next();
  };
  const fail = () => { URL.revokeObjectURL(u); next(); };
  if (im.decode) im.decode().then(swap, fail); else { im.onload = swap; im.onerror = fail; }
}
function streamShown() { /* le décodage suivant n'attend plus l'affichage : rien à faire ici */ }
function streamFail(ctl, status) {
  if (streamCtl !== ctl) return;
  streamStop();
  if (!shotOn || shotPaused) return;
  if (status === 404) {
    // serveur du PC trop ancien (ou Windows / macOS) : on garde l'aperçu image par image
    noStream = true;
    toast('Ce PC envoie au plus 4 images/s : mets à jour son serveur pour 30 ou 60.');
    shotNext();
    return;
  }
  if (status === 503) shotSay('Le PC ne peut pas envoyer de flux (wf-recorder absent ?). Nouvel essai…');
  shotTimer = setTimeout(shotNext, 1500);
}
// 10.50 : le choix tient dans l'indicateur « 30 img/s » : un toucher ouvre un petit menu
const fpsMenu = $('#fpsMenu'), fpsBtn = $('#shotFpsBtn');
function markRate() { $$('#fpsMenu button').forEach((b) => b.setAttribute('aria-checked', String(+b.dataset.v === shotRate))); }
function fpsMenuShow(on) { fpsMenu.hidden = !on; fpsBtn.setAttribute('aria-expanded', String(on)); }
function setRate(v) {
  shotRate = v; saveShot(); markRate();
  noStream = false; shotTimes = []; $('#shotFps').textContent = '–';
  streamStop();
  if (shotOn && !shotPaused) shotNext();
}
fpsBtn.addEventListener('click', (e) => { e.stopPropagation(); if (shotSrc === 'cam') return; fpsMenuShow(fpsMenu.hidden); buzz(5); });
$$('#fpsMenu button').forEach((b) => b.addEventListener('click', (e) => {
  e.stopPropagation(); fpsMenuShow(false); buzz(6);
  if (+b.dataset.v !== shotRate) setRate(+b.dataset.v);
}));
document.addEventListener('pointerdown', (e) => { if (!fpsMenu.hidden && !e.target.closest('.fps-wrap')) fpsMenuShow(false); });
markRate();
$('#shotPause').addEventListener('click', () => {
  shotPaused = !shotPaused;
  $('#shotPause').setAttribute('aria-pressed', String(shotPaused));
  $('#shotPause span').textContent = shotPaused ? 'Reprendre' : 'Pause';
  if (shotPaused) streamStop(); else shotNext();
});
const shotQ = bindSeg($('#shotQ'), () => {});
$$('#shotQ button').forEach((b) => b.addEventListener('click', () => {
  shotW = +b.dataset.v; shotTimes = [];
  if (streamCtl) { streamStop(); shotNext(); }                // le flux repart à la nouvelle largeur
}));
shotQ.set(String(shotW));
function showSrc() {
  shotView.classList.toggle('cam', shotSrc === 'cam');
  shot.alt = shotSrc === 'cam' ? 'Caméra du PC en direct' : 'Écran du PC en direct';
  $('#shotTag span').textContent = shotSrc === 'cam' ? 'Caméra du PC' : 'Écran du PC';
  try { paintCap(); } catch {}
}
const shotSrcSeg = bindSeg($('#shotSrc'), () => {});
$$('#shotSrc button').forEach((b) => b.addEventListener('click', () => {
  const s = b.dataset.v === 'cam' ? 'cam' : 'screen';
  if (s === shotSrc) return;
  shotSrc = s; saveShot(); showSrc();
  streamStop();
  fpsBtn.classList.toggle('cam', s === 'cam'); fpsMenuShow(false);
  shotTimes = []; $('#shotFps').textContent = '–';
  vw.rot = shotRot[s]; vw.z = 1; vw.x = vw.y = 0; vw.iw = 0;
  shotWrap.classList.add('swap');
  shotSay(s === 'cam' ? 'Ouverture de la caméra du PC…' : 'Connexion à l’écran du PC…');
  if (shotOn) shotNext();
}));
shotSrcSeg.set(shotSrc);
showSrc();
fpsBtn.classList.toggle('cam', shotSrc === 'cam');

/* ================= agent : demandes en langage courant, exécutées par l'agent du PC ================= */
const agentLog = $('#agentLog');
const AGENT_KEY = 'ctl_agent';
let agentRun = null, agentHist = store.get(AGENT_KEY, []).slice(-12);
const SUGG = ['Mets du R&B sur YouTube', 'Ouvre YouTube', 'Mets le volume à 30 %', 'Ouvre un terminal', 'Va sur le bureau 2'];
function agentEntry(h) {
  const me = document.createElement('p'); me.className = 'bub me'; me.textContent = h.q; agentLog.appendChild(me);
  // réponse de l'agent : la mini-mascotte à gauche, la bulle à contour irisé à droite
  const row = document.createElement('div'); row.className = 'bot-row';
  const box = document.createElement('div'); box.className = 'bub bot' + (h.run ? ' run' : '') + (h.ok === false ? ' bad' : '');
  if (h.who) box.dataset.who = h.who;
  box.innerHTML = '<div class="steps"></div><p class="ans"></p>';
  for (const c of h.steps || []) { const s = document.createElement('code'); s.textContent = c; box.firstChild.appendChild(s); }
  if (h.a) box.lastChild.textContent = h.a;
  else box.lastChild.innerHTML = '<span class="typing" aria-label="L’agent réfléchit"><i></i><i></i><i></i></span>';
  row.appendChild(box);
  agentLog.appendChild(row);
  return box;
}
function renderAgent() {
  agentLog.textContent = '';
  if (!agentHist.length) {
    const p = document.createElement('p'); p.className = 'agent-empty';
    p.textContent = 'Exemples : « Va sur YouTube et mets un son R&B », « Ouvre mes mails », « Mets le volume à 30 % ».';
    agentLog.appendChild(p);
  }
  agentHist.forEach((h) => { h.el = agentEntry(h); });
  agentLog.scrollTop = agentLog.scrollHeight;
  $('#view-agent').classList.toggle('has-log', agentHist.length > 0);
}
function saveAgent() { store.set(AGENT_KEY, agentHist.map(({ q, a, ok, steps, who }) => ({ q, a, ok, steps, who }))); }
function askAgent(raw) {
  const q = String(raw || '').trim();
  if (!q) return;
  if (!ready) return toast('PC hors ligne', 'bad');
  if (agentRun) return toast('L’agent travaille déjà', 'bad');
  const uid = 'g' + Math.random().toString(36).slice(2, 8);
  const h = { q, a: '', ok: null, steps: [], run: true, who: agentLabel() };
  agentHist.push(h); if (agentHist.length > 12) agentHist.shift();
  const msg = { t: 'ask', text: q, uid, agent: sessCur ? sessCur.agent : agentId };
  if (sessCur) { msg.session = sessCur.id; if (sessCur.cwd) msg.cwd = sessCur.cwd; }
  if (!send(msg)) return toast('PC hors ligne', 'bad');
  if (agentLog.querySelector('.agent-empty')) agentLog.textContent = '';
  $('#view-agent').classList.add('has-log');
  h.el = agentEntry(h);
  agentLog.scrollTop = agentLog.scrollHeight;
  agentRun = { uid, h };
  orbState('think');
  progress(uid, agentLabel());
  dockAway(true);
  $('#agentText').value = '';
}
function onAgent(m) {
  if (!agentRun || m.id !== agentRun.uid) return;
  const h = agentRun.h;
  if (m.t === 'agent-step') {
    h.steps.push(m.cmd);
    orbNod();
    const cmd = cleanAgentText(m.cmd);
    if (cmd) { const s = document.createElement('code'); s.textContent = cmd; h.el.firstChild.appendChild(s); }
  } else {
    h.run = false; h.ok = !!m.ok;
    h.a = cleanAgentText(m.text) || (m.ok ? 'C’est fait.' : 'Échec.');
    h.el.classList.remove('run'); h.el.classList.toggle('bad', !m.ok);
    h.el.lastChild.textContent = h.a;
    settle(agentRun.uid, !!m.ok);
    orbState(m.ok ? 'ok' : 'bad', 1800);
    if (view === 'screen') toast(h.a.length > 90 ? h.a.slice(0, 88) + '…' : h.a, m.ok ? undefined : 'bad');
    if (voiceAsk) { voiceAsk = false; voiceSpeak(h.a); }
    try { agentNotify(h.a, !!m.ok); } catch {}
    agentRun = null;
    saveAgent();
  }
  agentLog.scrollTop = agentLog.scrollHeight;
}
for (const s of SUGG) {
  const b = document.createElement('button');
  b.type = 'button'; b.className = 'snip'; b.textContent = s;
  b.addEventListener('click', () => askAgent(s));
  $('#agentSugg').appendChild(b);
}
$('#agentSend').addEventListener('click', () => askAgent($('#agentText').value));
$('#agentText').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); askAgent($('#agentText').value); } });
$('#agentMic').addEventListener('click', () => voiceToggle());
window.appVoiceResult = (t) => {
  if (!agentRun) orbState('idle');
  if (!t) return toast('Rien entendu', 'bad');
  $('#agentText').value = t;
  askAgent(t);
};
renderAgent();

/* ================= test de latence ================= */
let latResolve = null, latRunning = false;
async function latencyTest() {
  if (latRunning) return;
  if (!ready) return toast('PC hors ligne', 'bad');
  latRunning = true;
  const btn = $('#latTest'), out = $('#latOut'), note = $('#latNote');
  btn.textContent = 'Mesure en cours…';
  clearInterval(pingTimer);                    // pas de ping régulier pendant la mesure
  const times = [];
  for (let i = 0; i < 30 && ready; i++) {
    const t0 = performance.now();
    const ok = await new Promise((res) => {
      latResolve = () => res(true);
      if (!send({ t: 'p' })) { latResolve = null; res(false); }
      setTimeout(() => { if (latResolve) { latResolve = null; res(false); } }, 1500);
    });
    if (ok) times.push(performance.now() - t0);
    await new Promise((r) => setTimeout(r, 40));
  }
  pingTimer = setInterval(ping, PING_EVERY);
  latRunning = false;
  btn.textContent = 'Tester la latence';
  if (!times.length) { out.textContent = '–'; note.textContent = 'Aucune réponse du PC.'; return; }
  times.sort((a, b) => a - b);
  const q = (p) => Math.round(times[Math.min(times.length - 1, Math.floor(p * times.length))]);
  const lost = 30 - times.length;
  out.textContent = q(0.5) + ' ms';
  let verdict;
  if (q(0.9) <= 20) verdict = 'Excellent : le réseau n’ajoute presque rien.';
  else if (q(0.9) <= 45) verdict = 'Correct. Un réseau 5 GHz ou un câble ferait mieux.';
  else verdict = 'Le réseau ralentit tout. Le plus rapide : le PC sur le partage de connexion de ce téléphone, ou un câble USB (partage de connexion USB). Un point d’accès intermédiaire double le trajet.';
  note.textContent = `Min ${q(0)} ms, médiane ${q(0.5)} ms, 90 % sous ${q(0.9)} ms, max ${q(0.999)} ms` + (lost ? `, ${lost} sans réponse` : '') + '. ' + verdict;
}
$('#latTest').addEventListener('click', latencyTest);

/* ================= gestionnaire des tâches ================= */
const tasksSheet = $('#tasksSheet'), tasksList = $('#tasksList');
let tasksData = null, tasksMode = 'apps', tasksTimer = null, tasksAsked = 0;
const tasksSeg = bindSeg($('#tasksSeg'), () => {});
$$('#tasksSeg button').forEach((b) => b.addEventListener('click', () => { tasksMode = b.dataset.v; renderTasks(); }));
function askTasks() { if (ready) { tasksAsked = Date.now(); send({ t: 'tasks' }); } }
function openTasks() {
  if (!ready) return toast('PC hors ligne', 'bad');
  tasksSeg.set(tasksMode);
  $('#tasksFind').value = '';
  if (!tasksData) tasksList.innerHTML = '<p class="pcs-empty">Lecture des tâches du PC…</p>';
  openSheet(tasksSheet);
  askTasks();
  clearInterval(tasksTimer);
  tasksTimer = setInterval(() => { if (sheetOpen === tasksSheet) askTasks(); else clearInterval(tasksTimer); }, 3000);
  setTimeout(() => { if (!tasksData && sheetOpen === tasksSheet) tasksList.innerHTML = '<p class="pcs-empty">Le serveur du PC ne gère pas encore les tâches. Mets-le à jour.</p>'; }, 4000);
}
$('#tasksX').addEventListener('click', () => closeSheet());
$('#tasksFind').addEventListener('input', () => renderTasks());
function onTasks(m) { tasksData = m; if (sheetOpen === tasksSheet) renderTasks(); }
function killTask(pid, name, force, btn) {
  const uid = 'k' + Math.random().toString(36).slice(2, 8);
  if (!sendOrSay({ t: 'kill', pid, force, uid })) return;
  progress(uid, (force ? 'Arrêt forcé : ' : 'Fermeture : ') + name);
  if (btn) btn.closest('.task').classList.add('busy');
}
function holdButton(btn, ms, fn) {
  let t = null, done = false;
  btn.addEventListener('pointerdown', () => { done = false; btn.classList.add('hold'); t = setTimeout(() => { done = true; btn.classList.remove('hold'); buzz(20); fn(); }, ms); });
  const c = () => { clearTimeout(t); btn.classList.remove('hold'); };
  ['pointerup', 'pointerleave', 'pointercancel'].forEach((e) => btn.addEventListener(e, c));
  btn.addEventListener('click', () => { if (!done) toast('Maintiens pour confirmer'); });
  btn.addEventListener('contextmenu', (e) => e.preventDefault());
}
function renderTasks() {
  const m = tasksData;
  if (!m) return;
  const q = norm($('#tasksFind').value.trim());
  let rows = tasksMode === 'apps' ? (m.apps || []) : (m.procs || []);
  if (q) rows = rows.filter((r) => norm((r.name || '') + ' ' + (r.title || '')).includes(q));
  tasksList.textContent = '';
  if (!rows.length) {
    const p = document.createElement('p');
    p.className = 'pcs-empty';
    p.textContent = q ? 'Aucune tâche ne correspond.' : tasksMode === 'apps' ? 'Aucune application ouverte.' : 'Aucun processus.';
    tasksList.appendChild(p);
    return;
  }
  for (const r of rows) {
    const row = document.createElement('div');
    row.className = 'task';
    const meta = tasksMode === 'apps'
      ? [r.title, r.ws ? 'bureau ' + r.ws : '', 'PID ' + r.pid].filter(Boolean).join(', ')
      : ['PID ' + r.pid, typeof r.cpu === 'number' ? fmt(r.cpu, 1) + ' % CPU' : '', typeof r.mem === 'number' ? fmt(r.mem, 1) + ' % RAM' : '', r.mb ? r.mb + ' Mo' : ''].filter(Boolean).join(', ');
    row.innerHTML = `<span class="tile-ic"><svg aria-hidden="true"><use href="#${tasksMode === 'apps' ? 'i-win' : 'i-dots'}"/></svg></span>
      <span class="task-t"><b></b><small></small></span>
      <button class="task-b" type="button" data-f="0">Fermer</button><button class="task-b force" type="button" data-f="1">Forcer</button>`;
    $('b', row).textContent = r.name || '?';
    $('small', row).textContent = meta;
    $$('.task-b', row).forEach((b) => {
      b.setAttribute('aria-label', b.textContent + ' ' + (r.name || '') + ' (maintenir)');
      holdButton(b, 700, () => killTask(r.pid, r.name || String(r.pid), b.dataset.f === '1', b));
    });
    tasksList.appendChild(row);
  }
}

/* ================= divers ================= */
document.addEventListener('gesturestart', (e) => e.preventDefault());
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    clearInterval(pingTimer);
  } else if (!ready) {
    backoff = 500; connect(true);
  } else {
    clearInterval(pingTimer);
    pingTimer = setInterval(ping, PING_EVERY);
    ping(); askInfo();
  }
  if (document.visibilityState !== 'visible' && scanning) stopScan();
  screenLoop(document.visibilityState === 'visible' && view === 'screen');
});
let maxH = window.innerHeight;
window.addEventListener('resize', () => {
  maxH = Math.max(maxH, window.innerHeight);
  document.body.classList.toggle('kb', window.innerHeight < maxH - 140);
  placeDockInd(); placeRailInd();
  if (view === 'pad') sizeDots();
});
window.appBack = () => {
  if (gOpen) { gameClose(); return true; }
  if (palette.classList.contains('on')) { closePalette(); return true; }
  if (sheetOpen) { closeSheet(); return true; }
  if (pin.classList.contains('on')) { if (target) { closePin(); return true; } return false; }
  if (fieldTarget) { closeField(); return true; }
  if (view !== 'home') { goTab('home'); return true; }
  return false;
};

loadTarget();
renderActs();
renderFavs();
renderHomeRecent();
renderSnips();
renderInfo();
applyTune();
renderPcs();
setState('bad', 'Hors ligne');
requestAnimationFrame(placeDockInd);
const heroFind = $('#heroFind');
if (heroFind) heroFind.addEventListener('click', () => { lastHeal = Date.now(); findPc('manual'); });
if (!target) { openPin(); setTimeout(() => { if (!target && window.appDisc) findPc('pair'); }, 600); }
else connect(true);


/* ================= 10.3 : infos du PC (agents installés, mise à jour) ================= */
function infoExtra(m) {
  try { maybeTsGuide(); } catch {}
  try { paintState(); } catch {}
  if (Array.isArray(m.agents)) renderAgents(m.agents);
  updCheck(m);
}

/* ================= agents au choix ================= */
let agentId = store.get('ctl_agent_id', 'hermes'), agentList = [{ id: 'hermes', label: 'Hermes' }];
if (!store.get('ctl_agent_hermes', 0)) { agentId = 'hermes'; store.set('ctl_agent_id', 'hermes'); store.set('ctl_agent_hermes', 1); }
function agentLabel() { const a = agentList.find((x) => x.id === agentId); return a ? a.label : 'Agent'; }
function renderAgents(list) {
  if (Array.isArray(list) && list.length) {
    agentList = list;
    const want = store.get('ctl_agent_id', 'hermes');
    if (agentList.some((a) => a.id === want)) agentId = want;
  }
  if (!agentList.some((a) => a.id === agentId)) agentId = agentList[0].id;
  const box = $('#agentPick');
  box.textContent = '';
  for (const a of agentList) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chip' + (a.id === agentId ? ' on' : '');
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String(a.id === agentId));
    b.textContent = a.label;
    b.addEventListener('click', () => {
      if (agentRun) return toast('Attends la fin de la demande en cours', 'bad');
      agentId = a.id; store.set('ctl_agent_id', a.id); renderAgents(); buzz(5); try { renderLimSummary(); } catch {}
      toast(a.id === 'claude' ? 'Claude Code · commandes limitées' : a.label + ' · ses propres règles');
    });
    box.appendChild(b);
  }
  box.hidden = agentList.length < 2;
  // l'agent choisi au milieu de la rangée (sinon il pouvait être coupé au bord)
  requestAnimationFrame(() => {
    const on = box.querySelector('.chip.on');
    if (on) box.scrollTo({ left: on.offsetLeft - (box.clientWidth - on.offsetWidth) / 2, behavior: 'smooth' });
  });
  $('#agentNote').textContent = 'Nouvelle demande · ' + agentLabel();
}
renderAgents();

/* ================= fichiers : dossier partagé du PC ================= */
const fileList = $('#fileList'), fileUps = $('#fileUps');
let filesData = null, filesAll = false, filesSeen = +store.get('ctl_files_seen', 0) || 0;
function httpOk() { return !!(target && !target.bt && target.http); }
function fileTarget() {
  if (!window.appFiles) return;
  try { appFiles.target(httpOk() ? target.http : '', target ? target.token || '' : ''); } catch {}
}
function askFiles() { if (ready) send({ t: 'files' }); }
function fmtSize(n) {
  if (n == null || n < 0) return '';
  const u = ['o', 'Ko', 'Mo', 'Go'];
  let i = 0;
  while (n >= 1024 && i < 3) { n /= 1024; i++; }
  return (i ? fmt(n, n < 10 ? 1 : 0) : Math.round(n)) + ' ' + u[i];
}
function fmtAgo(t) {
  const s = Date.now() / 1000 - t;
  if (s < 60) return 'à l’instant';
  if (s < 3600) return 'il y a ' + Math.round(s / 60) + ' min';
  if (s < 86400) return 'il y a ' + Math.round(s / 3600) + ' h';
  return new Date(t * 1000).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' });
}
function fileIcon(n) {
  const e = (n.split('.').pop() || '').toLowerCase();
  if (/^(jpe?g|png|gif|webp|heic|avif|bmp|svg)$/.test(e)) return 'i-image';
  if (/^(mp4|mkv|webm|mov|avi|mp3|flac|ogg|wav|m4a|opus)$/.test(e)) return 'i-play';
  if (/^(zip|tar|gz|xz|7z|rar|zst)$/.test(e)) return 'i-folder';
  if (/^(apk)$/.test(e)) return 'i-apps';
  return 'i-file';
}
function onFiles(m) { filesData = m; renderFiles(); }
function renderFiles() {
  const m = filesData;
  fileList.textContent = '';
  if (!m) { fileList.innerHTML = '<p class="pcs-empty">Le serveur du PC ne gère pas encore les fichiers. Mets-le à jour.</p>'; return; }
  $('#filesDir').textContent = m.dir || '~/Control';
  if (!m.list.length) {
    fileList.innerHTML = '<p class="pcs-empty">Rien pour l’instant. Sur le PC, dépose un fichier dans ce dossier ou tape <code>phone-remote send fichier</code>.</p>';
    return;
  }
  const items = filesAll ? m.list : m.list.slice(0, 5);
  let top = filesSeen;
  for (const f of items) {
    const row = document.createElement('div');
    row.className = 'file' + (f.mt > filesSeen ? ' new' : '');
    row.innerHTML = `<span class="file-ic" aria-hidden="true"><svg><use href="#${fileIcon(f.n)}"/></svg></span>`
      + '<span class="file-t"><b></b><small></small></span>'
      + '<button class="icon-btn sm" data-a="open" type="button" aria-label="Ouvrir sur le PC"><svg aria-hidden="true"><use href="#i-monitor"/></svg></button>'
      + '<button class="icon-btn sm get" data-a="get" type="button" aria-label="Recevoir sur le téléphone"><svg aria-hidden="true"><use href="#i-dl"/></svg></button>';
    $('b', row).textContent = f.n;
    $('small', row).textContent = [fmtSize(f.size), fmtAgo(f.mt)].filter(Boolean).join(' · ');
    $('[data-a=get]', row).addEventListener('click', () => getFile(f));
    $('[data-a=open]', row).addEventListener('click', () => {
      if (send({ t: 'file-open', n: f.n, uid: 'fo' + Date.now().toString(36) })) toast('Ouvert sur le PC'); else toast('PC hors ligne', 'bad');
    });
    fileList.appendChild(row);
    top = Math.max(top, f.mt);
  }
  if (m.list.length > 5) {
    const more = document.createElement('button');
    more.type = 'button'; more.className = 'link-btn file-more';
    more.textContent = filesAll ? 'Afficher moins' : `Tout afficher (${m.list.length})`;
    more.addEventListener('click', () => { filesAll = !filesAll; renderFiles(); });
    fileList.appendChild(more);
  }
  // les nouveautés gardent leur point quelques secondes, puis passent en « vu »
  if (top > filesSeen) setTimeout(() => { filesSeen = Math.max(filesSeen, top); store.set('ctl_files_seen', filesSeen); }, 6000);
}
function onFilesNew(m) {
  const n = (m.names || []).length;
  if (n) toast(n === 1 ? 'Le PC t’envoie « ' + m.names[0] + ' »' : 'Le PC t’envoie ' + n + ' fichiers');
  buzz(10);
  askFiles();
}
function getFile(f) {
  if (!httpOk()) return toast('Fichiers : passe en Wi-Fi ou câble USB', 'bad');
  const url = `${target.http}/dl?k=${encodeURIComponent(target.token)}&n=${encodeURIComponent(f.n)}`;
  if (window.appFiles) { try { appFiles.download(url, f.n); } catch { toast('Réception impossible', 'bad'); } return; }
  const a = document.createElement('a');
  a.href = url; a.download = f.n;
  document.body.appendChild(a); a.click(); a.remove();
  toast('Réception de « ' + f.n + ' »');
}
$('#filesRefresh').addEventListener('click', () => { if (!ready) return toast('PC hors ligne', 'bad'); askFiles(); buzz(5); });
$('#filesMine').addEventListener('click', () => {
  if (window.appFiles) { try { appFiles.openDownloads(); } catch {} } else toast('Dans le dossier Téléchargements du téléphone');
});
$('#filesSend').addEventListener('click', () => {
  if (!ready || !httpOk()) return toast('Fichiers : connecte le PC en Wi-Fi ou câble USB', 'bad');
  if (window.appFiles) { fileTarget(); appFiles.pick(); return; }
  $('#filesInput').click();
});

/* envois : une ligne par fichier, avec sa barre */
const upRows = new Map();
function upRow(id, name, size) {
  const r = document.createElement('div');
  r.className = 'up run';
  r.innerHTML = '<span class="up-t"><b></b><small>Envoi…</small></span><span class="up-bar"><i></i></span>';
  $('b', r).textContent = name;
  fileUps.prepend(r);
  upRows.set(id, { r, size });
  while (fileUps.children.length > 4) fileUps.lastChild.remove();
}
function upProg(id, sent, size) {
  const u = upRows.get(id);
  if (!u) return;
  const t = size > 0 ? size : u.size;
  const k = t > 0 ? Math.min(1, sent / t) : 0;
  $('i', u.r).style.transform = `scaleX(${k.toFixed(3)})`;
  $('small', u.r).textContent = t > 0 ? `${Math.round(k * 100)} % · ${fmtSize(sent)} sur ${fmtSize(t)}` : fmtSize(sent);
}
function upDone(id, ok, msg) {
  const u = upRows.get(id);
  if (!u) { toast(msg, ok ? undefined : 'bad'); return; }
  u.r.classList.remove('run'); u.r.classList.add(ok ? 'ok' : 'bad');
  $('i', u.r).style.transform = 'scaleX(1)';
  $('small', u.r).textContent = msg;
  upRows.delete(id);
  setTimeout(() => { u.r.classList.add('gone'); setTimeout(() => u.r.remove(), 450); }, ok ? 5000 : 9000);
}
window.appFileEvent = (type, d) => {
  d = d || {};
  if (type === 'start') { if (view !== 'home') goTab('home'); upRow(d.id, d.name, d.size); }
  else if (type === 'progress') upProg(d.id, d.sent, d.size);
  else if (type === 'done') { upDone(d.id, true, 'Arrivé sur le PC : ' + d.name); askFiles(); buzz(8); }
  else if (type === 'error') { if (d.id) upDone(d.id, false, 'Échec : ' + (d.msg || 'erreur')); else toast(d.msg || 'Échec', 'bad'); }
  else if (type === 'wait') toast(d.n + (d.n > 1 ? ' fichiers attendent' : ' fichier attend') + ' le PC en Wi-Fi ou USB', 'bad');
  else if (type === 'text') { if (!send({ t: 'clip', mode: 'set', text: String(d.text || '').slice(0, 16000) })) toast('PC hors ligne', 'bad'); }
  else if (type === 'dl') toast('Réception de « ' + d.name + ' »…');
  else if (type === 'saved') toast('« ' + d.name + ' » est dans Téléchargements/Control');
  else if (type === 'dlerror') toast('Réception échouée : ' + d.name, 'bad');
};
/* hors de l'appli Android (navigateur) : envoi direct par XHR */
$('#filesInput').addEventListener('change', (e) => {
  const list = [...e.target.files];
  e.target.value = '';
  let seq = 0;
  for (const f of list) {
    const id = 'w' + (++seq) + Date.now();
    upRow(id, f.name, f.size);
    const x = new XMLHttpRequest();
    x.open('POST', `${target.http}/up?k=${encodeURIComponent(target.token)}&name=${encodeURIComponent(f.name)}`);
    x.upload.onprogress = (ev) => upProg(id, ev.loaded, f.size);
    x.onload = () => {
      let name = f.name; try { name = JSON.parse(x.responseText).name || name; } catch {}
      if (x.status === 200) { upDone(id, true, 'Arrivé sur le PC : ' + name); askFiles(); } else upDone(id, false, 'Échec (' + x.status + ')');
    };
    x.onerror = () => upDone(id, false, 'Échec : PC injoignable');
    x.send(f);
  }
});

/* ================= mises à jour : l'APK signé est servi par le PC ================= */
const MY = { code: 0, name: '' };
try { if (window.appUpdate) { MY.code = +appUpdate.code() || 0; MY.name = String(appUpdate.name() || ''); } } catch {}
let updAvail = null, updAsked = false;
function updBtn(t, busy) { $('#updGo span').textContent = t; $('#updGo').disabled = !!busy; }
function updBar(k) {
  $('#updBarWrap').hidden = k == null;
  if (k != null) $('#updBar').style.transform = `scaleX(${Math.max(0.02, Math.min(1, k)).toFixed(3)})`;
}
function updState(txt) {
  $('#updState').textContent = txt || (!window.appUpdate ? 'Mises à jour : depuis l’appli Android seulement.'
    : updAvail ? `Control ${MY.name} installé · ${updAvail.name} disponible sur le PC.` : `Control ${MY.name} · à jour.`);
}
function updCheck(m) {
  const u = m && m.upd;
  const was = updAvail && updAvail.code;
  updAvail = u && MY.code && +u.code > MY.code ? u : null;
  $('#updCard').hidden = !updAvail;
  $('#tuneBtn').classList.toggle('has-dot', !!updAvail);
  if (updAvail) {
    $('#updTitle').textContent = `Control ${u.name} est disponible`;
    $('#updNotes').textContent = (u.notes || 'Nouvelle version prête sur le PC.') + (u.size ? ' · ' + fmtSize(u.size) : '');
    if (was !== updAvail.code) { updBtn('Installer'); updBar(null); }
    if (store.get('ctl_upd_told', 0) !== +u.code) {
      store.set('ctl_upd_told', +u.code);
      setTimeout(() => toast(`Mise à jour ${u.name} disponible`), 1200);
    }
  }
  if (updAsked) { updAsked = false; toast(updAvail ? `Control ${updAvail.name} est disponible` : 'Control est à jour'); }
  updState();
}
function updInstall() {
  if (!updAvail) return toast('Aucune mise à jour');
  if (!window.appUpdate) return toast('Installe-la depuis l’appli Android', 'bad');
  if (!httpOk()) return toast('Mise à jour : passe en Wi-Fi ou câble USB', 'bad');
  updBtn('Téléchargement…', true); updBar(0);
  try { appUpdate.install(`${target.http}/update.apk?k=${encodeURIComponent(target.token)}`, updAvail.sha256 || ''); }
  catch { updBtn('Installer'); updBar(null); toast('Mise à jour impossible', 'bad'); }
}
$('#updGo').addEventListener('click', updInstall);
$('#updCheck').addEventListener('click', () => {
  if (!ready) return toast('PC hors ligne', 'bad');
  if (updAvail) { closeSheet(); goTab('home'); return updInstall(); }
  updAsked = true; updState('Recherche sur le PC…'); askInfo();
});
window.appUpdateEvent = (type, d) => {
  d = d || {};
  if (type === 'progress') { const k = d.total > 0 ? d.got / d.total : 0; updBar(k); updBtn(`Téléchargement ${Math.round(k * 100)} %`, true); }
  else if (type === 'perm') { updBtn('Autorise, puis reviens', true); toast('Autorise « Installer des applis inconnues » pour Control'); }
  else if (type === 'noperm') { updBtn('Installer'); updBar(null); toast('Sans cette autorisation, Android bloque la mise à jour', 'bad'); }
  else if (type === 'installing' || type === 'confirm') { updBar(1); updBtn('Confirme l’installation', true); }
  else if (type === 'cancel') { updBtn('Installer'); updBar(null); toast('Mise à jour annulée'); }
  else if (type === 'error') { updBtn('Réessayer'); updBar(null); toast('Mise à jour : ' + (d.msg || 'échec'), 'bad'); }
  else if (type === 'done') updBtn('Installée', true);
  else if (type === 'busy') toast('Téléchargement déjà en cours');
};
updState();


/* ================= 10.4 : bascule automatique pavé → clavier =================
   Le PC (fcitx5) dit quand un clic du pavé tombe dans un champ de texte : on passe au clavier.
   Pour un mot de passe, le champ du téléphone devient « mot de passe » : le clavier n'apprend rien. */
var autoKbOn = false;
/* le PC ne surveille le champ de texte que si le pavé est réellement à l'écran (pas en arrière-plan) */
function fieldWatch() { if (ready) send({ t: 'fieldwatch', on: !!(tune.autoKb !== false && view === 'pad' && document.visibilityState === 'visible'), hover: !!WEB_IOS }); }
document.addEventListener('visibilitychange', () => { try { fieldWatch(); } catch {} });
bindSwitch($('#autoKb'), (on) => { tune.autoKb = on; saveTune(); fieldWatch(); });
function prettyApp(p) {
  const s = String(p || '');
  const web = s.match(/^chrome-(.+?)__/);
  if (web) return web[1].replace(/^www\./, '');
  const last = s.split('.').pop();
  return last ? last[0].toUpperCase() + last.slice(1) : '';
}
function setSecret(on) {
  text.type = on ? 'password' : 'text';
  text.setAttribute('autocorrect', on ? 'off' : 'on');
  text.setAttribute('autocomplete', on ? 'new-password' : 'off');
  text.classList.toggle('pw', on);
}
/* 10.56 : iPhone — Safari n'ouvre le clavier que pendant un toucher. Le PC dit à l'avance si la souris survole un
   champ de texte (curseur « I ») ; un toucher du pavé à cet endroit passe au clavier et l'ouvre aussitôt. Si le PC
   ne confirme pas que le clic est tombé dans un champ, on revient au pavé. */
var hoverText = false, iosArm = 0, iosArmT = null;
function iosKbArm() {
  if (tune.autoKb === false || view !== 'pad' || fieldTarget) return;
  iosArm = performance.now();
  padFieldOn();
  try { text.focus({ preventScroll: true }); } catch {}
  autoKbOn = true;
  $('#backPad').hidden = false;
  clearTimeout(iosArmT);
  iosArmT = setTimeout(() => {                                   // pas de confirmation : ce n'était pas un champ
    if (!iosArm) return;
    iosArm = 0;
    if (view === 'pad' && autoKbOn) { try { text.blur(); } catch {} padFieldOff(); autoKbOn = false; setSecret(false); }
  }, 1900);
}
pad.addEventListener('touchend', (e) => {                         // même geste : on redonne le focus si besoin
  if (!iosArm || performance.now() - iosArm > 400) return;
  e.preventDefault();                                              // pas de clic fantôme sur le clavier qui vient d'apparaître
  if (document.activeElement !== text) { try { text.focus({ preventScroll: true }); } catch {} }
}, { passive: false });
// filet de sécurité : le clic que le navigateur fabrique après le toucher tomberait sur une touche du clavier
document.addEventListener('click', (e) => {
  if (iosArm && performance.now() - iosArm < 700 && e.target !== text) { e.preventDefault(); e.stopPropagation(); }
}, true);
function onField(m) {
  if (iosArm) {                                                  // l'iPhone a déjà ouvert le clavier : on confirme
    iosArm = 0; clearTimeout(iosArmT);
    if (view === 'keys') {
      setSecret(!!m.pw);
      const app0 = prettyApp(m.app);
      toast(m.pw ? 'Mot de passe : clavier sans mémoire' : 'Champ de texte' + (app0 ? ' · ' + app0 : '') + ' → clavier');
      return;
    }
  }
  if (tune.autoKb === false || view !== 'pad' || fieldTarget) return;
  autoKbOn = true;
  setSecret(!!m.pw);
  padFieldOn();                                   // 10.64 : le clavier sort, on reste sur le pavé
  try { text.focus({ preventScroll: true }); } catch {}
  $('#backPad').hidden = true;
  const app = prettyApp(m.app);
  if (WEB_IOS) { text.classList.add('poke'); setTimeout(() => text.classList.remove('poke'), 2400); }
  toast(m.pw ? 'Mot de passe : clavier sans mémoire' : (WEB_IOS ? 'Champ de texte : touche ici pour écrire' : 'Champ de texte' + (app ? ' · ' + app : '') + ' → clavier'));
  buzz(8);
}
function afterTab(v) {
  fieldWatch();
  if (v === 'pad') { iosArm = 0; clearTimeout(iosArmT); return; }
  if (autoKbOn) { autoKbOn = false; setSecret(false); try { text.blur(); } catch {} }
  padFieldOff();
  $('#backPad').hidden = true;
}
$('#backPad').addEventListener('click', () => goTab('pad'));


/* ================= 10.5 : appairage Bluetooth =================
   Le PC devient visible et appairable (bt-agent accepte), le téléphone lance l'appairage direct avec
   l'adresse Bluetooth du PC ; Android demande juste « Appairer ? ». Repli : l'écran Bluetooth d'Android. */
var btPairing = null, btRetry = false;
function pcBt() { const p = curPc(); return p && p.bt && p.bt.mac ? p.bt : null; }
function pcName() { const p = curPc(); return (lastInfo && lastInfo.host) || (p && p.name) || 'ton PC'; }
function btBonded(mac) { try { return !!(window.appBt && appBt.isBonded(mac)); } catch { return false; } }
function btPairState() {
  const el = $('#btPairState'), lbl = $('#btPair span');
  const b = pcBt();
  if (!window.appBt) { el.textContent = 'L’appairage se fait depuis l’appli Android.'; return; }
  if (!b) { el.textContent = 'Connecte-toi une fois en Wi-Fi ou par câble : l’appli apprend alors le Bluetooth du PC.'; lbl.textContent = 'Appairer en Bluetooth'; return; }
  const ok = btBonded(b.mac);
  $('.bt-pair').classList.toggle('ok', ok);
  el.textContent = ok ? `Appairé avec ${pcName()} : le Bluetooth prend le relais si le Wi-Fi tombe.` : 'Pas encore appairé.';
  lbl.textContent = btPairing ? 'Appairage…' : ok ? 'Appairé · refaire' : 'Appairer en Bluetooth';
}
function btPair() {
  if (!window.appBt) return toast('Appairage Bluetooth : depuis l’appli Android', 'bad');
  const b = pcBt();
  if (!b) return toast('Connecte-toi d’abord une fois en Wi-Fi ou par câble', 'bad');
  if (ready && target && !target.bt) send({ t: 'bt-pair' });      // le PC se rend visible
  let r = 'failed';
  try { r = appBt.pair(b.mac); } catch {}
  if (r === 'bonded') { toast(`Déjà appairé avec ${pcName()}`); btPairState(); return; }
  if (r === 'ask') { btRetry = true; return toast('Autorise « Appareils à proximité » pour Control'); }
  if (r === 'off') { btRetry = false; return toast('Active le Bluetooth, puis touche encore « Appairer »'); }
  if (r === 'unsupported') return toast('Pas de Bluetooth sur ce téléphone', 'bad');
  if (r === 'started') {
    btPairing = b.mac.toUpperCase();
    $('#btPair').disabled = true;
    progress('btpair', 'Appairage Bluetooth');
    btPairState();
    clearTimeout(btPair.t);
    btPair.t = setTimeout(() => { if (btPairing) onBond('none', btPairing); }, 60000);
    return;
  }
  // l'appairage direct n'a pas démarré : on passe par l'écran Bluetooth d'Android
  toast(`Touche « ${pcName()} » dans la liste Bluetooth`);
  try { appBt.settings(); } catch {}
}
function onBond(st, mac) {
  if (!btPairing || String(mac).toUpperCase() !== btPairing) return;
  if (st === 'bonding') return;
  clearTimeout(btPair.t);
  btPairing = null;
  $('#btPair').disabled = false;
  if (st === 'bonded') {
    settle('btpair', true);
    toast(`Appairé avec ${pcName()} en Bluetooth`);
    buzz(12);
    if (ready && target && !target.bt) send({ t: 'bt-pair', done: true });   // plus besoin d'être visible
  } else {
    settle('btpair', false);
    toast('Appairage refusé ou expiré : réessaie, ou passe par l’écran Bluetooth', 'bad');
  }
  btPairState();
}
function onBtReady(m) {
  if (m.bt && m.bt.mac) {
    const p = curPc();
    if (p && (!p.bt || p.bt.mac !== m.bt.mac || p.bt.ch !== m.bt.ch)) { p.bt = { mac: m.bt.mac, ch: m.bt.ch }; savePcs(); }
  }
}
const btEvPrev = window.appBtEvent;
window.appBtEvent = (type, data) => {
  if (type === 'bond') { const [st, mac] = String(data || '').split('|'); onBond(st, mac); return; }
  btEvPrev(type, data);
};
const btPermPrev = window.appBtPerm;
window.appBtPerm = (ok) => {
  if (btRetry) { btRetry = false; if (ok) return btPair(); return toast('Sans cette autorisation, pas de Bluetooth', 'bad'); }
  btPermPrev(ok);
};
$('#btPair').addEventListener('click', btPair);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') btPairState(); });
btPairState();


/* ================= 10.9 : mascotte de l'agent =================
   Elle ne s'anime que sur la page Agent : le regard bouge par petites touches (JS), le clignement,
   l'anneau et la lueur sont des animations CSS sur des calques (transform / opacité seulement). */
var orbTimer = null, orbBack = null;
function orbs() { return $$('#agentOrb,#shotOrb'); }
function orbState(st, ms) {
  clearTimeout(orbBack);
  orbs().forEach((o) => { o.dataset.state = st; });
  if (ms) orbBack = setTimeout(() => orbs().forEach((o) => { o.dataset.state = agentRun ? 'think' : 'idle'; }), ms);
}
function orbNod() {
  orbs().forEach((o) => { o.classList.remove('nod'); void o.offsetWidth; o.classList.add('nod'); });
}
function orbLook() {
  orbs().forEach((o) => {
    if (!o.classList.contains('live')) return;
    const busy = o.dataset.state === 'think';
    const k = o.id === 'shotOrb' ? 0.6 : 1;
    const x = (Math.random() * 2 - 1) * (busy ? 9 : 7) * k;
    const y = (busy ? -3 : (Math.random() * 2 - 1) * 4) * k;
    o.style.setProperty('--lx', x.toFixed(1) + 'px');
    o.style.setProperty('--ly', y.toFixed(1) + 'px');
  });
}
function orbLive() {
  clearInterval(orbTimer);
  orbTimer = null;
  const a = $('#agentOrb'), s = $('#shotOrb');
  if (a) a.classList.toggle('live', view === 'agent');
  if (s) s.classList.toggle('live', view === 'screen');
  let soft = false; try { soft = softwareGpu(); } catch {}
  orbs().forEach((o) => o.classList.toggle('soft', soft));
  if (view === 'agent' || view === 'screen') { orbLook(); orbTimer = setInterval(orbLook, 2600); }
}
$('#agentOrb').addEventListener('click', () => { orbNod(); voiceToggle(); });
// onglet Écran : on parle à l'agent et on regarde le PC exécuter en direct
$('#shotOrb').addEventListener('click', (e) => { e.stopPropagation(); orbNod(); voiceToggle(); });
orbLive();

/* l'île reprend une largeur libre après chaque animation : une police chargée tard ne coupe plus le nom */
statusBtn.addEventListener('transitionend', (e) => { if (e.target === statusBtn && e.propertyName === 'width') statusBtn.style.width = ''; });
if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => { statusBtn.style.width = ''; });


/* ================= 10.14 : le dock s'efface quand on parle à l'agent =================
   Il glisse hors de l'écran à l'envoi, à la dictée ou quand on touche le champ ; une petite barre reste
   en bas. Un geste vers le haut (n'importe où sur la page Agent) ou un toucher sur la barre le rappelle. */
var dockHandle = document.createElement('button');
dockHandle.type = 'button';
dockHandle.className = 'dock-handle';
dockHandle.setAttribute('aria-label', 'Afficher le dock');
$('.dock').after(dockHandle);
function dockAway(on) {
  const away = !!on && view === 'agent';
  if (document.body.classList.contains('dock-away') === away) return;
  document.body.classList.toggle('dock-away', away);
}
dockHandle.addEventListener('click', () => { dockAway(false); buzz(5); });
$('#agentText').addEventListener('focus', () => dockAway(true));
(() => {
  const page = $('#view-agent');
  let sy = null, sx = 0;
  const down = (x, y) => { sy = y; sx = x; };
  const move = (x, y) => {
    if (sy === null || !document.body.classList.contains('dock-away')) return;
    if (sy - y > 46 && Math.abs(x - sx) < 70) { sy = null; dockAway(false); buzz(5); }
  };
  page.addEventListener('touchstart', (e) => { const t = e.touches[0]; if (t) down(t.clientX, t.clientY); }, { passive: true });
  page.addEventListener('touchmove', (e) => { const t = e.touches[0]; if (t) move(t.clientX, t.clientY); }, { passive: true });
  page.addEventListener('touchend', () => { sy = null; }, { passive: true });
  dockHandle.addEventListener('touchstart', (e) => { const t = e.touches[0]; if (t) down(t.clientX, t.clientY); }, { passive: true });
  dockHandle.addEventListener('touchmove', (e) => { const t = e.touches[0]; if (t) move(t.clientX, t.clientY); }, { passive: true });
  // souris (navigateur) : glisser vers le haut aussi
  page.addEventListener('mousedown', (e) => down(e.clientX, e.clientY));
  page.addEventListener('mousemove', (e) => { if (e.buttons) move(e.clientX, e.clientY); });
})();


/* ================= 10.22 : écoute intégrée de l'agent =================
   Plus de fenêtre de dictée : le bot écoute lui-même, réagit au volume de la voix, montre les mots
   au fil de la parole et envoie tout seul au premier silence (ou quand on le touche à nouveau).
   Quand la demande vient de la voix, la réponse est lue à voix haute (réglable). */
var listening = false, voiceAsk = false;
function voiceCaption(t) {
  const cap = $('#voiceCap');
  cap.hidden = !t;
  cap.textContent = t || '';
  if (view === 'agent' && t && t !== 'Je t’écoute…') $('#agentText').value = t;
}
function voiceLevel(k) {
  orbs().forEach((o) => o.style.setProperty('--lvl', k.toFixed(2)));
}
function voiceToggle() {
  if (listening) { try { appListen.stop(); } catch {} return; }
  if (agentRun) return toast('L’agent travaille déjà', 'bad');
  let inApp = false;
  try { inApp = !!(window.appListen && appListen.available()); } catch {}
  if (!inApp) {                                   // ancienne dictée (fenêtre de Google)
    if (!window.appVoice) return toast('Dictée indisponible ici', 'bad');
    voiceAsk = true; buzz(8); orbState('listen'); dockAway(true); window.appVoice.listen();
    return;
  }
  listening = true;
  try { appListen.hush(); } catch {}
  orbs().forEach((o) => o.classList.add('voice'));
  orbState('listen'); dockAway(true); voiceCaption('Je t’écoute…'); buzz(8);
  appListen.start();
}
function voiceDone() {
  listening = false;
  voiceLevel(0);
  orbs().forEach((o) => o.classList.remove('voice'));
}
window.appVoiceEvent = (type, d) => {
  if (type === 'level') { voiceLevel(clamp((Number(d) + 2) / 12, 0, 1)); return; }
  if (type === 'partial') { voiceCaption(String(d || '')); return; }
  if (type === 'end') { voiceLevel(0); return; }
  if (type === 'final') {
    voiceDone();
    const t = String(d || '').trim();
    voiceCaption('');
    if (!t) { orbState('bad', 1200); toast('Rien entendu', 'bad'); return; }
    voiceAsk = true;
    $('#agentText').value = t;
    askAgent(t);
    return;
  }
  if (type === 'error') {
    voiceDone(); voiceCaption('');
    orbState(agentRun ? 'think' : 'idle');
    const msg = { 1: 'Réseau trop lent pour la dictée', 2: 'Pas de réseau pour la dictée', 3: 'Micro indisponible',
      6: 'Rien entendu', 7: 'Rien entendu', 8: 'Micro déjà occupé, réessaie', 9: 'Autorise le micro pour Control' }[Number(d)];
    toast(msg || 'Écoute interrompue', 'bad');
  }
};
/* l'ancienne dictée garde la réponse à voix haute aussi */
const voiceResultPrev = window.appVoiceResult;
window.appVoiceResult = (t) => { if (!t) voiceAsk = false; voiceResultPrev(t); };
function voiceSpeak(text) {
  if (tune.speak === false || !window.appListen) return;
  let t = String(text || '').replace(/https?:\/\/\S+/g, 'un lien').replace(/[`*_#>|]/g, ' ').replace(/\s+/g, ' ').trim();
  if (t.length > 240) t = t.slice(0, t.lastIndexOf(' ', 236) > 120 ? t.lastIndexOf(' ', 236) : 236) + '…';
  try { appListen.speak(t); } catch {}
}
bindSwitch($('#speakSw'), (on) => { tune.speak = on; saveTune(); if (!on) { try { appListen.hush(); } catch {} } });

/* 10.25 : lueurs d'arrière-plan activables */
bindSwitch($('#leakSw'), (on) => { tune.leaks = on; saveTune(); applyTheme(); });


/* ================= 10.26 : guide Tailscale =================
   Montré une fois (au premier lancement, dès que l'appli est reliée au PC), puis dans Réglages › Connexion
   et la palette. Il dit où en sont le PC et le téléphone, et propose les bons boutons. */
const TS_RE = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./;
function tsPcAddr() {
  const a = (lastInfo && lastInfo.addrs) || ((curPc() || {}).addrs) || [];
  return a.find((x) => TS_RE.test(x)) || '';
}
function renderTsState() {
  const pc = tsPcAddr(), remote = transportOf(curLink()) === 'remote';
  const rows = [
    [!!pc, pc ? `Ton PC est sur Tailscale (${pc})` : 'Ton PC n’est pas encore sur Tailscale'],
    [remote, remote ? 'Ce téléphone est relié par Tailscale' : 'Ce téléphone : allume Tailscale pour l’utiliser dehors'],
  ];
  const box = $('#tsState');
  box.textContent = '';
  for (const [ok, txt] of rows) {
    const r = document.createElement('p');
    r.className = 'ts-row' + (ok ? ' ok' : '');
    r.innerHTML = '<i aria-hidden="true"></i><span></span>';
    $('span', r).textContent = txt;
    box.appendChild(r);
  }
}
function openTsGuide() {
  renderTsState();
  openSheet($('#tsSheet'));
  store.set('ctl_tuto_ts', 1);
}
function maybeTsGuide() {
  if (store.get('ctl_tuto_ts', 0)) return;
  setTimeout(() => {
    if (store.get('ctl_tuto_ts', 0) || !ready || sheetOpen || pin.classList.contains('on')) return;
    openTsGuide();
  }, 1600);
}
function openExt(url) {
  if (window.appPrefs && appPrefs.openUrl) { try { appPrefs.openUrl(url); return; } catch {} }
  window.open(url.replace(/^market:\/\/details/, 'https://play.google.com/store/apps/details'), '_blank');
}
function copyText(t) {
  try { if (navigator.clipboard && window.isSecureContext) { navigator.clipboard.writeText(t); return true; } } catch {}
  const ta = document.createElement('textarea');
  ta.value = t; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.appendChild(ta); ta.select();
  let ok = false; try { ok = document.execCommand('copy'); } catch {}
  ta.remove();
  return ok;
}
$('#tsOpen').addEventListener('click', () => openTsGuide());
$('#tsX').addEventListener('click', () => closeSheet());
$('#tsDone').addEventListener('click', () => { closeSheet(); buzz(6); });
$('#tsPlay').addEventListener('click', () => openExt(WEB_IOS ? 'https://apps.apple.com/app/tailscale/id1470499037' : 'market://details?id=com.tailscale.ipn'));
$('#tsDl').addEventListener('click', () => openExt('https://tailscale.com/download'));
$('#tsMobile').addEventListener('click', () => { closeSheet(); setTimeout(() => $('#linkSeg button[data-v="remote"]').click(), 250); });
$$('#tsSheet [data-copy]').forEach((b) => b.addEventListener('click', () => {
  toast(copyText($('#' + b.dataset.copy).textContent) ? 'Commande copiée' : 'Copie impossible', 'ok');
}));
$$('#tsSheet [data-pc]').forEach((b) => b.addEventListener('click', () => {
  const t = $('#' + b.dataset.pc).textContent;
  if (send({ t: 'clip', mode: 'set', text: t })) toast('Dans le presse-papiers du PC : colle-la dans un terminal');
  else toast('PC hors ligne', 'bad');
}));


/* ================= 10.27 : mode jeu =================
   Manette plein écran, en paysage. Chaque doigt est suivi à part : un stick garde son doigt jusqu'au
   lâcher (stick flottant : il naît là où le pouce se pose et le suit s'il dépasse), un doigt posé sur
   les boutons peut glisser de l'un à l'autre (A → B, croix en diagonale…). L'état complet part au PC
   au plus une fois par image ; le PC le rejoue sur une manette Xbox 360 virtuelle ou en clavier + souris. */
const game = $('#game');
const GBIT = { a: 0, b: 1, x: 2, y: 3, lb: 4, rb: 5, back: 6, start: 7, guide: 8, ls: 9, rs: 10, up: 11, down: 12, left: 13, right: 14 };
const gs = { b: 0, lx: 0, ly: 0, rx: 0, ry: 0, lt: 0, rt: 0 };
const gT = new Map();                       // identifiant du doigt → { kind, g | bits | s }
const gBtns = $$('[data-g]', game);
const gArms = { u: $('.g-dpad .u'), d: $('.g-dpad .d'), l: $('.g-dpad .l'), r: $('.g-dpad .r') };
const gSticks = {};
['l', 'r'].forEach((k) => {
  const el = $('.g-stick.' + k, game);
  gSticks[k] = { el, base: $('.g-base', el), knob: $('.g-knob', el), id: null, ox: 0, oy: 0, hx: 0, hy: 0 };
});
let gOpen = false, gQueued = false, gReply = null, gChipTimer = null;
function gMode() { return tune.game === 'kbd' ? 'kbd' : 'pad'; }
function gCid() {
  let id = store.get('ctl_cid', '');
  if (!id) { id = Math.random().toString(36).slice(2, 12); store.set('ctl_cid', id); }
  return id;
}

function gHit(x, y) {
  const el = document.elementFromPoint(x, y);
  if (!el || !game.contains(el)) return null;
  if (el.closest('.g-bar')) return { kind: 'ui' };
  const d = el.closest('[data-dpad]');
  if (d) return { kind: 'dpad', bits: gDpadBits(d, x, y) };
  const s = el.closest('[data-stick]');
  if (s) return { kind: 'stick', s: s.dataset.stick };
  const b = el.closest('[data-g]');
  if (b) return { kind: 'btn', g: b.dataset.g };
  return { kind: 'none' };
}
/* croix : directions franches sur 60°, diagonales sur 30° */
function gDpadBits(d, x, y) {
  const r = d.getBoundingClientRect();
  const dx = x - (r.left + r.width / 2), dy = y - (r.top + r.height / 2);
  const len = Math.hypot(dx, dy);
  if (len < r.width * 0.1) return 0;
  const nx = dx / len, ny = dy / len;
  let b = 0;
  if (ny < -0.5) b |= 1 << GBIT.up;
  if (ny > 0.5) b |= 1 << GBIT.down;
  if (nx < -0.5) b |= 1 << GBIT.left;
  if (nx > 0.5) b |= 1 << GBIT.right;
  return b;
}

function gStickStart(k, t) {
  const s = gSticks[k];
  const r = s.el.getBoundingClientRect(), R = s.base.offsetWidth / 2;
  s.id = t.identifier;
  s.hx = r.left + r.width / 2; s.hy = r.top + r.height / 2;
  s.zone = r;
  s.ox = clamp(t.clientX, r.left + R * 0.5, r.right - R * 0.5);
  s.oy = clamp(t.clientY, r.top + R * 0.5, r.bottom - R * 0.5);
  s.el.classList.add('on');
  gStickMove(k, t);
}
function gStickMove(k, t) {
  const s = gSticks[k];
  const R = s.base.offsetWidth / 2 * 0.72;
  let dx = t.clientX - s.ox, dy = t.clientY - s.oy;
  const len = Math.hypot(dx, dy);
  if (len > R) {                            // le pouce dépasse : la base le suit (dans sa zone, un peu élargie)
    const k2 = R / len, z = s.zone, m = R * 0.8;
    s.ox = clamp(t.clientX - dx * k2, z.left - m, z.right + m);
    s.oy = clamp(t.clientY - dy * k2, z.top - m, z.bottom + m);
    dx = clamp(t.clientX - s.ox, -R, R); dy = clamp(t.clientY - s.oy, -R, R);
    const l2 = Math.hypot(dx, dy);
    if (l2 > R) { dx *= R / l2; dy *= R / l2; }
  }
  s.base.style.transform = `translate(${s.ox - s.hx}px,${s.oy - s.hy}px)`;
  s.knob.style.transform = `translate(${dx}px,${dy}px)`;
  let nx = dx / R, ny = dy / R;
  const m = Math.hypot(nx, ny);
  if (m < 0.08) { nx = 0; ny = 0; } else { const f = Math.min(1, (m - 0.08) / 0.92) / m; nx *= f; ny *= f; }
  gs[k + 'x'] = Math.round(nx * 1000);
  gs[k + 'y'] = Math.round(ny * 1000);
  gQueue();
}
function gStickEnd(k) {
  const s = gSticks[k];
  s.id = null;
  s.el.classList.remove('on');
  s.base.style.transform = '';
  s.knob.style.transform = '';
  gs[k + 'x'] = 0; gs[k + 'y'] = 0;
  gQueue();
}

function gRecalc() {
  let b = 0, lt = 0, rt = 0;
  for (const e of gT.values()) {
    if (e.kind === 'btn') {
      if (e.g === 'lt') lt = 1000;
      else if (e.g === 'rt') rt = 1000;
      else if (e.g in GBIT) b |= 1 << GBIT[e.g];
    } else if (e.kind === 'dpad') b |= e.bits;
  }
  if ((b & ~gs.b) || (lt && !gs.lt) || (rt && !gs.rt)) buzz(9);
  gs.b = b; gs.lt = lt; gs.rt = rt;
  gBtns.forEach((el) => {
    const g = el.dataset.g;
    el.classList.toggle('on', g === 'lt' ? !!lt : g === 'rt' ? !!rt : !!(b & (1 << GBIT[g])));
  });
  gArms.u.classList.toggle('on', !!(b & (1 << GBIT.up)));
  gArms.d.classList.toggle('on', !!(b & (1 << GBIT.down)));
  gArms.l.classList.toggle('on', !!(b & (1 << GBIT.left)));
  gArms.r.classList.toggle('on', !!(b & (1 << GBIT.right)));
  gQueue();
}
function gQueue() {
  if (gQueued) return;
  gQueued = true;
  requestAnimationFrame(() => { gQueued = false; if (gOpen) send({ t: 'g', ...gs }); });
}

function gTouch(e) {
  if (!gOpen) return;
  let mine = false;
  for (const t of e.changedTouches) {
    const id = t.identifier;
    if (e.type === 'touchstart') {
      const h = gHit(t.clientX, t.clientY);
      if (!h || h.kind === 'ui') continue;        // la barre du haut garde ses vrais clics
      mine = true;
      if (h.kind === 'stick' && gSticks[h.s].id === null) {
        gT.set(id, { kind: 'stick', s: h.s });
        gStickStart(h.s, t);
      } else {
        gT.set(id, h.kind === 'stick' ? { kind: 'none' } : h);
      }
      continue;
    }
    const cur = gT.get(id);
    if (!cur) continue;
    mine = true;
    if (e.type === 'touchmove') {
      if (cur.kind === 'stick') { gStickMove(cur.s, t); continue; }
      const h = gHit(t.clientX, t.clientY);
      gT.set(id, !h || h.kind === 'ui' || h.kind === 'stick' ? { kind: 'none' } : h);
    } else {                                      // touchend / touchcancel
      gT.delete(id);
      if (cur.kind === 'stick') gStickEnd(cur.s);
    }
  }
  if (mine) { e.preventDefault(); gRecalc(); }
}
['touchstart', 'touchmove', 'touchend', 'touchcancel'].forEach((ev) => game.addEventListener(ev, gTouch, { passive: false }));
game.addEventListener('contextmenu', (e) => e.preventDefault());

/* souris (tests sur ordinateur) : un seul « doigt » */
let gMouse = false;
game.addEventListener('mousedown', (e) => {
  if (e.button !== 0 || e.sourceCapabilities?.firesTouchEvents) return;
  const fake = { identifier: 'm', clientX: e.clientX, clientY: e.clientY };
  gMouse = true;
  gTouch({ type: 'touchstart', changedTouches: [fake], preventDefault: () => e.preventDefault() });
});
window.addEventListener('mousemove', (e) => {
  if (!gMouse) return;
  gTouch({ type: 'touchmove', changedTouches: [{ identifier: 'm', clientX: e.clientX, clientY: e.clientY }], preventDefault() {} });
});
window.addEventListener('mouseup', (e) => {
  if (!gMouse) return;
  gMouse = false;
  gTouch({ type: 'touchend', changedTouches: [{ identifier: 'm', clientX: e.clientX, clientY: e.clientY }], preventDefault() {} });
});

function gReleaseAll() {
  gT.clear();
  ['l', 'r'].forEach((k) => { if (gSticks[k].id !== null) gStickEnd(k); });
  gRecalc();
}
function gChip() {
  const chip = $('#gameChip');
  let k = 'wait', label = 'Branchement…', sub = '';
  if (!ready) { k = 'bad'; label = 'Hors ligne'; }
  else if (lastInfo && !('gpad' in lastInfo)) { k = 'bad'; label = 'Mets à jour le PC'; }
  else if (gReply && gReply.mode === gMode()) {
    if (gReply.ok) {
      k = 'ok';
      label = gReply.mode === 'kbd' ? 'Prêt' : 'Joueur ' + (gReply.n || 1);
      sub = medianRtt() + ' ms';
    } else { k = 'bad'; label = gReply.err || 'Manette refusée'; }
  }
  chip.dataset.k = k;
  $('#gameState').textContent = label;
  $('#gameLat').textContent = sub;
}
function onGp(m) {
  gReply = m;
  if (m.ok && m.mode === 'pad') buzz(14);
  if (!m.ok && m.mode === 'pad') toast('Manette impossible sur ce PC : essaie « Clavier »', 'bad');
  gChip();
}
function gameResume() {
  if (!gOpen) return;
  gReply = null;
  send({ t: 'gp', on: true, mode: gMode(), id: gCid() });
  gQueue();
  gChip();
}
function gPaintMode() {
  game.classList.toggle('kbd', gMode() === 'kbd');
  $$('#gameSeg button').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.v === gMode())));
}
function gameOpen() {
  if (gOpen) return;
  if (!ready) { toast('PC hors ligne', 'bad'); return; }
  try { closePalette(); } catch {}
  gOpen = true;
  gPaintMode();
  game.hidden = false;
  document.body.classList.add('gaming');
  requestAnimationFrame(() => game.classList.add('on'));
  if (window.appPrefs && appPrefs.gameMode) { try { appPrefs.gameMode(true); } catch {} }
  else {
    try { const p = document.documentElement.requestFullscreen?.(); p && p.then(() => screen.orientation?.lock?.('landscape')).catch(() => {}); } catch {}
  }
  try { screenLoop(false); } catch {}
  gameResume();
  clearInterval(gChipTimer);
  gChipTimer = setInterval(gChip, 2000);
  buzz(12);
}
function gameClose() {
  if (!gOpen) return;
  gReleaseAll();
  send({ t: 'g', b: 0, lx: 0, ly: 0, rx: 0, ry: 0, lt: 0, rt: 0 });
  send({ t: 'gp', on: false });
  gOpen = false;
  clearInterval(gChipTimer);
  game.classList.remove('on');
  document.body.classList.remove('gaming');
  setTimeout(() => { if (!gOpen) game.hidden = true; }, 260);
  if (window.appPrefs && appPrefs.gameMode) { try { appPrefs.gameMode(false); } catch {} }
  else if (document.fullscreenElement) { try { document.exitFullscreen(); } catch {} }
  try { screenLoop(view === 'screen'); } catch {}
  setTimeout(() => { try { placeDockInd(); if (view === 'pad') sizeDots(); } catch {} }, 400);
}
$('#gameX').addEventListener('click', gameClose);
$('#gameOpen').addEventListener('click', (e) => { e.stopPropagation(); gameOpen(); });
$('#gameOpen').addEventListener('pointerdown', (e) => e.stopPropagation());
$('#gameCard').addEventListener('click', gameOpen);
$$('#gameSeg button').forEach((b) => b.addEventListener('click', () => {
  if (tune.game === b.dataset.v) return;
  tune.game = b.dataset.v; saveTune();
  gReleaseAll();
  gPaintMode();
  gameResume();
  buzz(8);
}));
document.addEventListener('visibilitychange', () => { if (document.hidden && gOpen) gReleaseAll(); });


/* ================= 10.30 : Wi-Fi et Bluetooth du PC =================
   Le PC (NetworkManager, BlueZ) liste ses réseaux et ses appareils ; on choisit d'ici. Le mot de passe
   d'un nouveau réseau est tapé dans l'appli, envoyé une fois au PC puis effacé du champ. Changer de
   réseau peut couper le lien un instant : le résultat est redonné au retour de la connexion. */
const wifiSheet = $('#wifiSheet'), btSheet = $('#btSheet');
let wifiData = null, wifiBusy = '', wifiAsk = '', wifiTimer = null, wifiNoServer = null;
let btData = null, btBusy = new Map(), btTimer = null, btForget = '', btPowArm = 0;

function netRow(icon, title, sub, cls) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'task net-row' + (cls ? ' ' + cls : '');
  b.innerHTML = `<span class="tile-ic">${icon}</span><span class="task-t"><b></b><small></small></span>`;
  $('b', b).textContent = title;
  $('small', b).textContent = sub;
  return b;
}
const svgUse = (id) => `<svg aria-hidden="true"><use href="#${id}"/></svg>`;
const sigBars = (q) => `<span class="sig" data-b="${q >= 70 ? 4 : q >= 50 ? 3 : q >= 30 ? 2 : 1}"><i></i><i></i><i></i><i></i></span>`;

/* ---------- Wi-Fi ---------- */
function openWifi() {
  if (!ready) return toast('PC hors ligne', 'bad');
  if (lastInfo && lastInfo.os && lastInfo.os !== 'linux') return toast('Disponible avec un PC Linux', 'bad');
  closePalette();
  wifiAsk = '';
  $('#wifiPass').hidden = true;
  renderWifi();
  openSheet(wifiSheet);
  send({ t: 'wifi', op: 'scan' });
  clearTimeout(wifiNoServer);
  wifiNoServer = setTimeout(() => { if (!wifiData && sheetOpen === wifiSheet) $('#wifiList').innerHTML = '<p class="pcs-empty">Le serveur du PC ne gère pas encore le Wi-Fi. Mets-le à jour.</p>'; }, 5000);
  clearInterval(wifiTimer);
  wifiTimer = setInterval(() => { if (sheetOpen === wifiSheet) { if (!wifiBusy) send({ t: 'wifi', op: 'list' }); } else clearInterval(wifiTimer); }, 8000);
}
function renderWifi() {
  const now = $('#wifiNow'), list = $('#wifiList'), d = wifiData;
  const nb = $('b', now), ns = $('small', now);
  now.classList.toggle('ok', !!(d && d.on && d.cur));
  if (!d) { nb.textContent = 'Lecture du Wi-Fi du PC…'; ns.textContent = ''; list.innerHTML = '<p class="pcs-empty">Recherche des réseaux…</p>'; return; }
  if (!d.on) {
    nb.textContent = 'Wi-Fi coupé sur le PC'; ns.textContent = 'Touche ici pour le rallumer';
    now.onclick = () => { send({ t: 'wifi', op: 'radio', on: true }); toast('Wi-Fi du PC rallumé'); };
    list.innerHTML = '';
    return;
  }
  now.onclick = null;
  nb.textContent = wifiBusy ? 'Connexion à « ' + wifiBusy + ' »…' : d.cur ? d.cur : 'Pas de réseau';
  ns.textContent = wifiBusy ? 'Le lien peut se couper un instant' : d.cur ? 'Réseau actuel du PC' : 'Choisis un réseau ci-dessous';
  list.textContent = '';
  if (!d.list || !d.list.length) { list.innerHTML = '<p class="pcs-empty">Aucun réseau visible. Touche « Actualiser ».</p>'; return; }
  for (const n of d.list) {
    const sub = n.on ? 'Connecté' : n.known ? 'Enregistré' : n.lock ? 'Protégé par mot de passe' : 'Ouvert';
    const r = netRow(sigBars(n.q), n.s, sub, (n.on ? 'on' : '') + (wifiBusy === n.s ? ' busy' : ''));
    if (n.lock && !n.known) r.insertAdjacentHTML('beforeend', `<span class="net-lock">${svgUse('i-lock')}</span>`);
    r.addEventListener('click', () => wifiTap(n));
    list.appendChild(r);
  }
}
function wifiTap(n) {
  if (wifiBusy) return toast('Connexion en cours…');
  if (n.on) return toast('Le PC est déjà sur ce réseau');
  if (n.known || !n.lock) return wifiConnect(n.s, '');
  wifiAsk = n.s;
  $('#wifiPwLabel').textContent = 'Mot de passe de « ' + n.s + ' »';
  $('#wifiPw').value = '';
  $('#wifiPw').type = 'password';
  $('#wifiPass').hidden = false;
  setTimeout(() => $('#wifiPw').focus(), 60);
}
function wifiConnect(ssid, pw) {
  wifiBusy = ssid;
  $('#wifiPass').hidden = true;
  $('#wifiPw').value = '';
  send({ t: 'wifi', op: 'connect', s: ssid, pw });
  toast('Le PC rejoint « ' + ssid + ' »…');
  buzz(8);
  renderWifi();
}
function wifiResult(m) {
  if (!wifiBusy || m.s !== wifiBusy) return;
  wifiBusy = '';
  if (m.ok) { toast('Le PC est sur « ' + m.s + ' »'); buzz(14); }
  else toast((m.err || 'Connexion impossible') + (m.back ? ' · retour sur « ' + m.back + ' »' : ''), 'bad');
}
function onWifi(m) {
  if (m.t === 'wifi-wait') { wifiBusy = m.s; renderWifi(); return; }
  if (m.t === 'wifi-done') { wifiResult(m); renderWifi(); return; }
  wifiData = m;
  if (m.last) wifiResult(m.last);
  renderWifi();
}
$('#wifiX').addEventListener('click', () => closeSheet());
$('#wifiScan').addEventListener('click', () => { send({ t: 'wifi', op: 'scan' }); toast('Recherche des réseaux…'); });
$('#wifiEye').addEventListener('click', () => { const i = $('#wifiPw'); i.type = i.type === 'password' ? 'text' : 'password'; });
$('#wifiPwNo').addEventListener('click', () => { wifiAsk = ''; $('#wifiPw').value = ''; $('#wifiPass').hidden = true; });
$('#wifiPass').addEventListener('submit', (e) => {
  e.preventDefault();
  const pw = $('#wifiPw').value;
  if (pw.length < 8) return toast('8 caractères au moins', 'bad');
  if (wifiAsk) wifiConnect(wifiAsk, pw);
});

/* ---------- Bluetooth ---------- */
const BT_ICON = (i) => /headset|headphone/.test(i) ? 'i-headset' : /audio|speaker/.test(i) ? 'i-speaker'
  : /keyboard/.test(i) ? 'i-key' : /mouse/.test(i) ? 'i-mouse-l' : /phone/.test(i) ? 'i-phone' : /video|display/.test(i) ? 'i-monitor' : 'i-bt';
function openBtDev() {
  if (!ready) return toast('PC hors ligne', 'bad');
  if (lastInfo && lastInfo.os && lastInfo.os !== 'linux') return toast('Disponible avec un PC Linux', 'bad');
  closePalette();
  btForget = '';
  renderBtDev();
  openSheet(btSheet);
  send({ t: 'btd', op: 'list' });
  setTimeout(() => { if (!btData && sheetOpen === btSheet) $('#btMine').innerHTML = '<p class="pcs-empty">Le serveur du PC ne gère pas encore le Bluetooth. Mets-le à jour.</p>'; }, 5000);
  clearInterval(btTimer);
  btTimer = setInterval(() => { if (sheetOpen === btSheet) send({ t: 'btd', op: 'list' }); else clearInterval(btTimer); }, 5000);
}
const btCount = (n) => (n ? n + (n > 1 ? ' appareils connectés' : ' appareil connecté') : 'Aucun appareil connecté');
function renderBtDev() {
  const d = btData, mine = $('#btMine'), near = $('#btNear');
  setSwitch($('#btPow'), !!(d && d.on));
  $('#btPowSub').textContent = !d ? 'Lecture…' : d.on ? btCount((d.list || []).filter((x) => x.c).length) : 'Coupé sur le PC';
  $('#btScan').textContent = d && d.scan ? 'Recherche…' : 'Rechercher';
  if (!d) { mine.innerHTML = '<p class="pcs-empty">Lecture des appareils…</p>'; return; }
  mine.textContent = '';
  const paired = (d.list || []).filter((x) => x.p), others = (d.list || []).filter((x) => !x.p);
  if (!paired.length) mine.innerHTML = '<p class="pcs-empty">Aucun appareil appairé.</p>';
  for (const x of paired) {
    const busy = btBusy.get(x.m);
    const sub = busy ? { connect: 'Connexion…', disconnect: 'Déconnexion…', forget: 'Oubli…', pair: 'Appairage…' }[busy] : x.c ? 'Connecté' : 'Appairé, non connecté';
    const r = netRow(svgUse(BT_ICON(x.i)), x.n, sub, (x.c ? 'on' : '') + (busy ? ' busy' : ''));
    r.addEventListener('click', (e) => {
      if (e.target.closest('.net-x')) return;
      if (busy) return;
      if (!d.on) return toast('Allume d’abord le Bluetooth', 'bad');
      btOp(x.c ? 'disconnect' : 'connect', x);
    });
    const del = document.createElement('span');
    del.className = 'net-x' + (btForget === x.m ? ' arm' : '');
    del.setAttribute('role', 'button');
    del.setAttribute('aria-label', 'Oublier ' + x.n);
    del.innerHTML = svgUse('i-trash');
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      if (btForget !== x.m) { btForget = x.m; toast('Touche encore pour oublier « ' + x.n + ' »'); renderBtDev(); setTimeout(() => { if (btForget === x.m) { btForget = ''; renderBtDev(); } }, 3000); return; }
      btForget = '';
      btOp('forget', x);
    });
    r.appendChild(del);
    mine.appendChild(r);
  }
  near.textContent = '';
  if (!others.length) near.innerHTML = d.scan ? '<p class="pcs-empty">Recherche en cours… mets l’appareil en mode appairage.</p>'
    : '<p class="pcs-empty">Touche « Rechercher » et mets l’appareil en mode appairage.</p>';
  for (const x of others) {
    const busy = btBusy.get(x.m);
    const r = netRow(svgUse(BT_ICON(x.i)), x.n, busy ? 'Appairage…' : 'Touche pour appairer', busy ? 'busy' : '');
    r.addEventListener('click', () => { if (!busy) btOp('pair', x); });
    near.appendChild(r);
  }
}
function btOp(op, x) {
  btBusy.set(x.m, op);
  send({ t: 'btd', op, m: x.m });
  buzz(8);
  renderBtDev();
}
function onBtDev(m) {
  if (m.t === 'btd-wait') { btBusy.set(m.m, m.op); renderBtDev(); return; }
  if (m.t === 'btd-done') {
    btBusy.delete(m.m);
    const name = ((btData && btData.list) || []).find((x) => x.m === m.m)?.n || 'L’appareil';
    const msg = { connect: [name + ' connecté', 'Connexion impossible : allumé et à portée ?'], pair: [name + ' appairé et connecté', 'Appairage impossible : mode appairage activé ?'],
      disconnect: [name + ' déconnecté', 'Déconnexion impossible'], forget: [name + ' oublié', 'Impossible de l’oublier'] }[m.op] || ['OK', 'Échec'];
    toast(m.ok ? msg[0] : msg[1], m.ok ? '' : 'bad');
    return;
  }
  btData = m;
  renderBtDev();
}
$('#btX').addEventListener('click', () => closeSheet());
$('#btScan').addEventListener('click', () => { if (btData && !btData.on) return toast('Allume d’abord le Bluetooth', 'bad'); send({ t: 'btd', op: 'scan' }); if (btData) { btData.scan = true; renderBtDev(); } });
$('#btPow').addEventListener('click', () => {
  const on = !(btData && btData.on);
  if (!on && transportOf(curLink()) === 'bt' && Date.now() - btPowArm > 3000) {
    btPowArm = Date.now();
    return toast('Control passe par le Bluetooth : touche encore pour couper', 'bad');
  }
  btPowArm = 0;
  send({ t: 'btd', op: 'power', on });
  if (btData) { btData.on = on; renderBtDev(); }
});

/* retour de la connexion (après un changement de réseau du PC, par exemple) */
function netResume() {
  if (sheetOpen === wifiSheet || wifiBusy) send({ t: 'wifi', op: 'list' });
  if (sheetOpen === btSheet) send({ t: 'btd', op: 'list' });
}


/* ================= 10.31 : Control sur iPhone =================
   Sur iPhone, Control est l'appli web servie par le PC, ajoutée à l'écran d'accueil (Safari) : pas
   d'APK, pas de pont Java. On détecte ce cas, on masque ce qu'Apple ne permet pas (Bluetooth, USB,
   vibrations), on suit l'encoche et le clavier d'iOS, et la dictée passe par la reconnaissance vocale
   du navigateur quand elle existe. Côté Android, un QR permet d'ouvrir Control sur un iPhone. */
var IS_WEB = !window.appPrefs;                                   // pas de pont Java : navigateur
var IS_IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
var WEB_IOS = IS_WEB && IS_IOS;
var STANDALONE = (window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
document.body.classList.toggle('web', IS_WEB);
document.body.classList.toggle('ios', WEB_IOS);
document.body.classList.toggle('standalone', STANDALONE);
if (WEB_IOS) {
  $('#tsPlay span').textContent = 'Tailscale sur l’App Store';
  document.addEventListener('gesturestart', (e) => e.preventDefault());       // pas de zoom à deux doigts
  if (window.visualViewport) {                                                 // le clavier d'iOS ne redimensionne pas la page
    const vv = window.visualViewport;
    // 10.50 : clavier ouvert, l'appli se cale sur la partie visible ; sinon elle couvre tout l'écran
    // (en plein écran, la hauteur donnée par iOS peut être trop courte : bande noire en bas)
    const root = document.documentElement;
    const fit = () => {
      const kb = root.clientHeight - vv.height > 120;
      document.body.classList.toggle('kb', kb);
      if (kb) root.style.setProperty('--vvh', Math.round(vv.height) + 'px'); else root.style.removeProperty('--vvh');
      if (window.scrollY) window.scrollTo(0, 0);
    };
    vv.addEventListener('resize', fit);
    vv.addEventListener('scroll', fit);
    fit();
  }
}

/* dictée et voix du navigateur (iPhone, navigateurs de bureau) quand l'appli Android n'est pas là */
(function webVoice() {
  if (window.appListen) return;
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const syn = window.speechSynthesis;
  if (!SR && !syn) return;
  let rec = null, said = '';
  const ev = (t, d) => { try { if (window.appVoiceEvent) window.appVoiceEvent(t, d); } catch {} };
  window.appListen = {
    available: () => !!SR,
    start() {
      if (!SR) return;
      try { if (rec) rec.abort(); } catch {}
      const r = new SR();
      rec = r; said = '';
      r.lang = 'fr-FR'; r.interimResults = true; r.continuous = false;
      r.onstart = () => ev('ready');
      r.onspeechstart = () => ev('begin');
      r.onresult = (e) => {
        let live = '';
        for (let i = e.resultIndex; i < e.results.length; i++) {
          if (e.results[i].isFinal) said += e.results[i][0].transcript; else live += e.results[i][0].transcript;
        }
        ev('partial', (said + live).trim());
        ev('level', 6 + Math.random() * 4);
      };
      r.onerror = (e) => {
        if (rec !== r) return;
        rec = null;
        const code = { 'no-speech': 6, 'not-allowed': 9, 'service-not-allowed': 9, 'audio-capture': 3, network: 2 }[e.error];
        if (e.error !== 'aborted') ev('error', code || 0);
      };
      r.onend = () => { if (rec !== r) return; rec = null; ev('end'); ev('final', said.trim()); };
      try { r.start(); } catch { rec = null; ev('error', 3); }
    },
    stop() { try { if (rec) rec.stop(); } catch {} },
    cancel() { const r = rec; rec = null; try { if (r) r.abort(); } catch {} },
    hush() { try { if (syn) syn.cancel(); } catch {} },
    speak(t) {
      if (!syn) return;
      try { syn.cancel(); const u = new SpeechSynthesisUtterance(String(t)); u.lang = 'fr-FR'; u.rate = 1.05; syn.speak(u); } catch {}
    },
  };
})();

/* guide « Sur l'écran d'accueil » (iPhone, dans Safari) */
function openIosGuide() {
  closePalette();
  const ts = tsPcAddr();
  const onTs = TS_RE.test(location.hostname);
  $('#iosTs').hidden = onTs;
  $('#iosTsGo').hidden = !ts || onTs || !target;
  openSheet($('#iosSheet'));
  store.set('ctl_tuto_ios', 1);
}
function maybeIosGuide() {
  if (!WEB_IOS || STANDALONE || store.get('ctl_tuto_ios', 0)) return;
  setTimeout(() => { if (!store.get('ctl_tuto_ios', 0) && !sheetOpen && !pin.classList.contains('on')) openIosGuide(); }, 1200);
}
$('#iosX').addEventListener('click', () => closeSheet());
$('#iosDone').addEventListener('click', () => closeSheet());
$('#iosOpen').addEventListener('click', () => openIosGuide());
$('#iosStore').addEventListener('click', () => openExt('https://apps.apple.com/app/tailscale/id1470499037'));
$('#iosTsGo').addEventListener('click', () => {
  const ts = tsPcAddr();
  if (ts && target) location.href = 'http://' + ts + ':' + (location.port || '8765') + '/?k=' + encodeURIComponent(target.token);
});
maybeIosGuide();
// ouverte dans Safari (pas depuis l'icône) : un rappel discret en haut de la console, masquable pour la séance
if (WEB_IOS && !STANDALONE && !sessionStorage.getItem('ctl_ios_tip')) document.body.classList.add('ios-tip-on');
// 10.52 : icône ajoutée avant la 10.51 (barre d'état transparente) : iOS garde ce réglage et rogne le bas de
// l'appli de la hauteur de la barre d'état. On le repère et on explique comment refaire l'icône.
(function iosOldIcon() {
  if (!WEB_IOS || !STANDALONE || sessionStorage.getItem('ctl_ios_tip')) return;
  const probe = document.createElement('div');
  probe.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:0;padding-top:env(safe-area-inset-top);visibility:hidden;pointer-events:none';
  document.body.appendChild(probe);
  const top = probe.offsetHeight;
  probe.remove();
  const portrait = matchMedia('(orientation: portrait)').matches;
  const full = portrait ? Math.max(screen.height, screen.width) : Math.min(screen.height, screen.width);
  if (top > 0 && window.innerHeight < full - 20) {
    $('#iosTipT').textContent = 'Le bas est rogné ?';
    $('#iosTipS').textContent = 'Supprime l’icône Control de l’écran d’accueil, puis ajoute-la de nouveau depuis Safari : elle s’ouvrira en plein écran.';
    document.body.classList.add('ios-tip-on');
  }
})();
$('#iosTipGo').addEventListener('click', () => openIosGuide());
$('#iosTipX').addEventListener('click', () => { sessionStorage.setItem('ctl_ios_tip', '1'); document.body.classList.remove('ios-tip-on'); });

/* Android : un QR à scanner avec l'iPhone (adresse Tailscale de préférence : l'icône marchera partout) */
let toIosMode = 'ts';
const toIosSeg = bindSeg($('#toIosSeg'), () => {});
function lanAddr() {
  const a = (lastInfo && lastInfo.addrs) || [];
  let host = '';
  try { host = new URL(target.http).hostname; } catch {}
  if (a.includes(host) && !TS_RE.test(host)) return host;
  return a.find((x) => !TS_RE.test(x) && !/^(172\.1[7-9]|172\.2\d|172\.3[01])\./.test(x)) || '';
}
/** Adresse à taper dans Safari pour relier un iPhone par code (nom du PC sur le réseau local). */
function updPairAddr() {
  const host = ((lastInfo && lastInfo.host) || '').split('.')[0];
  let port = '8765';
  try { port = new URL(target.http).port || (IS_WEB ? location.port : '') || '8765'; } catch {}
  const a = (host ? host + '.local' : 'nom-du-pc.local') + ':' + port;
  $$('.pair-addr').forEach((el) => { el.textContent = a; });
}
function renderToIos() {
  updPairAddr();
  const ts = tsPcAddr(), lan = lanAddr();
  if (toIosMode === 'ts' && !ts) toIosMode = 'lan';
  if (toIosMode === 'lan' && !lan && ts) toIosMode = 'ts';
  $('#toIosSeg').hidden = !(ts && lan);
  toIosSeg.set(toIosMode);
  const addr = toIosMode === 'ts' ? ts : lan;
  const img = $('#toIosQr');
  if (!addr || !target || !target.http) { img.removeAttribute('src'); $('#toIosNote').textContent = 'Connecte d’abord Control au PC.'; return; }
  img.src = target.http + '/link-qr.svg?k=' + encodeURIComponent(target.token) + '&a=' + encodeURIComponent(addr) + '&t=' + Date.now();
  img.onerror = () => { $('#toIosNote').textContent = 'Le serveur du PC ne sait pas encore faire ce code : mets-le à jour.'; };
  $('#toIosNote').textContent = toIosMode === 'ts'
    ? 'Adresse Tailscale (' + addr + ') : l’iPhone doit avoir Tailscale, connecté au même compte. L’icône marchera partout.'
    : 'Adresse Wi-Fi (' + addr + ') : l’iPhone doit être sur le même réseau que le PC.';
}
function openToIos() {
  if (!ready) return toast('PC hors ligne', 'bad');
  closePalette();
  toIosMode = tsPcAddr() ? 'ts' : 'lan';
  renderToIos();
  openSheet($('#toIosSheet'));
}
$$('#toIosSeg button').forEach((b) => b.addEventListener('click', () => { toIosMode = b.dataset.v; renderToIos(); }));
$('#toIosX').addEventListener('click', () => closeSheet());
$('#toIosOpen').addEventListener('click', () => openToIos());


/* ================= 10.34 : raccourcis d'édition en tête du clavier =================
   À la place des touches Super / Ctrl / Maj / Alt : les raccourcis qu'on utilise vraiment, un toucher
   chacun, adaptés au système du PC (⌘ sur Mac, Ctrl ailleurs). La rangée défile si l'écran est étroit. */
function renderQuick() {
  const box = $('#quick');
  if (!box) return;
  const c = cmdKey();
  const redo = OS === 'windows' ? 'ctrl+y' : c + '+shift+z';
  const items = [
    ['i-copy', 'Copier', c + '+c'], ['i-cliphist', 'Presse-papiers', () => openClipHist()],
    ['i-paste', 'Coller', c + '+v'], ['i-cut', 'Couper', c + '+x'],
    ['i-undo', 'Annuler', c + '+z'], ['i-redo', 'Rétablir', redo], ['i-selall', 'Tout sélect.', c + '+a'],
    ['i-search', 'Rechercher', c + '+f'], ['i-save', 'Enregistrer', c + '+s'],
  ];
  box.textContent = '';
  for (const [icon, label, combo] of items) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'mod qk';
    if (typeof combo === 'string') b.dataset.k = combo;
    b.innerHTML = `<svg aria-hidden="true"><use href="#${icon}"/></svg><span></span>`;
    b.lastChild.textContent = label;
    b.setAttribute('aria-label', typeof combo === 'string' ? label + ' (' + combo.split('+').map((k) => PRETTY[k] || k.toUpperCase()).join(' + ') + ')' : label);
    b.addEventListener('click', () => {
      if (typeof combo === 'function') { buzz(6); combo(); return; }
      pressKey(combo);
      b.classList.remove('done'); void b.offsetWidth; b.classList.add('done');
    });
    box.appendChild(b);
  }
}
renderQuick();


/* ================= 10.37 : presse-papiers du PC =================
   Le PC retient ses 25 dernières copies de texte (en mémoire). Ici on les retrouve : « Coller » remet
   la copie dans le presse-papiers du PC et fait Ctrl+V, « Copier ici » la garde sur le téléphone. */
const clipSheet = $('#clipSheet');
let clipData = null, clipTimer = null, clipWant = null, clipClearArm = 0;
function clipAgo(ts) {
  const s = Math.max(0, Date.now() / 1000 - ts);
  if (s < 50) return 'à l’instant';
  if (s < 3600) return 'il y a ' + Math.round(s / 60) + ' min';
  if (s < 86400) return 'il y a ' + Math.round(s / 3600) + ' h';
  return 'il y a ' + Math.round(s / 86400) + ' j';
}
function openClipHist() {
  if (!ready) return toast('PC hors ligne', 'bad');
  try { closePalette(); } catch {}
  renderClip();
  openSheet(clipSheet);
  send({ t: 'cliphist' });
  setTimeout(() => { if (!clipData && sheetOpen === clipSheet) $('#clipList').innerHTML = '<p class="pcs-empty">Le serveur du PC ne garde pas encore ses copies : mets-le à jour.</p>'; }, 4000);
  clearInterval(clipTimer);
  clipTimer = setInterval(() => { if (sheetOpen === clipSheet) send({ t: 'cliphist' }); else clearInterval(clipTimer); }, 3000);
}
function renderClip() {
  const box = $('#clipList');
  if (!clipData) { box.innerHTML = '<p class="pcs-empty">Lecture des copies du PC…</p>'; return; }
  box.textContent = '';
  $('#clipClear').hidden = !clipData.length;
  if (!clipData.length) { box.innerHTML = '<p class="pcs-empty">Rien pour l’instant : copie un texte sur le PC (Ctrl+C), il apparaîtra ici.</p>'; return; }
  for (const it of clipData) {
    const row = document.createElement('div');
    row.className = 'task clip-row';
    const t = document.createElement('p');
    t.className = 'clip-t';
    t.textContent = it.text;
    const meta = document.createElement('div');
    meta.className = 'clip-meta';
    const n = it.text.length + (it.cut ? '+' : '');
    meta.innerHTML = `<small></small><span class="clip-acts">
      <button class="chip solid" type="button" data-op="paste">Coller</button>
      <button class="chip" type="button" data-op="copy">Copier ici</button>
      <span class="net-x" role="button" data-op="del" aria-label="Retirer">${svgUse('i-trash')}</span></span>`;
    $('small', meta).textContent = clipAgo(it.at) + ' · ' + n + ' car.';
    meta.addEventListener('click', (e) => {
      const op = e.target.closest('[data-op]')?.dataset.op;
      if (!op) return;
      if (op === 'paste') { send({ t: 'cliphist', op: 'paste', id: it.id }); toast('Collé sur le PC'); buzz(8); }
      else if (op === 'copy') {
        if (it.cut) { clipWant = it.id; send({ t: 'cliphist', op: 'get', id: it.id }); }
        else { copyText(it.text); toast('Copié sur le téléphone'); }
        buzz(6);
      } else if (op === 'del') { send({ t: 'cliphist', op: 'del', id: it.id }); row.style.opacity = '.4'; }
    });
    t.addEventListener('click', () => row.classList.toggle('open'));
    row.append(t, meta);
    box.appendChild(row);
  }
}
function onClipHist(m) {
  if (m.t === 'cliphist-item') {
    if (clipWant === m.id) { copyText(m.text || ''); toast('Copié sur le téléphone'); clipWant = null; }
    return;
  }
  clipData = Array.isArray(m.list) ? m.list : [];
  if (sheetOpen === clipSheet) renderClip();
}
$('#clipX').addEventListener('click', () => closeSheet());
$('#clipClear').addEventListener('click', () => {
  if (Date.now() - clipClearArm > 3000) { clipClearArm = Date.now(); return toast('Touche encore pour tout effacer'); }
  clipClearArm = 0;
  send({ t: 'cliphist', op: 'clear' });
  toast('Copies du PC effacées');
});


/* ================= 10.44 : télés et enceintes =================
   Le PC trouve les appareils sur son Wi-Fi (Samsung, LG, Roku, Fire TV, Sonos, DLNA) et leur envoie les
   touches. Ici : la liste, puis une télécommande (télés, boîtiers) ou un volume précis (enceintes). */
/* ================= 10.57 : agents du PC et leurs limites (session, semaine, mois) ================= */
const limSheet = $('#limitsSheet');
var limData = null, limAsked = 0, limTimer = null;
function askLimits(force) {
  if (!ready) return;
  if (!force && Date.now() - limAsked < 60000) return;
  limAsked = Date.now();
  send({ t: 'agent-limits' });
}
function limLeft(ts) {
  const s = Math.max(0, Math.round(ts - Date.now() / 1000));
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d ? d + ' j ' + h + ' h' : h ? h + ' h ' + String(m).padStart(2, '0') : m + ' min';
}
function limWhen(ts) {
  try { return new Date(ts * 1000).toLocaleString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }); } catch { return ''; }
}
function limAgo(ts) {
  const s = Math.max(0, Date.now() / 1000 - ts);
  if (s < 3600) return 'il y a ' + Math.max(1, Math.round(s / 60)) + ' min';
  if (s < 86400) return 'il y a ' + Math.round(s / 3600) + ' h';
  return 'il y a ' + Math.round(s / 86400) + ' j';
}
const limLevel = (u) => (u >= 90 ? 'hi' : u >= 70 ? 'mid' : 'lo');
function limBar(w) {
  const el = document.createElement('div');
  el.className = 'lim-win ' + limLevel(w.used);
  const top = document.createElement('div'); top.className = 'lim-top';
  const lab = document.createElement('span'); lab.textContent = w.label;
  const pct = document.createElement('b'); pct.textContent = Math.round(w.used) + ' %';
  top.append(lab, pct);
  const bar = document.createElement('div'); bar.className = 'lim-bar';
  const fill = document.createElement('i'); fill.style.width = Math.min(100, Math.max(0, w.used)) + '%';
  bar.appendChild(fill);
  const sub = document.createElement('small');
  sub.textContent = w.resets ? 'Remise à zéro dans ' + limLeft(w.resets) + ' · ' + limWhen(w.resets) : 'Remise à zéro : date inconnue';
  el.append(top, bar, sub);
  return el;
}
function renderLimits() {
  const box = $('#limList');
  box.textContent = '';
  if (!limData) { box.innerHTML = '<p class="pcs-empty">Lecture des agents du PC…</p>'; return; }
  const list = limData.list || [];
  if (!list.length) { box.innerHTML = '<p class="pcs-empty">Aucun agent installé sur ce PC.</p>'; return; }
  for (const a of list) {
    const card = document.createElement('section');
    card.className = 'lim-card' + (a.id === agentId ? ' on' : '');
    const head = document.createElement('div'); head.className = 'lim-head';
    const name = document.createElement('b'); name.textContent = a.label;
    head.appendChild(name);
    if (a.id === agentId) { const t = document.createElement('span'); t.className = 'lim-tag'; t.textContent = 'Utilisé ici'; head.appendChild(t); }
    if (a.plan) { const t = document.createElement('span'); t.className = 'lim-tag plan'; t.textContent = 'Forfait ' + String(a.plan).replace(/^./, (c) => c.toUpperCase()); head.appendChild(t); }
    card.appendChild(head);
    if (a.windows && a.windows.length) {
      for (const w of a.windows) card.appendChild(limBar(w));
      if (a.at) { const f = document.createElement('small'); f.className = 'lim-at'; f.textContent = 'D’après la dernière utilisation, ' + limAgo(a.at); card.appendChild(f); }
    } else {
      const n = document.createElement('p'); n.className = 'lim-note'; n.textContent = a.note || 'Pas de compteur de limites.';
      card.appendChild(n);
    }
    box.appendChild(card);
  }
}
function renderLimSummary() {
  const btn = $('#agentLim'), bars = $('#agentLimBars');
  const a = limData && (limData.list || []).find((x) => x.id === agentId);
  bars.textContent = '';
  if (!a || !a.windows || !a.windows.length) {
    const s = document.createElement('span'); s.className = 'al-none'; s.textContent = 'Agents et limites';
    bars.appendChild(s);
  } else {
    for (const w of a.windows.slice(0, 2)) {
      const p = document.createElement('span'); p.className = 'al-pill ' + limLevel(w.used);
      p.textContent = w.label.replace(/ \(.+\)$/, '') + ' ' + Math.round(w.used) + ' %';
      bars.appendChild(p);
    }
  }
  btn.hidden = !limData;
}
function onLimits(m) {
  limData = m;
  renderLimSummary();
  if (sheetOpen === limSheet) renderLimits();
}
function openLimits() {
  if (!ready) return toast('PC hors ligne', 'bad');
  renderLimits();
  openSheet(limSheet);
  askLimits(true);
  clearInterval(limTimer);
  limTimer = setInterval(() => { if (sheetOpen === limSheet) askLimits(true); else clearInterval(limTimer); }, 30000);
}
$('#agentLim').addEventListener('click', () => { openLimits(); buzz(5); });
$('#limitsX').addEventListener('click', () => closeSheet());
const devSheet = $('#devSheet');
let devData = null, devScanning = false, devCur = null, devTimer = null, devForgetArm = 0;
const DEV_KIND = { samsung: 'Télé Samsung', lg: 'Télé LG', roku: 'Roku', firetv: 'Fire TV', androidtv: 'Android TV', sonos: 'Sonos', upnp: 'Enceinte' };
const spkVol = eslider($('#spkVol'), {
  min: 0, max: 100, step: 1, value: 30, throttle: 150, format: (v) => Math.round(v) + ' %',
  onInput: (v) => { $('#spkPct').textContent = Math.round(v) + ' %'; if (devCur) send({ t: 'dev', op: 'vol', id: devCur.id, v: Math.round(v) }); },
});
function openDevs() {
  if (!ready) return toast('PC hors ligne', 'bad');
  if (lastInfo && lastInfo.os && lastInfo.os !== 'linux') return toast('Disponible avec un PC Linux', 'bad');
  try { closePalette(); } catch {}
  devShowList();
  openSheet(devSheet);
  send({ t: 'dev', op: devData ? 'list' : 'scan' });
  setTimeout(() => { if (!devData && sheetOpen === devSheet) $('#devList').innerHTML = '<p class="pcs-empty">Le serveur du PC ne gère pas encore les télés : mets-le à jour.</p>'; }, 6000);
}
function devShowList() {
  devCur = null;
  clearInterval(devTimer);
  $('#devRemote').hidden = true;
  $('#devListWrap').hidden = false;
  $('#devTitle').textContent = 'Télés et enceintes';
  devHead(null);
  renderDevs();
}
function renderDevs() {
  const box = $('#devList');
  $('#devScan').classList.toggle('busy', devScanning);
  const empty = (title, sub, btn) => {
    box.innerHTML = `<div class="dev-empty"><span class="dev-empty-ic${btn ? '' : ' busy'}">${svgUse('i-tv')}</span><b>${title}</b><small>${sub}</small>`
      + (btn ? '<button class="go main" id="devRetry" type="button">Rechercher</button>' : '') + '</div>';
    if (btn) $('#devRetry').addEventListener('click', () => $('#devScan').click());
  };
  if (!devData || (!devData.length && devScanning)) return empty('Recherche…', 'Sur le Wi-Fi du PC', false);
  box.textContent = '';
  if (!devData.length) return empty('Aucun appareil trouvé', 'Allume-le sur le même Wi-Fi que le PC.', true);
  for (const d of devData) {
    const sub = [DEV_KIND[d.kind] || d.kind, d.model, d.off ? 'hors ligne' : ''].filter(Boolean).join(' · ');
    const r = netRow(svgUse(d.tv ? 'i-tv' : 'i-speaker'), d.name, sub, d.off ? 'off' : '');
    r.insertAdjacentHTML('beforeend', `<span class="net-lock">${svgUse('i-chevron')}</span>`);
    r.addEventListener('click', () => devOpen(d));
    box.appendChild(r);
  }
}
function devOpen(d) {
  devCur = d;
  $('#devListWrap').hidden = true;
  $('#devRemote').hidden = false;
  $('#devIc').innerHTML = svgUse(d.tv ? 'i-tv' : 'i-speaker');
  $('#devName').textContent = d.name;
  $('#devSub').textContent = [DEV_KIND[d.kind] || d.kind, d.ip].join(' · ');
  $('#devMsg').hidden = true;
  $('#devPair').hidden = true;
  $('#remoteTv').hidden = !d.tv;
  if (d.kind === 'androidtv' && !d.paired) atvAskCode('Demande du code à la télé…');
  $('#devSheet .dev-head').hidden = true;                          // le nom est dans l'en-tête de la feuille
  devHead(d);
  tvMode('pad');
  $('#remoteSpk').hidden = d.tv;
  $('#devForget').textContent = 'Oublier cet appareil';
  clearInterval(devTimer);
  if (!d.tv) {
    send({ t: 'dev', op: 'state', id: d.id });
    devTimer = setInterval(() => { if (sheetOpen === devSheet && devCur) send({ t: 'dev', op: 'state', id: devCur.id }); else clearInterval(devTimer); }, 4000);
  }
}
function devKey(k) {
  if (!devCur) return;
  send({ t: 'dev', op: 'key', id: devCur.id, k });
  buzz(6);
}
/* 10.60 : Android TV / Google TV — la télé affiche un code à 6 caractères, tapé une fois dans Control */
function atvAskCode(text) {
  if (!devCur) return;
  $('#devPairT').textContent = text;
  $('#devPair').hidden = false;
  $('#devPairCode').value = '';
  send({ t: 'dev', op: 'pair-start', id: devCur.id });
}
function atvSendCode() {
  const v = $('#devPairCode').value.replace(/[^0-9a-f]/gi, '').toUpperCase();
  if (v.length !== 6) { toast('Le code a 6 caractères', 'bad'); return; }
  if (!devCur) return;
  send({ t: 'dev', op: 'pair', id: devCur.id, code: v });
  $('#devPairT').textContent = 'Vérification du code…';
  buzz(6);
}
$('#devPairGo').addEventListener('click', atvSendCode);
$('#devPairCode').addEventListener('input', (e) => {
  const v = e.target.value.replace(/[^0-9a-f]/gi, '').toUpperCase().slice(0, 6);
  if (e.target.value !== v) e.target.value = v;
  if (v.length === 6) atvSendCode();
});
$('#devPairCode').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); atvSendCode(); } });
$('#devPairAgain').addEventListener('click', () => atvAskCode('Nouveau code demandé à la télé…'));
function onDev(m) {
  if (m.t === 'dev-pair') {
    if (devCur && m.id === devCur.id) {
      $('#devPairT').textContent = m.text;
      $('#devPairT').classList.toggle('bad', !!m.bad);
      $('#devPair').hidden = false;
      setTimeout(() => { try { $('#devPairCode').focus(); } catch {} }, 80);
    }
    if (!m.bad) toast('Regarde la télé : un code s’affiche');
    return;
  }
  if (m.t === 'dev-msg' && devCur && m.id === devCur.id && !m.bad && /^Télé reliée/.test(m.text || '')) {
    $('#devPair').hidden = true;
    devCur.paired = true;
    const e = (devData || []).find((x) => x.id === devCur.id);
    if (e) e.paired = true;
  }
  if (m.t === 'devs') {
    devData = m.list || [];
    devScanning = !!m.scanning;
    if (!devCur && sheetOpen === devSheet) renderDevs();
    return;
  }
  if (m.t === 'dev-state') {
    if (!devCur || m.id !== devCur.id) return;
    if (typeof m.vol === 'number' && !spkVol.dragging) { spkVol.set(m.vol); $('#spkPct').textContent = m.vol + ' %'; }
    $('#spkMute').classList.toggle('on', !!m.mute);
    $('#spkPlay').innerHTML = svgUse(m.playing ? 'i-pause' : 'i-play');
    $('#spkTitle').textContent = m.title || (m.playing ? 'Lecture en cours' : 'Rien en lecture');
    return;
  }
  if (m.t === 'dev-msg') {
    if (devCur && m.id === devCur.id) {
      const el = $('#devMsg');
      el.textContent = m.text;
      el.classList.toggle('bad', !!m.bad);
      el.hidden = false;
      clearTimeout(el._t);
      el._t = setTimeout(() => { el.hidden = true; }, m.bad ? 6000 : 15000);
    }
    toast(m.text, m.bad ? 'bad' : undefined);
  }
}
$$('#devRemote .rk[data-k]').forEach((b) => {
  if (b.dataset.rep) holdRepeat(b, () => devKey(b.dataset.k));
  else b.addEventListener('click', () => devKey(b.dataset.k));
});
$('#devX').addEventListener('click', () => closeSheet());
// 10.47 : télécommande télé, mode Pavé (glisser = flèches, toucher = OK) ou Clavier (texte vers la télé)
/** En-tête : liste (titre + recherche) ou appareil (retour, nom, marche/arrêt pour une télé). */
function devHead(d) {
  $('#devBackIc').hidden = !d;
  $('#devBack').hidden = true;
  $('#devScan').hidden = !!d;
  $('#devPower').hidden = !(d && d.tv);
  $('#devTitle').textContent = d ? d.name : 'Télés et enceintes';
  $('#devSheet').classList.toggle('dev-on', !!d);
}
$('#devBackIc').addEventListener('click', () => { devShowList(); buzz(5); });
$('#devPower').addEventListener('click', () => devKey('power'));
function tvMode(m) {
  $$('#tvSeg button').forEach((b) => { const on = b.dataset.tvm === m; b.classList.toggle('on', on); b.setAttribute('aria-selected', String(on)); });
  $('#tvPad').hidden = m !== 'pad';
  $('#tvKbd').hidden = m !== 'kbd';
  if (m === 'kbd') setTimeout(() => $('#tvText').focus(), 60);
}
$$('#tvSeg button').forEach((b) => b.addEventListener('click', () => { tvMode(b.dataset.tvm); buzz(5); }));
(function tvPad() {
  const pad = $('#tvPad');
  let x0 = 0, y0 = 0, id = null, sent = 0;
  const STEP = 56;                                   // une flèche tous les 56 px de glissement
  pad.addEventListener('pointerdown', (e) => {
    if (id !== null) return;
    id = e.pointerId; x0 = e.clientX; y0 = e.clientY; sent = 0;
    try { pad.setPointerCapture(id); } catch {}
    pad.classList.add('live');
  });
  pad.addEventListener('pointermove', (e) => {
    if (e.pointerId !== id) return;
    const dx = e.clientX - x0, dy = e.clientY - y0;
    const ax = Math.abs(dx), ay = Math.abs(dy);
    if (Math.max(ax, ay) < STEP) return;
    devKey(ax > ay ? (dx > 0 ? 'right' : 'left') : (dy > 0 ? 'down' : 'up'));
    sent++;
    x0 = e.clientX; y0 = e.clientY;                 // on repart d'ici : un long glissement fait plusieurs pas
  });
  const end = (e) => {
    if (e.pointerId !== id) return;
    const dx = e.clientX - x0, dy = e.clientY - y0;
    if (!sent && Math.max(Math.abs(dx), Math.abs(dy)) < 14 && e.type === 'pointerup') devKey('ok');
    else if (!sent && Math.max(Math.abs(dx), Math.abs(dy)) >= 24 && e.type === 'pointerup')
      devKey(Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'right' : 'left') : (dy > 0 ? 'down' : 'up'));
    id = null;
    pad.classList.remove('live');
  };
  pad.addEventListener('pointerup', end);
  pad.addEventListener('pointercancel', end);
})();
function tvSendText() {
  const el = $('#tvText'), s = el.value;
  if (!s.trim() || !devCur) return;
  send({ t: 'dev', op: 'text', id: devCur.id, s });
  el.value = '';
  buzz(6);
}
$('#tvSend').addEventListener('click', tvSendText);
$('#tvText').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); tvSendText(); } });
$('#devBack').addEventListener('click', () => devShowList());
$('#devScan').addEventListener('click', () => { devScanning = true; renderDevs(); send({ t: 'dev', op: 'scan' }); toast('Recherche des appareils…'); });
$('#devCard').addEventListener('click', () => openDevs());
$('#devAdd').addEventListener('click', () => {
  const ip = $('#devIp').value.trim();
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return toast('Adresse du type 192.168.1.20', 'bad');
  send({ t: 'dev', op: 'add', ip, kind: $('#devKind').value });
  $('#devIp').value = '';
  $('#devAddBox').open = false;
  toast('Appareil ajouté');
});
$('#devForget').addEventListener('click', () => {
  if (!devCur) return;
  if (Date.now() - devForgetArm > 3000) { devForgetArm = Date.now(); $('#devForget').textContent = 'Touche encore pour l’oublier'; return; }
  send({ t: 'dev', op: 'forget', id: devCur.id });
  devForgetArm = 0;
  devShowList();
});


/* ================= 10.45 : glisser le doigt pour changer de page =================
   De droite à gauche : page suivante du dock ; de gauche à droite : page précédente. La page suit un peu
   le doigt. Pas de glissement là où il sert déjà : pavé, aperçu de l'écran, curseurs, rangées qui défilent
   de côté, champs de texte, touches qui se répètent, et les bords (geste « retour » d'Android).
   Sur la page du pavé, on glisse sur le dock ou la barre du haut. */
(function swipeTabs() {
  const main = document;                       // contenu des pages, mais aussi dock et barre du haut (la page du pavé n'a presque que le pavé)
  const ZONE = 'main,.dock,header.top';
  const NOGO = '#pad,.clicks,#shotWrap,.eslider,.rail,.quick,.agent-pick,.agent-sugg,.seg,.vol-row,input,textarea,select,.key[data-repeat],[data-noswipe]';
  const order = () => $$('.dock .tab').map((t) => t.dataset.view);
  let sx = 0, sy = 0, st = 0, on = false, dir = 0, cur = null;
  const reset = (animate) => {
    if (!cur) return;
    const v = cur;
    v.style.transition = animate ? 'transform .28s var(--out),opacity .28s var(--out)' : '';
    v.style.transform = '';
    v.style.opacity = '';
    if (animate) setTimeout(() => { v.style.transition = ''; }, 300);
  };
  main.addEventListener('touchstart', (e) => {
    on = false;
    if (e.touches.length !== 1 || sheetOpen || pin.classList.contains('on') || (typeof gOpen !== 'undefined' && gOpen)) return;
    const t = e.touches[0];
    if (t.clientX < 24 || t.clientX > window.innerWidth - 24) return;
    if (!e.target.closest || !e.target.closest(ZONE) || e.target.closest(NOGO)) return;
    sx = t.clientX; sy = t.clientY; st = e.timeStamp; dir = 0; on = true;
    cur = $('#view-' + view);
  }, { passive: true });
  main.addEventListener('touchmove', (e) => {
    if (!on) return;
    if (e.touches.length !== 1) { on = false; reset(true); return; }
    const t = e.touches[0], dx = t.clientX - sx, dy = t.clientY - sy;
    if (!dir) {
      if (Math.abs(dx) < 12 && Math.abs(dy) < 12) return;
      dir = Math.abs(dx) > Math.abs(dy) * 1.3 ? 1 : -1;          // décidé une fois : horizontal, ou défilement vertical
      if (dir < 0) { on = false; return; }
    }
    const o = order(), i = o.indexOf(view);
    const edge = (dx > 0 && i <= 0) || (dx < 0 && i >= o.length - 1);
    cur.style.transition = 'none';
    cur.style.transform = 'translateX(' + (dx * (edge ? 0.1 : 0.28)) + 'px)';
    cur.style.opacity = String(1 - Math.min(0.3, Math.abs(dx) / 1000));
  }, { passive: true });
  main.addEventListener('touchend', (e) => {
    if (!on || dir !== 1) { on = false; return; }
    on = false;
    const t = e.changedTouches[0], dx = t.clientX - sx, dt = e.timeStamp - st;
    reset(true);
    const o = order(), i = o.indexOf(view);
    if (Math.abs(dx) < 80 && !(Math.abs(dx) > 40 && dt < 250)) return;   // trop court (sauf un geste vif)
    const k = dx < 0 ? i + 1 : i - 1;
    if (k < 0 || k >= o.length) return;
    window.__swipeDir = dx < 0 ? 1 : -1;
    goTab(o[k]);
  }, { passive: true });
  main.addEventListener('touchcancel', () => { on = false; reset(true); }, { passive: true });
})();


/* ================= 10.64 : bureaux sur le pavé, saisie qui reste sur le pavé, captures, notifications, volume, GPS ================= */
/* --- bureaux : dix boutons au-dessus du pavé (les mêmes actions que la page Actions) --- */
const wsbar = $('#wsbar');
let wsCur = 0;
(function buildWs() {
  if (!wsbar) return;
  for (let i = 1; i <= 10; i++) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = String(i);
    b.dataset.ws = String(i);
    b.setAttribute('aria-label', 'Bureau ' + i);
    b.addEventListener('click', () => {
      if (!ready) return toast('PC hors ligne', 'bad');
      buzz(6);
      fire('ws.' + i, null);
      setTimeout(askInfo, 450);
    });
    wsbar.appendChild(b);
  }
})();
function paintWs() {
  if (!wsbar) return;
  const cur = lastInfo && +lastInfo.ws ? +lastInfo.ws : 0;
  if (cur === wsCur) return;
  wsCur = cur;
  $$('button', wsbar).forEach((b) => b.classList.toggle('on', +b.dataset.ws === cur));
}

/* --- saisie : la barre du clavier se pose sur le pavé, on ne change pas de page --- */
const fieldRow = $('#view-keys .field-row'), padFieldHost = $('#padField'), keysView = $('#view-keys');
function padFieldOn() {
  if (!padFieldHost || !fieldRow) return;
  padFieldHost.hidden = false;
  if (fieldRow.parentElement !== padFieldHost) padFieldHost.appendChild(fieldRow);
}
function padFieldOff() {
  if (!padFieldHost || !fieldRow) return;
  padFieldHost.hidden = true;
  if (fieldRow.parentElement !== keysView) keysView.prepend(fieldRow);
}

/* --- captures de la caméra du PC : photo et vidéo, enregistrées dans ~/Control --- */
const shotCap = $('#shotCap'), capPhotoBtn = $('#capPhoto'), capVideoBtn = $('#capVideo');
let capRecOn = false;
function paintCap() { if (shotCap) shotCap.hidden = !(shotSrc === 'cam'); }
function paintCapRec() {
  if (!capVideoBtn) return;
  capVideoBtn.setAttribute('aria-pressed', String(capRecOn));
  capVideoBtn.classList.toggle('on', capRecOn);
  if (capRecOn) { clearTimeout(shotTimer); shotSay('Enregistrement vidéo en cours…'); }
  else if (shotOn && !shotPaused) shotNext();
}
if (capPhotoBtn) capPhotoBtn.addEventListener('click', (e) => {
  e.stopPropagation(); buzz(8);
  if (!ready) return toast('PC hors ligne', 'bad');
  toast('Photo…');
  send({ t: 'cam-snap' });
});
if (capVideoBtn) capVideoBtn.addEventListener('click', (e) => {
  e.stopPropagation(); buzz(8);
  if (!ready) return toast('PC hors ligne', 'bad');
  send({ t: 'cam-rec', op: capRecOn ? 'stop' : 'start' });
});

/* --- notification de fin de travail de l'agent du PC, avec un rapport bref --- */
function agentNotify(text, ok) {
  const body = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 220) || (ok ? 'C’est fait.' : 'Échec.');
  const title = (agentLabel() || 'Agent') + (ok ? ' : terminé' : ' : échec');
  try { if (window.appNotify && appNotify.notify) { appNotify.notify(title, body); return; } } catch {}
  try { if ('Notification' in window && Notification.permission === 'granted') new Notification(title, { body }); } catch {}
}

/* --- les boutons de volume du téléphone règlent le son du PC (option) --- */
bindSwitch($('#volKeys'), (on) => {
  tune.volKeys = on; saveTune();
  try { if (window.appPrefs && appPrefs.setVolKeys) appPrefs.setVolKeys(on); } catch {}
});
window.appVolKey = (d) => { try { volStep(d > 0 ? 1 : -1); } catch {} };

/* --- position GPS : celle du téléphone (c'est celle du PC quand tu es à côté de lui) --- */
function locate() {
  const out = $('#locOut');
  if (!out) return;
  if (!navigator.geolocation) { out.textContent = 'GPS indisponible sur cet appareil.'; return; }
  try { if (window.appLoc && appLoc.ensure) appLoc.ensure(); } catch {}
  out.textContent = 'Recherche du signal GPS…';
  navigator.geolocation.getCurrentPosition((pos) => {
    const la = pos.coords.latitude, lo = pos.coords.longitude, acc = Math.round(pos.coords.accuracy || 0);
    out.textContent = '';
    const t = document.createElement('span');
    t.textContent = la.toFixed(5) + ', ' + lo.toFixed(5) + ' · ±' + acc + ' m ';
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'link-btn'; b.textContent = 'Ouvrir dans Maps';
    b.addEventListener('click', () => {
      const url = 'https://www.google.com/maps/search/?api=1&query=' + la + ',' + lo;
      try { if (window.appPrefs && appPrefs.openUrl) { appPrefs.openUrl(url); return; } } catch {}
      window.open(url, '_blank', 'noopener');
    });
    out.append(t, b);
  }, (err) => {
    out.textContent = err.code === 1 ? 'Position refusée : autorise la localisation pour Control.'
      : 'Position indisponible : pas de signal GPS.';
  }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 });
}
const locBtn = $('#locBtn');
if (locBtn) locBtn.addEventListener('click', () => { buzz(6); locate(); });

/* ================= 10.64 : sessions des agents du PC (historique + parler directement) ================= */
const sessSheet = $('#sessSheet'), sessList = $('#sessList'), sessBar = $('#sessBar'), sessName = $('#sessName');
let sessCur = null;
function agentName(id) { const a = agentList.find((x) => x.id === id); return a ? a.label : (id || 'Agent'); }
function openSess() {
  if (!ready) return toast('PC hors ligne', 'bad');
  openSheet(sessSheet);
  sessList.textContent = '';
  const p = document.createElement('p');
  p.className = 'sheet-lede';
  p.textContent = 'Lecture des sessions du PC…';
  sessList.appendChild(p);
  send({ t: 'agent-sessions' });
}
function onSessions(m) {
  const list = Array.isArray(m.list) ? m.list : [];
  sessList.textContent = '';
  if (!list.length) {
    const p = document.createElement('p');
    p.className = 'sheet-lede';
    p.textContent = 'Aucune session trouvée sur ce PC.';
    sessList.appendChild(p);
    return;
  }
  for (const s of list) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'sess-it' + (sessCur && sessCur.id === s.id ? ' on' : '');
    const t = document.createElement('b');
    t.textContent = s.title || 'Session';
    const sm = document.createElement('small');
    sm.textContent = agentName(s.agent) + ' · ' + (s.at ? fmtAgo(s.at) : 'date inconnue') + (s.n ? ' · ' + s.n + ' messages' : '');
    b.append(t, sm);
    b.addEventListener('click', () => { buzz(6); openSession(s); });
    sessList.appendChild(b);
  }
}
function openSession(s) {
  sessCur = { id: s.id, agent: s.agent, title: s.title || 'Session', cwd: s.cwd || '' };
  closeSheet();
  sessBar.hidden = false;
  sessName.textContent = agentName(s.agent) + ' · ' + sessCur.title;
  $('#agentPick').hidden = true;                        // les pastilles d'agent ne s'appliquent pas à une session
  $('#agentNote').textContent = 'Tu écris dans cette session';
  agentHist = []; agentRun = null;
  agentLog.textContent = '';
  $('#view-agent').classList.add('has-log');
  const p = document.createElement('p');
  p.className = 'bub me';
  p.textContent = 'Chargement de la conversation…';
  agentLog.appendChild(p);
  send({ t: 'agent-session', agent: s.agent, id: s.id });
}
/* 10.66 : un message d'agent doit se lire — ni JSON d'outil, ni codes d'échappement, ni markdown brut */
function cleanAgentText(t) {
  let s = String(t || '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').trim();
  if (!s) return '';
  if (s[0] === '{' || s[0] === '[') {
    try {
      const o = JSON.parse(s);
      const pick = (v) => (typeof v === 'string' && v.trim() ? v.trim() : '');
      s = Array.isArray(o)
        ? o.map((b) => (b && typeof b === 'object' ? pick(b.text) : '')).filter(Boolean).join(' ')
        : pick(o.text) || pick(o.content) || pick(o.output) || pick(o.result) || '';
    } catch { s = ''; }
  }
  s = s.replace(/[`*_#>]+/g, '').replace(/\s+/g, ' ').trim();
  return s.length > 600 ? s.slice(0, 598) + '…' : s;
}
function onSessionMsgs(m) {
  if (!sessCur || m.id !== sessCur.id) return;
  const msgs = (Array.isArray(m.msgs) ? m.msgs : [])
    .map((x) => ({ role: x.role, text: cleanAgentText(x.text) }))
    .filter((x) => x.text);
  agentLog.textContent = '';
  if (!msgs.length) {
    const p = document.createElement('p');
    p.className = 'bub me';
    p.textContent = 'Historique illisible pour cette session : écris ci-dessous pour lui parler.';
    agentLog.appendChild(p);
    return;
  }
  for (const x of msgs) {
    const p = document.createElement('p');
    p.className = 'bub ' + (x.role === 'user' ? 'me' : 'ag');
    p.textContent = x.text;
    agentLog.appendChild(p);
  }
  agentLog.scrollTop = agentLog.scrollHeight;
}
function quitSession() {
  sessCur = null;
  sessBar.hidden = true;
  try { renderAgents(); } catch {}                      // les pastilles d'agent reviennent
  try { renderAgent(); } catch {}
}
$('#agentSess').addEventListener('click', () => { buzz(5); openSess(); });
$('#sessX').addEventListener('click', () => closeSheet());
$('#sessNew').addEventListener('click', () => { quitSession(); closeSheet(); });
$('#sessQuit').addEventListener('click', () => { buzz(5); quitSession(); });

/* ================= 10.64 : guide de démarrage ================= */
const guide = $('#guide');
function showGuide(on) {
  if (!guide) return;
  guide.hidden = !on;
  store.set('ctl_guide', on ? 0 : 1);
}
if (guide && !store.get('ctl_guide', 0)) guide.hidden = false;
$('#guideX').addEventListener('click', () => { buzz(5); showGuide(false); });
$('#guideGo').addEventListener('click', () => { buzz(6); showGuide(false); });
const guideBtn = $('#guideBtn');
if (guideBtn) guideBtn.addEventListener('click', () => {
  buzz(5);
  showGuide(true);
  closeSheet();
  goTab('home');
});

/* ================= 10.65 : captures aussi sur le téléphone, aperçu flottant, Picture-in-Picture ================= */
/* --- la capture de la caméra du PC arrive aussi dans le téléphone (Téléchargements/Control) --- */
function saveOnPhone(name) {
  if (!name || !httpOk()) return;
  const url = `${target.http}/dl?k=${encodeURIComponent(target.token)}&n=${encodeURIComponent(name)}`;
  if (window.appFiles) { try { appFiles.download(url, name); return; } catch {} }
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
}

/* --- aperçu flottant : il suit l'aperçu du PC quand on quitte la page Écran --- */
const pip = $('#pip'), pipShot = $('#pipShot');
let pipOn = false, pipTimer = null, pipDrag = null;
let pipBig = false;
function pipNext() {
  clearTimeout(pipTimer);
  if (!pipOn) return;
  if (!target || !ready || target.bt) { pipTimer = setTimeout(pipNext, 1200); return; }
  pipShot.src = `${target.http}/shot.jpg?k=${encodeURIComponent(target.token)}&w=${pipBig ? 900 : 480}&t=${Date.now()}`;
}
const pipBigBtn = $('#pipBig');
if (pipBigBtn) pipBigBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  pipBig = !pipBig;
  pip.classList.toggle('big', pipBig);
  buzz(5);
});
if (pipShot) {
  pipShot.addEventListener('load', () => { if (pipOn) pipTimer = setTimeout(pipNext, 110); });
  pipShot.addEventListener('error', () => { if (pipOn) pipTimer = setTimeout(pipNext, 1200); });
}
function pipShow(on) {
  pipOn = !!on;
  if (!pip) return;
  pip.hidden = !pipOn;
  if (pipOn) pipNext();
  else { clearTimeout(pipTimer); pipShot.removeAttribute('src'); }
}
if (pip) {
  $('#pipX').addEventListener('click', (e) => { e.stopPropagation(); buzz(5); pipShow(false); });
  // glisser = déplacer la fenêtre ; toucher = revenir à la page Écran
  pip.addEventListener('pointerdown', (e) => {
    if (e.target.closest('#pipX,#pipBig')) return;
    pipDrag = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false, r: pip.getBoundingClientRect() };
    try { pip.setPointerCapture(e.pointerId); } catch {}
  });
  pip.addEventListener('pointermove', (e) => {
    if (!pipDrag || e.pointerId !== pipDrag.id) return;
    const dx = e.clientX - pipDrag.x, dy = e.clientY - pipDrag.y;
    if (Math.hypot(dx, dy) > 6) pipDrag.moved = true;
    if (!pipDrag.moved) return;
    pip.style.left = (pipDrag.r.left + dx) + 'px';
    pip.style.top = (pipDrag.r.top + dy) + 'px';
    pip.style.right = 'auto'; pip.style.bottom = 'auto';
  });
  const end = (e) => {
    if (!pipDrag || e.pointerId !== pipDrag.id) return;
    const moved = pipDrag.moved;
    pipDrag = null;
    if (!moved) { buzz(6); goTab('screen'); }
  };
  pip.addEventListener('pointerup', end);
  pip.addEventListener('pointercancel', () => { pipDrag = null; });
}
/* --- bouton « Détacher » : l'aperçu se détache en petite fenêtre et on revient à la page d'avant --- */
const shotDetach = $('#shotDetach');
if (shotDetach) shotDetach.addEventListener('click', () => {
  if (!shotOn) return toast('Lance d’abord l’aperçu', 'bad');
  buzz(6);
  pipShow(true);
  goTab(prevView && prevView !== 'screen' ? prevView : 'home');
});

/* --- hors de l'appli : Picture-in-Picture, l'aperçu du PC reste visible par-dessus les autres applis --- */
window.appPip = (on) => {
  document.body.classList.toggle('pipmode', !!on);
  if (on) { try { goTab('screen'); } catch {} }
};

/* ================= 10.66 : mini tutoriels par page (activables et désactivables) ================= */
const TUTOS = {
  home: ['Console', 'L’îlot en haut montre l’état du lien avec le PC : touche-le pour le chercher ou scanner son QR.',
    'Les cartes lancent ce qu’on fait le plus souvent.'],
  pad: ['Pavé', 'Glisse pour déplacer la souris, tape pour cliquer. Deux doigts : défiler. Appui long : glisser-déposer.',
    'Les boutons ronds du haut changent de bureau.'],
  keys: ['Clavier', 'Écris ici : le texte part sur le PC. Entrée envoie la touche Entrée du PC.',
    'Les rangées du bas sont des raccourcis et des touches de fonction.'],
  screen: ['Écran', 'Tu vois le PC en direct : pince pour zoomer, glisse pour te déplacer.',
    'Le bouton Détacher garde l’aperçu visible sur une autre page, et on peut l’agrandir.',
    'Caméra : la photo et la vidéo s’enregistrent sur le PC et sur le téléphone.'],
  agent: ['Agent', 'Écris une demande : l’agent du PC agit et te montre ses commandes.',
    'Sessions : relis une conversation déjà ouverte et écris dedans.',
    'Tu reçois une notification quand il a terminé.'],
  acts: ['Actions', 'Cherche une action en haut, ou parcours les sections.',
    'Appui long sur une ligne : la mettre en favori.Certaines actions se confirment en maintenant.'],
};
const tuto = $('#tuto');
function showTuto(v) {
  if (!tuto) return;
  const t = TUTOS[v];
  const sec = $('#view-' + v);
  if (sec && tuto.parentElement !== sec) sec.insertBefore(tuto, sec.firstChild);   // dans le flux : jamais par-dessus la page
  if (!t || tune.tutos === false || store.get('ctl_tuto_' + v, 0)) { tuto.hidden = true; return; }
  $('#tutoT').textContent = t[0];
  const ul = $('#tutoL');
  ul.textContent = '';
  for (const line of t.slice(1)) {
    const li = document.createElement('li');
    li.textContent = line;
    ul.appendChild(li);
  }
  tuto.hidden = false;
}
function closeTuto(v, all) {
  if (!tuto) return;
  if (all) { tune.tutos = false; saveTune(); try { setSwitch($('#tutoSw'), false); } catch {} }
  else store.set('ctl_tuto_' + v, 1);
  tuto.hidden = true;
  buzz(5);
}
if (tuto) {
  $('#tutoX').addEventListener('click', () => closeTuto(view));
  $('#tutoGo').addEventListener('click', () => closeTuto(view));
  $('#tutoOff').addEventListener('click', () => closeTuto(view, true));
}
bindSwitch($('#tutoSw'), (on) => { tune.tutos = on; saveTune(); if (on) showTuto(view); else tuto.hidden = true; });
const tutoReset = $('#tutoReset');
if (tutoReset) tutoReset.addEventListener('click', () => {
  for (const k of Object.keys(TUTOS)) store.set('ctl_tuto_' + k, 0);
  tune.tutos = true; saveTune();
  try { setSwitch($('#tutoSw'), true); } catch {}
  closeSheet();
  goTab(view);
  showTuto(view);
  buzz(6);
});
showTuto(view);
