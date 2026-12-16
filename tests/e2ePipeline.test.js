'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fsp = require('node:fs/promises');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const { exiftool } = require('exiftool-vendored');
const { StandardTreeAdapter } = require('../src/main/ingestAdapter');
const { JobRunner } = require('../src/main/jobRunner');
const { ManifestManager } = require('../src/main/manifestManager');
const { buildClientGallery } = require('../src/main/galleryBuilder');
const { reconcileSelection } = require('../src/main/selectionImporter');
const { exportSelectedFiles } = require('../src/main/fileSorter');
const {
  assertDisjointPaths,
  assertWritableAndSpace,
  cleanupOrphanTempFiles
} = require('../src/main/preflightGuard');
const { mapErrorToUser, KNOWN_CODES } = require('../src/main/errorMapper');

const execFileAsync = promisify(execFile);
const FIXTURES = path.join(__dirname, 'fixtures');
const CARD_A = path.join(FIXTURES, 'Card_A');
const CARD_B = path.join(FIXTURES, 'Card_B');
const LOGO_PATH = path.join(FIXTURES, 'logo_agency.png');
const SOURCE_A = path.join(CARD_A, 'DCIM', '100CANON');
const SOURCE_B = path.join(CARD_B, 'DCIM', '101CANON');
const CAFE = 'Caffè_Revì & Co'.normalize('NFC');
const SOURCES = [
  { sourceId: 'card_a', label: 'Card_A', rootPath: CARD_A },
  { sourceId: 'card_b', label: 'Card_B', rootPath: CARD_B }
];
const tempDirs = [];

