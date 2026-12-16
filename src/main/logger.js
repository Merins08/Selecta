'use strict';

const path = require('node:path');
const fsp = require('node:fs/promises');
const { app } = require('electron');

const MAX_BYTES = 2 * 1024 * 1024;
const LEVELS = new Set(['INFO', 'WARN', 'ERROR']);
const SAFE_TOKEN = /^[A-Z0-9][A-Z0-9_.:-]{0,63}$/;
const SAFE_METRIC_KEY = /^[a-z][A-Za-z0-9]{0,31}$/;
const SAFE_VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:[-+][0-9A-Za-z.-]{1,32})?$/;
// Unica metrica di tipo stringa ammessa, e solo con la forma di un numero di versione.
const VERSION_METRIC_KEYS = new Set(['appVersion']);
const MAX_METRICS = 16;

/**
 * Logger privacy-safe: scrive solo timestamp, livello, codice operazione,
 * durata, codici errore e metriche numeriche. Qualsiasi altro tipo di dato
 * (stringhe libere, percorsi, nomi file, note cliente) viene scartato a monte.
 * Scrittura asincrona su coda: nessuna API *Sync.
 */
class SafeLogger {
  /**
   * @param {{ dir?: string, maxBytes?: number }} [options]
   */
  constructor(options = {}) {
    this._dir = options.dir || path.join(app.getPath('userData'), 'logs');
    this._file = path.join(this._dir, 'app.log');
    this._rotated = path.join(this._dir, 'app.log.1');
    this._maxBytes = options.maxBytes || MAX_BYTES;
    this._size = 0;
    this._queue = Promise.resolve();
    this._disabled = false;
  }

  /** Crea la cartella dei log e legge la dimensione corrente. Non lancia mai. */
  async init() {
    try {
      await fsp.mkdir(this._dir, { recursive: true });
      try {
        const st = await fsp.stat(this._file);
        this._size = st.size;
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err;
        this._size = 0;
      }
    } catch {
      this._disabled = true;
    }
  }

  /** Estrae un codice errore sicuro da qualsiasi eccezione. */
  static codeOf(err) {
    const code = err && typeof err.code === 'string' ? err.code : '';
    return SAFE_TOKEN.test(code) ? code : 'UNKNOWN_ERROR';
  }

  /** @returns {() => number} funzione che restituisce i ms trascorsi */
  startTimer() {
    const t0 = Date.now();
    return () => Date.now() - t0;
  }

  info(op, fields) {
    this._log('INFO', op, fields);
  }

  warn(op, fields) {
    this._log('WARN', op, fields);
  }

  error(op, fields) {
    this._log('ERROR', op, fields);
  }

  /** Attende lo svuotamento della coda di scrittura. */
  flush() {
    return this._queue;
  }

  _log(level, op, fields) {
    if (this._disabled) return;
    const safeFields = fields && typeof fields === 'object' ? fields : {};
    const entry = {
      ts: new Date().toISOString(),
      level: LEVELS.has(level) ? level : 'INFO',
      op: typeof op === 'string' && SAFE_TOKEN.test(op) ? op : 'INVALID_OP'
    };

    if (Number.isFinite(safeFields.durationMs)) {
      entry.durationMs = Math.max(0, Math.round(safeFields.durationMs));
    }
    if (typeof safeFields.code === 'string') {
      entry.code = SAFE_TOKEN.test(safeFields.code) ? safeFields.code : 'UNKNOWN_ERROR';
    }
    const metrics = this._sanitizeMetrics(safeFields.metrics);
    if (metrics) entry.metrics = metrics;

    const line = `${JSON.stringify(entry)}\n`;
    this._queue = this._queue.then(() => this._write(line)).catch(() => {
      // Un errore di scrittura del log non deve mai interrompere l'applicazione.
    });
  }

  _sanitizeMetrics(metrics) {
    if (!metrics || typeof metrics !== 'object') return null;
    const out = {};
    let count = 0;
    for (const [key, value] of Object.entries(metrics)) {
      if (count >= MAX_METRICS) break;
      if (!SAFE_METRIC_KEY.test(key)) continue;
      if (typeof value === 'boolean') {
        out[key] = value;
        count += 1;
      } else if (typeof value === 'number' && Number.isFinite(value)) {
        out[key] = value;
        count += 1;
      } else if (typeof value === 'string' && VERSION_METRIC_KEYS.has(key) && SAFE_VERSION.test(value)) {
        out[key] = value;
        count += 1;
      }
    }
    return count > 0 ? out : null;
  }

  async _write(line) {
    const bytes = Buffer.byteLength(line, 'utf8');
    if (this._size > 0 && this._size + bytes > this._maxBytes) {
      await this._rotate();
    }
    await fsp.appendFile(this._file, line, 'utf8');
    this._size += bytes;
  }

  async _rotate() {
    try {
      await fsp.rm(this._rotated, { force: true });
      await fsp.rename(this._file, this._rotated);
    } catch (err) {
      if (!err || err.code !== 'ENOENT') {
        // Rotazione fallita: si tronca il file corrente per non superare il limite.
        await fsp.writeFile(this._file, '', 'utf8');
      }
    }
    this._size = 0;
  }
}

module.exports = { SafeLogger };