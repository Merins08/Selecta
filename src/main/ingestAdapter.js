'use strict';

const { Scanner } = require('./scanner');

class AdapterError extends Error {
  constructor(code) {
    super(code);
    this.name = 'AdapterError';
    this.code = code;
  }
}

/**
 * Contratto di tutti gli adattatori di ingestione. Il resto dell'app dipende solo da
 * resolve(): in v1.1 si potra' aggiungere un adattatore per cartelle separate
 * preview/RAW senza modificare IPC, UI o pipeline.
 *
 * resolve(sources, options) restituisce { shots, stats, warnings } dove ogni shot ha:
 * shotId, sourceId, sourceLabel, relDir, displayName, pairing, previewCandidate, originals.
 */
class MediaIngestAdapter {
  get id() {
    return 'abstract';
  }

  // eslint-disable-next-line no-unused-vars
  async resolve(sources, options = {}) {
    throw new AdapterError('ADAPTER_NOT_IMPLEMENTED');
  }
}

/**
 * Struttura standard delle schede SD: JPG/RAW/XMP nello stesso albero di cartelle.
 */
class StandardTreeAdapter extends MediaIngestAdapter {
  constructor(options = {}) {
    super();
    this._scanner = options.scanner || new Scanner();
  }

  get id() {
    return 'standard-tree';
  }

  async resolve(sources, options = {}) {
    return this._scanner.scan(sources, options);
  }
}

module.exports = { MediaIngestAdapter, StandardTreeAdapter, AdapterError };