async function makeTemp(prefix) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), `selecta-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

async function snapshot(dir, base = dir) {
  const out = [];
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await snapshot(full, base)));
    } else {
      const st = await fsp.stat(full);
      out.push({ rel: path.relative(base, full), size: st.size, mtimeMs: st.mtimeMs });
    }
  }
  return out;
}

async function listNfc(dir) {
  return (await fsp.readdir(dir)).map((n) => n.normalize('NFC')).sort();
}

async function assertSameBytes(a, b) {
  const [bufA, bufB] = await Promise.all([fsp.readFile(a), fsp.readFile(b)]);
  assert.ok(bufA.equals(bufB), `contenuto diverso: ${path.basename(a)}`);
}

async function findTmpLeftovers(dir) {
  const found = [];
  for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.name.endsWith('.tmp') || entry.name.startsWith('.tmp_')) found.push(entry.name);
    if (entry.isDirectory()) found.push(...(await findTmpLeftovers(full)));
  }
  return found;
}

before(async () => {
  try {
    await fsp.access(path.join(SOURCE_B, 'RAW_ONLY_002.NEF'));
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

/* ---------- 1. Guardie preflight ---------- */

test('1a. assertDisjointPaths blocca destinazioni che toccano le sorgenti', async () => {
  // Dentro la sorgente (anche se la cartella non esiste ancora)
  await assert.rejects(() => assertDisjointPaths([CARD_A, CARD_B], path.join(CARD_A, 'DCIM', 'Selezione')), {
    code: 'SOURCE_OUTPUT_OVERLAP'
  });
  // Coincide con la sorgente
  await assert.rejects(() => assertDisjointPaths([CARD_A], CARD_A), { code: 'SOURCE_OUTPUT_OVERLAP' });
  // Contiene la sorgente (viceversa)
  await assert.rejects(() => assertDisjointPaths([CARD_A, CARD_B], FIXTURES), { code: 'SOURCE_OUTPUT_OVERLAP' });
  // Cartella con prefisso uguale ma distinta: non e' una sovrapposizione
  await assert.doesNotReject(() => assertDisjointPaths([CARD_A], `${CARD_A}_export`));
  // Cartella separata
  await assert.doesNotReject(async () => assertDisjointPaths([CARD_A, CARD_B], await makeTemp('disjoint')));

  await assert.rejects(() => assertDisjointPaths('non-un-array', CARD_A), { code: 'INVALID_INPUT' });
});

test('1b. assertDisjointPaths: maiuscole e collegamenti simbolici', async (t) => {
  if (process.platform === 'win32' || process.platform === 'darwin') {
    await assert.rejects(() => assertDisjointPaths([CARD_A], path.join(CARD_A.toUpperCase(), 'DCIM', 'x')), {
      code: 'SOURCE_OUTPUT_OVERLAP'
    });
  }

  const link = path.join(await makeTemp('link'), 'collegamento');
  try {
    await fsp.symlink(CARD_A, link, 'dir');
  } catch {
    t.diagnostic('collegamenti simbolici non consentiti su questo sistema: verifica saltata');
    return;
  }
  await assert.rejects(() => assertDisjointPaths([CARD_A], path.join(link, 'DCIM', 'nuova')), {
    code: 'SOURCE_OUTPUT_OVERLAP'
  });
});

test('1c. assertWritableAndSpace: spazio irragionevole e destinazioni non valide', async (t) => {
  const tmp = await makeTemp('space');

  const ok = await assertWritableAndSpace(tmp, 1024);
  assert.ok(ok.availableBytes === null || ok.availableBytes > 0);

  // Cartella non ancora creata: si controlla il primo antenato esistente
  await assert.doesNotReject(() => assertWritableAndSpace(path.join(tmp, 'non', 'ancora', 'esistente'), 1024));

  if (typeof fsp.statfs !== 'function') {
    t.diagnostic('statfs non disponibile: controllo dello spazio saltato');
  } else {
    await assert.rejects(
      () => assertWritableAndSpace(tmp, Number.MAX_SAFE_INTEGER),
      (err) => {
        assert.equal(err.code, 'INSUFFICIENT_DISK_SPACE');
        assert.ok(err.requiredMB > err.availableMB);
        assert.match(err.message, /MB/);
        assert.ok(!err.message.includes(tmp), 'il messaggio non deve contenere percorsi');
        return true;
      }
    );
  }

  // Un file al posto della cartella
  const file = path.join(tmp, 'file.txt');
  await fsp.writeFile(file, 'x');
  await assert.rejects(() => assertWritableAndSpace(path.join(file, 'sotto'), 1024), { code: 'OUTPUT_NOT_WRITABLE' });

  await assert.rejects(() => assertWritableAndSpace(tmp, -1), { code: 'INVALID_INPUT' });
  await assert.rejects(() => assertWritableAndSpace(tmp, Number.NaN), { code: 'INVALID_INPUT' });
});

test('1d. cleanupOrphanTempFiles rimuove solo i residui di Selecta', async () => {
  const userData = await makeTemp('userdata');
  const tempDir = await makeTemp('tempdir');
  await fsp.mkdir(path.join(userData, 'assets'));
  await fsp.writeFile(path.join(userData, 'studio-settings.json.tmp'), 'x');
  await fsp.writeFile(path.join(userData, 'assets', 'studio-logo.png.tmp'), 'x');
  await fsp.writeFile(path.join(userData, 'studio-settings.json'), '{}');
  await fsp.writeFile(path.join(userData, 'Preferences.tmp'), 'di Chromium: non si tocca');

  const old = new Date(Date.now() - 3 * 60 * 60 * 1000);
  const staleDir = path.join(tempDir, 'selecta-test-vecchia');
  await fsp.mkdir(staleDir);
  await fsp.utimes(staleDir, old, old);
  await fsp.mkdir(path.join(tempDir, 'selecta-test-recente'));
  await fsp.mkdir(path.join(tempDir, 'altra-cartella'));

  const { removed } = await cleanupOrphanTempFiles(userData, { tempDir });
  assert.equal(removed, 3);

  assert.deepEqual((await fsp.readdir(userData)).sort(), ['Preferences.tmp', 'assets', 'studio-settings.json']);
  assert.deepEqual(await fsp.readdir(path.join(userData, 'assets')), []);
  assert.deepEqual((await fsp.readdir(tempDir)).sort(), ['altra-cartella', 'selecta-test-recente']);

  // Non lancia mai, nemmeno con percorsi inesistenti
  assert.deepEqual(await cleanupOrphanTempFiles(path.join(userData, 'non-esiste'), { tempDir: path.join(tempDir, 'no') }), {
    removed: 0
  });
});

/* ---------- 2. Error mapper ---------- */

test('2a. errorMapper: ogni codice noto ha un messaggio italiano senza percorsi', () => {
  const required = [
    'SOURCE_OUTPUT_OVERLAP',
    'INSUFFICIENT_DISK_SPACE',
    'PREVIEW_UNAVAILABLE',
    'PROJECT_MISMATCH',
    'INVALID_SELECTION_FILE',
    'GRANT_NOT_FOUND',
    'GRANT_EXPIRED',
    'ENOENT',
    'EACCES',
    'EPERM',
    'ENOSPC'
  ];
  for (const code of required) {
    assert.ok(KNOWN_CODES.includes(code), `codice mancante nel catalogo: ${code}`);
  }

  for (const code of KNOWN_CODES) {
    const mapped = mapErrorToUser({ code });
    assert.equal(mapped.code, code);
    assert.equal(typeof mapped.recoverable, 'boolean');
    assert.ok(mapped.userMessage.length > 20 && mapped.userMessage.includes(' '), `messaggio troppo corto: ${code}`);
    assert.notEqual(mapped.userMessage, code);
    assert.ok(!/[\\/]/.test(mapped.userMessage), `separatori di percorso in ${code}`);
    assert.ok(!/(?:^|\s)[A-Za-z]:[\\/]/.test(mapped.userMessage), `unita' di disco in ${code}`);
    assert.ok(/[àèéìòù]|\b(?:la|il|del|di|non|per|un|una|sono)\b/i.test(mapped.userMessage), `non sembra italiano: ${code}`);
  }
});

