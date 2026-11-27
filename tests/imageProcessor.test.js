'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fsp = require('node:fs/promises');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const sharp = require('sharp');
const { exiftool } = require('exiftool-vendored');

const { StandardTreeAdapter } = require('../src/main/ingestAdapter');
const { resolvePreview } = require('../src/main/previewResolver');
const { processShot, orientBuffer } = require('../src/main/imageProcessor');

const execFileAsync = promisify(execFile);
const FIXTURES = path.join(__dirname, 'fixtures');
const LOGO_PATH = path.join(FIXTURES, 'logo_agency.png');

let shots = [];
let outDir;

function findShot(displayName) {
  const shot = shots.find((s) => s.displayName === displayName.normalize('NFC'));
  assert.ok(shot, `scatto non trovato: ${displayName}`);
  return shot;
}

async function outputs(name) {
  const dir = path.join(outDir, name);
  await fsp.mkdir(dir, { recursive: true });
  return { gridOutPath: path.join(dir, 'grid.jpg'), viewOutPath: path.join(dir, 'view.jpg') };
}

before(async () => {
  try {
    await fsp.access(path.join(FIXTURES, 'Card_B', 'DCIM', '101CANON', 'RAW_ONLY_002.NEF'));
  } catch {
    await execFileAsync(process.execPath, [path.join(__dirname, 'generateFixtures.js')]);
  }

  const adapter = new StandardTreeAdapter();
  const scan = await adapter.resolve([
    { sourceId: 'card_a', label: 'Card_A', rootPath: path.join(FIXTURES, 'Card_A') },
    { sourceId: 'card_b', label: 'Card_B', rootPath: path.join(FIXTURES, 'Card_B') }
  ]);
  shots = scan.shots;
  outDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'selecta-img-'));
});

after(async () => {
  // Chiude il processo figlio di ExifTool, altrimenti il test runner non termina.
  await exiftool.end();
  if (outDir) {
    await fsp.rm(outDir, { recursive: true, force: true });
  }
});

test('1. immagine orizzontale 1600x1066: grid 480x320, view 1200x800, nessun EXIF', async () => {
  const shot = shots.find((s) => s.displayName === 'IMG_0001' && s.sourceLabel === 'Card_A');
  assert.ok(shot, 'scatto IMG_0001 di Card_A non trovato');

  const out = await outputs('landscape');
  const result = await processShot(shot, out);

  const grid = await sharp(out.gridOutPath).metadata();
  const view = await sharp(out.viewOutPath).metadata();

  assert.equal(grid.format, 'jpeg');
  assert.equal(grid.width, 480);
  assert.equal(grid.height, 320);
  assert.equal(view.format, 'jpeg');
  assert.equal(view.width, 1200);
  assert.ok(Math.abs(view.height - 800) <= 1, `altezza view inattesa: ${view.height}`);

  for (const meta of [grid, view]) {
    assert.equal(meta.exif, undefined);
    assert.equal(meta.xmp, undefined);
    assert.equal(meta.iptc, undefined);
    assert.equal(meta.icc, undefined);
    assert.equal(meta.orientation, undefined);
    assert.equal(meta.space, 'srgb');
  }

  assert.equal(result.width, view.width);
  assert.equal(result.height, view.height);
  assert.equal(result.gridBytes, (await fsp.stat(out.gridOutPath)).size);
  assert.equal(result.viewBytes, (await fsp.stat(out.viewOutPath)).size);
  assert.equal(result.warning, null);
  assert.match(result.shotId, /^[0-9a-f]{12}$/);
});

test('2. verticale con EXIF orientation 6 (Caffè_Revì & Co) viene raddrizzata', async () => {
  const shot = findShot('Caffè_Revì & Co');

  const source = await sharp(shot.previewCandidate.absPath).metadata();
  assert.equal(source.orientation, 6);
  assert.ok(source.width > source.height, 'i pixel memorizzati devono essere orizzontali');

  const out = await outputs('portrait');
  const result = await processShot(shot, out);

  const grid = await sharp(out.gridOutPath).metadata();
  const view = await sharp(out.viewOutPath).metadata();
  assert.ok(view.height > view.width, `view non raddrizzata: ${view.width}x${view.height}`);
  assert.ok(grid.height > grid.width, `grid non raddrizzata: ${grid.width}x${grid.height}`);
  assert.equal(view.height, 1200);
  assert.equal(grid.height, 480);
  assert.equal(view.exif, undefined);
  assert.equal(view.orientation, undefined);
  assert.equal(result.height, 1200);
});

