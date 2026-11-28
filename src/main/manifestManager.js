'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const fsp = require('node:fs/promises');
const { PROVINI_DIR } = require('./jobRunner');
const { renameWithRetry } = require('./fsUtils');

const MANIFEST_VERSION = 1;
const MANIFEST_FILE = 'manifest.json';
const SHOT_ID_PATTERN = /^[0-9a-f]{12}$/;
const DEFAULT_WATERMARK_OPACITY = 0.35;

/** Errore strutturato: il messaggio coincide con il codice e non contiene mai percorsi. */
class ManifestError extends Error {
  constructor(code) {
    super(code);
    this.name = 'ManifestError';
    this.code = code;
  }
}

const invalid = () => new ManifestError('MANIFEST_INVALID');

/** Nome file puro: niente separatori, niente "." o "..". */
function toFileName(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 255) throw invalid();
  const name = value.normalize('NFC');
  if (/[\\/\u0000]/.test(name) || name === '.' || name === '..') throw invalid();
  return name;
}

/** Cartella relativa alla sorgente, con separatore '/' (portabile tra Windows e macOS). */
function toRelativeDir(value) {
  if (typeof value !== 'string') throw invalid();
  const nfc = value.normalize('NFC');
  if (nfc.includes('\u0000')) throw invalid();
  if (/^([A-Za-z]:|[\\/])/.test(nfc)) throw new ManifestError('MANIFEST_ABSOLUTE_PATH');
  const segments = nfc.split(/[\\/]/).filter((s) => s && s !== '.');
  if (segments.includes('..')) throw new ManifestError('MANIFEST_PATH_TRAVERSAL');
  return segments.join('/');
}

function normalizeSettings(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const softLimit = Number.isInteger(s.softLimit) && s.softLimit >= 0 ? s.softLimit : 0;
  const opacity =
    typeof s.watermarkOpacity === 'number' && s.watermarkOpacity >= 0 && s.watermarkOpacity <= 1
      ? s.watermarkOpacity
      : DEFAULT_WATERMARK_OPACITY;
  return { softLimit, watermarkEnabled: s.watermarkEnabled === true, watermarkOpacity: opacity };
}

function normalizeSources(raw) {
  if (!Array.isArray(raw)) throw invalid();
  const seen = new Set();
  return raw.map((s) => {
    if (!s || typeof s.sourceId !== 'string' || s.sourceId.length === 0 || typeof s.label !== 'string') {
      throw invalid();
    }
    if (seen.has(s.sourceId)) throw invalid();
    seen.add(s.sourceId);
    return { sourceId: s.sourceId, label: s.label.normalize('NFC') };
  });
}

function normalizeShot(raw, sourceIds) {
  if (!raw || typeof raw !== 'object') throw invalid();
  if (typeof raw.shotId !== 'string' || !SHOT_ID_PATTERN.test(raw.shotId)) throw invalid();
  if (typeof raw.sourceId !== 'string' || !sourceIds.has(raw.sourceId)) throw invalid();
  if (typeof raw.displayName !== 'string' || raw.displayName.length === 0) throw invalid();
  if (!Number.isInteger(raw.seq) || raw.seq < 1) throw invalid();
  if (!Number.isInteger(raw.width) || raw.width < 1 || !Number.isInteger(raw.height) || raw.height < 1) {
    throw invalid();
  }
  if (!Array.isArray(raw.originals) || raw.originals.length === 0) throw invalid();

  const shot = {
    seq: raw.seq,
    shotId: raw.shotId,
    displayName: raw.displayName.normalize('NFC'),
    sourceId: raw.sourceId,
    relDir: toRelativeDir(raw.relDir),
    width: raw.width,
    height: raw.height,
    originals: raw.originals.map(toFileName),
    sidecars: Array.isArray(raw.sidecars) ? raw.sidecars.map(toFileName) : [],
    hasPreview: raw.hasPreview !== false
  };
  if (typeof raw.warning === 'string' && raw.warning) {
    shot.warning = raw.warning.slice(0, 64);
  }
  return shot;
}

