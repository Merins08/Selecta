'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fsp = require('node:fs/promises');
const vm = require('node:vm');

const {
  buildClientGallery,
  buildPayload,
  serializeForHtml,
  GalleryError,
  TEMPLATE_PATH
} = require('../src/main/galleryBuilder');

const MALICIOUS_NAME = 'foto_</script><script>alert(1)</script>';
const MALICIOUS_TITLE = 'Matrimonio </script><img src=x onerror=alert(2)> & "Rossi"';
const tempDirs = [];

async function makeOutputDir() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'selecta-gallery-'));
  tempDirs.push(dir);
  return dir;
}

function makeManifest(overrides = {}) {
  return {
    version: 1,
    projectId: '11111111-2222-4333-8444-555555555555',
    title: 'Matrimonio Rossi',
    createdAt: '2026-11-28T10:00:00.000Z',
    updatedAt: '2026-11-28T10:00:00.000Z',
    sources: [{ sourceId: 'card_a', label: 'Card_A' }],
    settings: { softLimit: 30, watermarkEnabled: false, watermarkOpacity: 0.35 },
    shots: [
      {
        seq: 1,
        shotId: 'aaaaaaaaaaaa',
        displayName: 'IMG_0001',
        sourceId: 'card_a',
        relDir: 'DCIM/100CANON',
        width: 1200,
        height: 800,
        originals: ['IMG_0001.JPG', 'IMG_0001.CR3'],
        sidecars: ['IMG_0001.xmp'],
        hasPreview: true
      },
      {
        seq: 2,
        shotId: 'bbbbbbbbbbbb',
        displayName: MALICIOUS_NAME,
        sourceId: 'card_a',
        relDir: 'DCIM/100CANON',
        width: 800,
        height: 1200,
        originals: ['x.JPG'],
        sidecars: [],
        hasPreview: true
      },
      {
        seq: 3,
        shotId: 'cccccccccccc',
        displayName: 'SENZA_PREVIEW',
        sourceId: 'card_a',
        relDir: 'DCIM/100CANON',
        width: 1200,
        height: 800,
        originals: ['y.NEF'],
        sidecars: [],
        hasPreview: false
      }
    ],
    ...overrides
  };
}

function extractData(html) {
  const match = /<script id="selecta-data" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
  assert.ok(match, 'blocco #selecta-data non trovato');
  return match[1];
}

function extractMainScript(html) {
  const match = /<script>([\s\S]*?)<\/script>/.exec(html);
  assert.ok(match, 'script principale non trovato');
  return match[1];
}

