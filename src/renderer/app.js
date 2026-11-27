'use strict';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ALLOWED_KEYS = new Set(['grantId', 'label', 'isDirectory']);

const btnTest = document.getElementById('btn-test');
const output = document.getElementById('output');
const btnPick = document.getElementById('btn-pick');
const dropzone = document.getElementById('dropzone');
const grantsList = document.getElementById('grants-list');
const grantsOutput = document.getElementById('grants-output');
const guard = document.getElementById('guard');
const apiKeys = document.getElementById('api-keys');

const allGrants = [];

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

if (window.selectaApi) {
  apiKeys.textContent = Object.keys(window.selectaApi).join(', ');
} else {
  apiKeys.textContent = 'selectaApi NON disponibile (controllare il preload)';
  setPre(output, 'Bridge selectaApi non disponibile: controllare il preload.', 'error');
}