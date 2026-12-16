'use strict';

const path = require('node:path');
const fsp = require('node:fs/promises');
const { constants: fsConstants } = require('node:fs');
const { app, shell } = require('electron');
const sharp = require('sharp');
const { exiftool } = require('exiftool-vendored');
const { SafeLogger } = require('./logger');
const { GrantError } = require('./grantRegistry');
const { StandardTreeAdapter } = require('./ingestAdapter');
const { ScanError } = require('./scanner');
const { PreviewError } = require('./previewResolver');
const { processShot, normalizeOpacity, ProcessError } = require('./imageProcessor');
const { JobRunner, JobError } = require('./jobRunner');
const { ManifestManager, ManifestError } = require('./manifestManager');
const { buildClientGallery, GalleryError } = require('./galleryBuilder');
const { reconcileSelection, SelectionError } = require('./selectionImporter');
const { exportSelectedFiles, SorterError } = require('./fileSorter');
const { uniqueSourceId } = require('./sourceIds');
const { SettingsManager, SettingsError } = require('./settingsManager');
const { LicenseManager } = require('./licenseManager');

const MAX_DROPPED_PATHS = 64;
const MAX_PATH_LENGTH = 4096;
const MAX_SCAN_SOURCES = 16;
const MAX_LOGO_BYTES = 10 * 1024 * 1024;
const TEST_MAX_ATTEMPTS = 25;
const JOB_CONCURRENCY = 3;
const MAX_TITLE_LENGTH = 120;
const MAX_SOFT_LIMIT = 100000;
const MAX_FOLDER_NAME_INPUT = 120;
const JOB_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/;
const EXPORT_MODES = new Set(['flat', 'by-type']);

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

/** Valida una lista di grantId proveniente dal renderer. */
function parseGrantList(value, allowEmpty = false) {
  if (
    !Array.isArray(value) ||
    (value.length === 0 && !allowEmpty) ||
    value.length > MAX_SCAN_SOURCES ||
    !value.every((g) => typeof g === 'string')
  ) {
    throw new IpcError('INVALID_PAYLOAD');
  }
  return value;
}

function sanitizeTitle(value) {
  if (value === undefined || value === null) return 'Provini';
  if (typeof value !== 'string') throw new IpcError('INVALID_PAYLOAD');
  const clean = value
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, MAX_TITLE_LENGTH);
  return clean || 'Provini';
}

function parseSoftLimit(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new IpcError('INVALID_PAYLOAD');
  return Math.min(MAX_SOFT_LIMIT, Math.max(0, Math.trunc(value)));
}

function settingsCode(err) {
  return err instanceof SettingsError ? err.code : 'SETTINGS_UNAVAILABLE';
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
 *   ingestAdapter?: import('./ingestAdapter').MediaIngestAdapter,
 *   settingsManager?: import('./settingsManager').SettingsManager
 * }} deps
 */