test('2b. errorMapper ignora il testo dell\'errore (che puo contenere percorsi) e gestisce i casi limite', () => {
  const leaky = Object.assign(new Error('ENOENT: no such file, open \'/Users/mario/Foto Matrimonio/IMG_0001.CR3\''), {
    code: 'ENOENT'
  });
  const mapped = mapErrorToUser(leaky);
  assert.equal(mapped.code, 'ENOENT');
  assert.ok(!mapped.userMessage.includes('Users') && !mapped.userMessage.includes('IMG_0001'));

  const space = mapErrorToUser(
    Object.assign(new Error('C:\\Users\\Mario\\Desktop'), { code: 'INSUFFICIENT_DISK_SPACE', requiredMB: 1234, availableMB: 56 })
  );
  assert.equal(space.code, 'INSUFFICIENT_DISK_SPACE');
  assert.match(space.userMessage, /1234 MB/);
  assert.match(space.userMessage, /56 MB/);
  assert.ok(!space.userMessage.includes('Mario'));
  assert.equal(space.recoverable, true);

  assert.equal(mapErrorToUser('PROJECT_MISMATCH').code, 'PROJECT_MISMATCH');
  for (const unknown of [new Error('boom'), { code: 'QUALCOSA_DI_STRANO' }, null, undefined, 42, { code: 7 }]) {
    const fallback = mapErrorToUser(unknown);
    assert.equal(fallback.code, 'INTERNAL_ERROR');
    assert.equal(fallback.recoverable, false);
  }
});

/* ---------- 3. Ciclo completo end-to-end ---------- */

