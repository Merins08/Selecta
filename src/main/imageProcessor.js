'use strict';

const path = require('node:path');
const fsp = require('node:fs/promises');
const sharp = require('sharp');
const { resolvePreview, PreviewError } = require('./previewResolver');

sharp.cache(false);
sharp.concurrency(2);

const GRID_LONG_SIDE = 480;
const GRID_QUALITY = 70;
const VIEW_LONG_SIDE = 1200;
const VIEW_QUALITY = 80;

const WATERMARK_RATIO = 0.25;
const DEFAULT_OPACITY = 0.35;
const MIN_OPACITY = 0.1;
const MAX_OPACITY = 0.8;

/** Errore strutturato: il messaggio coincide con il codice e non contiene mai percorsi. */
class ProcessError extends Error {
  constructor(code) {
    super(code);
    this.name = 'ProcessError';
    this.code = code;
  }
}

/**
 * Trasformazioni da applicare ai pixel memorizzati per ottenere l'immagine "dritta",
 * secondo il tag EXIF Orientation 1..8. Ogni passo e' una singola operazione di sharp,
 * cosi' l'ordine non dipende dalla pipeline interna di sharp.
 *  5 = rotate90 poi flop (transpose), 7 = rotate270 poi flop (transverse).
 */
const ORIENTATION_STEPS = {
  1: [],
  2: ['flop'],
  3: ['rotate180'],
  4: ['flip'],
  5: ['rotate90', 'flop'],
  6: ['rotate90'],
  7: ['rotate270', 'flop'],
  8: ['rotate270']
};

function applyStep(pipeline, step) {
  switch (step) {
    case 'rotate90':
      return pipeline.rotate(90);
    case 'rotate180':
      return pipeline.rotate(180);
    case 'rotate270':
      return pipeline.rotate(270);
    case 'flop':
      return pipeline.flop();
    case 'flip':
      return pipeline.flip();
    default:
      throw new ProcessError('INVALID_ORIENTATION');
  }
}

/**
 * Applica manualmente l'orientamento EXIF noto (caso RAW) ignorando l'EXIF del JPEG incorporato.
 * Restituisce l'input da passare a sharp: il JPEG originale se non serve nessuna trasformazione,
 * altrimenti pixel raw gia' trasformati (nessuna ricompressione intermedia).
 * @returns {Promise<{ input: Buffer, options: object, autoRotate: boolean }>}
 */
async function orientBuffer(buffer, orientation) {
  const steps = ORIENTATION_STEPS[orientation];
  if (!steps) {
    throw new ProcessError('INVALID_ORIENTATION');
  }
  if (steps.length === 0) {
    return { input: buffer, options: {}, autoRotate: false };
  }

  let input = buffer;
  let options = {};
  for (const step of steps) {
    const { data, info } = await applyStep(sharp(input, { ...options, failOn: 'error' }), step)
      .raw()
      .toBuffer({ resolveWithObject: true });
    input = data;
    options = { raw: { width: info.width, height: info.height, channels: info.channels } };
  }
  return { input, options, autoRotate: false };
}

/** Prepara la sorgente orientata: RAW con orientamento noto -> manuale, altrimenti rotate() automatico. */
async function prepareSource(preview) {
  if (preview.sourceType === 'raw-embedded' && preview.orientation !== null) {
    return orientBuffer(preview.buffer, preview.orientation);
  }
  return { input: preview.buffer, options: {}, autoRotate: true };
}

function normalizeOpacity(value) {
  if (value === undefined || value === null) return DEFAULT_OPACITY;
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_OPACITY;
  return Math.min(MAX_OPACITY, Math.max(MIN_OPACITY, n));
}

/** Decodifica, orienta, converte in sRGB e ridimensiona a 1200px: restituisce pixel raw. */
function renderViewRaw(source) {
  let pipeline = sharp(source.input, { ...source.options, failOn: 'error' });
  if (source.autoRotate) {
    pipeline = pipeline.rotate();
  }
  return pipeline
    .toColorspace('srgb')
    .flatten({ background: '#ffffff' })
    .resize({ width: VIEW_LONG_SIDE, height: VIEW_LONG_SIDE, fit: 'inside', withoutEnlargement: true })
    .raw()
    .toBuffer({ resolveWithObject: true });
}

/**
 * Prepara il logo: ridimensionato al 25% del lato corto dell'immagine 1200px gia' ruotata,
 * con canale alpha moltiplicato per l'opacita' sui pixel raw. Restituisce un PNG RGBA.
 */
