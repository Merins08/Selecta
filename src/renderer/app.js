'use strict';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ALLOWED_KEYS = new Set(['grantId', 'label', 'isDirectory']);
const MAX_TABLE_ROWS = 500;

const TYPE_LABELS = {
  rawJpg: 'RAW + JPG',
  rawOnly: 'Solo RAW',
  jpgOnly: 'Solo JPG'
};

const WARNING_LABELS = {
  HEIC_UNSUPPORTED: 'File HEIC/HEIF non supportati (ignorati)',
  MAX_DEPTH_REACHED: 'Cartelle oltre la profondità massima (non scansionate)',
  DIR_UNREADABLE: 'Cartelle non leggibili',
  SYMLINK_SKIPPED: 'Collegamenti simbolici ignorati'
};

const btnTest = document.getElementById('btn-test');
const output = document.getElementById('output');
const btnPick = document.getElementById('btn-pick');
const dropzone = document.getElementById('dropzone');
const grantsList = document.getElementById('grants-list');
const grantsOutput = document.getElementById('grants-output');
const guard = document.getElementById('guard');
const apiKeys = document.getElementById('api-keys');
const btnScan = document.getElementById('btn-scan');
const scanStatus = document.getElementById('scan-status');
const scanStats = document.getElementById('scan-stats');
const scanWarnings = document.getElementById('scan-warnings');
const scanTableWrap = document.getElementById('scan-table-wrap');
const scanBody = document.getElementById('scan-body');
const scanNote = document.getElementById('scan-note');

const allGrants = [];
let scanning = false;

function setPre(el, text, state) {
  el.textContent = text;
  el.className = state || '';
}

function errorText(err) {
  return err && err.message ? err.message : String(err);
}

/* ---------- 1. Health check ---------- */

async function runHealthCheck() {
  btnTest.disabled = true;
  setPre(output, 'Verifica in corso…', 'loading');
  try {
    const result = await window.selectaApi.healthCheck();
    setPre(output, JSON.stringify(result, null, 2), result && result.ok ? 'ok' : 'error');
  } catch (err) {
    setPre(output, `Errore di comunicazione IPC:\n${errorText(err)}`, 'error');
  } finally {
    btnTest.disabled = false;
  }
}

/* ---------- 2. Grants ---------- */

/**
 * Controllo anti-path: ogni elemento deve avere solo chiavi ammesse,
 * un grantId UUID v4 e un label privo di separatori di percorso.
 */
function isGrantSafe(item) {
  if (!item || typeof item !== 'object') return false;
  if (!Object.keys(item).every((k) => ALLOWED_KEYS.has(k))) return false;
  if (typeof item.grantId !== 'string' || !UUID_V4.test(item.grantId)) return false;
  if (typeof item.label !== 'string' || /[\\/]/.test(item.label)) return false;
  return true;
}

function setGuard(ok, count) {
  if (count === 0) {
    guard.className = 'badge badge-idle';
    guard.textContent = 'Nessun controllo eseguito';
    return;
  }
  guard.className = ok ? 'badge badge-ok' : 'badge badge-fail';
  guard.textContent = ok
    ? `Controllo anti-path OK (${count} grant)`
    : 'ATTENZIONE: rilevato dato non conforme';
}

function directoryGrants() {
  return allGrants.filter((g) => g.isDirectory !== false);
}

function updateScanButton() {
  const count = directoryGrants().length;
  btnScan.disabled = scanning || count === 0;
  if (!scanning) {
    scanStatus.className = 'badge badge-idle';
    scanStatus.textContent = count === 0 ? 'Nessuna cartella autorizzata' : `${count} cartelle pronte`;
  }
}

function renderGrants() {
  grantsList.replaceChildren();
  for (const item of allGrants) {
    const li = document.createElement('li');

    const label = document.createElement('span');
    label.className = 'label';
    label.textContent = item.label;

    const meta = document.createElement('span');
    meta.className = 'meta';

    const tag = document.createElement('span');
    tag.className = 'tag';
    tag.textContent = item.isDirectory === false ? 'file' : 'cartella';

    const id = document.createElement('code');
    id.textContent = item.grantId;

    meta.append(tag, id);
    li.append(label, meta);
    grantsList.append(li);
  }
  setGuard(allGrants.every(isGrantSafe), allGrants.length);
  updateScanButton();
}

function acceptGrants(received) {
  const items = Array.isArray(received) ? received : [];
  if (items.length === 0) {
    setPre(grantsOutput, 'Nessun elemento autorizzato.', '');
    return;
  }
  allGrants.push(...items);
  renderGrants();
  setPre(grantsOutput, JSON.stringify(items, null, 2), items.every(isGrantSafe) ? 'ok' : 'error');
}

