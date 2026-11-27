'use strict';

const path = require('node:path');
const fsp = require('node:fs/promises');
const sharp = require('sharp');
const { exiftool } = require('exiftool-vendored');
const { SafeLogger } = require('./logger');
const { GrantError } = require('./grantRegistry');
const { StandardTreeAdapter } = require('./ingestAdapter');
const { ScanError } = require('./scanner');

const MAX_DROPPED_PATHS = 64;
const MAX_PATH_LENGTH = 4096;
const MAX_SCAN_SOURCES = 16;

const FILE_FILTERS = {
  logo: { name: 'Logo PNG', extensions: ['png'] },
  json: { name: 'Selezione cliente (JSON)', extensions: ['json'] }
};

/** Errore con messaggio = codice: e' tutto cio' che raggiunge il Renderer. */
class IpcError extends Error {
  constructor(code) {
    super(code);
    this.name = 'IpcError';
    this.code = code;
  }
}

function toLabel(absPath) {
  const base = path.basename(absPath).normalize('NFC');
  return base.length > 0 ? base : 'root';
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * sourceId stabile e deterministico, derivato dal nome della cartella (NFC, senza accenti,
 * minuscolo). In caso di nomi uguali aggiunge un suffisso numerico. NON deriva dal grantId,
 * che cambia a ogni sessione: gli shotId devono restare identici tra una sessione e l'altra.
 */
function uniqueSourceId(label, used) {
  const base =
    label
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 40) || 'src';
  let candidate = base;
  let n = 2;
  while (used.has(candidate)) {
    candidate = `${base}_${n}`;
    n += 1;
  }
  used.add(candidate);
  return candidate;
}

/**
 * Accetta solo richieste provenienti dalla pagina locale dell'app.
 * Controlla protocollo file: e il nome del documento, senza dipendere
 * dalla forma esatta dell'URL (maiuscole del drive, percent-encoding).
 */
function assertTrustedSender(event) {
  const frameUrl = event && event.senderFrame ? event.senderFrame.url : '';
  let parsed;
  try {
    parsed = new URL(frameUrl);
  } catch {
    throw new IpcError('UNTRUSTED_SENDER');
  }
  const pathname = decodeURIComponent(parsed.pathname);
  if (parsed.protocol !== 'file:' || !pathname.endsWith('/renderer/index.html')) {
    throw new IpcError('UNTRUSTED_SENDER');
  }
}

async function runHealthCheck() {
  try {
    const sharpVersions = sharp.versions;
    if (!sharpVersions || typeof sharpVersions !== 'object') {
      return { ok: false, code: 'SHARP_UNAVAILABLE', message: 'Il modulo sharp non ha restituito le versioni.' };
    }

    let exiftoolVersion;
    try {
      exiftoolVersion = await exiftool.version();
    } catch (err) {
      return {
        ok: false,
        code: 'EXIFTOOL_UNAVAILABLE',
        message: 'exiftool-vendored non risponde.',
        detail: SafeLogger.codeOf(err)
      };
    }

    return {
      ok: true,
      electron: process.versions.electron,
      node: process.versions.node,
      sharp: sharpVersions,
      exiftool: exiftoolVersion,
      platform: process.platform
    };
  } catch (err) {
    return {
      ok: false,
      code: 'HEALTHCHECK_FAILED',
      message: 'Errore imprevisto durante la verifica dei moduli nativi.',
      detail: SafeLogger.codeOf(err)
    };
  }
}

/**
 * Registra tutti i canali IPC del Main process.
 * @param {{
 *   ipcMain: Electron.IpcMain,
 *   dialog: Electron.Dialog,
 *   grantRegistry: import('./grantRegistry').GrantRegistry,
 *   logger: import('./logger').SafeLogger,
 *   getWindow: () => (Electron.BrowserWindow | null),
 *   ingestAdapter?: import('./ingestAdapter').MediaIngestAdapter
 * }} deps
 */
