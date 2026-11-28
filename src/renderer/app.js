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
  SYMLINK_SKIPPED: 'Collegamenti simbolici ignorati',
  RAW_PREVIEW_SMALL: 'La preview incorporata nel RAW è sotto i 1200px: qualità ridotta'
};

const btnTest = document.getElementById('btn-test');
const output = document.getElementById('output');
const btnPick = document.getElementById('btn-pick');
const btnLogo = document.getElementById('btn-logo');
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
const btnProcess = document.getElementById('btn-process');
const processStatus = document.getElementById('process-status');
const processLogo = document.getElementById('process-logo');
const processMeta = document.getElementById('process-meta');
const processPreviews = document.getElementById('process-previews');
const imgGrid = document.getElementById('img-grid');
const imgView = document.getElementById('img-view');
const capGrid = document.getElementById('cap-grid');
const capView = document.getElementById('cap-view');
const btnOutput = document.getElementById('btn-output');
const batchOutputLabel = document.getElementById('batch-output-label');
const batchTitle = document.getElementById('batch-title');
const batchSoftLimit = document.getElementById('batch-soft-limit');
const batchOpacity = document.getElementById('batch-opacity');
const batchOpacityValue = document.getElementById('batch-opacity-value');
const btnBatchStart = document.getElementById('btn-batch-start');
const btnBatchCancel = document.getElementById('btn-batch-cancel');
const batchStatus = document.getElementById('batch-status');
const batchBar = document.getElementById('batch-bar');
const batchText = document.getElementById('batch-text');
const batchDetails = document.getElementById('batch-details');
const batchResult = document.getElementById('batch-result');

const allGrants = [];
let outputGrant = null;
let scanning = false;
let processing = false;
let batchRunning = false;
let batchJobId = null;

function setPre(el, text, state) {
  el.textContent = text;
  el.className = state || '';
}

function errorText(err) {
  return err && err.message ? err.message : String(err);
}

