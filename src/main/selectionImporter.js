'use strict';

const path = require('node:path');
const fsp = require('node:fs/promises');
const { ManifestManager } = require('./manifestManager');
const { classifyFile } = require('./scanner');
const { slugifySourceId } = require('./sourceIds');

const MAX_SELECTION_BYTES = 5 * 1024 * 1024;
const MAX_SELECTIONS = 100000;
const MAX_SHOT_ID_LENGTH = 128;
const MAX_NOTE_LENGTH = 2000;
const MAX_CLIENT_NAME_LENGTH = 80;
const MAX_SOURCE_PATHS = 16;
const PROBE_LIMIT = 20;

/** Errore strutturato: il messaggio coincide con il codice e non contiene mai percorsi. */
class SelectionError extends Error {
  constructor(code) {
    super(code);
    this.name = 'SelectionError';
    this.code = code;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value, maxLength) {
  return value
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim()
    .slice(0, maxLength);
}

/** Identificatore da mostrare in UI: solo caratteri innocui, mai testo libero del file esterno. */
function displayableId(value) {
  const cleaned = value.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
  return cleaned || '?';
}

/**
 * Valida la forma del file di selezione esportato dal viewer cliente.
 * Le voci con selected === false (note su scatti non selezionati) non vanno copiate.
 */
function validateSelection(data) {
  if (!isPlainObject(data)) {
    throw new SelectionError('SELECTION_INVALID');
  }
  if (data.version !== 1) {
    throw new SelectionError('SELECTION_VERSION_UNSUPPORTED');
  }
  if (typeof data.projectId !== 'string' || data.projectId.length === 0) {
    throw new SelectionError('SELECTION_INVALID');
  }
  if (!Array.isArray(data.selections) || data.selections.length > MAX_SELECTIONS) {
    throw new SelectionError('SELECTION_INVALID');
  }

  const entries = [];
  const seen = new Set();
  let ignoredUnselected = 0;
  for (const raw of data.selections) {
    if (
      !isPlainObject(raw) ||
      typeof raw.shotId !== 'string' ||
      raw.shotId.length === 0 ||
      raw.shotId.length > MAX_SHOT_ID_LENGTH ||
      (raw.displayName !== undefined && typeof raw.displayName !== 'string') ||
      (raw.note !== undefined && typeof raw.note !== 'string') ||
      (raw.selected !== undefined && typeof raw.selected !== 'boolean')
    ) {
      throw new SelectionError('SELECTION_INVALID');
    }
    if (raw.selected === false) {
      ignoredUnselected += 1;
      continue;
    }
    if (seen.has(raw.shotId)) continue;
    seen.add(raw.shotId);
    entries.push({ shotId: raw.shotId, note: raw.note ? cleanText(raw.note, MAX_NOTE_LENGTH) : '' });
  }

  return {
    projectId: data.projectId,
    clientName: typeof data.clientName === 'string' ? cleanText(data.clientName, MAX_CLIENT_NAME_LENGTH) : '',
    exportedAt:
      typeof data.exportedAt === 'string' && !Number.isNaN(Date.parse(data.exportedAt)) ? data.exportedAt : '',
    entries,
    ignoredUnselected
  };
}

async function readSelectionFile(selectionJsonPath) {
  if (typeof selectionJsonPath !== 'string' || !path.isAbsolute(selectionJsonPath)) {
    throw new SelectionError('INVALID_INPUT');
  }
  let st;
  try {
    st = await fsp.stat(selectionJsonPath);
  } catch {
    throw new SelectionError('SELECTION_UNREADABLE');
  }
  if (!st.isFile()) {
    throw new SelectionError('SELECTION_UNREADABLE');
  }
  if (st.size > MAX_SELECTION_BYTES) {
    throw new SelectionError('SELECTION_TOO_LARGE');
  }

  let text;
  try {
    text = await fsp.readFile(selectionJsonPath, 'utf8');
  } catch {
    throw new SelectionError('SELECTION_UNREADABLE');
  }
  let data;
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    throw new SelectionError('SELECTION_INVALID_JSON');
  }
  return validateSelection(data);
}