async function buildWatermark(logoBuffer, opacity, shortSide) {
  if (!Buffer.isBuffer(logoBuffer) || logoBuffer.length === 0) {
    throw new ProcessError('WATERMARK_INVALID');
  }
  const target = Math.max(1, Math.round(shortSide * WATERMARK_RATIO));

  let raw;
  try {
    raw = await sharp(logoBuffer)
      .resize({ width: target, height: target, fit: 'inside' })
      .toColorspace('srgb')
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
  } catch {
    throw new ProcessError('WATERMARK_INVALID');
  }

  const { data, info } = raw;
  if (info.channels !== 4) {
    throw new ProcessError('WATERMARK_INVALID');
  }
  for (let i = 3; i < data.length; i += 4) {
    data[i] = Math.round(data[i] * opacity);
  }
  return sharp(data, { raw: { width: info.width, height: info.height, channels: 4 } }).png().toBuffer();
}

function assertOptions(options) {
  if (
    !options ||
    typeof options.gridOutPath !== 'string' ||
    options.gridOutPath.length === 0 ||
    typeof options.viewOutPath !== 'string' ||
    options.viewOutPath.length === 0
  ) {
    throw new ProcessError('INVALID_OPTIONS');
  }
}

/**
 * Elabora un singolo scatto: due derivati JPEG sRGB senza metadati (EXIF/GPS rimossi,
 * nessuna chiamata a withMetadata) con watermark opzionale sul derivato da 1200px.
 * @param {object} shot Shot prodotto dallo Scanner
 * @param {{ gridOutPath: string, viewOutPath: string, watermark?: { logoBuffer: Buffer, opacity?: number } }} options
 * @returns {Promise<{ shotId: string, width: number, height: number, gridBytes: number, viewBytes: number, warning: string | null }>}
 */
async function processShot(shot, options) {
  assertOptions(options);
  const preview = await resolvePreview(shot);

  const written = [];
  try {
    await fsp.mkdir(path.dirname(options.gridOutPath), { recursive: true });
    await fsp.mkdir(path.dirname(options.viewOutPath), { recursive: true });

    const source = await prepareSource(preview);
    const viewRaw = await renderViewRaw(source);
    const rawOptions = {
      raw: { width: viewRaw.info.width, height: viewRaw.info.height, channels: viewRaw.info.channels }
    };

    // Derivato griglia 480px: ricavato dai pixel gia' orientati e convertiti in sRGB.
    const gridBuffer = await sharp(viewRaw.data, rawOptions)
      .resize({ width: GRID_LONG_SIDE, height: GRID_LONG_SIDE, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: GRID_QUALITY, mozjpeg: true })
      .toBuffer();
    await fsp.writeFile(options.gridOutPath, gridBuffer);
    written.push(options.gridOutPath);

    // Derivato lightbox 1200px, con watermark opzionale centrato.
    let viewPipeline = sharp(viewRaw.data, rawOptions);
    if (options.watermark && options.watermark.logoBuffer) {
      const opacity = normalizeOpacity(options.watermark.opacity);
      const shortSide = Math.min(viewRaw.info.width, viewRaw.info.height);
      const watermark = await buildWatermark(options.watermark.logoBuffer, opacity, shortSide);
      viewPipeline = viewPipeline.composite([{ input: watermark, gravity: 'center', blend: 'over' }]);
    }
    const view = await viewPipeline
      .jpeg({ quality: VIEW_QUALITY, mozjpeg: true })
      .toBuffer({ resolveWithObject: true });
    await fsp.writeFile(options.viewOutPath, view.data);
    written.push(options.viewOutPath);

    return {
      shotId: shot.shotId,
      width: view.info.width,
      height: view.info.height,
      gridBytes: gridBuffer.length,
      viewBytes: view.data.length,
      warning: preview.warning
    };
  } catch (err) {
    // Pulizia: nessun derivato parziale resta su disco.
    await Promise.all(written.map((file) => fsp.rm(file, { force: true }).catch(() => {})));
    if (err instanceof ProcessError || err instanceof PreviewError) {
      throw err;
    }
    throw new ProcessError('IMAGE_PROCESS_FAILED');
  }
}

module.exports = { processShot, orientBuffer, normalizeOpacity, ProcessError, ORIENTATION_STEPS };