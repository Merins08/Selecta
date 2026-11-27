'use strict';

const crypto = require('node:crypto');
const path = require('node:path');

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Errore strutturato: il messaggio coincide sempre con il codice e non contiene mai percorsi.
 */
class GrantError extends Error {
  constructor(code) {
    super(code);
    this.name = 'GrantError';
    this.code = code;
  }
}

/**
 * Registro in-memory dei percorsi autorizzati. Vive solo nel Main process:
 * il Renderer conosce esclusivamente i grantId (UUID) e non puo' mai ricavarne il percorso.
 */
class GrantRegistry {
  constructor() {
    this._grants = new Map();
  }

  /**
   * Autorizza un percorso assoluto e restituisce il grantId.
   * @param {string} absPath
   * @param {{ kind?: 'directory' | 'file' | string }} [meta]
   * @returns {string} grantId
   */
  grant(absPath, meta = {}) {
    if (typeof absPath !== 'string' || absPath.length === 0 || absPath.includes('\0')) {
      throw new GrantError('INVALID_PATH');
    }
    const resolved = path.resolve(absPath);
    const kind = typeof meta.kind === 'string' && meta.kind.length > 0 ? meta.kind : 'unknown';
    const grantId = crypto.randomUUID();
    this._grants.set(grantId, { absPath: resolved, kind, createdAt: Date.now() });
    return grantId;
  }

  /**
   * Restituisce il percorso reale associato al grantId. Uso riservato al Main process.
   * @param {string} grantId
   * @param {{ kind?: string }} [expect] se indicato, il grant deve essere di quel tipo
   * @returns {string}
   */
  resolve(grantId, expect = {}) {
    if (typeof grantId !== 'string' || !UUID_V4.test(grantId)) {
      throw new GrantError('INVALID_GRANT');
    }
    const entry = this._grants.get(grantId.toLowerCase());
    if (!entry) {
      throw new GrantError('INVALID_GRANT');
    }
    if (expect.kind && entry.kind !== expect.kind) {
      throw new GrantError('INVALID_GRANT_KIND');
    }
    return entry.absPath;
  }

  /** Metadati non sensibili di un grant (mai il percorso). */
  describe(grantId) {
    if (typeof grantId !== 'string' || !UUID_V4.test(grantId)) {
      throw new GrantError('INVALID_GRANT');
    }
    const entry = this._grants.get(grantId.toLowerCase());
    if (!entry) {
      throw new GrantError('INVALID_GRANT');
    }
    return { kind: entry.kind, createdAt: entry.createdAt };
  }

  /** @returns {boolean} true se il grant esisteva ed e' stato rimosso */
  revoke(grantId) {
    if (typeof grantId !== 'string') return false;
    return this._grants.delete(grantId.toLowerCase());
  }

  clear() {
    this._grants.clear();
  }

  get size() {
    return this._grants.size;
  }
}

module.exports = { GrantRegistry, GrantError };