'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fsp = require('node:fs/promises');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const { Scanner, computeShotId } = require('../src/main/scanner');
const { StandardTreeAdapter } = require('../src/main/ingestAdapter');

const execFileAsync = promisify(execFile);
const FIXTURES = path.join(__dirname, 'fixtures');
const tempRoots = [];

async function makeTempRoot() {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'selecta-test-'));
  tempRoots.push(root);
  return root;
}

/** Crea file minimi (il contenuto non serve allo scanner) con le cartelle intermedie. */
async function makeTree(root, relFiles) {
  for (const rel of relFiles) {
    const full = path.join(root, ...rel.split('/'));
    await fsp.mkdir(path.dirname(full), { recursive: true });
    await fsp.writeFile(full, 'x');
  }
}

function singleSource(rootPath, sourceId = 'tmp') {
  return [{ sourceId, label: sourceId, rootPath }];
}

before(async () => {
  // Se le fixture non esistono, vengono generate con lo script del Giorno 2.
  try {
    await fsp.access(path.join(FIXTURES, 'Card_B', 'DCIM', '101CANON', 'RAW_ONLY_002.NEF'));
  } catch {
    await execFileAsync(process.execPath, [path.join(__dirname, 'generateFixtures.js')]);
  }
});

after(async () => {
  for (const root of tempRoots) {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

/* ---------- Fixture reali (Card_A + Card_B) ---------- */

async function scanFixtures() {
  const adapter = new StandardTreeAdapter();
  return adapter.resolve([
    { sourceId: 'card_a', label: 'Card_A', rootPath: path.join(FIXTURES, 'Card_A') },
    { sourceId: 'card_b', label: 'Card_B', rootPath: path.join(FIXTURES, 'Card_B') }
  ]);
}

test('1. conteggi: 4 scatti (1 rawJpg, 2 jpgOnly, 1 rawOnly), nessuno scartato', async () => {
  const { shots, stats, warnings } = await scanFixtures();
  assert.deepEqual(stats, { totalShots: 4, rawJpg: 1, rawOnly: 1, jpgOnly: 2, skipped: 0 });
  assert.equal(shots.length, 4);
  assert.deepEqual(warnings, []);
  assert.equal(new Set(shots.map((s) => s.shotId)).size, 4);
});

test('2. IMG_0001 su Card_A e Card_B producono shotId diversi (nessuna collisione multi-scheda)', async () => {
  const { shots } = await scanFixtures();
  const img = shots.filter((s) => s.displayName === 'IMG_0001');
  assert.equal(img.length, 2);
  assert.notEqual(img[0].shotId, img[1].shotId);
  for (const shot of img) {
    assert.match(shot.shotId, /^[0-9a-f]{12}$/);
  }
  assert.deepEqual(new Set(img.map((s) => s.sourceLabel)), new Set(['Card_A', 'Card_B']));

  const cardA = img.find((s) => s.sourceLabel === 'Card_A');
  assert.equal(cardA.pairing, 'rawJpg');
  assert.equal(cardA.previewCandidate.type, 'jpg');
  assert.equal(cardA.originals.length, 3); // JPG + CR3 + xmp
});

test('3. "Caffè_Revì & Co" e normalizzato NFC e collega il sidecar stem.EXT.xmp', async () => {
  const { shots } = await scanFixtures();
  const cafe = shots.find((s) => s.displayName === 'Caffè_Revì & Co'.normalize('NFC'));
  assert.ok(cafe, 'scatto Caffè non trovato');
  assert.equal(cafe.originals.length, 2);
  assert.deepEqual(cafe.originals.map((o) => o.kind).sort(), ['raster', 'sidecar']);
  assert.equal(cafe.pairing, 'jpgOnly');
  assert.equal(cafe.previewCandidate.type, 'jpg');
  for (const original of cafe.originals) {
    assert.equal(original.name, original.name.normalize('NFC'));
    assert.equal(original.relPath, original.relPath.normalize('NFC'));
  }
  assert.equal(cafe.displayName, cafe.displayName.normalize('NFC'));
});

test('solo RAW: RAW_ONLY_002 usa la preview raw-embedded e collega il sidecar', async () => {
  const { shots } = await scanFixtures();
  const raw = shots.find((s) => s.displayName === 'RAW_ONLY_002');
  assert.ok(raw);
  assert.equal(raw.pairing, 'rawOnly');
  assert.equal(raw.previewCandidate.type, 'raw-embedded');
  assert.equal(raw.originals.length, 2);
});

/* ---------- Normalizzazione NFD/NFC (sintetico) ---------- */

test('4. nome in NFD (Cafe\\u0301) e NFC (Café) producono lo stesso shotId', async () => {
  const rootNfd = await makeTempRoot();
  const rootNfc = await makeTempRoot();
  await makeTree(rootNfd, ['Cafe\u0301.jpg']);
  await makeTree(rootNfc, ['Caf\u00e9.jpg']);

  const scanner = new Scanner();
  const a = await scanner.scan(singleSource(rootNfd));
  const b = await scanner.scan(singleSource(rootNfc));

  assert.equal(a.shots.length, 1);
  assert.equal(b.shots.length, 1);
  assert.equal(a.shots[0].shotId, b.shots[0].shotId);
  assert.equal(a.shots[0].displayName, 'Caf\u00e9');

  assert.equal(computeShotId('tmp', '', 'Cafe\u0301'), computeShotId('tmp', '', 'Caf\u00e9'));
});

test('NFD/NFC vale anche per le sottocartelle (relDir)', async () => {
  const rootNfd = await makeTempRoot();
  const rootNfc = await makeTempRoot();
  await makeTree(rootNfd, ['Re\u0301vi/IMG_1.jpg']);
  await makeTree(rootNfc, ['R\u00e9vi/IMG_1.jpg']);

  const scanner = new Scanner();
  const a = await scanner.scan(singleSource(rootNfd));
  const b = await scanner.scan(singleSource(rootNfc));
  assert.equal(a.shots[0].shotId, b.shots[0].shotId);
  assert.equal(a.shots[0].relDir, 'R\u00e9vi');
});

/* ---------- Casi limite ---------- */

test('sidecar nelle due forme (stem.xmp e stem.EXT.xmp) finiscono nello stesso scatto', async () => {
  const root = await makeTempRoot();
  await makeTree(root, ['IMG_9.JPG', 'IMG_9.CR2', 'IMG_9.xmp', 'IMG_9.CR2.xmp']);
  const { shots, stats } = await new Scanner().scan(singleSource(root));
  assert.equal(stats.totalShots, 1);
  assert.equal(shots[0].pairing, 'rawJpg');
  assert.equal(shots[0].originals.length, 4);
});

test('esclusioni, HEIC con warning e sidecar orfani', async () => {
  const root = await makeTempRoot();
  await makeTree(root, [
    'A.jpg',
    '._A.jpg',
    '.hidden/X.jpg',
    '.provini/Y.jpg',
    'System Volume Information/Z.jpg',
    '$RECYCLE.BIN/W.jpg',
    'Thumbs.db',
    'P.HEIC',
    'Q.heif',
    'orphan.xmp',
    'notes.txt'
  ]);
  const { shots, stats, warnings } = await new Scanner().scan(singleSource(root));
  assert.equal(stats.totalShots, 1);
  assert.equal(shots[0].displayName, 'A');
  assert.equal(stats.skipped, 1);
  assert.deepEqual(warnings, [{ code: 'HEIC_UNSUPPORTED', count: 2 }]);
});

test('profondita massima 6 e modalita non ricorsiva', async () => {
  const root = await makeTempRoot();
  await makeTree(root, [
    'top.jpg',
    'd1/d2/d3/d4/d5/d6/deep6.jpg',
    'd1/d2/d3/d4/d5/d6/d7/deep7.jpg'
  ]);

  const full = await new Scanner().scan(singleSource(root));
  const names = full.shots.map((s) => s.displayName).sort();
  assert.deepEqual(names, ['deep6', 'top']);
  assert.deepEqual(full.warnings, [{ code: 'MAX_DEPTH_REACHED', count: 1 }]);

  const flat = await new Scanner().scan(singleSource(root), { recursive: false });
  assert.deepEqual(flat.shots.map((s) => s.displayName), ['top']);
  assert.deepEqual(flat.warnings, []);
});

test('sorgente inesistente: errore strutturato SOURCE_UNREADABLE', async () => {
  const root = await makeTempRoot();
  const missing = path.join(root, 'non-esiste');
  await assert.rejects(() => new Scanner().scan(singleSource(missing)), { code: 'SOURCE_UNREADABLE' });
});

test('sourceId duplicati: errore DUPLICATE_SOURCE_ID', async () => {
  const root = await makeTempRoot();
  await assert.rejects(
    () =>
      new Scanner().scan([
        { sourceId: 'x', label: 'x', rootPath: root },
        { sourceId: 'x', label: 'y', rootPath: root }
      ]),
    { code: 'DUPLICATE_SOURCE_ID' }
  );
});