/**
 * Risolve percorsi relativi del manifest su disco confrontando i nomi in forma NFC con
 * l'elenco reale delle cartelle: funziona anche con nomi salvati in NFD (macOS) e non puo'
 * mai uscire dalla sorgente, perche' ogni segmento deve esistere davvero nella directory.
 */
function createResolver() {
  const cache = new Map();

  async function listDir(absDir) {
    let index = cache.get(absDir);
    if (index) return index;
    index = new Map();
    try {
      const entries = await fsp.readdir(absDir, { withFileTypes: true });
      for (const entry of entries) {
        const key = entry.name.normalize('NFC');
        if (!index.has(key)) {
          index.set(key, { name: entry.name, isDirectory: entry.isDirectory(), isFile: entry.isFile() });
        }
      }
    } catch {
      index = new Map();
    }
    cache.set(absDir, index);
    return index;
  }

  /** @returns {Promise<string | null>} percorso reale del file oppure null se non esiste */
  async function resolveFile(rootAbs, relDir, fileName) {
    let current = rootAbs;
    const segments = relDir ? relDir.split('/') : [];
    for (const segment of segments) {
      const entry = (await listDir(current)).get(segment.normalize('NFC'));
      if (!entry || !entry.isDirectory) return null;
      current = path.join(current, entry.name);
    }
    const file = (await listDir(current)).get(fileName.normalize('NFC'));
    if (!file || !file.isFile) return null;
    return path.join(current, file.name);
  }

  return { resolveFile };
}

async function normalizeSourcePaths(sourcePaths) {
  if (!Array.isArray(sourcePaths) || sourcePaths.length > MAX_SOURCE_PATHS) {
    throw new SelectionError('INVALID_INPUT');
  }
  const candidates = [];
  const seen = new Set();
  for (const p of sourcePaths) {
    if (typeof p !== 'string' || !path.isAbsolute(p)) {
      throw new SelectionError('INVALID_INPUT');
    }
    const absPath = path.resolve(p);
    if (seen.has(absPath)) continue;
    seen.add(absPath);

    let st;
    try {
      st = await fsp.stat(absPath);
    } catch {
      throw new SelectionError('SOURCE_UNREADABLE');
    }
    if (!st.isDirectory()) {
      throw new SelectionError('SOURCE_NOT_DIRECTORY');
    }
    candidates.push({ absPath, slug: slugifySourceId(path.basename(absPath)) });
  }
  return candidates;
}

/**
 * Associa ogni sorgente del manifest a una cartella fornita dall'utente.
 * 1) slug del nome cartella == sourceId; 2) in fallback, la cartella che contiene davvero
 * i file degli scatti (relDir + primo originale). A parita' di punteggio non indovina:
 * la sorgente resta "mancante" e viene segnalata.
 */
async function mapSources(neededSources, selectedShotsBySource, candidates, resolver) {
  const mapping = new Map();
  const usedPaths = new Set();

  for (const source of neededSources) {
    const hit = candidates.find((c) => !usedPaths.has(c.absPath) && c.slug === source.sourceId);
    if (hit) {
      mapping.set(source.sourceId, hit.absPath);
      usedPaths.add(hit.absPath);
    }
  }

  for (const source of neededSources) {
    if (mapping.has(source.sourceId)) continue;
    const free = candidates.filter((c) => !usedPaths.has(c.absPath));
    if (free.length === 0) break;

    const probes = selectedShotsBySource.get(source.sourceId).slice(0, PROBE_LIMIT);
    const scored = [];
    for (const candidate of free) {
      let score = 0;
      for (const shot of probes) {
        if (await resolver.resolveFile(candidate.absPath, shot.relDir, shot.originals[0])) score += 1;
      }
      scored.push({ candidate, score });
    }
    scored.sort((a, b) => b.score - a.score);
    const best = scored[0];
    if (best && best.score > 0 && (scored.length === 1 || best.score > scored[1].score)) {
      mapping.set(source.sourceId, best.candidate.absPath);
      usedPaths.add(best.candidate.absPath);
    }
  }
  return mapping;
}

