'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const fsp = require('node:fs/promises');

const MAX_DEPTH = 6;

const RAW_EXTENSIONS = new Set(['.cr2', '.cr3', '.nef', '.arw', '.dng', '.raf', '.orf', '.rw2']);
const RASTER_PRIORITY = ['.jpg', '.jpeg', '.png'];
const RASTER_EXTENSIONS = new Set(RASTER_PRIORITY);
const SIDECAR_EXTENSION = '.xmp';
const UNSUPPORTED_EXTENSIONS = new Set(['.heic', '.heif']);

const EXCLUDED_DIR_NAMES = new Set(['.provini', 'system volume information', '$recycle.bin']);
const IGNORED_FILE_NAMES = new Set(['thumbs.db', 'desktop.ini']);

const SOURCE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** Errore strutturato: il messaggio coincide con il codice e non contiene mai percorsi. */
class ScanError extends Error {
  constructor(code) {
    super(code);
    this.name = 'ScanError';
    this.code = code;
  }
}

function nfc(value) {
  return value.normalize('NFC');
}

function lowerNfc(value) {
  return value.normalize('NFC').toLowerCase().normalize('NFC');
}

function comparePlain(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * shotId = sha256(`${sourceId}:${relDirNFC}/${stemLower}`).slice(0, 12)
 * Gli input vengono normalizzati qui, cosi' NFD e NFC producono sempre lo stesso ID.
 */
function computeShotId(sourceId, relDir, stem) {
  const relDirNfc = nfc(relDir);
  const stemLower = lowerNfc(stem);
  return crypto.createHash('sha256').update(`${sourceId}:${relDirNfc}/${stemLower}`).digest('hex').slice(0, 12);
}

/**
 * Classifica un nome file (gia' NFC). Restituisce null per i file non pertinenti.
 * Per gli sidecar riconosce sia `stem.xmp` sia `stem.EXT.xmp`.
 */
function classifyFile(name) {
  const rawExt = path.extname(name);
  const ext = rawExt.toLowerCase();
  const base = name.slice(0, name.length - rawExt.length);

  if (ext === SIDECAR_EXTENSION) {
    const innerRaw = path.extname(base);
    const innerExt = innerRaw.toLowerCase();
    if (innerRaw && (RAW_EXTENSIONS.has(innerExt) || RASTER_EXTENSIONS.has(innerExt))) {
      const stem = base.slice(0, base.length - innerRaw.length);
      return stem ? { kind: 'sidecar', ext, stem } : null;
    }
    return base ? { kind: 'sidecar', ext, stem: base } : null;
  }
  if (!base) return null;
  if (RAW_EXTENSIONS.has(ext)) return { kind: 'raw', ext, stem: base };
  if (RASTER_EXTENSIONS.has(ext)) return { kind: 'raster', ext, stem: base };
  if (UNSUPPORTED_EXTENSIONS.has(ext)) return { kind: 'unsupported', ext, stem: base };
  return null;
}

function validateSources(sources) {
  if (!Array.isArray(sources) || sources.length === 0) {
    throw new ScanError('INVALID_SOURCES');
  }
  const seen = new Set();
  for (const source of sources) {
    if (
      !source ||
      typeof source.sourceId !== 'string' ||
      !SOURCE_ID_PATTERN.test(source.sourceId) ||
      typeof source.label !== 'string' ||
      typeof source.rootPath !== 'string' ||
      source.rootPath.length === 0 ||
      !path.isAbsolute(source.rootPath)
    ) {
      throw new ScanError('INVALID_SOURCES');
    }
    if (seen.has(source.sourceId)) {
      throw new ScanError('DUPLICATE_SOURCE_ID');
    }
    seen.add(source.sourceId);
  }
}

class Scanner {
  /**
   * @param {{ maxDepth?: number }} [options]
   */
  constructor(options = {}) {
    this._maxDepth = Number.isInteger(options.maxDepth) && options.maxDepth >= 0 ? options.maxDepth : MAX_DEPTH;
  }

  /**
   * Scansiona ricorsivamente piu' sorgenti e raggruppa i file in scatti.
   * @param {Array<{ sourceId: string, label: string, rootPath: string }>} sources
   * @param {{ recursive?: boolean, signal?: AbortSignal }} [options]
   * @returns {Promise<{ shots: object[], stats: object, warnings: Array<{ code: string, count: number }> }>}
   */
  async scan(sources, options = {}) {
    validateSources(sources);
    if (options.recursive !== undefined && typeof options.recursive !== 'boolean') {
      throw new ScanError('INVALID_OPTIONS');
    }

    const ctx = {
      recursive: options.recursive !== false,
      maxDepth: this._maxDepth,
      signal: options.signal || null,
      groups: new Map(),
      counters: { heic: 0, maxDepth: 0, dirUnreadable: 0, symlink: 0 }
    };

    for (let index = 0; index < sources.length; index += 1) {
      const source = sources[index];
      let st;
      try {
        st = await fsp.stat(source.rootPath);
      } catch {
        throw new ScanError('SOURCE_UNREADABLE');
      }
      if (!st.isDirectory()) {
        throw new ScanError('SOURCE_NOT_DIRECTORY');
      }
      await this._scanDir(ctx, source, index, source.rootPath, [], 0);
    }

    return this._buildResult(ctx);
  }

  async _scanDir(ctx, source, sourceIndex, absDir, relParts, depth) {
    if (ctx.signal && ctx.signal.aborted) {
      throw new ScanError('SCAN_ABORTED');
    }

    let entries;
    try {
      entries = await fsp.readdir(absDir, { withFileTypes: true });
    } catch {
      if (depth === 0) {
        throw new ScanError('SOURCE_UNREADABLE');
      }
      ctx.counters.dirUnreadable += 1;
      return;
    }
    entries.sort((a, b) => comparePlain(a.name, b.name));

    const relDir = relParts.join('/');
    const subDirs = [];

    for (const entry of entries) {
      const name = entry.name;
      const lowerName = name.toLowerCase();

      if (entry.isSymbolicLink()) {
        ctx.counters.symlink += 1;
        continue;
      }

      if (entry.isDirectory()) {
        if (name.startsWith('.') || EXCLUDED_DIR_NAMES.has(lowerName)) continue;
        if (!ctx.recursive) continue;
        if (depth + 1 > ctx.maxDepth) {
          ctx.counters.maxDepth += 1;
          continue;
        }
        subDirs.push(entry);
        continue;
      }

      if (!entry.isFile()) continue;
      if (name.startsWith('.') || IGNORED_FILE_NAMES.has(lowerName)) continue;

      const nameNfc = nfc(name);
      const info = classifyFile(nameNfc);
      if (!info) continue;
      if (info.kind === 'unsupported') {
        ctx.counters.heic += 1;
        continue;
      }

      const stemLower = lowerNfc(info.stem);
      const key = `${source.sourceId}\u0000${nfc(relDir)}\u0000${stemLower}`;
      let group = ctx.groups.get(key);
      if (!group) {
        group = {
          sourceId: source.sourceId,
          sourceLabel: nfc(source.label),
          sourceIndex,
          relDir: nfc(relDir),
          stem: info.stem,
          stemLower,
          files: []
        };
        ctx.groups.set(key, group);
      }
      group.files.push({
        name: nameNfc,
        relPath: relDir ? `${nfc(relDir)}/${nameNfc}` : nameNfc,
        // Percorso reale su disco (nome originale, anche se NFD): resta solo nel Main process.
        absPath: path.join(absDir, name),
        kind: info.kind,
        ext: info.ext
      });
    }

    for (const dir of subDirs) {
      await this._scanDir(ctx, source, sourceIndex, path.join(absDir, dir.name), relParts.concat(nfc(dir.name)), depth + 1);
    }
  }

  _buildResult(ctx) {
    const shots = [];
    const stats = { totalShots: 0, rawJpg: 0, rawOnly: 0, jpgOnly: 0, skipped: 0 };
    const usedIds = new Map();

    for (const group of ctx.groups.values()) {
      const rasters = group.files
        .filter((f) => f.kind === 'raster')
        .sort((a, b) => RASTER_PRIORITY.indexOf(a.ext) - RASTER_PRIORITY.indexOf(b.ext) || comparePlain(a.name, b.name));
      const raws = group.files.filter((f) => f.kind === 'raw').sort((a, b) => comparePlain(a.name, b.name));
      const sidecars = group.files.filter((f) => f.kind === 'sidecar').sort((a, b) => comparePlain(a.name, b.name));

      if (rasters.length === 0 && raws.length === 0) {
        // Sidecar orfano: nessuna immagine a cui collegarlo.
        stats.skipped += sidecars.length;
        continue;
      }

      let pairing;
      if (rasters.length > 0 && raws.length > 0) pairing = 'rawJpg';
      else if (raws.length > 0) pairing = 'rawOnly';
      else pairing = 'jpgOnly';

      const previewFile = rasters.length > 0 ? rasters[0] : raws[0];
      const previewCandidate = {
        type: rasters.length > 0 ? 'jpg' : 'raw-embedded',
        name: previewFile.name,
        relPath: previewFile.relPath,
        absPath: previewFile.absPath,
        ext: previewFile.ext
      };

      const shotId = computeShotId(group.sourceId, group.relDir, group.stem);
      const clash = usedIds.get(shotId);
      if (clash !== undefined) {
        throw new ScanError('SHOT_ID_COLLISION');
      }
      usedIds.set(shotId, true);

      const displayName = previewFile.name.slice(0, previewFile.name.length - path.extname(previewFile.name).length);

      shots.push({
        shotId,
        sourceId: group.sourceId,
        sourceLabel: group.sourceLabel,
        sourceIndex: group.sourceIndex,
        relDir: group.relDir,
        stemLower: group.stemLower,
        displayName,
        pairing,
        previewCandidate,
        originals: [...rasters, ...raws, ...sidecars]
      });

      stats[pairing] += 1;
      stats.totalShots += 1;
    }

    shots.sort(
      (a, b) =>
        a.sourceIndex - b.sourceIndex || comparePlain(a.relDir, b.relDir) || comparePlain(a.stemLower, b.stemLower)
    );

    const warnings = [];
    if (ctx.counters.heic > 0) warnings.push({ code: 'HEIC_UNSUPPORTED', count: ctx.counters.heic });
    if (ctx.counters.maxDepth > 0) warnings.push({ code: 'MAX_DEPTH_REACHED', count: ctx.counters.maxDepth });
    if (ctx.counters.dirUnreadable > 0) warnings.push({ code: 'DIR_UNREADABLE', count: ctx.counters.dirUnreadable });
    if (ctx.counters.symlink > 0) warnings.push({ code: 'SYMLINK_SKIPPED', count: ctx.counters.symlink });

    return { shots, stats, warnings };
  }
}

module.exports = { Scanner, ScanError, computeShotId, classifyFile, MAX_DEPTH };