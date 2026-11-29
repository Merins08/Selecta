'use strict';

const path = require('node:path');
const fsp = require('node:fs/promises');
const sharp = require('sharp');
const { renameWithRetry } = require('./fsUtils');

const SETTINGS_FILE = 'studio-settings.json';
const ASSETS_DIR = 'assets';
const LOGO_FILE = 'studio-logo.png';
const SETTINGS_VERSION = 1;
const MAX_RECENT = 10;
const MIN_OPACITY = 0.1;
const MAX_OPACITY = 0.8;
const DEFAULT_OPACITY = 0.35;
const MAX_STUDIO_NAME = 80;
const MAX_TITLE = 120;
const MAX_SOFT_LIMIT = 100000;
const MAX_LOGO_INPUT_BYTES = 10 * 1024 * 1024;
const MAX_LOGO_SIDE = 1600;
const PREVIEW_SIDE = 300;
const SORT_MODES = new Set(['flat', 'by-type']);
const LOGO_FORMATS = new Set(['png', 'jpeg', 'webp']);

/** Errore strutturato: il messaggio coincide con il codice e non contiene mai percorsi. */
class SettingsError extends Error {
  constructor(code) {
    super(code);
    this.name = 'SettingsError';
    this.code = code;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value, maxLength) {
  return value
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, maxLength);
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

/** Opacita' del watermark: sempre tra 0.10 e 0.80, a due decimali. */
function clampOpacity(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_OPACITY;
  const clamped = Math.min(MAX_OPACITY, Math.max(MIN_OPACITY, n));
  return Math.round(clamped * 100) / 100;
}

function defaultSettings() {
  return {
    version: SETTINGS_VERSION,
    studioName: '',
    defaultSoftLimit: 0,
    watermarkEnabled: true,
    watermarkOpacity: DEFAULT_OPACITY,
    hasStudioLogo: false,
    defaultSortMode: 'by-type',
    recentProjects: []
  };
}

function normalizeRecentEntry(raw) {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.projectId !== 'string' || raw.projectId.length === 0 || raw.projectId.length > 64) return null;
  if (typeof raw.outputPath !== 'string' || !path.isAbsolute(raw.outputPath)) return null;
  return {
    projectId: raw.projectId,
    title: typeof raw.title === 'string' ? cleanText(raw.title, MAX_TITLE) : '',
    createdAt: typeof raw.createdAt === 'string' && !Number.isNaN(Date.parse(raw.createdAt)) ? raw.createdAt : '',
    shotCount: Number.isInteger(raw.shotCount) && raw.shotCount >= 0 ? raw.shotCount : 0,
    outputPath: path.resolve(raw.outputPath)
  };
}

function normalizeRecentList(raw) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(raw) ? raw : []) {
    const entry = normalizeRecentEntry(item);
    if (!entry || seen.has(entry.projectId)) continue;
    seen.add(entry.projectId);
    out.push(entry);
    if (out.length >= MAX_RECENT) break;
  }
  return out;
}

/** Normalizza un file letto da disco campo per campo: valori sconosciuti o errati tornano al default. */
function normalizeSettings(raw) {
  if (!isPlainObject(raw)) {
    throw new SettingsError('SETTINGS_CORRUPT');
  }
  const base = defaultSettings();
  return {
    version: SETTINGS_VERSION,
    studioName: typeof raw.studioName === 'string' ? cleanText(raw.studioName, MAX_STUDIO_NAME) : base.studioName,
    defaultSoftLimit:
      Number.isFinite(raw.defaultSoftLimit)
        ? Math.min(MAX_SOFT_LIMIT, Math.max(0, Math.trunc(raw.defaultSoftLimit)))
        : base.defaultSoftLimit,
    watermarkEnabled: typeof raw.watermarkEnabled === 'boolean' ? raw.watermarkEnabled : base.watermarkEnabled,
    watermarkOpacity: raw.watermarkOpacity === undefined ? base.watermarkOpacity : clampOpacity(raw.watermarkOpacity),
    hasStudioLogo: raw.hasStudioLogo === true,
    defaultSortMode: SORT_MODES.has(raw.defaultSortMode) ? raw.defaultSortMode : base.defaultSortMode,
    recentProjects: normalizeRecentList(raw.recentProjects)
  };
}