function registerIpcHandlers({ ipcMain, dialog, grantRegistry, logger, getWindow, ingestAdapter, settingsManager, licenseManager }) {
  const adapter = ingestAdapter || new StandardTreeAdapter();
  const settings = settingsManager || new SettingsManager(app.getPath('userData'));
  const licenses = licenseManager || new LicenseManager({ userDataPath: app.getPath('userData') });
  let jobBusy = false;
  let exportBusy = false;
  let activeRunner = null;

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
        const licenseCodes = new Set([
          'INVALID_LICENSE_CODE',
          'CODE_ALREADY_REDEEMED',
          'LICENSE_REQUIRED',
          'LICENSE_EXPIRED',
          'CLOCK_ROLLBACK_DETECTED',
          'LICENSE_KEY_NOT_CONFIGURED'
        ]);
        throw new IpcError(err instanceof IpcError || licenseCodes.has(code) ? code : 'INTERNAL_ERROR');
      }
    });
  }

  handle('license:getStatus', 'LICENSE_GET_STATUS', async () => ({
    result: await licenses.getLicenseStatus(),
    metrics: {}
  }));

  handle('license:activateCode', 'LICENSE_ACTIVATE_CODE', async (payload) => {
    if (!isPlainObject(payload) || typeof payload.code !== 'string') {
      throw new IpcError('INVALID_PAYLOAD');
    }
    return {
      result: await licenses.activateLicenseCode(payload.code),
      metrics: {}
    };
  });

  /**
   * Risolve i grant in sorgenti di scansione: solo directory esistenti;
   * lo stesso percorso autorizzato due volte conta una volta sola.
   */
  async function resolveSources(grantIds) {
    const sources = [];
    const seenPaths = new Set();
    const usedSourceIds = new Set();
    for (const grantId of grantIds) {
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
    return sources;
  }

  async function runScan(sources, recursive) {
    try {
      return await adapter.resolve(sources, { recursive });
    } catch (err) {
      throw new IpcError(err instanceof ScanError ? err.code : 'INTERNAL_ERROR');
    }
  }

  /** Legge e valida il logo PNG di un progetto, autorizzato tramite grant. */
  async function loadLogo(logoGrantId) {
    let absPath;
    try {
      absPath = grantRegistry.resolve(logoGrantId, { kind: 'file' });
    } catch (err) {
      throw new IpcError(err instanceof GrantError ? err.code : 'INVALID_GRANT');
    }
    if (path.extname(absPath).toLowerCase() !== '.png') {
      throw new IpcError('INVALID_LOGO');
    }

    let buffer;
    try {
      const st = await fsp.stat(absPath);
      if (!st.isFile() || st.size === 0 || st.size > MAX_LOGO_BYTES) {
        throw new IpcError('INVALID_LOGO');
      }
      buffer = await fsp.readFile(absPath);
    } catch (err) {
      throw err instanceof IpcError ? err : new IpcError('INVALID_LOGO');
    }

    let format = null;
    try {
      format = (await sharp(buffer).metadata()).format;
    } catch {
      format = null;
    }
    if (format !== 'png') {
      throw new IpcError('INVALID_LOGO');
    }
    return buffer;
  }

  /** Cartella di output: directory esistente e scrivibile, autorizzata tramite grant. */
  async function resolveOutputDir(grantId) {
    let absPath;
    try {
      absPath = grantRegistry.resolve(grantId, { kind: 'directory' });
    } catch (err) {
      throw new IpcError(err instanceof GrantError ? err.code : 'INVALID_GRANT');
    }
    try {
      const st = await fsp.stat(absPath);
      if (!st.isDirectory()) {
        throw new IpcError('OUTPUT_NOT_WRITABLE');
      }
      await fsp.access(absPath, fsConstants.W_OK);
    } catch (err) {
      throw err instanceof IpcError ? err : new IpcError('OUTPUT_NOT_WRITABLE');
    }
    return absPath;
  }

  /** Cartella autorizzata tramite grant, in sola lettura (progetto o sorgente). */
  async function resolveFolderGrant(grantId) {
    let absPath;
    try {
      absPath = grantRegistry.resolve(grantId, { kind: 'directory' });
    } catch (err) {
      throw new IpcError(err instanceof GrantError ? err.code : 'INVALID_GRANT');
    }
    let st;
    try {
      st = await fsp.stat(absPath);
    } catch {
      throw new IpcError('FOLDER_UNREADABLE');
    }
    if (!st.isDirectory()) {
      throw new IpcError('FOLDER_NOT_DIRECTORY');
    }
    return absPath;
  }

  /** Un progetto recente e' disponibile se la cartella esiste ancora e contiene il manifest. */
  async function isProjectAvailable(outputPath) {
    try {
      const st = await fsp.stat(outputPath);
      if (!st.isDirectory()) return false;
      await fsp.access(path.join(outputPath, '.provini', 'manifest.json'), fsConstants.R_OK);
      return true;
    } catch {
      return false;
    }
  }

  function parseSelectionPayload(payload) {
    if (
      !isPlainObject(payload) ||
      typeof payload.projectGrantId !== 'string' ||
      typeof payload.selectionJsonGrantId !== 'string'
    ) {
      throw new IpcError('INVALID_PAYLOAD');
    }
    return {
      projectGrantId: payload.projectGrantId,
      selectionJsonGrantId: payload.selectionJsonGrantId,
      // Anche senza sorgenti la riconciliazione funziona: tutte le schede risultano "mancanti".
      sourceGrants: parseGrantList(payload.sourceGrants, true)
    };
  }

  /** Risolve tutti i grant ed esegue la riconciliazione. I percorsi restano nel Main. */
  async function reconcileFromGrants(input) {
    const projectRoot = await resolveFolderGrant(input.projectGrantId);

    let selectionJsonPath;
    try {
      selectionJsonPath = grantRegistry.resolve(input.selectionJsonGrantId, { kind: 'file' });
    } catch (err) {
      throw new IpcError(err instanceof GrantError ? err.code : 'INVALID_GRANT');
    }
    if (path.extname(selectionJsonPath).toLowerCase() !== '.json') {
      throw new IpcError('INVALID_SELECTION_FILE');
    }

    const sourcePaths = [];
    const seen = new Set();
    for (const grantId of input.sourceGrants) {
      const p = await resolveFolderGrant(grantId);
      if (!seen.has(p)) {
        seen.add(p);
        sourcePaths.push(p);
      }
    }

    try {
      return await reconcileSelection({ projectRoot, selectionJsonPath, sourcePaths });
    } catch (err) {
      throw new IpcError(
        err instanceof SelectionError || err instanceof ManifestError ? err.code : 'INTERNAL_ERROR'
      );
    }
  }

  function forwardProgress(p) {
    const win = getWindow();
    if (!win || win.isDestroyed()) return;
    win.webContents.send('job:progress', {
      jobId: p.jobId,
      processed: p.processed,
      total: p.total,
      failed: p.failed,
      currentDisplayName: p.currentDisplayName,
      percent: p.percent,
      etaMs: p.etaMs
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
    const properties = multi
      ? ['openDirectory', 'multiSelections', 'createDirectory']
      : ['openDirectory', 'createDirectory'];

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
    if (!isPlainObject(payload)) {
      throw new IpcError('INVALID_PAYLOAD');
    }
    const grantIds = parseGrantList(payload.sourceGrants);
    if (payload.recursive !== undefined && typeof payload.recursive !== 'boolean') {
      throw new IpcError('INVALID_PAYLOAD');
    }
    const recursive = payload.recursive !== false;

    const sources = await resolveSources(grantIds);
    const scan = await runScan(sources, recursive);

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

  handle('image:testProcess', 'IMAGE_TEST_PROCESS', async (payload) => {
    const elapsed = logger.startTimer();

    if (!isPlainObject(payload)) {
      throw new IpcError('INVALID_PAYLOAD');
    }
    const grantIds = parseGrantList(payload.sourceGrants);
    if (payload.logoGrantId !== undefined && payload.logoGrantId !== null && typeof payload.logoGrantId !== 'string') {
      throw new IpcError('INVALID_PAYLOAD');
    }
    if (
      payload.opacity !== undefined &&
      payload.opacity !== null &&
      (typeof payload.opacity !== 'number' || !Number.isFinite(payload.opacity))
    ) {
      throw new IpcError('INVALID_PAYLOAD');
    }

    const sources = await resolveSources(grantIds);
    const logoBuffer = payload.logoGrantId ? await loadLogo(payload.logoGrantId) : null;
    const scan = await runScan(sources, true);

    const tmpDir = await fsp.mkdtemp(path.join(app.getPath('temp'), 'selecta-test-'));
    try {
      const gridOutPath = path.join(tmpDir, 'grid.jpg');
      const viewOutPath = path.join(tmpDir, 'view.jpg');
      let attempts = 0;

      for (const shot of scan.shots) {
        if (attempts >= TEST_MAX_ATTEMPTS) break;
        attempts += 1;

        let processed;
        try {
          processed = await processShot(shot, {
            gridOutPath,
            viewOutPath,
            watermark: logoBuffer ? { logoBuffer, opacity: payload.opacity ?? undefined } : undefined
          });
        } catch (err) {
          if (err instanceof PreviewError && err.code === 'PREVIEW_UNAVAILABLE') {
            continue;
          }
          throw new IpcError(err instanceof PreviewError || err instanceof ProcessError ? err.code : 'INTERNAL_ERROR');
        }

        const [gridBuffer, viewBuffer] = await Promise.all([fsp.readFile(gridOutPath), fsp.readFile(viewOutPath)]);
        const result = {
          shotId: processed.shotId,
          displayName: shot.displayName,
          width: processed.width,
          height: processed.height,
          gridBytes: processed.gridBytes,
          viewBytes: processed.viewBytes,
          gridDataUrl: `data:image/jpeg;base64,${gridBuffer.toString('base64')}`,
          viewDataUrl: `data:image/jpeg;base64,${viewBuffer.toString('base64')}`,
          watermark: Boolean(logoBuffer),
          warning: processed.warning,
          durationMs: elapsed()
        };
        const metrics = {
          sources: sources.length,
          attempts,
          width: processed.width,
          height: processed.height,
          gridBytes: processed.gridBytes,
          viewBytes: processed.viewBytes,
          watermark: Boolean(logoBuffer),
          previewSmall: processed.warning === 'RAW_PREVIEW_SMALL'
        };
        return { result, metrics };
      }

      throw new IpcError('NO_PROCESSABLE_SHOT');
    } finally {
      try {
        await fsp.rm(tmpDir, { recursive: true, force: true });
      } catch {
        // La pulizia della cartella temporanea non deve mascherare il risultato.
      }
    }
  });

  /* ---------- Impostazioni studio ---------- */

  handle('settings:get', 'SETTINGS_GET', async () => {
    let publicSettings;
    let recents;
    try {
      publicSettings = await settings.getPublic();
      recents = await settings.getRecentProjects();
    } catch (err) {
      throw new IpcError(settingsCode(err));
    }

    // Le cartelle dei progetti recenti restano nel Main: al renderer arriva solo un grantId.
    const recentProjects = [];
    let availableCount = 0;
    for (const r of recents) {
      const available = await isProjectAvailable(r.outputPath);
      if (available) availableCount += 1;
      recentProjects.push({
        projectId: r.projectId,
        title: r.title,
        createdAt: r.createdAt,
        shotCount: r.shotCount,
        projectGrantId: available ? grantRegistry.grant(r.outputPath, { kind: 'directory' }) : null,
        available
      });
    }
    return {
      result: { settings: publicSettings, recentProjects },
      metrics: { recent: recents.length, available: availableCount }
    };
  });

  handle('settings:save', 'SETTINGS_SAVE', async (payload) => {
    if (!isPlainObject(payload)) {
      throw new IpcError('INVALID_PAYLOAD');
    }
    try {
      const updated = await settings.update(payload);
      return { result: updated, metrics: { fields: Object.keys(payload).length } };
    } catch (err) {
      throw new IpcError(settingsCode(err));
    }
  });

  handle('settings:setLogo', 'SETTINGS_SET_LOGO', async (payload) => {
    if (!isPlainObject(payload) || typeof payload.logoGrantId !== 'string') {
      throw new IpcError('INVALID_PAYLOAD');
    }
    let absPath;
    try {
      absPath = grantRegistry.resolve(payload.logoGrantId, { kind: 'file' });
    } catch (err) {
      throw new IpcError(err instanceof GrantError ? err.code : 'INVALID_GRANT');
    }

    let buffer;
    try {
      const st = await fsp.stat(absPath);
      if (!st.isFile()) throw new IpcError('LOGO_INVALID');
      if (st.size > MAX_LOGO_BYTES) throw new IpcError('LOGO_TOO_LARGE');
      buffer = await fsp.readFile(absPath);
    } catch (err) {
      throw err instanceof IpcError ? err : new IpcError('LOGO_INVALID');
    }

    try {
      const updated = await settings.setLogo(buffer);
      return { result: updated, metrics: { hasLogo: true, bytes: buffer.length } };
    } catch (err) {
      throw new IpcError(settingsCode(err));
    }
  });

  handle('settings:removeLogo', 'SETTINGS_REMOVE_LOGO', async () => {
    try {
      const updated = await settings.removeLogo();
      return { result: updated, metrics: { hasLogo: false } };
    } catch (err) {
      throw new IpcError(settingsCode(err));
    }
  });

  handle('settings:getLogoPreview', 'SETTINGS_LOGO_PREVIEW', async () => {
    const dataUrl = await settings.getLogoPreviewDataUrl();
    return { result: { dataUrl }, metrics: { hasLogo: dataUrl !== null } };
  });

  handle('project:inspectExisting', 'PROJECT_INSPECT', async (payload) => {
    if (!isPlainObject(payload) || typeof payload.projectGrantId !== 'string') {
      throw new IpcError('INVALID_PAYLOAD');
    }
    const projectRoot = await resolveFolderGrant(payload.projectGrantId);

    let manifest;
    try {
      manifest = await new ManifestManager(projectRoot).read();
    } catch (err) {
      throw new IpcError(err instanceof ManifestError ? err.code : 'INTERNAL_ERROR');
    }

    const validShots = manifest.shots.filter((s) => s.hasPreview).length;
    return {
      result: {
        projectId: manifest.projectId,
        title: manifest.title,
        createdAt: manifest.createdAt,
        sources: manifest.sources.map((s) => ({ sourceId: s.sourceId, label: s.label })),
        totalShots: manifest.shots.length,
        validShots
      },
      metrics: { sources: manifest.sources.length, totalShots: manifest.shots.length, validShots }
    };
  });

  handle('shell:revealFolder', 'SHELL_REVEAL_FOLDER', async (payload) => {
    if (!isPlainObject(payload) || typeof payload.grantId !== 'string') {
      throw new IpcError('INVALID_PAYLOAD');
    }
    if (payload.child !== undefined && payload.child !== null && payload.child !== 'provini') {
      throw new IpcError('INVALID_PAYLOAD');
    }
    const root = await resolveFolderGrant(payload.grantId);

    let target = root;
    if (payload.child === 'provini') {
      target = path.join(root, '.provini');
      try {
        const st = await fsp.stat(target);
        if (!st.isDirectory()) throw new IpcError('FOLDER_UNREADABLE');
      } catch (err) {
        throw err instanceof IpcError ? err : new IpcError('FOLDER_UNREADABLE');
      }
    }

    const failure = await shell.openPath(target);
    if (failure) {
      throw new IpcError('OPEN_FAILED');
    }
    return { result: { opened: true }, metrics: { provini: payload.child === 'provini' } };
  });

  /* ---------- Generazione galleria ---------- */

  handle('job:generateGallery', 'JOB_GENERATE_GALLERY', async (payload) => {
    const licenseStatus = await licenses.getLicenseStatus();
    if (licenseStatus.status === 'clock_rollback') throw new IpcError('CLOCK_ROLLBACK_DETECTED');
    if (!licenseStatus.canGenerateGallery) {
      throw new IpcError(licenseStatus.status === 'expired' ? 'LICENSE_EXPIRED' : 'LICENSE_REQUIRED');
    }
    if (!isPlainObject(payload)) {
      throw new IpcError('INVALID_PAYLOAD');
    }
    const grantIds = parseGrantList(payload.sourceGrants);
    if (typeof payload.outputGrantId !== 'string') {
      throw new IpcError('INVALID_PAYLOAD');
    }
    if (payload.logoGrantId !== undefined && payload.logoGrantId !== null && typeof payload.logoGrantId !== 'string') {
      throw new IpcError('INVALID_PAYLOAD');
    }
    if (
      payload.opacity !== undefined &&
      payload.opacity !== null &&
      (typeof payload.opacity !== 'number' || !Number.isFinite(payload.opacity))
    ) {
      throw new IpcError('INVALID_PAYLOAD');
    }
    if (
      payload.watermarkEnabled !== undefined &&
      payload.watermarkEnabled !== null &&
      typeof payload.watermarkEnabled !== 'boolean'
    ) {
      throw new IpcError('INVALID_PAYLOAD');
    }
    const title = sanitizeTitle(payload.title);
    const explicitSoftLimit =
      payload.softLimit === undefined || payload.softLimit === null ? null : parseSoftLimit(payload.softLimit);

    if (jobBusy) {
      throw new IpcError('JOB_ALREADY_RUNNING');
    }
    jobBusy = true;

    let runner = null;
    try {
      let studio;
      try {
        studio = await settings.get();
      } catch (err) {
        throw new IpcError(settingsCode(err));
      }

      const softLimit = explicitSoftLimit === null ? studio.defaultSoftLimit : explicitSoftLimit;
      const opacity = normalizeOpacity(payload.opacity ?? studio.watermarkOpacity);
      let watermarkEnabled;
      if (typeof payload.watermarkEnabled === 'boolean') watermarkEnabled = payload.watermarkEnabled;
      else if (payload.logoGrantId) watermarkEnabled = true;
      else watermarkEnabled = studio.watermarkEnabled;

      const outputRoot = await resolveOutputDir(payload.outputGrantId);
      const sources = await resolveSources(grantIds);

      // Logo: quello scelto per il progetto, altrimenti quello dello studio (se presente).
      let logoBuffer = null;
      if (watermarkEnabled) {
        if (payload.logoGrantId) {
          logoBuffer = await loadLogo(payload.logoGrantId);
        } else {
          try {
            logoBuffer = await settings.getLogoBuffer();
          } catch (err) {
            throw new IpcError(settingsCode(err));
          }
        }
      }

      const scan = await runScan(sources, true);
      if (scan.shots.length === 0) {
        throw new IpcError('NO_SHOTS_FOUND');
      }

      runner = new JobRunner({ concurrency: JOB_CONCURRENCY });
      runner.on('progress', forwardProgress);
      activeRunner = runner;

      let summary;
      try {
        summary = await runner.run({
          shots: scan.shots,
          outputRoot,
          watermark: logoBuffer ? { logoBuffer, opacity } : undefined
        });
      } catch (err) {
        throw new IpcError(err instanceof JobError ? err.code : 'INTERNAL_ERROR');
      }

      // Manifest, index.html del viewer e progetto recente si scrivono solo a job completato.
      let manifestWritten = false;
      let galleryIndexCreated = false;
      let recentRegistered = false;
      if (summary.status === 'completed') {
        let writtenManifest;
        try {
          const manager = new ManifestManager(outputRoot);
          let previous = null;
          try {
            previous = await manager.read();
          } catch {
            previous = null;
          }
          const manifest = ManifestManager.build({
            projectId: previous ? previous.projectId : undefined,
            createdAt: previous ? previous.createdAt : undefined,
            title,
            sources: sources.map(({ sourceId, label }) => ({ sourceId, label })),
            settings: { softLimit, watermarkEnabled: Boolean(logoBuffer), watermarkOpacity: opacity },
            results: summary.results
          });
          writtenManifest = await manager.write(manifest);
          manifestWritten = true;
        } catch (err) {
          throw new IpcError(err instanceof ManifestError ? err.code : 'MANIFEST_WRITE_FAILED');
        }

        try {
          await buildClientGallery({ outputRoot, manifest: writtenManifest });
          galleryIndexCreated = true;
        } catch (err) {
          throw new IpcError(err instanceof GalleryError ? err.code : 'GALLERY_BUILD_FAILED');
        }

        try {
          await settings.addRecentProject({
            projectId: writtenManifest.projectId,
            title: writtenManifest.title,
            createdAt: writtenManifest.createdAt,
            shotCount: writtenManifest.shots.length,
            outputPath: outputRoot
          });
          recentRegistered = true;
        } catch {
          // Il progetto e' gia' stato generato: l'elenco dei recenti non e' essenziale.
          recentRegistered = false;
        }
      }

      const previewUnavailable = summary.errors.filter((e) => e.code === 'PREVIEW_UNAVAILABLE').length;
      const metrics = {
        sources: sources.length,
        total: summary.total,
        processed: summary.processed,
        succeeded: summary.succeeded,
        failed: summary.failed,
        previewUnavail: previewUnavailable,
        otherErrors: summary.failed - previewUnavailable,
        warnings: summary.warnings.length,
        canceled: summary.status === 'canceled',
        watermark: Boolean(logoBuffer),
        concurrency: JOB_CONCURRENCY,
        manifestOk: manifestWritten,
        galleryOk: galleryIndexCreated,
        recentOk: recentRegistered
      };

      return {
        result: {
          jobId: summary.jobId,
          status: summary.status,
          total: summary.total,
          processed: summary.processed,
          succeeded: summary.succeeded,
          failed: summary.failed,
          warnings: summary.warnings,
          errors: summary.errors,
          galleryIndexCreated,
          watermarkApplied: Boolean(logoBuffer),
          durationMs: summary.durationMs
        },
        metrics
      };
    } finally {
      if (runner) runner.removeAllListeners();
      activeRunner = null;
      jobBusy = false;
    }
  });

  handle('job:cancel', 'JOB_CANCEL', async (payload) => {
    if (!isPlainObject(payload) || typeof payload.jobId !== 'string' || !JOB_ID_PATTERN.test(payload.jobId)) {
      throw new IpcError('INVALID_PAYLOAD');
    }
    const canceled = activeRunner ? activeRunner.cancel(payload.jobId) : false;
    return { result: { canceled }, metrics: { canceled } };
  });

  /* ---------- Importazione selezione e smistamento ---------- */

  handle('selection:reconcile', 'SELECTION_RECONCILE', async (payload) => {
    const input = parseSelectionPayload(payload);
    const rec = await reconcileFromGrants(input);

    // Al renderer arrivano solo dati sicuri: nessun percorso assoluto del filesystem.
    const result = {
      projectId: rec.projectId,
      title: rec.title,
      clientName: rec.clientName,
      exportedAt: rec.exportedAt,
      matched: rec.matched.map((m) => ({
        shotId: m.shotId,
        displayName: m.displayName,
        sourceLabel: m.sourceLabel,
        note: m.note,
        fileCount: m.originals.length + m.sidecars.length,
        missingCount: m.missingFiles.length
      })),
      missingSources: rec.missingSources,
      unknownShotIds: rec.unknownShotIds,
      totalFilesToCopy: rec.totalFilesToCopy,
      ignoredUnselected: rec.ignoredUnselected
    };

    const metrics = {
      matched: rec.matched.length,
      withNotes: rec.matched.filter((m) => m.note.length > 0).length,
      withMissing: rec.matched.filter((m) => m.missingFiles.length > 0).length,
      missingSources: rec.missingSources.length,
      unknownIds: rec.unknownShotIds.length,
      totalFiles: rec.totalFilesToCopy,
      ignoredUnselected: rec.ignoredUnselected
    };
    return { result, metrics };
  });

  handle('selection:exportFiles', 'SELECTION_EXPORT', async (payload) => {
    const input = parseSelectionPayload(payload);
    if (typeof payload.destinationGrantId !== 'string') {
      throw new IpcError('INVALID_PAYLOAD');
    }
    const mode = payload.mode === undefined || payload.mode === null ? 'flat' : payload.mode;
    if (typeof mode !== 'string' || !EXPORT_MODES.has(mode)) {
      throw new IpcError('INVALID_PAYLOAD');
    }
    let folderName;
    if (payload.folderName !== undefined && payload.folderName !== null) {
      if (typeof payload.folderName !== 'string' || payload.folderName.length > MAX_FOLDER_NAME_INPUT) {
        throw new IpcError('INVALID_PAYLOAD');
      }
      folderName = payload.folderName;
    }

    if (exportBusy) {
      throw new IpcError('EXPORT_ALREADY_RUNNING');
    }
    exportBusy = true;
    try {
      const destinationRoot = await resolveOutputDir(payload.destinationGrantId);
      const reconciliation = await reconcileFromGrants(input);

      let report;
      try {
        report = await exportSelectedFiles({ reconciliation, destinationRoot, mode, folderName });
      } catch (err) {
        throw new IpcError(err instanceof SorterError ? err.code : 'INTERNAL_ERROR');
      }

      // Autorizzazione per aprire la cartella appena creata, senza esporne il percorso.
      const exportGrantId = grantRegistry.grant(path.join(destinationRoot, report.exportFolderName), {
        kind: 'directory'
      });

      const metrics = {
        copied: report.copiedFiles,
        skippedMissing: report.skippedMissing,
        renamedFiles: report.collisionsRenamed,
        renamedShots: report.renamedShots,
        failed: report.failedFiles,
        notes: report.notesCount,
        notesWritten: report.notesWritten,
        byType: mode === 'by-type',
        missingSources: reconciliation.missingSources.length
      };
      return { result: { ...report, exportGrantId }, metrics };
    } finally {
      exportBusy = false;
    }
  });
}

module.exports = { registerIpcHandlers, IpcError };