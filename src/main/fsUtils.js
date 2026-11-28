'use strict';

const fsp = require('node:fs/promises');

const RETRYABLE = new Set(['EPERM', 'EBUSY', 'EACCES']);

/**
 * Rinomina con qualche tentativo: su Windows antivirus e indicizzatori possono tenere
 * brevemente occupato un file o una cartella appena creati.
 */
async function renameWithRetry(from, to, attempts = 5) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fsp.rename(from, to);
      return;
    } catch (err) {
      if (attempt >= attempts - 1 || !RETRYABLE.has(err.code)) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
    }
  }
}

module.exports = { renameWithRetry };