/** Valida una patch dal renderer: solo i campi ammessi, tipi rigorosi, valori numerici limitati. */
function validatePatch(patch) {
  if (!isPlainObject(patch)) {
    throw new SettingsError('INVALID_SETTINGS');
  }
  const changes = {};
  if (patch.studioName !== undefined) {
    if (typeof patch.studioName !== 'string') throw new SettingsError('INVALID_SETTINGS');
    changes.studioName = cleanText(patch.studioName, MAX_STUDIO_NAME);
  }
  if (patch.defaultSoftLimit !== undefined) {
    if (typeof patch.defaultSoftLimit !== 'number' || !Number.isFinite(patch.defaultSoftLimit)) {
      throw new SettingsError('INVALID_SETTINGS');
    }
    changes.defaultSoftLimit = Math.min(MAX_SOFT_LIMIT, Math.max(0, Math.trunc(patch.defaultSoftLimit)));
  }
  if (patch.watermarkEnabled !== undefined) {
    if (typeof patch.watermarkEnabled !== 'boolean') throw new SettingsError('INVALID_SETTINGS');
    changes.watermarkEnabled = patch.watermarkEnabled;
  }
  if (patch.watermarkOpacity !== undefined) {
    if (typeof patch.watermarkOpacity !== 'number' || !Number.isFinite(patch.watermarkOpacity)) {
      throw new SettingsError('INVALID_SETTINGS');
    }
    changes.watermarkOpacity = clampOpacity(patch.watermarkOpacity);
  }
  if (patch.defaultSortMode !== undefined) {
    if (typeof patch.defaultSortMode !== 'string' || !SORT_MODES.has(patch.defaultSortMode)) {
      throw new SettingsError('INVALID_SETTINGS');
    }
    changes.defaultSortMode = patch.defaultSortMode;
  }
  return changes;
}

/** Impostazioni visibili al renderer: senza progetti recenti (che contengono percorsi). */
function toPublic(settings) {
  const { recentProjects, ...rest } = settings;
  return clone(rest);
}

/**
 * Impostazioni dello studio in <baseDir>/studio-settings.json (baseDir = userData).
 * Tutte le operazioni passano da una coda: scritture atomiche (.tmp + rename) e nessuna
 * corsa tra, ad esempio, il salvataggio di un progetto recente e le modifiche dell'utente.
 */
class SettingsManager {
  /** @param {string} baseDir cartella in cui salvare impostazioni e asset (userData) */
  constructor(baseDir) {
    if (typeof baseDir !== 'string' || baseDir.length === 0 || !path.isAbsolute(baseDir)) {
      throw new SettingsError('INVALID_INPUT');
    }
    this._baseDir = baseDir;
    this._settingsPath = path.join(baseDir, SETTINGS_FILE);
    this._assetsDir = path.join(baseDir, ASSETS_DIR);
    this._logoPath = path.join(this._assetsDir, LOGO_FILE);
    this._cache = null;
    this._queue = Promise.resolve();
  }

  _enqueue(task) {
    const run = this._queue.then(task, task);
    this._queue = run.catch(() => {});
    return run;
  }