function originalKind(name) {
  const info = classifyFile(name.normalize('NFC'));
  return info && info.kind === 'raw' ? 'raw' : 'raster';
}

/**
 * Riconcilia la selezione del cliente con il manifest del progetto e con i file su disco.
 * Gli shotId del file esterno sono usati solo come chiavi di lookup in una Map.
 *
 * @param {{ projectRoot: string, selectionJsonPath: string, sourcePaths: string[] }} options
 */
async function reconcileSelection({ projectRoot, selectionJsonPath, sourcePaths } = {}) {
  if (typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot)) {
    throw new SelectionError('INVALID_INPUT');
  }

  const manifest = await new ManifestManager(projectRoot).read();
  const selection = await readSelectionFile(selectionJsonPath);
  if (selection.projectId !== manifest.projectId) {
    throw new SelectionError('PROJECT_MISMATCH');
  }

  const candidates = await normalizeSourcePaths(sourcePaths);
  const shotMap = ManifestManager.toShotMap(manifest);
  const sourceById = new Map(manifest.sources.map((s) => [s.sourceId, s]));

  const unknownShotIds = [];
  const selectedShots = [];
  for (const entry of selection.entries) {
    const shot = shotMap.get(entry.shotId);
    if (!shot) {
      unknownShotIds.push(displayableId(entry.shotId));
      continue;
    }
    selectedShots.push({ shot, note: entry.note });
  }
  selectedShots.sort((a, b) => a.shot.seq - b.shot.seq);

  const shotsBySource = new Map();
  for (const { shot } of selectedShots) {
    if (!shotsBySource.has(shot.sourceId)) shotsBySource.set(shot.sourceId, []);
    shotsBySource.get(shot.sourceId).push(shot);
  }
  const neededSources = manifest.sources.filter((s) => shotsBySource.has(s.sourceId));

  const resolver = createResolver();
  const mapping = await mapSources(neededSources, shotsBySource, candidates, resolver);
  const missingSources = neededSources
    .filter((s) => !mapping.has(s.sourceId))
    .map((s) => ({ sourceId: s.sourceId, label: s.label }));

  const matched = [];
  let totalFilesToCopy = 0;
  for (const { shot, note } of selectedShots) {
    const sourceRoot = mapping.get(shot.sourceId) || null;
    const originals = [];
    const sidecars = [];
    const missingFiles = [];

    for (const name of shot.originals) {
      const absPath = sourceRoot ? await resolver.resolveFile(sourceRoot, shot.relDir, name) : null;
      if (absPath) originals.push({ name, absPath, kind: originalKind(name) });
      else missingFiles.push(name);
    }
    for (const name of shot.sidecars) {
      const absPath = sourceRoot ? await resolver.resolveFile(sourceRoot, shot.relDir, name) : null;
      if (absPath) sidecars.push({ name, absPath, kind: 'sidecar' });
      else missingFiles.push(name);
    }

    totalFilesToCopy += originals.length + sidecars.length;
    const source = sourceById.get(shot.sourceId);
    matched.push({
      shotId: shot.shotId,
      displayName: shot.displayName,
      sourceId: shot.sourceId,
      sourceLabel: source ? source.label : shot.sourceId,
      sourceRoot,
      relDir: shot.relDir,
      originals,
      sidecars,
      note,
      missingFiles
    });
  }

  return {
    projectId: manifest.projectId,
    title: manifest.title,
    clientName: selection.clientName,
    exportedAt: selection.exportedAt,
    matched,
    missingSources,
    unknownShotIds,
    totalFilesToCopy,
    ignoredUnselected: selection.ignoredUnselected
  };
}

module.exports = { reconcileSelection, SelectionError, MAX_SELECTION_BYTES };