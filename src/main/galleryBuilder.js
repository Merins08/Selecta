'use strict';

const path = require('node:path');
const fsp = require('node:fs/promises');
const { renameWithRetry } = require('./fsUtils');

const PROVINI_DIR = '.provini';
const INDEX_FILE = 'index.html';
const TEMPLATE_PATH = path.join(__dirname, '..', 'templates', 'clientGallery.html');
const PLACEHOLDER = '__SELECTA_PAYLOAD__';

/** Errore strutturato: il messaggio coincide con il codice e non contiene mai percorsi. */
class GalleryError extends Error {
  constructor(code) {
    super(code);
    this.name = 'GalleryError';
    this.code = code;
  }
}

/**
 * Serializza in JSON sicuro per essere incorporato in un blocco <script type="application/json">.
 * Gli escape \u003c, \u003e, \u0026, \u2028 e \u2029 restano JSON valido e impediscono
 * qualsiasi chiusura anticipata del tag, anche se un nome file contiene "</script>".
 */
function serializeForHtml(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Payload minimale per il viewer: solo gli scatti con preview, senza percorsi,
 * nomi file originali, sorgenti o altri dati del PC del fotografo.
 * `seq` serve al viewer per risalire ai file grid/NNNN.jpg e view/NNNN.jpg.
 */
function buildPayload(manifest) {
  if (
    !manifest ||
    typeof manifest !== 'object' ||
    typeof manifest.projectId !== 'string' ||
    manifest.projectId.length === 0 ||
    typeof manifest.title !== 'string' ||
    !Array.isArray(manifest.shots)
  ) {
    throw new GalleryError('GALLERY_INVALID_MANIFEST');
  }

  const softLimit =
    manifest.settings && Number.isInteger(manifest.settings.softLimit) && manifest.settings.softLimit > 0
      ? manifest.settings.softLimit
      : 0;

  const shots = [];
  for (const s of manifest.shots) {
    if (!s || typeof s !== 'object') {
      throw new GalleryError('GALLERY_INVALID_MANIFEST');
    }
    if (s.hasPreview !== true) continue;
    if (
      typeof s.shotId !== 'string' ||
      typeof s.displayName !== 'string' ||
      !Number.isInteger(s.seq) ||
      s.seq < 1 ||
      !Number.isInteger(s.width) ||
      !Number.isInteger(s.height)
    ) {
      throw new GalleryError('GALLERY_INVALID_MANIFEST');
    }
    shots.push({ shotId: s.shotId, displayName: s.displayName, seq: s.seq, width: s.width, height: s.height });
  }

  return {
    projectId: manifest.projectId,
    title: manifest.title,
    createdAt: typeof manifest.createdAt === 'string' ? manifest.createdAt : '',
    softLimit,
    shots
  };
}

/**
 * Genera <outputRoot>/.provini/index.html a partire dal template del viewer cliente.
 * Scrittura atomica: file .tmp e rename.
 * @param {{ outputRoot: string, manifest: object }} options
 * @returns {Promise<{ indexPath: string, shotCount: number }>}
 */
async function buildClientGallery({ outputRoot, manifest } = {}) {
  if (typeof outputRoot !== 'string' || outputRoot.length === 0 || !path.isAbsolute(outputRoot)) {
    throw new GalleryError('GALLERY_INVALID_INPUT');
  }

  const payload = buildPayload(manifest);
  if (payload.shots.length === 0) {
    throw new GalleryError('GALLERY_NO_SHOTS');
  }

  let template;
  try {
    template = await fsp.readFile(TEMPLATE_PATH, 'utf8');
  } catch {
    throw new GalleryError('GALLERY_TEMPLATE_UNREADABLE');
  }
  if (template.split(PLACEHOLDER).length !== 2) {
    throw new GalleryError('GALLERY_TEMPLATE_INVALID');
  }

  // La funzione di sostituzione evita che sequenze come "$&" nel JSON vengano interpretate.
  const json = serializeForHtml(payload);
  const html = template.replace(PLACEHOLDER, () => json);

  const provinoDir = path.join(outputRoot, PROVINI_DIR);
  const indexPath = path.join(provinoDir, INDEX_FILE);
  const tmpPath = `${indexPath}.tmp`;
  try {
    await fsp.mkdir(provinoDir, { recursive: true });
    await fsp.writeFile(tmpPath, html, 'utf8');
    await renameWithRetry(tmpPath, indexPath);
  } catch {
    await fsp.rm(tmpPath, { force: true }).catch(() => {});
    throw new GalleryError('GALLERY_WRITE_FAILED');
  }

  return { indexPath, shotCount: payload.shots.length };
}

module.exports = { buildClientGallery, buildPayload, serializeForHtml, GalleryError, TEMPLATE_PATH };