function kb(bytes) {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function formatDuration(ms) {
  if (ms === null || ms === undefined) return '—';
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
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

/** Ultimo file PNG autorizzato: viene usato come logo watermark. */
function latestLogoGrant() {
  for (let i = allGrants.length - 1; i >= 0; i -= 1) {
    const g = allGrants[i];
    if (g.isDirectory === false && /\.png$/i.test(g.label)) return g;
  }
  return null;
}

function updateButtons() {
  const count = directoryGrants().length;
  btnScan.disabled = scanning || count === 0;
  btnProcess.disabled = processing || count === 0;
  btnBatchStart.disabled = batchRunning || count === 0 || outputGrant === null;
  btnBatchCancel.disabled = !batchRunning || batchJobId === null;
  btnOutput.disabled = batchRunning;

  if (!scanning) {
    scanStatus.className = 'badge badge-idle';
    scanStatus.textContent = count === 0 ? 'Nessuna cartella autorizzata' : `${count} cartelle pronte`;
  }
  if (!processing) {
    processStatus.className = 'badge badge-idle';
    processStatus.textContent = count === 0 ? 'Nessuna cartella autorizzata' : 'Pronto';
  }
  const logo = latestLogoGrant();
  processLogo.textContent = logo ? logo.label : 'nessuno';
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
  updateButtons();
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

async function pickLogo() {
  btnLogo.disabled = true;
  try {
    const picked = await window.selectaApi.pickFile('logo');
    if (picked) {
      acceptGrants([{ grantId: picked.grantId, label: picked.label, isDirectory: false }]);
    }
  } catch (err) {
    setPre(grantsOutput, `Errore: ${errorText(err)}`, 'error');
  } finally {
    btnLogo.disabled = false;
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

/* ---------- 4. Elaborazione immagini ---------- */

function clearProcessResults() {
  processMeta.textContent = '';
  processPreviews.hidden = true;
  imgGrid.removeAttribute('src');
  imgView.removeAttribute('src');
  capGrid.textContent = '';
  capView.textContent = '';
}

function renderProcess(result) {
  const parts = [
    `Scatto: ${result.displayName}`,
    `shotId ${result.shotId}`,
    result.watermark ? 'watermark applicato' : 'senza watermark',
    `${result.durationMs} ms`
  ];
  if (result.warning) {
    parts.push(WARNING_LABELS[result.warning] || result.warning);
  }
  processMeta.textContent = parts.join(' · ');

  imgGrid.onload = () => {
    capGrid.textContent = `Griglia · ${imgGrid.naturalWidth}×${imgGrid.naturalHeight} px · ${kb(result.gridBytes)}`;
  };
  imgView.onload = () => {
    capView.textContent = `Lightbox · ${result.width}×${result.height} px · ${kb(result.viewBytes)}`;
  };
  imgGrid.src = result.gridDataUrl;
  imgView.src = result.viewDataUrl;
  processPreviews.hidden = false;
}

async function runProcessTest() {
  const grantIds = directoryGrants().map((g) => g.grantId);
  if (grantIds.length === 0 || processing) return;

  processing = true;
  btnProcess.disabled = true;
  processStatus.className = 'badge badge-busy';
  processStatus.textContent = 'Elaborazione in corso…';
  clearProcessResults();

  try {
    const logo = latestLogoGrant();
    const payload = { sourceGrants: grantIds };
    if (logo) payload.logoGrantId = logo.grantId;

    const result = await window.selectaApi.testProcessFirstShot(payload);
    renderProcess(result);
    processStatus.className = 'badge badge-ok';
    processStatus.textContent = 'Elaborazione completata';
  } catch (err) {
    processStatus.className = 'badge badge-fail';
    processStatus.textContent = `Errore: ${errorText(err)}`;
  } finally {
    processing = false;
    btnProcess.disabled = directoryGrants().length === 0;
  }
}

/* ---------- 5. Batch ---------- */

function setBatchBadge(text, tone) {
  batchStatus.className = `badge badge-${tone}`;
  batchStatus.textContent = text;
}

async function pickOutput() {
  btnOutput.disabled = true;
  try {
    const picked = await window.selectaApi.pickFolders(false);
    if (picked.length > 0 && isGrantSafe(picked[0])) {
      outputGrant = picked[0];
      batchOutputLabel.textContent = outputGrant.label;
    }
  } catch (err) {
    setBatchBadge(`Errore: ${errorText(err)}`, 'fail');
  } finally {
    btnOutput.disabled = batchRunning;
    updateButtons();
  }
}

function onBatchProgress(p) {
  batchJobId = p.jobId;
  batchBar.value = p.percent;
  const current = p.currentDisplayName ? ` · ${p.currentDisplayName}` : '';
  batchText.textContent =
    `${p.processed}/${p.total} scatti (${p.percent}%) · errori: ${p.failed} · ETA ${formatDuration(p.etaMs)}${current}`;
  updateButtons();
}

function errorSummary(errors) {
  const counts = new Map();
  for (const e of errors) counts.set(e.code, (counts.get(e.code) || 0) + 1);
  return [...counts.entries()].map(([code, n]) => `${code} ×${n}`).join(', ');
}

function showBatchResult(res) {
  batchDetails.hidden = false;
  batchResult.textContent = JSON.stringify(res, null, 2);

  if (res.status === 'canceled') {
    setBatchBadge('Annullato', 'busy');
    batchText.textContent =
      `Annullato dopo ${res.processed}/${res.total} scatti. Nessun file è stato modificato nella cartella di output.`;
  } else if (res.status === 'failed') {
    setBatchBadge('Fallito', 'fail');
    batchText.textContent = `Nessuno scatto elaborato (${errorSummary(res.errors)}). Nessun file è stato modificato.`;
  } else {
    setBatchBadge(res.failed > 0 ? 'Completato con errori' : 'Completato', res.failed > 0 ? 'busy' : 'ok');
    const errors = res.failed > 0 ? ` · errori: ${errorSummary(res.errors)}` : '';
    batchText.textContent =
      `Completato in ${formatDuration(res.durationMs)}: ${res.succeeded} scatti elaborati su ${res.total}${errors}. ` +
      'Creati .provini/grid, .provini/view, .provini/manifest.json e .provini/index.html.';
  }
}

async function runBatch() {
  const grantIds = directoryGrants().map((g) => g.grantId);
  if (batchRunning || grantIds.length === 0 || outputGrant === null) return;

  batchRunning = true;
  batchJobId = null;
  batchBar.value = 0;
  batchDetails.hidden = true;
  batchText.textContent = '';
  setBatchBadge('Elaborazione in corso…', 'busy');
  updateButtons();

  const stopListening = window.selectaApi.onJobProgress(onBatchProgress);
  try {
    const payload = {
      sourceGrants: grantIds,
      outputGrantId: outputGrant.grantId,
      softLimit: Number.parseInt(batchSoftLimit.value, 10) || 0,
      opacity: Number(batchOpacity.value) / 100
    };
    const title = batchTitle.value.trim();
    if (title) payload.title = title;
    const logo = latestLogoGrant();
    if (logo) payload.logoGrantId = logo.grantId;

    showBatchResult(await window.selectaApi.generateGallery(payload));
  } catch (err) {
    setBatchBadge(`Errore: ${errorText(err)}`, 'fail');
  } finally {
    stopListening();
    batchRunning = false;
    batchJobId = null;
    updateButtons();
  }
}

async function cancelBatch() {
  if (!batchRunning || batchJobId === null) return;
  btnBatchCancel.disabled = true;
  setBatchBadge('Annullamento in corso…', 'busy');
  try {
    await window.selectaApi.cancelJob(batchJobId);
  } catch (err) {
    setBatchBadge(`Errore: ${errorText(err)}`, 'fail');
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
btnLogo.addEventListener('click', pickLogo);
btnScan.addEventListener('click', runScan);
btnProcess.addEventListener('click', runProcessTest);
btnOutput.addEventListener('click', pickOutput);
btnBatchStart.addEventListener('click', runBatch);
btnBatchCancel.addEventListener('click', cancelBatch);
batchOpacity.addEventListener('input', () => {
  batchOpacityValue.textContent = `${batchOpacity.value}%`;
});

if (window.selectaApi) {
  apiKeys.textContent = Object.keys(window.selectaApi).join(', ');
} else {
  apiKeys.textContent = 'selectaApi NON disponibile (controllare il preload)';
  setPre(output, 'Bridge selectaApi non disponibile: controllare il preload.', 'error');
}
updateButtons();