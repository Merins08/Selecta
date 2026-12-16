'use strict';

const path = require('node:path');
const fsp = require('node:fs/promises');
const sharp = require('sharp');

const DEFAULT_OUT_DIR = path.join(__dirname, '..', 'build');
const PNG_SIZE = 512;
const ICO_SIZES = [256, 64, 48, 32, 16];
const MASTER_DENSITY = 144; // 512 px a 72 dpi -> 1024 px di partenza, poi ridotti con Lanczos

/**
 * Icona di Selecta: sfondo scuro, cornice a mirino da fotocamera in blu e spunta di selezione.
 * Solo forme vettoriali (nessun testo), cosi' il risultato e' identico su ogni sistema.
 */
function buildIconSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${PNG_SIZE}" height="${PNG_SIZE}" viewBox="0 0 512 512">
  <rect width="512" height="512" rx="112" ry="112" fill="#111215"/>
  <rect x="14" y="14" width="484" height="484" rx="100" ry="100" fill="none" stroke="#23262d" stroke-width="4"/>
  <g fill="none" stroke="#3b82f6" stroke-width="28" stroke-linecap="round" stroke-linejoin="round">
    <path d="M120 200 V140 Q120 120 140 120 H200"/>
    <path d="M312 120 H372 Q392 120 392 140 V200"/>
    <path d="M120 312 V372 Q120 392 140 392 H200"/>
    <path d="M312 392 H372 Q392 392 392 372 V312"/>
  </g>
  <path d="M196 262 L242 308 L326 204" fill="none" stroke="#ffffff" stroke-width="34" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;
}

/**
 * Costruisce un file ICO con immagini PNG incorporate.
 * Struttura: intestazione da 6 byte, N voci da 16 byte, poi i dati delle immagini.
 * @param {Array<{ size: number, data: Buffer }>} images
 */
function buildIco(images) {
  const count = images.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // riservato
  header.writeUInt16LE(1, 2); // tipo 1 = icona
  header.writeUInt16LE(count, 4);

  const entries = Buffer.alloc(16 * count);
  let offset = 6 + 16 * count;
  images.forEach((image, i) => {
    const base = 16 * i;
    entries.writeUInt8(image.size >= 256 ? 0 : image.size, base); // larghezza (0 = 256)
    entries.writeUInt8(image.size >= 256 ? 0 : image.size, base + 1); // altezza (0 = 256)
    entries.writeUInt8(0, base + 2); // colori in tavolozza
    entries.writeUInt8(0, base + 3); // riservato
    entries.writeUInt16LE(1, base + 4); // piani colore
    entries.writeUInt16LE(32, base + 6); // bit per pixel
    entries.writeUInt32LE(image.data.length, base + 8); // dimensione dei dati
    entries.writeUInt32LE(offset, base + 12); // posizione dei dati
    offset += image.data.length;
  });

  return Buffer.concat([header, entries, ...images.map((image) => image.data)]);
}

/**
 * Genera build/icon.png (512x512 RGBA) e build/icon.ico (256, 64, 48, 32 e 16 px).
 * @param {string} [outDir]
 * @returns {Promise<{ pngPath: string, icoPath: string, pngBytes: number, icoBytes: number }>}
 */
async function generateBuildIcons(outDir = DEFAULT_OUT_DIR) {
  await fsp.mkdir(outDir, { recursive: true });

  const master = await sharp(Buffer.from(buildIconSvg()), { density: MASTER_DENSITY }).png().toBuffer();
  const renderPng = (size) =>
    sharp(master)
      .resize(size, size, { fit: 'fill', kernel: 'lanczos3' })
      .ensureAlpha()
      .png({ compressionLevel: 9 })
      .toBuffer();

  const png = await renderPng(PNG_SIZE);
  const images = [];
  for (const size of ICO_SIZES) {
    images.push({ size, data: await renderPng(size) });
  }
  const ico = buildIco(images);

  const pngPath = path.join(outDir, 'icon.png');
  const icoPath = path.join(outDir, 'icon.ico');
  await fsp.writeFile(pngPath, png);
  await fsp.writeFile(icoPath, ico);
  return { pngPath, icoPath, pngBytes: png.length, icoBytes: ico.length };
}

function parseOutDir(argv) {
  const index = argv.indexOf('--out');
  if (index === -1 || typeof argv[index + 1] !== 'string') return DEFAULT_OUT_DIR;
  return path.resolve(argv[index + 1]);
}

if (require.main === module) {
  generateBuildIcons(parseOutDir(process.argv.slice(2)))
    .then((result) => {
      console.log(`Icone generate: icon.png (${result.pngBytes} byte), icon.ico (${result.icoBytes} byte)`);
    })
    .catch((err) => {
      console.error(`Generazione icone fallita: ${err && err.message ? err.message : err}`);
      process.exitCode = 1;
    });
}

module.exports = { generateBuildIcons, buildIco, buildIconSvg, DEFAULT_OUT_DIR, ICO_SIZES, PNG_SIZE };