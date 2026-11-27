'use strict';

const fsp = require('node:fs/promises');
const sharp = require('sharp');
const { exiftool } = require('exiftool-vendored');

const MIN_LONG_SIDE = 1200;
const EMBEDDED_TAGS = ['JpgFromRaw', 'PreviewImage'];

/** Errore strutturato: il messaggio coincide con il codice e non contiene mai percorsi. */
class PreviewError extends Error {
  constructor(code) {
    super(code);
    this.name = 'PreviewError';
    this.code = code;
  }
}

/**
 * Legge l'orientamento EXIF numerico (1..8) dal RAW con `-Orientation#`.
 * Se non e' leggibile restituisce null: l'orientamento verra' ricavato dal JPEG incorporato.
 */
async function readOrientation(file) {
  try {
    const tags = await exiftool.readRaw(file, ['-Orientation#']);
    const value = Number(tags && tags.Orientation);
    return Number.isInteger(value) && value >= 1 && value <= 8 ? value : null;
  } catch {
    return null;
  }
}

/** Verifica che il buffer estratto sia un'immagine decodificabile e ne misura le dimensioni. */
async function inspectCandidate(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return null;
  try {
    const meta = await sharp(buffer, { failOn: 'error' }).metadata();
    if (!meta.width || !meta.height) return null;
    return {
      buffer,
      width: meta.width,
      height: meta.height,
      longSide: Math.max(meta.width, meta.height),
      pixels: meta.width * meta.height
    };
  } catch {
    return null;
  }
}

async function resolveJpg(candidate) {
  let buffer;
  try {
    buffer = await fsp.readFile(candidate.absPath);
  } catch {
    throw new PreviewError('SOURCE_FILE_UNREADABLE');
  }
  return { buffer, orientation: null, sourceType: 'jpg', warning: null };
}

async function resolveRawEmbedded(candidate) {
  const file = candidate.absPath;
  const orientation = await readOrientation(file);

  const valid = [];
  for (const tag of EMBEDDED_TAGS) {
    let extracted = null;
    try {
      extracted = await exiftool.extractBinaryTagToBuffer(tag, file);
    } catch {
      extracted = null;
    }
    const inspected = await inspectCandidate(extracted);
    if (inspected) valid.push(inspected);
  }

  if (valid.length === 0) {
    throw new PreviewError('PREVIEW_UNAVAILABLE');
  }

  // Il buffer valido piu' grande (per pixel, a parita' per byte).
  valid.sort((a, b) => b.pixels - a.pixels || b.buffer.length - a.buffer.length);
  const best = valid[0];

  return {
    buffer: best.buffer,
    orientation,
    sourceType: 'raw-embedded',
    warning: best.longSide < MIN_LONG_SIDE ? 'RAW_PREVIEW_SMALL' : null
  };
}

/**
 * Risolve il buffer sorgente per sharp a partire da uno Shot dello Scanner.
 * @param {{ previewCandidate: { type: string, absPath: string } }} shot
 * @returns {Promise<{ buffer: Buffer, orientation: number | null, sourceType: 'jpg' | 'raw-embedded', warning: string | null }>}
 */
async function resolvePreview(shot) {
  const candidate = shot && shot.previewCandidate;
  if (!candidate || typeof candidate.absPath !== 'string' || candidate.absPath.length === 0) {
    throw new PreviewError('INVALID_SHOT');
  }
  if (candidate.type === 'jpg') {
    return resolveJpg(candidate);
  }
  if (candidate.type === 'raw-embedded') {
    return resolveRawEmbedded(candidate);
  }
  throw new PreviewError('INVALID_SHOT');
}

module.exports = { resolvePreview, PreviewError, MIN_LONG_SIDE };