function registerIpcHandlers({ ipcMain, dialog, grantRegistry, logger, getWindow, ingestAdapter }) {
  const adapter = ingestAdapter || new StandardTreeAdapter();

  /**
   * Wrapper comune: verifica del mittente, misura della durata, logging privacy-safe
   * e propagazione al Renderer del solo codice errore. `fn` restituisce { result, metrics }.
   */
  function handle(channel, op, fn) {
    ipcMain.handle(channel, async (event, payload) => {
      const elapsed = logger.startTimer();
      try {
        assertTrustedSender(event);
        const { result, metrics } = await fn(payload);
        logger.info(op, { durationMs: elapsed(), metrics });
        return result;
      } catch (err) {
        const code = err instanceof IpcError ? err.code : SafeLogger.codeOf(err);
        logger.error(op, { durationMs: elapsed(), code });
        throw new IpcError(err instanceof IpcError ? code : 'INTERNAL_ERROR');
      }
    });
  }

  handle('system:healthCheck', 'SYSTEM_HEALTHCHECK', async () => {
    const result = await runHealthCheck();
    if (!result.ok) {
      throw new IpcError(result.code);
    }
    return { result, metrics: { ok: true } };
  });

  handle('dialog:pickFolder', 'DIALOG_PICK_FOLDER', async (payload) => {
    if (payload !== undefined && payload !== null && !isPlainObject(payload)) {
      throw new IpcError('INVALID_PAYLOAD');
    }
    const multi = Boolean(payload && payload.multi === true);
    const properties = multi ? ['openDirectory', 'multiSelections'] : ['openDirectory'];

    const win = getWindow();
    const picked = win
      ? await dialog.showOpenDialog(win, { properties })
      : await dialog.showOpenDialog({ properties });

    if (picked.canceled || picked.filePaths.length === 0) {
      return { result: [], metrics: { count: 0, canceled: true } };
    }

    const result = picked.filePaths.map((p) => ({
      grantId: grantRegistry.grant(p, { kind: 'directory' }),
      label: toLabel(p)
    }));
    return { result, metrics: { count: result.length, canceled: false } };
  });

  handle('dialog:pickFile', 'DIALOG_PICK_FILE', async (payload) => {
    if (!isPlainObject(payload) || typeof payload.kind !== 'string' || !Object.hasOwn(FILE_FILTERS, payload.kind)) {
      throw new IpcError('INVALID_PAYLOAD');
    }
    const properties = ['openFile'];
    const filters = [FILE_FILTERS[payload.kind]];

    const win = getWindow();
    const picked = win
      ? await dialog.showOpenDialog(win, { properties, filters })
      : await dialog.showOpenDialog({ properties, filters });

    if (picked.canceled || picked.filePaths.length === 0) {
      return { result: null, metrics: { count: 0, canceled: true } };
    }

    const chosen = picked.filePaths[0];
    const st = await fsp.stat(chosen);
    if (!st.isFile()) {
      throw new IpcError('INVALID_SELECTION');
    }

    const result = {
      grantId: grantRegistry.grant(chosen, { kind: 'file' }),
      label: toLabel(chosen)
    };
    return { result, metrics: { count: 1, canceled: false } };
  });

  handle('grants:registerDropped', 'GRANTS_REGISTER_DROPPED', async (payload) => {
    if (!isPlainObject(payload) || !Array.isArray(payload.paths)) {
      throw new IpcError('INVALID_PAYLOAD');
    }
    if (payload.paths.length === 0 || payload.paths.length > MAX_DROPPED_PATHS) {
      throw new IpcError('INVALID_PAYLOAD');
    }

    const unique = new Set();
    for (const p of payload.paths) {
      if (
        typeof p !== 'string' ||
        p.length === 0 ||
        p.length > MAX_PATH_LENGTH ||
        p.includes('\0') ||
        !path.isAbsolute(p)
      ) {
        throw new IpcError('INVALID_PAYLOAD');
      }
      unique.add(path.resolve(p));
    }

    const result = [];
    let skipped = 0;
    for (const absPath of unique) {
      let st;
      try {
        st = await fsp.stat(absPath);
      } catch {
        skipped += 1;
        continue;
      }
      const isDirectory = st.isDirectory();
      if (!isDirectory && !st.isFile()) {
        skipped += 1;
        continue;
      }
      result.push({
        grantId: grantRegistry.grant(absPath, { kind: isDirectory ? 'directory' : 'file' }),
        label: toLabel(absPath),
        isDirectory
      });
    }

    return { result, metrics: { received: unique.size, granted: result.length, skipped } };
  });

  handle('project:scan', 'PROJECT_SCAN', async (payload) => {
    if (!isPlainObject(payload) || !Array.isArray(payload.sourceGrants)) {
      throw new IpcError('INVALID_PAYLOAD');
    }
    const grants = payload.sourceGrants;
    if (
      grants.length === 0 ||
      grants.length > MAX_SCAN_SOURCES ||
      !grants.every((g) => typeof g === 'string')
    ) {
      throw new IpcError('INVALID_PAYLOAD');
    }
    if (payload.recursive !== undefined && typeof payload.recursive !== 'boolean') {
      throw new IpcError('INVALID_PAYLOAD');
    }
    const recursive = payload.recursive !== false;

    // Risoluzione dei grant: solo directory esistenti; stesso percorso autorizzato due volte = una sola sorgente.
    const sources = [];
    const seenPaths = new Set();
    const usedSourceIds = new Set();
    for (const grantId of grants) {
      let absPath;
      try {
        absPath = grantRegistry.resolve(grantId);
      } catch (err) {
        throw new IpcError(err instanceof GrantError ? err.code : 'INVALID_GRANT');
      }
      if (seenPaths.has(absPath)) continue;

      let st;
      try {
        st = await fsp.stat(absPath);
      } catch {
        throw new IpcError('SOURCE_UNREADABLE');
      }
      if (!st.isDirectory()) {
        throw new IpcError('SOURCE_NOT_DIRECTORY');
      }

      seenPaths.add(absPath);
      const label = toLabel(absPath);
      sources.push({ sourceId: uniqueSourceId(label, usedSourceIds), label, rootPath: absPath });
    }

    let scan;
    try {
      scan = await adapter.resolve(sources, { recursive });
    } catch (err) {
      throw new IpcError(err instanceof ScanError ? err.code : 'INTERNAL_ERROR');
    }

    // Al renderer arrivano solo dati non sensibili: nessun percorso, nessun nome file reale.
    const shots = scan.shots.map((shot) => ({
      shotId: shot.shotId,
      displayName: shot.displayName,
      sourceLabel: shot.sourceLabel,
      type: shot.pairing,
      originalCount: shot.originals.length
    }));

    const metrics = {
      sources: sources.length,
      totalShots: scan.stats.totalShots,
      rawJpg: scan.stats.rawJpg,
      rawOnly: scan.stats.rawOnly,
      jpgOnly: scan.stats.jpgOnly,
      skipped: scan.stats.skipped,
      warnings: scan.warnings.length,
      recursive
    };

    return { result: { shots, stats: scan.stats, warnings: scan.warnings }, metrics };
  });
}

module.exports = { registerIpcHandlers, IpcError };