after(async () => {
  for (const dir of tempDirs) {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('1. crea .provini/index.html e conta solo gli scatti con preview', async () => {
  const outputRoot = await makeOutputDir();
  const result = await buildClientGallery({ outputRoot, manifest: makeManifest() });

  assert.equal(result.shotCount, 2);
  assert.equal(result.indexPath, path.join(outputRoot, '.provini', 'index.html'));
  const stat = await fsp.stat(result.indexPath);
  assert.ok(stat.isFile() && stat.size > 0);

  // Scrittura atomica: nessun .tmp residuo
  assert.deepEqual(await fsp.readdir(path.join(outputRoot, '.provini')), ['index.html']);

  const html = await fsp.readFile(result.indexPath, 'utf8');
  assert.ok(!html.includes('__SELECTA_PAYLOAD__'), 'il segnaposto deve essere sostituito');

  // Una nuova generazione sovrascrive senza errori
  const again = await buildClientGallery({ outputRoot, manifest: makeManifest() });
  assert.equal(again.shotCount, 2);
});

test('2. nessuna dipendenza esterna e solo percorsi relativi ./grid/ e ./view/', async () => {
  const outputRoot = await makeOutputDir();
  const { indexPath } = await buildClientGallery({ outputRoot, manifest: makeManifest() });
  const html = await fsp.readFile(indexPath, 'utf8');

  assert.ok(!/https?:\/\//i.test(html), 'il file non deve contenere URL assoluti');
  assert.ok(!/src\s*=\s*["']\/\//.test(html), 'nessun URL protocol-relative');
  assert.ok(!/@import|<link\b|XMLHttpRequest|\bfetch\s*\(|\bWebSocket\b|sendBeacon/.test(html));
  assert.ok(html.includes("'./grid/'"));
  assert.ok(html.includes("'./view/'"));
  assert.ok(html.includes('selecta_sel_'), 'chiave di localStorage prevista');
});

test('3. nome file e titolo malevoli vengono escapati dentro #selecta-data', async () => {
  const outputRoot = await makeOutputDir();
  const manifest = makeManifest({ title: MALICIOUS_TITLE });
  const { indexPath } = await buildClientGallery({ outputRoot, manifest });
  const html = await fsp.readFile(indexPath, 'utf8');

  assert.ok(!html.includes('</script><script>alert(1)'), 'sequenza malevola non escapata');
  assert.ok(!html.includes('<img src=x onerror'), 'tag malevolo non escapato');
  assert.equal((html.match(/<script/g) || []).length, 2, 'devono esserci solo i due tag script previsti');
  assert.equal((html.match(/<\/script>/g) || []).length, 2);

  const rawData = extractData(html);
  assert.ok(rawData.includes('\\u003c/script\\u003e'));
  assert.ok(!/[<>&\u2028\u2029]/.test(rawData), 'il blocco dati non deve contenere caratteri pericolosi');
});

test('4. il JSON di #selecta-data si parsa e contiene solo il payload minimale', async () => {
  const outputRoot = await makeOutputDir();
  const manifest = makeManifest({ title: MALICIOUS_TITLE });
  const { indexPath } = await buildClientGallery({ outputRoot, manifest });
  const html = await fsp.readFile(indexPath, 'utf8');

  const data = JSON.parse(extractData(html));
  assert.equal(data.projectId, manifest.projectId);
  assert.equal(data.title, MALICIOUS_TITLE);
  assert.equal(data.softLimit, 30);
  assert.equal(data.createdAt, manifest.createdAt);
  assert.deepEqual(data.shots, [
    { shotId: 'aaaaaaaaaaaa', displayName: 'IMG_0001', seq: 1, width: 1200, height: 800 },
    { shotId: 'bbbbbbbbbbbb', displayName: MALICIOUS_NAME, seq: 2, width: 800, height: 1200 }
  ]);

  // Nessun dato del PC del fotografo nel viewer
  const text = JSON.stringify(data);
  assert.ok(!text.includes('relDir') && !text.includes('originals') && !text.includes('sidecars'));
  assert.ok(!text.includes('card_a') && !text.includes('Card_A'));
  assert.ok(!html.includes(outputRoot));
});

test('lo script del viewer e sintatticamente valido', async () => {
  const outputRoot = await makeOutputDir();
  const { indexPath } = await buildClientGallery({ outputRoot, manifest: makeManifest() });
  const html = await fsp.readFile(indexPath, 'utf8');
  assert.doesNotThrow(() => new vm.Script(extractMainScript(html), { filename: 'viewer.js' }));
});

test('sequenze speciali di String.replace ($&, $1) nel titolo non corrompono la pagina', async () => {
  const outputRoot = await makeOutputDir();
  const title = 'Costa $& Co $1 $` $\'';
  const { indexPath } = await buildClientGallery({ outputRoot, manifest: makeManifest({ title }) });
  const html = await fsp.readFile(indexPath, 'utf8');
  assert.equal(JSON.parse(extractData(html)).title, title);
  assert.equal((html.match(/<script/g) || []).length, 2);
});

test('serializeForHtml: escape di < > & U+2028 U+2029 e JSON sempre valido', () => {
  const value = { a: 'x\u2028y\u2029z<>&', b: ['</script>'] };
  const out = serializeForHtml(value);
  assert.ok(!/[<>&\u2028\u2029]/.test(out));
  assert.deepEqual(JSON.parse(out), value);
});

test('il template contiene il segnaposto una sola volta', async () => {
  const template = await fsp.readFile(TEMPLATE_PATH, 'utf8');
  assert.equal(template.split('__SELECTA_PAYLOAD__').length, 2);
});

test('manifest o input non validi: errori strutturati', async () => {
  const outputRoot = await makeOutputDir();

  await assert.rejects(() => buildClientGallery({ outputRoot, manifest: null }), { code: 'GALLERY_INVALID_MANIFEST' });
  await assert.rejects(
    () => buildClientGallery({ outputRoot, manifest: makeManifest({ shots: [{ hasPreview: true, shotId: 'x' }] }) }),
    { code: 'GALLERY_INVALID_MANIFEST' }
  );
  await assert.rejects(() => buildClientGallery({ outputRoot, manifest: makeManifest({ shots: [] }) }), {
    code: 'GALLERY_NO_SHOTS'
  });
  await assert.rejects(() => buildClientGallery({ outputRoot: 'relativo', manifest: makeManifest() }), {
    code: 'GALLERY_INVALID_INPUT'
  });
  assert.throws(() => buildPayload({}), (err) => err instanceof GalleryError);
});

test('la galleria generata include le protezioni privacy, resta offline e ha JavaScript valido', async () => {
  const outputRoot = await makeOutputDir();
  const { indexPath } = await buildClientGallery({ outputRoot, manifest: makeManifest() });
  const html = await fsp.readFile(indexPath, 'utf8');
  assert.ok(html.includes('@media print'), 'la stampa deve essere disabilitata');
  assert.ok(html.includes('-webkit-touch-callout'), 'il menu nativo touch deve essere disabilitato');
  assert.ok(html.includes("addEventListener('contextmenu'"), 'il menu contestuale deve essere intercettato');
  assert.ok(html.includes("addEventListener('dragstart'"), 'il trascinamento deve essere intercettato');
  assert.ok(html.includes('privacy-blurred'), 'deve essere presente la protezione privacy blur');
  assert.ok(!/https?:\/\//i.test(html), 'il file deve restare indipendente da risorse esterne');
  assert.doesNotThrow(() => new vm.Script(extractMainScript(html), { filename: 'viewer.js' }));
});