test('3. il watermark modifica i pixel centrali del derivato 1200px e non gli angoli', async () => {
  const shot = shots.find((s) => s.displayName === 'IMG_0001' && s.sourceLabel === 'Card_A');
  const logoBuffer = await fsp.readFile(LOGO_PATH);

  const plain = await outputs('plain');
  const marked = await outputs('marked');
  await processShot(shot, plain);
  const result = await processShot(shot, { ...marked, watermark: { logoBuffer, opacity: 0.8 } });
  assert.equal(result.warning, null);

  async function region(file, left, top, width, height) {
    return sharp(file).extract({ left, top, width, height }).raw().toBuffer();
  }
  function meanAbsDiff(a, b) {
    assert.equal(a.length, b.length);
    let sum = 0;
    for (let i = 0; i < a.length; i += 1) sum += Math.abs(a[i] - b[i]);
    return sum / a.length;
  }

  const meta = await sharp(marked.viewOutPath).metadata();
  assert.equal(meta.width, 1200);

  const centerPlain = await region(plain.viewOutPath, 580, 380, 40, 40);
  const centerMarked = await region(marked.viewOutPath, 580, 380, 40, 40);
  assert.ok(meanAbsDiff(centerPlain, centerMarked) > 5, 'il watermark non ha modificato il centro');

  const cornerPlain = await region(plain.viewOutPath, 0, 0, 40, 40);
  const cornerMarked = await region(marked.viewOutPath, 0, 0, 40, 40);
  assert.ok(meanAbsDiff(cornerPlain, cornerMarked) < 0.5, 'il watermark ha modificato gli angoli');

  // La griglia non porta watermark.
  const gridPlain = await fsp.readFile(plain.gridOutPath);
  const gridMarked = await fsp.readFile(marked.gridOutPath);
  assert.ok(gridPlain.equals(gridMarked));
});

test('4. RAW mock senza preview: PREVIEW_UNAVAILABLE controllato, nessun file lasciato', async () => {
  const shot = findShot('RAW_ONLY_002');
  assert.equal(shot.previewCandidate.type, 'raw-embedded');

  await assert.rejects(() => resolvePreview(shot), { code: 'PREVIEW_UNAVAILABLE' });

  const out = await outputs('raw-mock');
  await assert.rejects(() => processShot(shot, out), { code: 'PREVIEW_UNAVAILABLE' });
  await assert.rejects(() => fsp.access(out.gridOutPath));
  await assert.rejects(() => fsp.access(out.viewOutPath));
});

test('resolvePreview su JPG restituisce il buffer senza orientamento', async () => {
  const shot = findShot('IMG_0001');
  const preview = await resolvePreview(shot);
  assert.equal(preview.sourceType, 'jpg');
  assert.equal(preview.orientation, null);
  assert.equal(preview.warning, null);
  assert.ok(Buffer.isBuffer(preview.buffer));
  assert.ok(preview.buffer.length > 0);
});

test('opzioni mancanti: errore INVALID_OPTIONS', async () => {
  const shot = findShot('IMG_0001');
  await assert.rejects(() => processShot(shot, {}), { code: 'INVALID_OPTIONS' });
});

/* ---------- Matrice orientamenti EXIF 1..8 ---------- */

/**
 * Immagine 300x200 sfondo blu con quadrato rosso 30x30 nell'angolo in alto a sinistra
 * dei pixel memorizzati. Dopo l'orientamento il quadrato deve finire nell'angolo atteso.
 */
async function markerJpeg() {
  const square = await sharp({
    create: { width: 30, height: 30, channels: 3, background: { r: 255, g: 0, b: 0 } }
  })
    .png()
    .toBuffer();
  return sharp({
    create: { width: 300, height: 200, channels: 3, background: { r: 30, g: 90, b: 200 } }
  })
    .composite([{ input: square, left: 0, top: 0 }])
    .jpeg({ quality: 95 })
    .toBuffer();
}

const EXPECTED_CORNER = { 1: 'TL', 2: 'TR', 3: 'BR', 4: 'BL', 5: 'TL', 6: 'TR', 7: 'BR', 8: 'BL' };
const SWAPS_DIMENSIONS = new Set([5, 6, 7, 8]);

for (let orientation = 1; orientation <= 8; orientation += 1) {
  test(`orientamento EXIF ${orientation}: angolo atteso ${EXPECTED_CORNER[orientation]}`, async () => {
    const source = await orientBuffer(await markerJpeg(), orientation);
    const { data, info } = await sharp(source.input, source.options).removeAlpha().raw().toBuffer({ resolveWithObject: true });

    const swapped = SWAPS_DIMENSIONS.has(orientation);
    assert.equal(info.width, swapped ? 200 : 300);
    assert.equal(info.height, swapped ? 300 : 200);

    const probe = {
      TL: [10, 10],
      TR: [info.width - 11, 10],
      BL: [10, info.height - 11],
      BR: [info.width - 11, info.height - 11]
    };
    for (const [corner, [x, y]] of Object.entries(probe)) {
      const offset = (y * info.width + x) * info.channels;
      const [r, g, b] = [data[offset], data[offset + 1], data[offset + 2]];
      const isRed = r > 200 && g < 80 && b < 80;
      assert.equal(isRed, corner === EXPECTED_CORNER[orientation], `angolo ${corner}: rgb(${r},${g},${b})`);
    }
  });
}