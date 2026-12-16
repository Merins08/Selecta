'use strict';

const os = require('node:os');
const path = require('node:path');
const fsp = require('node:fs/promises');
const { constants: fsConstants } = require('node:fs');

const MB = 1024 * 1024;
const SAFETY_MARGIN_BYTES = 100 * MB;
const ORPHAN_TEMP_DIR_PREFIX = 'selecta-test-';
const DEFAULT_TEMP_MIN_AGE_MS = 60 * 60 * 1000;
const OWN_TMP_FILE_PATTERN = /^(studio-|selecta)[^/\\]*\.tmp$/i;

/** Errore strutturato: il messaggio non contiene mai percorsi, solo codice e, se serve, numeri. */
class PreflightError extends Error {
  constructor(code, extra) {
    super(code);
    this.name = 'PreflightError';
    this.code = code;
    if (extra) Object.assign(this, extra);
    if (code === 'INSUFFICIENT_DISK_SPACE' && extra) {
      this.message = `INSUFFICIENT_DISK_SPACE: servono ${extra.requiredMB} MB, disponibili ${extra.availableMB} MB`;
    }
  }
}

/** Su Windows e macOS i file system sono normalmente insensibili alle maiuscole. */
function caseKey(p) {
  return process.platform === 'win32' || process.platform === 'darwin' ? p.toLowerCase() : p;
}

function isInside(child, parent) {
  const rel = path.relative(parent, child);
  if (rel === '') return true;
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** Primo antenato (o il percorso stesso) che esiste davvero su disco. */
async function nearestExisting(p) {
  let current = path.resolve(p);
  for (;;) {
    try {
      await fsp.stat(current);
      return current;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return current;
      current = parent;
    }
  }
}

/**
 * Percorso canonico anche per cartelle non ancora create: realpath del primo antenato esistente
 * (risolve collegamenti simbolici e maiuscole) piu' la parte restante.
 */
async function realpathLoose(p) {
  const resolved = path.resolve(p);
  const existing = await nearestExisting(resolved);
  let real = existing;
  try {
    real = await fsp.realpath(existing);
  } catch {
    real = existing;
  }
  const rest = path.relative(existing, resolved);
  return rest ? path.join(real, rest) : real;
}

/**
 * La destinazione non deve coincidere con una sorgente, esserne contenuta o contenerla:
 * evita cicli ricorsivi e scritture accidentali sulle schede SD del cliente.
 * @param {string[]} sourcePaths
 * @param {string} targetPath
 */
async function assertDisjointPaths(sourcePaths, targetPath) {
  if (!Array.isArray(sourcePaths) || typeof targetPath !== 'string' || targetPath.length === 0) {
    throw new PreflightError('INVALID_INPUT');
  }
  const target = caseKey(await realpathLoose(targetPath));
  for (const source of sourcePaths) {
    if (typeof source !== 'string' || source.length === 0) {
      throw new PreflightError('INVALID_INPUT');
    }
    const src = caseKey(await realpathLoose(source));
    if (isInside(target, src) || isInside(src, target)) {
      throw new PreflightError('SOURCE_OUTPUT_OVERLAP');
    }
  }
}

/**
 * La directory (o il suo primo antenato esistente) deve essere scrivibile e avere spazio per
 * `estimatedBytes` piu' 100 MB di margine. Se il file system non supporta statfs (alcuni drive di
 * rete) il controllo dello spazio viene saltato in silenzio.
 * @returns {Promise<{ availableBytes: number | null }>}
 */
async function assertWritableAndSpace(targetDir, estimatedBytes) {
  if (
    typeof targetDir !== 'string' ||
    targetDir.length === 0 ||
    typeof estimatedBytes !== 'number' ||
    !Number.isFinite(estimatedBytes) ||
    estimatedBytes < 0
  ) {
    throw new PreflightError('INVALID_INPUT');
  }

  const existing = await nearestExisting(targetDir);
  let st;
  try {
    st = await fsp.stat(existing);
  } catch {
    throw new PreflightError('OUTPUT_NOT_WRITABLE');
  }
  if (!st.isDirectory()) {
    throw new PreflightError('OUTPUT_NOT_WRITABLE');
  }
  try {
    await fsp.access(existing, fsConstants.W_OK);
  } catch {
    throw new PreflightError('OUTPUT_NOT_WRITABLE');
  }

  let availableBytes = null;
  if (typeof fsp.statfs === 'function') {
    try {
      const info = await fsp.statfs(existing);
      const bytes = Number(info.bavail) * Number(info.bsize);
      availableBytes = Number.isFinite(bytes) ? bytes : null;
    } catch {
      availableBytes = null;
    }
  }

  if (availableBytes !== null) {
    const required = estimatedBytes + SAFETY_MARGIN_BYTES;
    if (availableBytes < required) {
      throw new PreflightError('INSUFFICIENT_DISK_SPACE', {
        requiredMB: Math.ceil(required / MB),
        availableMB: Math.floor(availableBytes / MB)
      });
    }
  }
  return { availableBytes };
}

async function removeOwnTmpFiles(dir, anyTmp) {
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const matches = anyTmp ? entry.name.endsWith('.tmp') : OWN_TMP_FILE_PATTERN.test(entry.name);
    if (!matches) continue;
    try {
      await fsp.rm(path.join(dir, entry.name), { force: true });
      removed += 1;
    } catch {
      // File bloccato: verra' rimosso al prossimo avvio.
    }
  }
  return removed;
}

/**
 * Rimuove i residui di arresti anomali: file .tmp di Selecta in userData (e in assets) e cartelle
 * temporanee di test immagini piu' vecchie di `minAgeMs`. Non lancia mai eccezioni.
 * @param {string} userDataDir
 * @param {{ tempDir?: string, minAgeMs?: number }} [options]
 * @returns {Promise<{ removed: number }>}
 */
async function cleanupOrphanTempFiles(userDataDir, options = {}) {
  let removed = 0;
  if (typeof userDataDir === 'string' && userDataDir.length > 0) {
    removed += await removeOwnTmpFiles(userDataDir, false);
    removed += await removeOwnTmpFiles(path.join(userDataDir, 'assets'), true);
  }

  const tempDir = options.tempDir || os.tmpdir();
  const minAgeMs = Number.isFinite(options.minAgeMs) ? options.minAgeMs : DEFAULT_TEMP_MIN_AGE_MS;
  try {
    const entries = await fsp.readdir(tempDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith(ORPHAN_TEMP_DIR_PREFIX)) continue;
      const full = path.join(tempDir, entry.name);
      try {
        const st = await fsp.stat(full);
        if (Date.now() - st.mtimeMs >= minAgeMs) {
          await fsp.rm(full, { recursive: true, force: true });
          removed += 1;
        }
      } catch {
        // Cartella sparita o bloccata: si ignora.
      }
    }
  } catch {
    // Cartella temporanea non leggibile: nessuna pulizia.
  }
  return { removed };
}

module.exports = {
  PreflightError,
  assertDisjointPaths,
  assertWritableAndSpace,
  cleanupOrphanTempFiles,
  SAFETY_MARGIN_BYTES
};