function normalizeManifest(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalid();
  if (raw.version !== MANIFEST_VERSION) throw new ManifestError('MANIFEST_VERSION_UNSUPPORTED');
  if (typeof raw.projectId !== 'string' || raw.projectId.length === 0 || raw.projectId.length > 64) throw invalid();
  if (typeof raw.title !== 'string') throw invalid();
  for (const field of ['createdAt', 'updatedAt']) {
    if (typeof raw[field] !== 'string' || Number.isNaN(Date.parse(raw[field]))) throw invalid();
  }
  if (!Array.isArray(raw.shots)) throw invalid();

  const sources = normalizeSources(raw.sources);
  const sourceIds = new Set(sources.map((s) => s.sourceId));
  const seenIds = new Set();
  const shots = raw.shots.map((s) => {
    const shot = normalizeShot(s, sourceIds);
    if (seenIds.has(shot.shotId)) throw invalid();
    seenIds.add(shot.shotId);
    return shot;
  });
  shots.sort((a, b) => a.seq - b.seq);

  return {
    version: MANIFEST_VERSION,
    projectId: raw.projectId,
    title: raw.title.normalize('NFC'),
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    sources,
    settings: normalizeSettings(raw.settings),
    shots
  };
}

/** Dal risultato del JobRunner a una voce di manifest: solo nomi file e cartelle relative. */
function toManifestShot(result) {
  const files = Array.isArray(result.shot.originals) ? result.shot.originals : [];
  return {
    seq: result.seq,
    shotId: result.shot.shotId,
    displayName: result.shot.displayName,
    sourceId: result.shot.sourceId,
    relDir: result.shot.relDir,
    width: result.width,
    height: result.height,
    originals: files.filter((f) => f.kind === 'raster' || f.kind === 'raw').map((f) => f.name),
    sidecars: files.filter((f) => f.kind === 'sidecar').map((f) => f.name),
    hasPreview: true,
    warning: result.warning || undefined
  };
}

class ManifestManager {
  constructor(outputRoot) {
    if (typeof outputRoot !== 'string' || outputRoot.length === 0) throw invalid();
    this.provinoDir = path.join(outputRoot, PROVINI_DIR);
    this.manifestPath = path.join(this.provinoDir, MANIFEST_FILE);
    this.tmpPath = `${this.manifestPath}.tmp`;
  }

  /**
   * Costruisce un manifest valido dai risultati del JobRunner.
   * Le sorgenti si riducono a { sourceId, label }: i percorsi assoluti non entrano mai nel file.
   */
  static build({ projectId, title, createdAt, sources, settings, results }) {
    const nowIso = new Date().toISOString();
    return normalizeManifest({
      version: MANIFEST_VERSION,
      projectId: projectId || crypto.randomUUID(),
      title: typeof title === 'string' ? title : '',
      createdAt: createdAt || nowIso,
      updatedAt: nowIso,
      sources: (sources || []).map((s) => ({ sourceId: s.sourceId, label: s.label })),
      settings,
      shots: (results || []).map(toManifestShot)
    });
  }

  /** Mappa shotId -> shot: gli ID esterni sono solo chiavi di lookup, mai concatenati in path.join(). */
  static toShotMap(manifest) {
    return new Map(manifest.shots.map((s) => [s.shotId, s]));
  }

  async exists() {
    try {
      await fsp.access(this.manifestPath);
      return true;
    } catch {
      return false;
    }
  }

  async read() {
    let text;
    try {
      text = await fsp.readFile(this.manifestPath, 'utf8');
    } catch (err) {
      throw new ManifestError(err && err.code === 'ENOENT' ? 'MANIFEST_NOT_FOUND' : 'MANIFEST_READ_FAILED');
    }
    let parsed;
    try {
      parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch {
      throw new ManifestError('MANIFEST_CORRUPT');
    }
    return normalizeManifest(parsed);
  }

  /** Scrittura atomica: file .tmp, fsync, rename. In caso di errore il .tmp viene rimosso. */
  async write(manifest) {
    const normalized = normalizeManifest({ ...manifest, updatedAt: new Date().toISOString() });
    const json = `${JSON.stringify(normalized, null, 2)}\n`;
    let handle = null;
    try {
      await fsp.mkdir(this.provinoDir, { recursive: true });
      handle = await fsp.open(this.tmpPath, 'w');
      await handle.writeFile(json, 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
      await renameWithRetry(this.tmpPath, this.manifestPath);
      return normalized;
    } catch {
      if (handle) await handle.close().catch(() => {});
      await fsp.rm(this.tmpPath, { force: true }).catch(() => {});
      throw new ManifestError('MANIFEST_WRITE_FAILED');
    }
  }
}

module.exports = { ManifestManager, ManifestError, MANIFEST_VERSION, MANIFEST_FILE };