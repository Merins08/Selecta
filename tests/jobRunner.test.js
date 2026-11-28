'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fsp = require('node:fs/promises');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { setTimeout: sleep } = require('node:timers/promises');

const sharp = require('sharp');
const { exiftool } = require('exiftool-vendored');

const { JobRunner } = require('../src/main/jobRunner');
const { ManifestManager } = require('../src/main/manifestManager');
const { StandardTreeAdapter } = require('../src/main/ingestAdapter');
const { processShot } = require('../src/main/imageProcessor');

const execFileAsync = promisify(execFile);
const FIXTURES = path.join(__dirname, 'fixtures');
const SOURCES = ['Card_A', 'Card_B'].map((name) => ({
  sourceId: name.toLowerCase(),
  label: name,
  rootPath: path.join(FIXTURES, name)
}));
const tempDirs = [];

async function makeOutputDir() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'selecta-job-'));
  tempDirs.push(dir);
  return dir;
}

async function exists(p) {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

/** True se il testo contiene il percorso, anche nella forma escapata da JSON (Windows). */
function leaks(text, absPath) {
  return text.includes(absPath) || text.includes(JSON.stringify(absPath).slice(1, -1));
}

function fakeShots(count) {
  return Array.from({ length: count }, (_, i) => ({
    shotId: i.toString(16).padStart(12, '0'),
    displayName: `FAKE_${i}`
  }));
}

const fakeSuccess = async () => ({ width: 10, height: 10, gridBytes: 1, viewBytes: 1, warning: null });

before(async () => {
  try {
    await fsp.access(path.join(FIXTURES, 'Card_B', 'DCIM', '101CANON', 'RAW_ONLY_002.NEF'));
  } catch {
    await execFileAsync(process.execPath, [path.join(__dirname, 'generateFixtures.js')]);
  }
});

after(async () => {
  // Chiude il processo figlio di ExifTool, altrimenti il test runner non termina.
  await exiftool.end();
  for (const dir of tempDirs) {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('1. batch completo su Card_A + Card_B: struttura, manifest portabile, errori controllati', async () => {
  const outputRoot = await makeOutputDir();
  const { shots } = await new StandardTreeAdapter().resolve(SOURCES);
  assert.equal(shots.length, 4);

  const runner = new JobRunner({ concurrency: 3 });
  const events = [];
  runner.on('progress', (p) => events.push(p));
  const summary = await runner.run({ shots, outputRoot });

  assert.equal(summary.status, 'completed');
  assert.equal(summary.total, 4);
  assert.equal(summary.processed, 4);
  assert.equal(summary.succeeded, 3);
  assert.equal(summary.failed, 1);

  // RAW senza preview: errore controllato, nessun crash
  assert.equal(summary.errors.length, 1);
  assert.equal(summary.errors[0].displayName, 'RAW_ONLY_002');
  assert.equal(summary.errors[0].code, 'PREVIEW_UNAVAILABLE');
  assert.match(summary.errors[0].shotId, /^[0-9a-f]{12}$/);

  // Struttura: solo grid/ e view/, nessuna cartella di staging residua
  const provini = path.join(outputRoot, '.provini');
  assert.deepEqual((await fsp.readdir(provini)).sort(), ['grid', 'view']);
  for (const r of summary.results) {
    assert.ok(await exists(path.join(provini, 'grid', r.fileName)), `grid/${r.fileName}`);
    assert.ok(await exists(path.join(provini, 'view', r.fileName)), `view/${r.fileName}`);
    const meta = await sharp(path.join(provini, 'view', r.fileName)).metadata();
    assert.equal(meta.width, r.width);
    assert.equal(meta.height, r.height);
  }

  // Eventi di progresso
  assert.ok(events.length >= 2);
  for (const key of ['jobId', 'processed', 'total', 'failed', 'currentDisplayName', 'percent', 'etaMs']) {
    assert.ok(key in events[0], `payload progress senza ${key}`);
  }
  assert.equal(events[0].processed, 0);
  const last = events[events.length - 1];
  assert.equal(last.percent, 100);
  assert.equal(last.processed, 4);
  assert.equal(last.failed, 1);
  assert.equal(last.etaMs, 0);
  assert.ok(events.every((e) => e.jobId === summary.jobId));

  // Manifest
  const manager = new ManifestManager(outputRoot);
  const manifest = ManifestManager.build({
    title: 'Test Card',
    sources: SOURCES.map(({ sourceId, label }) => ({ sourceId, label })),
    settings: { softLimit: 30, watermarkEnabled: false, watermarkOpacity: 0.35 },
    results: summary.results
  });
  await manager.write(manifest);

  const text = await fsp.readFile(manager.manifestPath, 'utf8');
  const parsed = JSON.parse(text);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.title, 'Test Card');
  assert.deepEqual(parsed.sources, [
    { sourceId: 'card_a', label: 'Card_A' },
    { sourceId: 'card_b', label: 'Card_B' }
  ]);
  assert.deepEqual(parsed.settings, { softLimit: 30, watermarkEnabled: false, watermarkOpacity: 0.35 });
  assert.equal(parsed.shots.length, 3);
  assert.ok(!parsed.shots.some((s) => s.displayName === 'RAW_ONLY_002'));

  // Nessun percorso assoluto, ne' del PC ne' della cartella di output
  assert.ok(!leaks(text, FIXTURES), 'il manifest contiene il percorso delle fixture');
  assert.ok(!leaks(text, outputRoot), 'il manifest contiene il percorso di output');
  assert.ok(!text.includes('absPath'));
  for (const shot of parsed.shots) {
    assert.ok(!path.isAbsolute(shot.relDir) && !path.win32.isAbsolute(shot.relDir));
    assert.match(shot.shotId, /^[0-9a-f]{12}$/);
    for (const name of [...shot.originals, ...shot.sidecars]) {
      assert.equal(name, path.basename(name), 'originals/sidecars devono essere solo nomi file');
    }
  }

  const cafe = parsed.shots.find((s) => s.displayName === 'Caffè_Revì & Co'.normalize('NFC'));
  assert.ok(cafe);
  assert.deepEqual(cafe.originals, ['Caffè_Revì & Co.jpg'.normalize('NFC')]);
  assert.deepEqual(cafe.sidecars, ['Caffè_Revì & Co.JPG.xmp'.normalize('NFC')]);
  assert.equal(cafe.relDir, 'DCIM/100CANON');

  const imgA = parsed.shots.find((s) => s.displayName === 'IMG_0001' && s.sourceId === 'card_a');
  assert.ok(imgA);
  assert.deepEqual([...imgA.originals].sort(), ['IMG_0001.CR3', 'IMG_0001.JPG']);
  assert.deepEqual(imgA.sidecars, ['IMG_0001.xmp']);

  assert.ok(!(await exists(manager.tmpPath)), 'nessun .tmp residuo dopo la scrittura atomica');

  const reread = await manager.read();
  assert.deepEqual(
    reread.shots.map((s) => s.shotId),
    parsed.shots.map((s) => s.shotId)
  );
  assert.equal(ManifestManager.toShotMap(reread).size, 3);
});

test('2. cancel(jobId) durante l\'esecuzione: stop anticipato, status "canceled", output intatto', async () => {
  const outputRoot = await makeOutputDir();
  const { shots } = await new StandardTreeAdapter().resolve(SOURCES);

  // Una galleria precedente nella cartella di output deve sopravvivere all'annullamento.
  const oldGrid = path.join(outputRoot, '.provini', 'grid');
  await fsp.mkdir(oldGrid, { recursive: true });
  await fsp.writeFile(path.join(oldGrid, 'old.jpg'), 'x');

  // Rallenta ogni scatto per rendere la cancellazione deterministica.
  const slowProcess = async (shot, options) => {
    await sleep(300);
    return processShot(shot, options);
  };

  const runner = new JobRunner({ concurrency: 3, processShot: slowProcess });
  const job = runner.start({ shots, outputRoot });

  await sleep(50);
  assert.equal(runner.isRunning(job.jobId), true);
  assert.equal(runner.cancel(job.jobId), true);
  const summary = await job.done;

  assert.equal(summary.status, 'canceled');
  assert.ok(summary.processed < summary.total, 'il runner deve fermarsi prima di completare tutto');
  assert.equal(runner.cancel(job.jobId), false, 'job gia\' terminato: nulla da annullare');
  assert.equal(runner.isRunning(job.jobId), false);

  const entries = await fsp.readdir(path.join(outputRoot, '.provini'));
  assert.deepEqual(entries.sort(), ['grid'], 'nessuna cartella di staging residua, nessuna view promossa');
  assert.ok(await exists(path.join(oldGrid, 'old.jpg')), 'la galleria precedente non deve essere toccata');
});

test('progress throttled: pochi eventi anche con 200 scatti istantanei', async () => {
  const outputRoot = await makeOutputDir();
  const runner = new JobRunner({ concurrency: 3, processShot: fakeSuccess });
  let count = 0;
  runner.on('progress', () => {
    count += 1;
  });

  const summary = await runner.run({ shots: fakeShots(200), outputRoot });

  assert.equal(summary.status, 'completed');
  assert.equal(summary.succeeded, 200);
  assert.ok(count <= Math.ceil(summary.durationMs / 150) + 3, `troppi eventi progress: ${count}`);
});

test('promozione: sostituisce la galleria precedente e rimuove lo staging obsoleto', async () => {
  const outputRoot = await makeOutputDir();
  const provini = path.join(outputRoot, '.provini');
  await fsp.mkdir(path.join(provini, 'grid'), { recursive: true });
  await fsp.mkdir(path.join(provini, '.tmp_stale', 'grid'), { recursive: true });
  await fsp.writeFile(path.join(provini, 'grid', 'old.jpg'), 'x');

  const summary = await new JobRunner({ processShot: fakeSuccess }).run({ shots: fakeShots(3), outputRoot });

  assert.equal(summary.status, 'completed');
  assert.deepEqual((await fsp.readdir(provini)).sort(), ['grid', 'view']);
  assert.ok(!(await exists(path.join(provini, 'grid', 'old.jpg'))));
});

test('tutti gli scatti falliscono: status "failed", nessuna promozione', async () => {
  const outputRoot = await makeOutputDir();
  const oldGrid = path.join(outputRoot, '.provini', 'grid');
  await fsp.mkdir(oldGrid, { recursive: true });
  await fsp.writeFile(path.join(oldGrid, 'old.jpg'), 'x');

  const alwaysFail = async () => {
    throw Object.assign(new Error('contiene /percorso/segreto'), { code: 'PREVIEW_UNAVAILABLE' });
  };
  const summary = await new JobRunner({ processShot: alwaysFail }).run({ shots: fakeShots(3), outputRoot });

  assert.equal(summary.status, 'failed');
  assert.equal(summary.failed, 3);
  assert.equal(summary.succeeded, 0);
  assert.ok(summary.errors.every((e) => e.code === 'PREVIEW_UNAVAILABLE'));
  assert.ok(!JSON.stringify(summary.errors).includes('segreto'), 'i messaggi liberi non devono uscire');
  assert.ok(await exists(path.join(oldGrid, 'old.jpg')));
  assert.deepEqual(await fsp.readdir(path.join(outputRoot, '.provini')), ['grid']);
});

test('ingressi non validi: JOB_INVALID_INPUT', () => {
  const runner = new JobRunner({ processShot: fakeSuccess });
  assert.throws(() => runner.start({ shots: [], outputRoot: os.tmpdir() }), { code: 'JOB_INVALID_INPUT' });
  assert.throws(() => runner.start({ shots: fakeShots(1), outputRoot: 'relativo' }), { code: 'JOB_INVALID_INPUT' });
  assert.throws(() => runner.start({ shots: fakeShots(1), outputRoot: os.tmpdir(), jobId: '../x' }), {
    code: 'JOB_INVALID_INPUT'
  });
});

/* ---------- ManifestManager ---------- */

function manifestResult(overrides = {}) {
  return {
    seq: 1,
    width: 10,
    height: 10,
    warning: null,
    shot: {
      shotId: 'abcdef012345',
      displayName: 'IMG_1',
      sourceId: 's',
      relDir: 'DCIM/100CANON',
      originals: [{ name: 'IMG_1.JPG', kind: 'raster' }],
      ...overrides
    }
  };
}

function buildWith(result) {
  return ManifestManager.build({
    title: 'X',
    sources: [{ sourceId: 's', label: 'S' }],
    settings: {},
    results: [result]
  });
}

test('manifest: rifiuta relDir assoluti, ".." e nomi file con separatori', () => {
  assert.throws(() => buildWith(manifestResult({ relDir: path.resolve('/assoluto/dcim') })), {
    code: 'MANIFEST_ABSOLUTE_PATH'
  });
  assert.throws(() => buildWith(manifestResult({ relDir: 'DCIM/../../fuori' })), { code: 'MANIFEST_PATH_TRAVERSAL' });
  assert.throws(
    () => buildWith(manifestResult({ originals: [{ name: 'a/b.jpg', kind: 'raster' }] })),
    { code: 'MANIFEST_INVALID' }
  );
  assert.throws(() => buildWith(manifestResult({ shotId: 'NON-VALIDO' })), { code: 'MANIFEST_INVALID' });
});

test('manifest: lettura di file mancante, corrotto e di versione non supportata', async () => {
  const outputRoot = await makeOutputDir();
  const manager = new ManifestManager(outputRoot);

  await assert.rejects(() => manager.read(), { code: 'MANIFEST_NOT_FOUND' });
  assert.equal(await manager.exists(), false);

  await fsp.mkdir(manager.provinoDir, { recursive: true });
  await fsp.writeFile(manager.manifestPath, '{ non e json');
  await assert.rejects(() => manager.read(), { code: 'MANIFEST_CORRUPT' });

  await fsp.writeFile(manager.manifestPath, JSON.stringify({ version: 2 }));
  await assert.rejects(() => manager.read(), { code: 'MANIFEST_VERSION_UNSUPPORTED' });

  const manifest = buildWith(manifestResult());
  await manager.write(manifest);
  assert.equal(await manager.exists(), true);
  const reread = await manager.read();
  assert.equal(reread.shots.length, 1);
  assert.equal(reread.shots[0].hasPreview, true);
  assert.ok(!(await exists(manager.tmpPath)));
});