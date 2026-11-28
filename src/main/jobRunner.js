'use strict';

const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');
const path = require('node:path');
const fsp = require('node:fs/promises');
const { processShot: defaultProcessShot } = require('./imageProcessor');
const { renameWithRetry } = require('./fsUtils');

const PROVINI_DIR = '.provini';
const GRID_DIR = 'grid';
const VIEW_DIR = 'view';
const STAGING_PREFIX = '.tmp_';
const DEFAULT_CONCURRENCY = 3;
const DEFAULT_PROGRESS_INTERVAL_MS = 150;
const JOB_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/;
const ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/;

/** Errore strutturato: il messaggio coincide con il codice e non contiene mai percorsi. */
class JobError extends Error {
  constructor(code) {
    super(code);
    this.name = 'JobError';
    this.code = code;
  }
}

/** Dagli errori dei singoli scatti passa solo il codice strutturato, mai il messaggio. */
function toErrorCode(err) {
  const code = err && typeof err.code === 'string' ? err.code : '';
  return ERROR_CODE_PATTERN.test(code) ? code : 'PROCESS_FAILED';
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

/** Elimina le cartelle di staging lasciate da esecuzioni interrotte (crash, chiusura dell'app). */
async function removeStaleStaging(provinoDir) {
  let entries;
  try {
    entries = await fsp.readdir(provinoDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name.startsWith(STAGING_PREFIX)) {
      await fsp.rm(path.join(provinoDir, entry.name), { recursive: true, force: true }).catch(() => {});
    }
  }
}

/**
 * Orchestratore batch: N worker consumano una coda condivisa di scatti.
 *
 * I derivati vengono scritti in `.provini/.tmp_<jobId>/{grid,view}` e promossi a
 * `.provini/grid` e `.provini/view` solo a job completato: se il job viene annullato o fallisce,
 * l'eventuale galleria precedente resta intatta e non restano file parziali.
 *
 * Evento 'progress': { jobId, processed, total, failed, currentDisplayName, percent, etaMs }
 * (processed = scatti conclusi, falliti inclusi; failed e' un sottoinsieme di processed).
 */
class JobRunner extends EventEmitter {
  /**
   * @param {{ processShot?: Function, concurrency?: number, progressIntervalMs?: number }} [options]
   *   processShot ha la firma di imageProcessor.processShot(shot, { gridOutPath, viewOutPath, watermark }).
   */
  constructor(options = {}) {
    super();
    this._processShot = typeof options.processShot === 'function' ? options.processShot : defaultProcessShot;
    this.concurrency = clampInt(options.concurrency, 1, 16, DEFAULT_CONCURRENCY);
    this.progressIntervalMs = clampInt(options.progressIntervalMs, 0, 5000, DEFAULT_PROGRESS_INTERVAL_MS);
    this._jobs = new Map(); // jobId -> AbortController
  }

  /**
   * Avvia un job e restituisce subito { jobId, done }, cosi' il chiamante puo' annullarlo.
   * @param {{ shots: object[], outputRoot: string, watermark?: { logoBuffer: Buffer, opacity?: number }, jobId?: string }} options
   */
  start(options = {}) {
    const { shots, outputRoot, watermark } = options;
    if (!Array.isArray(shots) || shots.length === 0 || !shots.every((s) => s && typeof s.shotId === 'string')) {
      throw new JobError('JOB_INVALID_INPUT');
    }
    if (typeof outputRoot !== 'string' || outputRoot.length === 0 || !path.isAbsolute(outputRoot)) {
      throw new JobError('JOB_INVALID_INPUT');
    }
    const jobId = options.jobId === undefined ? crypto.randomUUID() : options.jobId;
    if (typeof jobId !== 'string' || !JOB_ID_PATTERN.test(jobId)) {
      throw new JobError('JOB_INVALID_INPUT');
    }
    if (this._jobs.has(jobId)) {
      throw new JobError('JOB_ALREADY_RUNNING');
    }

    const controller = new AbortController();
    this._jobs.set(jobId, controller);
    const done = this._execute(jobId, shots, outputRoot, watermark, controller).finally(() => {
      this._jobs.delete(jobId);
    });
    return { jobId, done };
  }

  /** Avvia e attende il sommario finale. */
  run(options) {
    return this.start(options).done;
  }

  /** Interrompe l'avvio di nuovi scatti. Gli scatti gia' in elaborazione terminano. */
  cancel(jobId) {
    const controller = this._jobs.get(jobId);
    if (!controller || controller.signal.aborted) return false;
    controller.abort();
    return true;
  }

  isRunning(jobId) {
    return this._jobs.has(jobId);
  }

  _emitProgress(payload) {
    try {
      this.emit('progress', payload);
    } catch {
      // Un listener difettoso non deve mai fermare il batch.
    }
  }

  async _execute(jobId, shots, outputRoot, watermark, controller) {
    const { signal } = controller;
    const startedAt = Date.now();
    const total = shots.length;
    const provinoDir = path.join(outputRoot, PROVINI_DIR);
    const stagingDir = path.join(provinoDir, `${STAGING_PREFIX}${jobId}`);
    const gridDir = path.join(stagingDir, GRID_DIR);
    const viewDir = path.join(stagingDir, VIEW_DIR);

    try {
      await fsp.mkdir(provinoDir, { recursive: true });
      await removeStaleStaging(provinoDir);
      await fsp.mkdir(gridDir, { recursive: true });
      await fsp.mkdir(viewDir, { recursive: true });
    } catch {
      throw new JobError('OUTPUT_DIR_FAILED');
    }

    const results = new Array(total);
    const errors = [];
    let processed = 0;
    let failed = 0;
    let cursor = 0;
    let currentDisplayName = '';
    let lastEmitAt = 0;

    const emitProgress = (force) => {
      const now = Date.now();
      if (!force && now - lastEmitAt < this.progressIntervalMs) return;
      lastEmitAt = now;
      let etaMs = null;
      if (processed >= total) etaMs = 0;
      else if (processed > 0) etaMs = Math.round(((now - startedAt) / processed) * (total - processed));
      this._emitProgress({
        jobId,
        processed,
        total,
        failed,
        currentDisplayName,
        percent: Math.floor((processed / total) * 100),
        etaMs
      });
    };

    emitProgress(true);

    const worker = async () => {
      while (!signal.aborted) {
        const index = cursor;
        cursor += 1;
        if (index >= total) return;

        const shot = shots[index];
        const seq = index + 1;
        const fileName = `${String(seq).padStart(4, '0')}.jpg`;
        currentDisplayName = typeof shot.displayName === 'string' ? shot.displayName : '';
        emitProgress(false);

        try {
          const out = await this._processShot(shot, {
            gridOutPath: path.join(gridDir, fileName),
            viewOutPath: path.join(viewDir, fileName),
            watermark: watermark || undefined
          });
          if (!out || !Number.isInteger(out.width) || !Number.isInteger(out.height) || out.width < 1 || out.height < 1) {
            throw new JobError('PROCESS_RESULT_INVALID');
          }
          results[index] = {
            shot,
            seq,
            fileName,
            width: out.width,
            height: out.height,
            gridBytes: Number.isFinite(out.gridBytes) ? out.gridBytes : 0,
            viewBytes: Number.isFinite(out.viewBytes) ? out.viewBytes : 0,
            warning: typeof out.warning === 'string' && out.warning ? out.warning : null
          };
        } catch (err) {
          // Tolleranza per singolo scatto: si registra il codice e si prosegue.
          failed += 1;
          errors.push({ index, shotId: shot.shotId, displayName: currentDisplayName, code: toErrorCode(err) });
        }

        processed += 1;
        emitProgress(false);
      }
    };

    await Promise.all(Array.from({ length: Math.min(this.concurrency, total) }, () => worker()));

    const okResults = results.filter(Boolean);
    let status;
    if (signal.aborted && processed < total) status = 'canceled';
    else if (okResults.length === 0) status = 'failed';
    else status = 'completed';

    try {
      if (status === 'completed') {
        await this._promote(provinoDir, stagingDir);
      }
    } catch {
      throw new JobError('OUTPUT_PROMOTE_FAILED');
    } finally {
      await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }

    emitProgress(true);

    errors.sort((a, b) => a.index - b.index);
    return {
      jobId,
      status,
      total,
      processed,
      succeeded: okResults.length,
      failed,
      errors: errors.map(({ shotId, displayName, code }) => ({ shotId, displayName, code })),
      warnings: okResults
        .filter((r) => r.warning)
        .map((r) => ({ shotId: r.shot.shotId, displayName: r.shot.displayName, code: r.warning })),
      results: okResults,
      durationMs: Date.now() - startedAt
    };
  }

  /** Sostituisce grid/ e view/ con quelle appena generate. */
  async _promote(provinoDir, stagingDir) {
    for (const name of [GRID_DIR, VIEW_DIR]) {
      const target = path.join(provinoDir, name);
      await fsp.rm(target, { recursive: true, force: true });
      await renameWithRetry(path.join(stagingDir, name), target);
    }
  }
}

module.exports = { JobRunner, JobError, PROVINI_DIR, GRID_DIR, VIEW_DIR, DEFAULT_CONCURRENCY };