test('3. Sorgenti -> Galleria -> Selezione cliente -> Smistamento originali', async () => {
  const sourcesBefore = await snapshot(FIXTURES);

  // 1. Scansione
  const { shots } = await new StandardTreeAdapter().resolve(SOURCES);
  assert.equal(shots.length, 4);

  // 2. Controlli preventivi come nell'app, poi generazione con watermark
  const outputRoot = await makeTemp('e2e-out');
  await assertDisjointPaths(SOURCES.map((s) => s.rootPath), outputRoot);
  await assertWritableAndSpace(outputRoot, shots.length * 400 * 1024);

  const logoBuffer = await fsp.readFile(LOGO_PATH);
  const summary = await new JobRunner({ concurrency: 3 }).run({
    shots,
    outputRoot,
    watermark: { logoBuffer, opacity: 0.35 }
  });
  assert.equal(summary.status, 'completed');
  assert.equal(summary.succeeded, 3);
  assert.equal(summary.failed, 1);
  assert.equal(summary.errors[0].code, 'PREVIEW_UNAVAILABLE');

  const manager = new ManifestManager(outputRoot);
  const manifest = await manager.write(
    ManifestManager.build({
      title: 'Matrimonio E2E',
      sources: SOURCES.map(({ sourceId, label }) => ({ sourceId, label })),
      settings: { softLimit: 2, watermarkEnabled: true, watermarkOpacity: 0.35 },
      results: summary.results
    })
  );
  const { indexPath, shotCount } = await buildClientGallery({ outputRoot, manifest });
  assert.equal(shotCount, 3);
  assert.deepEqual((await fsp.readdir(path.join(outputRoot, '.provini'))).sort(), [
    'grid',
    'index.html',
    'manifest.json',
    'view'
  ]);

  // 3. Il viewer: si estrae il payload da #selecta-data e si controllano i derivati
  const html = await fsp.readFile(indexPath, 'utf8');
  const match = /<script id="selecta-data" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
  assert.ok(match, 'blocco #selecta-data non trovato');
  const payload = JSON.parse(match[1]);
  assert.equal(payload.projectId, manifest.projectId);
  assert.equal(payload.softLimit, 2);
  assert.equal(payload.shots.length, 3);
  assert.ok(!html.includes(outputRoot) && !html.includes(FIXTURES), 'il viewer non deve contenere percorsi del PC');
  for (const shot of payload.shots) {
    const name = `${String(shot.seq).padStart(4, '0')}.jpg`;
    assert.ok((await fsp.stat(path.join(outputRoot, '.provini', 'grid', name))).size > 0);
    assert.ok((await fsp.stat(path.join(outputRoot, '.provini', 'view', name))).size > 0);
  }
  assert.deepEqual(payload.shots.map((s) => s.displayName), [CAFE, 'IMG_0001', 'IMG_0001']);

  // 4. Simula la selezione del cliente: tutti gli scatti, con note di ritocco (come l'export del viewer)
  const notes = ['Ritocco pelle e sfondo', 'Togliere cavo a destra', 'Schiarire cielo'];
  const selectionDir = await makeTemp('e2e-json');
  const selectionPath = path.join(selectionDir, `selezione_${payload.projectId}.json`);
  await fsp.writeFile(
    selectionPath,
    JSON.stringify({
      version: 1,
      projectId: payload.projectId,
      title: payload.title,
      clientName: 'Cliente E2E',
      exportedAt: new Date().toISOString(),
      selectedCount: payload.shots.length,
      selections: payload.shots.map((s, i) => ({
        shotId: s.shotId,
        displayName: s.displayName,
        selected: true,
        note: notes[i]
      }))
    })
  );

  // 5. Riconciliazione
  const rec = await reconcileSelection({
    projectRoot: outputRoot,
    selectionJsonPath: selectionPath,
    sourcePaths: [CARD_A, CARD_B]
  });
  assert.equal(rec.matched.length, 3);
  assert.deepEqual(rec.missingSources, []);
  assert.deepEqual(rec.unknownShotIds, []);
  assert.equal(rec.totalFilesToCopy, 6);
  assert.equal(rec.clientName, 'Cliente E2E');

  // 6. Smistamento in modalita by-type, con le stesse guardie dell'app
  const dest = await makeTemp('e2e-dest');
  await assertDisjointPaths(
    [...new Set(rec.matched.map((m) => m.sourceRoot))],
    dest
  );
  const report = await exportSelectedFiles({ reconciliation: rec, destinationRoot: dest, mode: 'by-type' });
  assert.equal(report.copiedFiles, 6);
  assert.equal(report.collisionsRenamed, 1);
  assert.equal(report.failedFiles, 0);
  assert.equal(report.notesCount, 3);
  assert.equal(report.notesWritten, true);

  const out = path.join(dest, report.exportFolderName);
  assert.deepEqual(await listNfc(out), ['JPG', 'RAW', 'XMP', 'note_ritocco.txt']);
  assert.deepEqual(await listNfc(path.join(out, 'RAW')), ['IMG_0001.CR3']);
  assert.deepEqual(await listNfc(path.join(out, 'JPG')), [`${CAFE}.jpg`, 'IMG_0001.JPG', 'IMG_0001_card_b.JPG'].sort());
  assert.deepEqual(await listNfc(path.join(out, 'XMP')), [`${CAFE}.JPG.xmp`, 'IMG_0001.xmp'].sort());

  // Entrambi gli IMG_0001.JPG sono presenti e distinti, il sidecar doppio e' stato copiato
  await assertSameBytes(path.join(out, 'JPG', 'IMG_0001.JPG'), path.join(SOURCE_A, 'IMG_0001.JPG'));
  await assertSameBytes(path.join(out, 'JPG', 'IMG_0001_card_b.JPG'), path.join(SOURCE_B, 'IMG_0001.JPG'));
  await assertSameBytes(path.join(out, 'XMP', `${CAFE}.JPG.xmp`), path.join(SOURCE_A, `${CAFE}.JPG.xmp`));
  assert.ok(
    !(await fsp.readFile(path.join(out, 'JPG', 'IMG_0001.JPG'))).equals(
      await fsp.readFile(path.join(out, 'JPG', 'IMG_0001_card_b.JPG'))
    )
  );

  // note_ritocco.txt con le note del cliente
  const notesText = await fsp.readFile(path.join(out, 'note_ritocco.txt'), 'utf8');
  for (const expected of ['Cliente E2E', 'Matrimonio E2E', ...notes, 'IMG_0001_card_b.JPG']) {
    assert.ok(notesText.includes(expected), `note_ritocco.txt non contiene: ${expected}`);
  }

  // 7. Gli originali sono intatti e non restano file temporanei
  assert.deepEqual(await snapshot(FIXTURES), sourcesBefore, 'i file sorgente sono stati modificati');
  assert.deepEqual(await findTmpLeftovers(outputRoot), []);
  assert.deepEqual(await findTmpLeftovers(dest), []);
});
