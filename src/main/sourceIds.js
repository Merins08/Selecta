'use strict';

/** Slug deterministico di un nome cartella: senza accenti, minuscolo, solo [a-z0-9_], max 40 caratteri. */
function slugifySourceId(label) {
  return (
    String(label)
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 40) || 'src'
  );
}

/**
 * sourceId stabile derivato dal nome della cartella. In caso di nomi uguali aggiunge
 * un suffisso numerico. NON deriva dal grantId, che cambia a ogni sessione.
 */
function uniqueSourceId(label, used) {
  const base = slugifySourceId(label);
  let candidate = base;
  let n = 2;
  while (used.has(candidate)) {
    candidate = `${base}_${n}`;
    n += 1;
  }
  used.add(candidate);
  return candidate;
}

module.exports = { slugifySourceId, uniqueSourceId };