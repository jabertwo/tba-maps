'use strict';

/* ======================================================================== Hilfsfunktionen */

const $ = (sel, el = document) => el.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

const STATUS = {
  ready: { label: 'Bereit zur Abholung', short: 'Bereit', cls: 'ready', order: 0 },
  not_ready: { label: 'Noch nicht bereit', short: 'Nicht bereit', cls: 'not-ready', order: 1 },
  collected: { label: 'Abgeholt', short: 'Abgeholt', cls: 'collected', order: 2 },
};

const ROLE_INFO = {
  crew: { label: 'Sammeltrupp', icon: '🌲' },
  driver: { label: 'Fahrer', icon: '🚚' },
  admin: { label: 'Orga', icon: '⭐' },
};

const state = {
  config: null,
  me: null,
  piles: [],
  map: null,
  layer: null,
  myPos: null,
  myAccuracy: null,
  myMarker: null,
  myCircle: null,
  geoWatch: null,
  firstFix: true,
  firstLoad: true,
  placing: false,
  draftMarker: null,
  showCollected: false,
  // {kind: 'pile', id} | {kind: 'new', lat, lng} | {kind: 'list'} | {kind: 'users'} | {kind: 'user', user}
  // | {kind: 'account', form}
  sheet: null,
  confirmDelete: false,
  busy: false,
  pollTimer: null,
  users: [],
  drivers: [], // aktive Fahrer zum Zuweisen (nur Orga)
};

const role = () => state.me?.role;
const can = {
  create: () => ['crew', 'admin'].includes(role()),
  collect: () => ['driver', 'admin'].includes(role()),
  remove: (p) => role() === 'admin' || (role() === 'crew' && p.status !== 'collected'),
  assign: () => role() === 'admin',
};
// Fahrer bekommen vom Server nur die ihnen zugewiesenen Tannenbaumhaufen
const onlyOwn = () => role() === 'driver';

async function api(path, opts = {}) {
  let res;
  try {
    res = await fetch(path, { credentials: 'same-origin', ...opts });
  } catch (e) {
    throw new Error('Keine Verbindung zum Server');
  }
  let data = null;
  try { data = await res.json(); } catch (e) { /* kein JSON */ }
  if (res.status === 401 && path !== '/api/login') {
    showLogin();
    throw new Error('Bitte neu anmelden');
  }
  if (!res.ok) {
    const detail = data?.detail;
    throw new Error(typeof detail === 'string' ? detail : `Fehler ${res.status}`);
  }
  return data;
}

const jsonBody = (obj, method = 'POST') => ({
  method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(obj),
});

function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const time = d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
  if (d.toDateString() === new Date().toDateString()) return `${time} Uhr`;
  return `${d.toLocaleDateString('de-DE', { weekday: 'short', day: '2-digit', month: '2-digit' })} ${time} Uhr`;
}