  async _persist(settings) {
    const tmpPath = `${this._settingsPath}.tmp`;
    let handle = null;
    try {
      await fsp.mkdir(this._baseDir, { recursive: true });
      handle = await fsp.open(tmpPath, 'w');
      await handle.writeFile(`${JSON.stringify(settings, null, 2)}\n`, 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
      await renameWithRetry(tmpPath, this._settingsPath);
    } catch {
      if (handle) await handle.close().catch(() => {});
      await fsp.rm(tmpPath, { force: true }).catch(() => {});
      throw new SettingsError('SETTINGS_WRITE_FAILED');
    }
  }

  /** Carica le impostazioni; al primo avvio (o con file corrotto) crea i valori di default. */
  async _ensureLoaded() {
    if (this._cache) return this._cache;
    let settings;
    try {
      const text = await fsp.readFile(this._settingsPath, 'utf8');
      settings = normalizeSettings(JSON.parse(text.replace(/^\uFEFF/, '')));
    } catch (err) {
      if (!err || err.code !== 'ENOENT') {
        // File illeggibile o corrotto: lo si conserva con estensione .corrupt e si riparte dai default.
        await fsp.rename(this._settingsPath, `${this._settingsPath}.corrupt`).catch(() => {});
      }
      settings = defaultSettings();
      await this._persist(settings);
    }
    this._cache = settings;
    return settings;
  }

  /** Impostazioni complete, compresi i progetti recenti con percorso (solo uso nel Main). */
  get() {
    return this._enqueue(async () => clone(await this._ensureLoaded()));
  }

  /** Impostazioni sicure per il renderer (nessun percorso). */
  getPublic() {
    return this._enqueue(async () => toPublic(await this._ensureLoaded()));
  }

  /** Aggiorna solo i campi ammessi: studioName, defaultSoftLimit, watermarkEnabled, watermarkOpacity, defaultSortMode. */
  update(patch) {
    return this._enqueue(async () => {
      const current = await this._ensureLoaded();
      const next = { ...current, ...validatePatch(patch) };
      await this._persist(next);
      this._cache = next;
      return toPublic(next);
    });
  }

  /**
   * Valida l'immagine con sharp e la salva come PNG in <baseDir>/assets/studio-logo.png.
   * Accetta PNG, JPEG e WebP; qualsiasi altro contenuto (testo, XMP, SVG, PDF...) viene rifiutato.
   */
  setLogo(buffer) {
    return this._enqueue(async () => {
      const current = await this._ensureLoaded();
      if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        throw new SettingsError('LOGO_INVALID');
      }
      if (buffer.length > MAX_LOGO_INPUT_BYTES) {
        throw new SettingsError('LOGO_TOO_LARGE');
      }

      let png;
      try {
        const meta = await sharp(buffer, { failOn: 'error' }).metadata();
        if (!LOGO_FORMATS.has(meta.format) || !meta.width || !meta.height) {
          throw new SettingsError('LOGO_INVALID');
        }
        png = await sharp(buffer, { failOn: 'error' })
          .rotate()
          .resize({ width: MAX_LOGO_SIDE, height: MAX_LOGO_SIDE, fit: 'inside', withoutEnlargement: true })
          .png()
          .toBuffer();
      } catch {
        throw new SettingsError('LOGO_INVALID');
      }

      const tmpPath = `${this._logoPath}.tmp`;
      try {
        await fsp.mkdir(this._assetsDir, { recursive: true });
        await fsp.writeFile(tmpPath, png);
        await renameWithRetry(tmpPath, this._logoPath);
      } catch {
        await fsp.rm(tmpPath, { force: true }).catch(() => {});
        throw new SettingsError('LOGO_WRITE_FAILED');
      }

      const next = { ...current, hasStudioLogo: true };
      await this._persist(next);
      this._cache = next;
      return toPublic(next);
    });
  }

  removeLogo() {
    return this._enqueue(async () => {
      const current = await this._ensureLoaded();
      await fsp.rm(this._logoPath, { force: true }).catch(() => {});
      const next = { ...current, hasStudioLogo: false };
      await this._persist(next);
      this._cache = next;
      return toPublic(next);
    });
  }

  /** Buffer PNG del logo studio oppure null. Se il file e' sparito corregge il flag. */
  getLogoBuffer() {
    return this._enqueue(async () => {
      const current = await this._ensureLoaded();
      if (!current.hasStudioLogo) return null;
      try {
        return await fsp.readFile(this._logoPath);
      } catch {
        const next = { ...current, hasStudioLogo: false };
        this._cache = next;
        await this._persist(next).catch(() => {});
        return null;
      }
    });
  }

  /** Anteprima del logo come data URL PNG (lato massimo 300px) oppure null. */
  async getLogoPreviewDataUrl() {
    const buffer = await this.getLogoBuffer();
    if (!buffer) return null;
    try {
      const preview = await sharp(buffer)
        .resize({ width: PREVIEW_SIDE, height: PREVIEW_SIDE, fit: 'inside', withoutEnlargement: true })
        .png()
        .toBuffer();
      return `data:image/png;base64,${preview.toString('base64')}`;
    } catch {
      return null;
    }
  }

  /** Registra un progetto: il piu' recente per primo, deduplicato per projectId, massimo 10. */
  addRecentProject(entry) {
    return this._enqueue(async () => {
      const current = await this._ensureLoaded();
      const normalized = normalizeRecentEntry(entry);
      if (!normalized) {
        throw new SettingsError('INVALID_SETTINGS');
      }
      const recentProjects = [normalized, ...current.recentProjects.filter((p) => p.projectId !== normalized.projectId)].slice(
        0,
        MAX_RECENT
      );
      const next = { ...current, recentProjects };
      await this._persist(next);
      this._cache = next;
      return clone(recentProjects);
    });
  }

  getRecentProjects() {
    return this._enqueue(async () => clone((await this._ensureLoaded()).recentProjects));
  }
}

module.exports = { SettingsManager, SettingsError, clampOpacity, SETTINGS_FILE, LOGO_FILE };