async function pickFolders() {
  btnPick.disabled = true;
  try {
    acceptGrants(await window.selectaApi.pickFolders(true));
  } catch (err) {
    setPre(grantsOutput, `Errore: ${errorText(err)}`, 'error');
  } finally {
    btnPick.disabled = false;
  }
}

async function handleDrop(event) {
  event.preventDefault();
  dropzone.classList.remove('dragover');
  const files = Array.from(event.dataTransfer ? event.dataTransfer.files : []);
  if (files.length === 0) {
    setPre(grantsOutput, 'Nessun elemento trascinato.', '');
    return;
  }
  try {
    acceptGrants(await window.selectaApi.registerDroppedFiles(files));
  } catch (err) {
    setPre(grantsOutput, `Errore: ${errorText(err)}`, 'error');
  }
}

/* ---------- 3. Scansione ---------- */

function makeStat(value, name) {
  const box = document.createElement('div');
  box.className = 'stat';
  const v = document.createElement('span');
  v.className = 'value';
  v.textContent = String(value);
  const n = document.createElement('span');
  n.className = 'name';
  n.textContent = name;
  box.append(v, n);
  return box;
}

function makeCell(text, className) {
  const td = document.createElement('td');
  td.textContent = text;
  if (className) td.className = className;
  return td;
}

function clearScanResults() {
  scanStats.replaceChildren();
  scanWarnings.replaceChildren();
  scanBody.replaceChildren();
  scanTableWrap.hidden = true;
  scanNote.textContent = '';
}

function renderScan(result) {
  clearScanResults();
  const stats = result.stats;

  scanStats.append(
    makeStat(stats.totalShots, 'Scatti totali'),
    makeStat(stats.rawJpg, 'RAW + JPG'),
    makeStat(stats.rawOnly, 'Solo RAW'),
    makeStat(stats.jpgOnly, 'Solo JPG'),
    makeStat(stats.skipped, 'File scartati')
  );

  for (const warning of result.warnings) {
    const li = document.createElement('li');
    const label = WARNING_LABELS[warning.code] || warning.code;
    li.textContent = `${label}: ${warning.count} (${warning.code})`;
    scanWarnings.append(li);
  }

  const shown = result.shots.slice(0, MAX_TABLE_ROWS);
  for (const shot of shown) {
    const tr = document.createElement('tr');
    tr.append(
      makeCell(shot.shotId, 'mono'),
      makeCell(shot.displayName),
      makeCell(shot.sourceLabel),
      makeCell(TYPE_LABELS[shot.type] || shot.type),
      makeCell(String(shot.originalCount), 'num')
    );
    scanBody.append(tr);
  }
  scanTableWrap.hidden = shown.length === 0;
  if (result.shots.length > shown.length) {
    scanNote.textContent = `Mostrati i primi ${shown.length} scatti su ${result.shots.length}.`;
  }
}

async function runScan() {
  const grantIds = directoryGrants().map((g) => g.grantId);
  if (grantIds.length === 0 || scanning) return;

  scanning = true;
  btnScan.disabled = true;
  scanStatus.className = 'badge badge-busy';
  scanStatus.textContent = 'Scansione in corso…';
  clearScanResults();

  try {
    const started = performance.now();
    const result = await window.selectaApi.scanProject(grantIds, true);
    renderScan(result);
    const ms = Math.round(performance.now() - started);
    scanStatus.className = 'badge badge-ok';
    scanStatus.textContent = `Completata in ${ms} ms`;
  } catch (err) {
    scanStatus.className = 'badge badge-fail';
    scanStatus.textContent = `Errore: ${errorText(err)}`;
  } finally {
    scanning = false;
    btnScan.disabled = directoryGrants().length === 0;
  }
}

/* ---------- Wiring ---------- */

// Impedisce al browser di aprire i file trascinati fuori dalla dropzone.
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => e.preventDefault());

dropzone.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropzone.classList.add('dragover');
});
dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
dropzone.addEventListener('drop', handleDrop);
dropzone.addEventListener('click', pickFolders);
dropzone.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    pickFolders();
  }
});

btnTest.addEventListener('click', runHealthCheck);
btnPick.addEventListener('click', pickFolders);
btnScan.addEventListener('click', runScan);

if (window.selectaApi) {
  apiKeys.textContent = Object.keys(window.selectaApi).join(', ');
} else {
  apiKeys.textContent = 'selectaApi NON disponibile (controllare il preload)';
  setPre(output, 'Bridge selectaApi non disponibile: controllare il preload.', 'error');
}
updateScanButton();