function distance(a, b) {
  const R = 6371000;
  const rad = (x) => (x * Math.PI) / 180;
  const dLat = rad(b[0] - a[0]);
  const dLng = rad(b[1] - a[1]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function fmtDist(m) {
  if (m == null) return '';
  if (m < 1000) return `${Math.round(m / 10) * 10} m`;
  return `${(m / 1000).toFixed(1).replace('.', ',')} km`;
}

const pileDist = (p) => (state.myPos ? distance(state.myPos, [p.lat, p.lng]) : null);
const navUrl = (p) => `https://www.google.com/maps/dir/?api=1&destination=${p.lat},${p.lng}`;
const findPile = (id) => state.piles.find((p) => p.id === id);

/* Fotos vor dem Hochladen verkleinern – spart mobiles Datenvolumen bei schlechtem Netz */
async function shrinkImage(file, maxDim = 1600, quality = 0.82) {
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const scale = Math.min(1, maxDim / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
    bmp.close?.();
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
    return blob && blob.size < file.size ? blob : file;
  } catch (e) {
    return file; // Server verarbeitet auch das Original
  }
}

/* ======================================================================== Toast */

let toastTimer = null;
function toast(text, { error = false, action = null, onAction = null, ms = 4000 } = {}) {
  const el = $('#toast');
  const btn = $('#toast-action');
  $('#toast-text').textContent = text;
  el.classList.toggle('error', error);
  btn.hidden = !action;
  btn.textContent = action || '';
  btn.onclick = action ? () => { hideToast(); onAction(); } : null;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, ms);
}
function hideToast() { $('#toast').hidden = true; }

/* ======================================================================== Anmeldung */

function showLogin() {
  stopPolling();
  closeSheet(true);
  state.me = null;
  $('#app').hidden = true;
  $('#login').hidden = false;
  $('#login-error').textContent = '';
  $('#login-password').value = '';
  let saved = '';
  try { saved = localStorage.getItem('tba-username') || ''; } catch (e) { /* egal */ }
  if (saved && !$('#login-name').value) $('#login-name').value = saved;
}

async function submitLogin(ev) {
  ev.preventDefault();
  const btn = ev.submitter || $('#login-form button[type=submit]');
  const username = $('#login-name').value.trim();
  if (!username) { $('#login-error').textContent = 'Bitte den Benutzernamen eingeben.'; return; }
  btn.disabled = true;
  $('#login-error').textContent = '';
  try {
    state.me = await api('/api/login', jsonBody({ username, password: $('#login-password').value }));
    try { localStorage.setItem('tba-username', username); } catch (e) { /* egal */ }
    $('#login-password').value = '';
    startApp();
  } catch (e) {
    $('#login-error').textContent = e.message;
  } finally {
    btn.disabled = false;
  }
}

async function logout() {
  try { await api('/api/logout', { method: 'POST' }); } catch (e) { /* egal */ }
  showLogin();
}

/* ======================================================================== App-Start */

function startApp() {
  $('#login').hidden = true;
  $('#app').hidden = false;
  $('#who').innerHTML = `${esc(state.me.name)}<small>${esc(state.me.roleLabel)}</small>`;
  state.showCollected = false;
  state.placing = false;
  state.drivers = [];
  if (can.assign()) loadDrivers();
  initMap();
  renderBottombar();
  startGeolocation();
  refresh();
  startPolling();
}

function initMap() {
  if (state.map) { state.map.invalidateSize(); return; }
  const cfg = state.config;
  state.map = L.map('map', { zoomControl: false }).setView(cfg.center, cfg.zoom);
  L.control.zoom({ position: 'topright', zoomInTitle: 'Näher', zoomOutTitle: 'Weiter weg' }).addTo(state.map);
  L.tileLayer(cfg.tileUrl, { maxZoom: 19, attribution: cfg.tileAttribution }).addTo(state.map);
  state.layer = L.layerGroup().addTo(state.map);
  state.map.on('dragstart', () => $('#btn-locate').classList.remove('active'));
}

function startGeolocation() {
  if (!('geolocation' in navigator) || state.geoWatch != null) return;
  state.geoWatch = navigator.geolocation.watchPosition((pos) => {
    state.myPos = [pos.coords.latitude, pos.coords.longitude];
    state.myAccuracy = pos.coords.accuracy;
    if (!state.myMarker) {
      state.myCircle = L.circle(state.myPos, {
        radius: state.myAccuracy, color: '#1d4ed8', weight: 1, fillOpacity: 0.1, interactive: false,
      }).addTo(state.map);
      state.myMarker = L.circleMarker(state.myPos, {
        radius: 10, color: '#fff', weight: 3, fillColor: '#1d4ed8', fillOpacity: 1, interactive: false,
      }).addTo(state.map);
    } else {
      state.myMarker.setLatLng(state.myPos);
      state.myCircle.setLatLng(state.myPos).setRadius(state.myAccuracy);
    }
    if (state.firstFix) {
      state.firstFix = false;
      // Sammeltrupps starten an ihrem Standort, Fahrer sehen zuerst alle Tannenbaumhaufen
      if (can.create() || !state.piles.length) state.map.setView(state.myPos, 17);
    }
    if (state.placing && $('#btn-locate').classList.contains('active')) state.map.setView(state.myPos);
    if (state.sheet?.kind === 'list') renderSheet();
  }, (err) => {
    if (err.code === err.PERMISSION_DENIED) {
      toast('Standort ist gesperrt – bitte in den Browser-Einstellungen erlauben.', { error: true, ms: 6000 });
    }
  }, { enableHighAccuracy: true, maximumAge: 10000, timeout: 30000 });
}

function locateMe() {
  if (!state.myPos) {
    toast('Standort noch nicht bekannt – GPS an und Standort erlaubt?', { error: true });
    return;
  }
  state.map.setView(state.myPos, Math.max(state.map.getZoom(), 17));
  $('#btn-locate').classList.add('active');
}

/* ======================================================================== Daten */

async function refresh() {
  try {
    state.piles = await api('/api/piles');
    $('#offline').hidden = true;
  } catch (e) {
    if (state.me) $('#offline').hidden = false;
    return;
  }
  renderMarkers();
  renderStats();
  if (state.firstLoad) {
    state.firstLoad = false;
    const open = state.piles.filter((p) => p.status !== 'collected');
    if (open.length && !(can.create() && state.myPos)) {
      state.map.fitBounds(L.latLngBounds(open.map((p) => [p.lat, p.lng])), { padding: [60, 60], maxZoom: 17 });
    }
  }
  if (!state.busy && ['pile', 'list'].includes(state.sheet?.kind)) {
    if (state.sheet.kind === 'pile' && !findPile(state.sheet.id)) closeSheet();
    else if (!state.confirmDelete) renderSheet();
  }
}

function startPolling() {
  stopPolling();
  state.pollTimer = setInterval(() => {
    if (document.visibilityState === 'visible') refresh();
  }, (state.config.pollSeconds || 15) * 1000);
}
function stopPolling() { clearInterval(state.pollTimer); state.pollTimer = null; }

function upsertPile(p) {
  const i = state.piles.findIndex((x) => x.id === p.id);
  if (i >= 0) state.piles[i] = p; else state.piles.push(p);
  renderMarkers();
  renderStats();
}

const visiblePiles = () => state.piles.filter((p) => state.showCollected || p.status !== 'collected');

/* ======================================================================== Darstellung Karte */

function pinIcon(cls, label = '', who = '') {
  return L.divIcon({
    className: '',
    html: `<div class="pin ${cls}">${cls === 'collected' ? '✔' : '🌲'}${label ? `<span class="num">${esc(label)}</span>` : ''}${who ? `<span class="who">🚚 ${esc(who)}</span>` : ''}</div>`,
    iconSize: [52, 52],
    iconAnchor: [26, 26],
  });
}

function renderMarkers() {
  if (!state.layer) return;
  state.layer.clearLayers();
  for (const p of visiblePiles()) {
    // Orga sieht an offenen Tannenbaumhaufen, welcher Fahrer zugewiesen ist
    const who = p.status !== 'collected' && can.assign() && p.assignedName ? shortName(p.assignedName) : '';
    const m = L.marker([p.lat, p.lng], {
      icon: pinIcon(STATUS[p.status].cls, String(p.id), who),
      zIndexOffset: p.status === 'ready' ? 1000 : p.status === 'collected' ? -1000 : 0,
      keyboard: false,
    });
    m.on('click', () => { if (!state.placing) openSheet({ kind: 'pile', id: p.id }); });
    state.layer.addLayer(m);
  }
}

const shortName = (name) => (name.length > 12 ? `${name.slice(0, 11)}…` : name);

function renderStats() {
  const count = (s) => state.piles.filter((p) => p.status === s).length;
  $('#stats').innerHTML = `
    <span title="bereit"><i class="dot ready" style="width:16px;height:16px;border-radius:50%;display:inline-block"></i>${count('ready')}</span>
    <span title="nicht bereit"><i class="dot not-ready" style="width:16px;height:16px;border-radius:50%;display:inline-block"></i>${count('not_ready')}</span>
    <span title="abgeholt">✔${count('collected')}</span>`;
}

function renderBottombar() {
  const bb = $('#bottombar');
  if (state.placing) {
    bb.innerHTML = `
      <button type="button" class="big primary blue" data-act="place-ok">✔ Hier ist der Tannenbaumhaufen</button>
      <button type="button" class="big secondary" data-act="place-cancel">✕ Abbrechen</button>`;
  } else {
    bb.innerHTML = `
      ${can.create() ? '<button type="button" class="big primary" data-act="new">＋ Tannenbaumhaufen melden</button>' : ''}
      <div class="row2">
        <button type="button" class="big secondary" data-act="list">☰ Liste</button>
        <button type="button" class="big secondary ${state.showCollected ? 'on' : ''}" data-act="toggle-collected">
          ${state.showCollected ? '✔ Abgeholte an' : 'Abgeholte aus'}
        </button>
        ${role() === 'admin' ? '<button type="button" class="big secondary" data-act="users">👥 Benutzer</button>' : ''}
      </div>`;
  }
  requestAnimationFrame(() => {
    document.documentElement.style.setProperty('--bottombar-h', `${bb.offsetHeight}px`);
  });
}

/* ======================================================================== Tannenbaumhaufen platzieren */

function startPlacing() {
  state.placing = true;
  $('#crosshair').hidden = false;
  if (state.myPos) {
    state.map.setView(state.myPos, Math.max(state.map.getZoom(), 18));
    $('#btn-locate').classList.add('active');
  }
  renderBottombar();
}

function stopPlacing() {
  state.placing = false;
  $('#crosshair').hidden = true;
  renderBottombar();
}

function confirmPlace() {
  const c = state.map.getCenter();
  stopPlacing();
  state.draftMarker = L.marker(c, { icon: pinIcon('draft'), interactive: false }).addTo(state.map);
  openSheet({ kind: 'new', lat: c.lat, lng: c.lng, file: null, previewUrl: null });
}

/* ======================================================================== Bottom-Sheet */

function openSheet(sheet) {
  state.sheet = sheet;
  state.confirmDelete = false;
  $('#sheet-backdrop').hidden = false;
  $('#sheet').hidden = false;
  renderSheet();
  $('#sheet').scrollTop = 0;
}

function closeSheet(force = false) {
  if (state.busy && !force) return;
  if (state.sheet?.previewUrl) URL.revokeObjectURL(state.sheet.previewUrl);
  if (state.draftMarker) { state.draftMarker.remove(); state.draftMarker = null; }
  state.sheet = null;
  state.confirmDelete = false;
  $('#sheet').hidden = true;
  $('#sheet-backdrop').hidden = true;
  $('#sheet').innerHTML = '';
}

function renderSheet() {
  const s = state.sheet;
  if (!s) return;
  const el = $('#sheet');
  const scroll = el.scrollTop;
  if (s.kind === 'pile') el.innerHTML = pileSheetHtml(findPile(s.id));
  else if (s.kind === 'new') el.innerHTML = newSheetHtml(s);
  else if (s.kind === 'list') el.innerHTML = listSheetHtml();
  else if (s.kind === 'users') el.innerHTML = usersSheetHtml();
  else if (s.kind === 'user') el.innerHTML = userSheetHtml(s);
  else if (s.kind === 'account') el.innerHTML = accountSheetHtml(s);
  el.scrollTop = scroll;
}

const closeBtn = '<button type="button" class="close" data-act="close" aria-label="Schließen">✕</button>';
const photoInput = (act) => `<input type="file" accept="image/*" capture="environment" class="visually-hidden" data-act="${act}">`;

function pileSheetHtml(p) {
  if (!p) return '';
  const st = STATUS[p.status];
  const d = pileDist(p);
  const busy = state.busy ? 'disabled' : '';
  const parts = [`
    <div class="sheet-head">
      <h2>Tannenbaumhaufen ${p.id}</h2>
      <span class="badge ${st.cls}">${st.short}</span>
      ${closeBtn}
    </div>`];
  parts.push(p.thumb
    ? `<a href="${esc(p.photo)}" target="_blank" rel="noopener"><img class="photo" src="${esc(p.thumb)}" alt="Foto von Tannenbaumhaufen ${p.id}"></a>`
    : '<div class="nophoto">Kein Foto vorhanden</div>');
  if (p.note) parts.push(`<p class="note">${esc(p.note)}</p>`);
  parts.push(`<dl class="meta">
    <dt>Status</dt><dd>${st.label}</dd>
    ${onlyOwn() ? '' : `<dt>Fahrer</dt><dd>${p.assignedName ? esc(p.assignedName) : '– nicht zugewiesen –'}</dd>`}
    <dt>Gemeldet</dt><dd>${esc(p.createdBy)}, ${fmtTime(p.createdAt)}</dd>
    ${p.readyAt ? `<dt>Bereit seit</dt><dd>${fmtTime(p.readyAt)}</dd>` : ''}
    ${p.collectedAt ? `<dt>Abgeholt</dt><dd>${esc(p.collectedBy)}, ${fmtTime(p.collectedAt)}</dd>` : ''}
    ${d != null ? `<dt>Entfernung</dt><dd>${fmtDist(d)}</dd>` : ''}
  </dl>`);

  const acts = [];
  if (can.collect()) {
    if (p.status !== 'collected') {
      acts.push(`<button type="button" class="big primary blue" data-act="collect" ${busy}>✔ Abgeholt</button>`);
    } else {
      acts.push(`<button type="button" class="big secondary" data-act="uncollect" ${busy}>↩ Doch nicht abgeholt</button>`);
    }
    acts.push(`<a class="big secondary" href="${navUrl(p)}" target="_blank" rel="noopener">🧭 Navigation starten</a>`);
  }
  if (can.create() && p.status !== 'collected') {
    if (p.status === 'not_ready') {
      acts.push(`<button type="button" class="big primary" data-act="ready" ${busy}>✔ Jetzt bereit zur Abholung</button>`);
    } else {
      acts.push(`<button type="button" class="big primary orange" data-act="notready" ${busy}>⏳ Doch noch nicht bereit</button>`);
    }
    acts.push(`<label class="big secondary">📷 ${p.photo ? 'Neues Foto' : 'Foto hinzufügen'}${photoInput('replace-photo')}</label>`);
  }
  if (can.assign() && p.status !== 'collected') {
    const btn = (id, label) => `<button type="button" class="big secondary ${p.assignedTo === id ? 'on' : ''}"
      data-act="assign" data-driver="${id ?? ''}" ${busy}>${label}</button>`;
    const drivers = state.drivers.map((d) => btn(d.id, `🚚 ${esc(d.displayName)}`)).join('');
    acts.push(`<span class="field-label">Fahrer zuweisen</span>
      <div class="assign-grid">
        ${drivers || '<p class="empty">Noch keine Fahrer angelegt.</p>'}
        ${btn(null, '✕ Niemand')}
      </div>`);
  }
  if (can.remove(p)) {
    if (state.confirmDelete) {
      acts.push(`<div class="confirm-box"><p>Tannenbaumhaufen ${p.id} wirklich löschen?</p>
        <button type="button" class="big danger" data-act="delete-yes" ${busy}>🗑 Ja, löschen</button>
        <button type="button" class="big secondary" data-act="delete-no">Nein, behalten</button></div>`);
    } else {
      acts.push(`<button type="button" class="big danger-outline" data-act="delete">🗑 Löschen</button>`);
    }
  }
  parts.push(`<div class="actions">${acts.join('')}</div>`);
  return parts.join('');
}

function newSheetHtml(s) {
  const busy = state.busy ? 'disabled' : '';
  return `
    <div class="sheet-head"><h2>Neuer Tannenbaumhaufen</h2>${closeBtn}</div>
    ${s.previewUrl
      ? `<img class="photo" src="${s.previewUrl}" alt="Vorschau">
         <label class="big secondary">📷 Anderes Foto${photoInput('new-photo')}</label>`
      : `<label class="big primary blue">📷 Foto aufnehmen${photoInput('new-photo')}</label>`}
    <label class="field-label" for="new-note">Notiz (freiwillig)</label>
    <textarea id="new-note" maxlength="500" placeholder="z. B. hinter der Bushaltestelle, ca. 20 Bäume">${esc(s.note || '')}</textarea>
    <p class="save-hint">Speichern als …</p>
    <div class="actions">
      <button type="button" class="big primary" data-act="save-ready" ${busy}>✔ Bereit zur Abholung</button>
      <button type="button" class="big primary orange" data-act="save-notready" ${busy}>⏳ Noch nicht bereit</button>
      <button type="button" class="big secondary" data-act="close" ${busy}>Abbrechen</button>
    </div>`;
}

function listSheetHtml() {
  const piles = visiblePiles().slice().sort((a, b) => {
    const o = STATUS[a.status].order - STATUS[b.status].order;
    if (o) return o;
    if (state.myPos) return pileDist(a) - pileDist(b);
    return new Date(a.createdAt) - new Date(b.createdAt);
  });
  const row = (p) => {
    const st = STATUS[p.status];
    const assigned = !onlyOwn() && p.assignedName && p.status !== 'collected' ? `🚚 ${p.assignedName}` : '';
    const sub = [assigned, p.createdBy, fmtTime(p.createdAt), p.note].filter(Boolean).map(esc).join(' · ');
    return `<button type="button" class="list-item" data-act="goto" data-id="${p.id}">
      <span class="dot ${st.cls}"></span>
      <span class="main"><b>Tannenbaumhaufen ${p.id} – ${st.short}</b><small>${sub}</small></span>
      <span class="dist">${fmtDist(pileDist(p))}</span>
    </button>`;
  };
  const empty = onlyOwn()
    ? 'Dir sind noch keine Tannenbaumhaufen zugewiesen.'
    : 'Noch keine Tannenbaumhaufen eingetragen.';
  return `
    <div class="sheet-head"><h2>${onlyOwn() ? 'Meine' : 'Alle'} Tannenbaumhaufen (${piles.length})</h2>${closeBtn}</div>
    <div class="list">${piles.map(row).join('') || `<p class="empty">${empty}</p>`}</div>`;
}

/* ======================================================================== Benutzerverwaltung (Orga) */

function usersSheetHtml() {
  const rows = state.users.map((u) => {
    const info = ROLE_INFO[u.role];
    const sub = [`@${u.username}`, info.label,
      u.lastLoginAt ? `zuletzt ${fmtTime(u.lastLoginAt)}` : 'nie angemeldet'].map(esc).join(' · ');
    return `<button type="button" class="list-item ${u.active ? '' : 'inactive'}" data-act="user-edit" data-id="${u.id}">
      <span class="role-icon">${info.icon}</span>
      <span class="main"><b>${esc(u.displayName)}${u.id === state.me.id ? ' (du)' : ''}</b><small>${sub}</small></span>
      <span class="dist">${u.active ? '' : '🔒 gesperrt'}</span>
    </button>`;
  }).join('');
  return `
    <div class="sheet-head"><h2>Benutzer (${state.users.length})</h2>${closeBtn}</div>
    <button type="button" class="big primary" data-act="user-new">＋ Benutzer anlegen</button>
    <div class="list">${state.usersLoaded ? rows : '<p class="empty">Wird geladen …</p>'}</div>`;
}

function userSheetHtml(s) {
  const f = s.form;
  const isNew = s.id == null;
  const isSelf = s.id === state.me.id;
  const busy = state.busy ? 'disabled' : '';
  const roleBtns = Object.entries(ROLE_INFO).map(([r, info]) => `
    <button type="button" class="big secondary ${f.role === r ? 'on' : ''}" data-act="user-role" data-role="${r}"
      ${isSelf ? 'disabled' : ''}>${info.icon} ${info.label}</button>`).join('');
  let danger = '';
  if (!isNew && !isSelf) {
    danger = state.confirmDelete
      ? `<div class="confirm-box"><p>Benutzer „${esc(f.displayName)}“ wirklich löschen?</p>
          <button type="button" class="big danger" data-act="user-delete-yes" ${busy}>🗑 Ja, löschen</button>
          <button type="button" class="big secondary" data-act="user-delete-no">Nein, behalten</button></div>`
      : `<button type="button" class="big secondary" data-act="user-active" ${busy}>
           ${f.active ? '🔒 Sperren' : '🔓 Entsperren'}</button>
         <button type="button" class="big danger-outline" data-act="user-delete">🗑 Löschen</button>`;
  }
  return `
    <div class="sheet-head"><h2>${isNew ? 'Neuer Benutzer' : 'Benutzer bearbeiten'}</h2>${closeBtn}</div>
    ${!isNew && !f.active ? '<p class="note">🔒 Dieser Benutzer ist gesperrt und kann sich nicht anmelden.</p>' : ''}
    <label class="field-label" for="u-display">Anzeigename (z. B. „Trupp 3“ oder „Fahrer Klaus“)</label>
    <input id="u-display" class="field" maxlength="60" value="${esc(f.displayName)}">
    <label class="field-label" for="u-username">Benutzername zum Anmelden</label>
    <input id="u-username" class="field" maxlength="40" autocapitalize="none" autocorrect="off" spellcheck="false"
      value="${esc(f.username)}">
    <span class="field-label">Rolle${isSelf ? ' (eigene Rolle nicht änderbar)' : ''}</span>
    <div class="actions">${roleBtns}</div>
    <label class="field-label" for="u-password">${isNew ? 'Passwort (mind. 4 Zeichen)' : 'Neues Passwort (leer lassen = unverändert)'}</label>
    <input id="u-password" class="field" type="text" autocomplete="off" autocapitalize="none" autocorrect="off"
      spellcheck="false" value="${esc(f.password)}">
    <div class="actions">
      <button type="button" class="big primary" data-act="user-save" ${busy}>💾 Speichern</button>
      ${danger}
      <button type="button" class="big secondary" data-act="users" ${busy}>← Zurück zur Liste</button>
    </div>`;
}

function readUserForm(s) {
  if (!$('#u-username')) return;
  s.form.displayName = $('#u-display').value.trim();
  s.form.username = $('#u-username').value.trim();
  s.form.password = $('#u-password').value;
}

const setDrivers = () => {
  state.drivers = state.users.filter((u) => u.role === 'driver' && u.active);
};

// Für die Fahrer-Auswahl im Tannenbaumhaufen (nur Orga)
async function loadDrivers() {
  try {
    state.users = await api('/api/users');
    setDrivers();
    if (state.sheet?.kind === 'pile' && !state.busy) renderSheet();
  } catch (e) { /* nicht kritisch – beim nächsten Öffnen erneut */ }
}

async function openUsers() {
  state.usersLoaded = false;
  openSheet({ kind: 'users' });
  try {
    state.users = await api('/api/users');
    setDrivers();
    state.usersLoaded = true;
    if (state.sheet?.kind === 'users') renderSheet();
  } catch (e) {
    toast(e.message, { error: true });
  }
}

function openUserForm(u) {
  openSheet({
    kind: 'user',
    id: u ? u.id : null,
    form: u
      ? { displayName: u.displayName, username: u.username, role: u.role, password: '', active: u.active }
      : { displayName: '', username: '', role: 'crew', password: '', active: true },
  });
  if (!u) $('#u-display')?.focus();
}

async function saveUser(s) {
  readUserForm(s);
  const f = s.form;
  if (!f.displayName || !f.username) { toast('Bitte Anzeigename und Benutzername ausfüllen.', { error: true }); return; }
  if (s.id == null && f.password.length < 4) { toast('Das Passwort braucht mindestens 4 Zeichen.', { error: true }); return; }
  if (f.password && f.password.length < 4) { toast('Das Passwort braucht mindestens 4 Zeichen.', { error: true }); return; }
  await withBusy(async () => {
    const body = { displayName: f.displayName, username: f.username, role: f.role };
    if (f.password) body.password = f.password;
    if (s.id == null) await api('/api/users', jsonBody(body));
    else await api(`/api/users/${s.id}`, jsonBody(body, 'PATCH'));
    if (s.id === state.me.id) {
      state.me = await api('/api/me');
      $('#who').innerHTML = `${esc(state.me.name)}<small>${esc(state.me.roleLabel)}</small>`;
    }
    toast(s.id == null ? `Benutzer „${f.displayName}“ angelegt` : 'Gespeichert');
    state.busy = false;
    await openUsers();
  });
}

/* ======================================================================== Eigenes Konto */

function accountSheetHtml(s) {
  const f = s.form;
  const busy = state.busy ? 'disabled' : '';
  const pw = (id, label, value, autocomplete) => `
    <label class="field-label" for="${id}">${label}</label>
    <input id="${id}" class="field" type="password" autocomplete="${autocomplete}" autocapitalize="none"
      autocorrect="off" spellcheck="false" maxlength="200" value="${esc(value)}">`;
  return `
    <div class="sheet-head"><h2>Mein Konto</h2>${closeBtn}</div>
    <dl class="meta">
      <dt>Name</dt><dd>${esc(state.me.name)}</dd>
      <dt>Benutzername</dt><dd>${esc(state.me.username)}</dd>
      <dt>Rolle</dt><dd>${esc(state.me.roleLabel)}</dd>
    </dl>
    <h3>Passwort ändern</h3>
    <input type="text" class="visually-hidden" autocomplete="username" value="${esc(state.me.username)}" tabindex="-1" aria-hidden="true">
    ${pw('a-current', 'Bisheriges Passwort', f.current, 'current-password')}
    ${pw('a-new', 'Neues Passwort (mind. 4 Zeichen)', f.next, 'new-password')}
    ${pw('a-repeat', 'Neues Passwort wiederholen', f.repeat, 'new-password')}
    <p class="hint-text">Andere Geräte, auf denen du angemeldet bist, werden danach abgemeldet.</p>
    <div class="actions">
      <button type="button" class="big primary" data-act="account-save" ${busy}>💾 Passwort ändern</button>
      <button type="button" class="big secondary" data-act="close" ${busy}>Abbrechen</button>
    </div>`;
}

function readAccountForm(s) {
  if (!$('#a-current')) return;
  s.form.current = $('#a-current').value;
  s.form.next = $('#a-new').value;
  s.form.repeat = $('#a-repeat').value;
}

function openAccount() {
  openSheet({ kind: 'account', form: { current: '', next: '', repeat: '' } });
}

async function saveAccount(s) {
  readAccountForm(s);
  const f = s.form;
  if (!f.current) { toast('Bitte das bisherige Passwort eingeben.', { error: true }); return; }
  if (f.next.length < 4) { toast('Das neue Passwort braucht mindestens 4 Zeichen.', { error: true }); return; }
  if (f.next !== f.repeat) { toast('Die beiden neuen Passwörter sind nicht gleich.', { error: true }); return; }
  await withBusy(async () => {
    await api('/api/me/password', jsonBody({ currentPassword: f.current, newPassword: f.next }));
    state.busy = false;
    closeSheet();
    toast('Passwort geändert');
  });
}

/* ======================================================================== Aktionen */

async function withBusy(fn) {
  if (state.busy) return;
  state.busy = true;
  renderSheet();
  try {
    await fn();
  } catch (e) {
    toast(e.message, { error: true, ms: 6000 });
  } finally {
    state.busy = false;
    renderSheet();
  }
}

async function setStatus(p, status) {
  const updated = await api(`/api/piles/${p.id}`, jsonBody({ status }, 'PATCH'));
  upsertPile(updated);
  return updated;
}

async function savePile(ready) {
  const s = state.sheet;
  s.note = $('#new-note')?.value || '';
  await withBusy(async () => {
    const fd = new FormData();
    fd.append('lat', s.lat);
    fd.append('lng', s.lng);
    fd.append('ready', ready ? 'true' : 'false');
    fd.append('note', s.note);
    if (s.file) fd.append('photo', await shrinkImage(s.file), 'foto.jpg');
    const p = await api('/api/piles', { method: 'POST', body: fd });
    upsertPile(p);
    state.busy = false;
    closeSheet();
    toast(`Tannenbaumhaufen ${p.id} gespeichert – ${STATUS[p.status].short}`);
  });
}

async function handleAction(act, target) {
  const s = state.sheet;
  const p = s?.kind === 'pile' ? findPile(s.id) : null;
  switch (act) {
    case 'close': closeSheet(); break;
    case 'new': startPlacing(); break;
    case 'place-ok': confirmPlace(); break;
    case 'place-cancel': stopPlacing(); break;
    case 'list': openSheet({ kind: 'list' }); break;
    case 'toggle-collected':
      state.showCollected = !state.showCollected;
      renderMarkers();
      renderBottombar();
      break;
    case 'goto': {
      const g = findPile(Number(target.dataset.id));
      if (!g) return;
      closeSheet();
      state.map.setView([g.lat, g.lng], Math.max(state.map.getZoom(), 17));
      openSheet({ kind: 'pile', id: g.id });
      break;
    }
    case 'save-ready': await savePile(true); break;
    case 'save-notready': await savePile(false); break;
    case 'collect':
      await withBusy(async () => {
        await setStatus(p, 'collected');
        state.busy = false;
        closeSheet();
        toast(`Tannenbaumhaufen ${p.id} ist abgeholt`, {
          action: 'Rückgängig',
          ms: 8000,
          onAction: () => setStatus(p, 'ready').catch((e) => toast(e.message, { error: true })),
        });
      });
      break;
    case 'uncollect': await withBusy(() => setStatus(p, 'ready')); break;
    case 'ready':
      await withBusy(async () => { await setStatus(p, 'ready'); toast(`Tannenbaumhaufen ${p.id} ist jetzt bereit`); });
      break;
    case 'notready': await withBusy(() => setStatus(p, 'not_ready')); break;
    case 'assign': {
      const driver = target.dataset.driver ? Number(target.dataset.driver) : null;
      if (driver === p.assignedTo) break;
      await withBusy(async () => {
        const u = await api(`/api/piles/${p.id}`, jsonBody({ assignedTo: driver }, 'PATCH'));
        upsertPile(u);
        toast(u.assignedName ? `Tannenbaumhaufen ${p.id} → ${u.assignedName}` : `Zuweisung von ${p.id} aufgehoben`);
      });
      break;
    }
    case 'delete': state.confirmDelete = true; renderSheet(); break;
    case 'delete-no': state.confirmDelete = false; renderSheet(); break;
    case 'delete-yes':
      await withBusy(async () => {
        await api(`/api/piles/${p.id}`, { method: 'DELETE' });
        state.piles = state.piles.filter((x) => x.id !== p.id);
        renderMarkers();
        renderStats();
        state.busy = false;
        closeSheet();
        toast(`Tannenbaumhaufen ${p.id} gelöscht`);
      });
      break;

    // Eigenes Konto
    case 'account-save': await saveAccount(s); break;

    // Benutzerverwaltung
    case 'users': await openUsers(); break;
    case 'user-new': openUserForm(null); break;
    case 'user-edit': openUserForm(state.users.find((u) => u.id === Number(target.dataset.id))); break;
    case 'user-role':
      readUserForm(s);
      s.form.role = target.dataset.role;
      renderSheet();
      break;
    case 'user-save': await saveUser(s); break;
    case 'user-active':
      readUserForm(s);
      await withBusy(async () => {
        const u = await api(`/api/users/${s.id}`, jsonBody({ active: !s.form.active }, 'PATCH'));
        s.form.active = u.active;
        toast(u.active ? `„${u.displayName}“ entsperrt` : `„${u.displayName}“ gesperrt und abgemeldet`);
      });
      break;
    case 'user-delete': readUserForm(s); state.confirmDelete = true; renderSheet(); break;
    case 'user-delete-no': state.confirmDelete = false; renderSheet(); break;
    case 'user-delete-yes':
      await withBusy(async () => {
        await api(`/api/users/${s.id}`, { method: 'DELETE' });
        toast(`Benutzer „${s.form.displayName}“ gelöscht`);
        state.busy = false;
        await openUsers();
      });
      break;
    default: break;
  }
}

async function handleFile(act, input) {
  const file = input.files?.[0];
  if (!file) return;
  const s = state.sheet;
  if (act === 'new-photo' && s?.kind === 'new') {
    s.note = $('#new-note')?.value || '';
    if (s.previewUrl) URL.revokeObjectURL(s.previewUrl);
    s.file = file;
    s.previewUrl = URL.createObjectURL(file);
    renderSheet();
  } else if (act === 'replace-photo' && s?.kind === 'pile') {
    await withBusy(async () => {
      const fd = new FormData();
      fd.append('photo', await shrinkImage(file), 'foto.jpg');
      upsertPile(await api(`/api/piles/${s.id}/photo`, { method: 'POST', body: fd }));
      toast('Foto gespeichert');
    });
  }
}

/* ======================================================================== Events */

function bindEvents() {
  $('#login-form').addEventListener('submit', submitLogin);
  $('#btn-logout').addEventListener('click', logout);
  $('#who').addEventListener('click', () => { if (!state.busy) openAccount(); });
  $('#btn-locate').addEventListener('click', locateMe);
  $('#sheet-backdrop').addEventListener('click', () => {
    // Formulare (neuer Tannenbaumhaufen, Benutzer, Passwort) nicht versehentlich verwerfen
    if (!['new', 'user', 'account'].includes(state.sheet?.kind)) closeSheet();
  });

  const onClick = (ev) => {
    const t = ev.target.closest('[data-act]');
    if (!t || t.tagName === 'INPUT') return;
    handleAction(t.dataset.act, t);
  };
  $('#bottombar').addEventListener('click', onClick);
  $('#sheet').addEventListener('click', onClick);
  $('#sheet').addEventListener('change', (ev) => {
    if (ev.target.matches('input[type=file][data-act]')) handleFile(ev.target.dataset.act, ev.target);
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.me) refresh();
  });
}

async function init() {
  bindEvents();
  try {
    state.config = await fetch('/api/config').then((r) => r.json());
  } catch (e) {
    $('#login').hidden = false;
    $('#login-error').textContent = 'Server nicht erreichbar. Bitte später neu laden.';
    return;
  }
  document.title = state.config.title;
  $('#login-title').textContent = `🎄 ${state.config.title}`;
  const res = await fetch('/api/me', { credentials: 'same-origin' }).catch(() => null);
  if (res?.ok) {
    state.me = await res.json();
    startApp();
  } else {
    showLogin();
  }
}

init();
