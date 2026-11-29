'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fsp = require('node:fs/promises');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const { StandardTreeAdapter } = require('../src/main/ingestAdapter');
const { ManifestManager } = require('../src/main/manifestManager');
const { reconcileSelection } = require('../src/main/selectionImporter');
const { exportSelectedFiles, sanitizeFileName } = require('../src/main/fileSorter');

const execFileAsync = promisify(execFile);
const FIXTURES = path.join(__dirname, 'fixtures');
const CARD_A = path.join(FIXTURES, 'Card_A');
const CARD_B = path.join(FIXTURES, 'Card_B');
const CAFE = 'Caffè_Revì & Co'.normalize('NFC');
const SOURCE_A = path.join(CARD_A, 'DCIM', '100CANON');
const SOURCE_B = path.join(CARD_B, 'DCIM', '101CANON');
const tempDirs = [];

let ctx;

async function makeTemp(prefix) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), `selecta-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

async function writeJson(dir, name, data) {
  const file = path.join(dir, name);
  await fsp.writeFile(file, typeof data === 'string' ? data : JSON.stringify(data), 'utf8');
  return file;
}

async function copyTree(src, dst) {
  await fsp.mkdir(dst, { recursive: true });
  for (const entry of await fsp.readdir(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dst, entry.name);
    if (entry.isDirectory()) await copyTree(from, to);
    else await fsp.copyFile(from, to);
  }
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

function selectionFor(entries, overrides = {}) {
  return {
    version: 1,
    projectId: ctx.projectId,
    title: 'Matrimonio Rossi',
    clientName: 'Mario Rossi',
    exportedAt: '2026-11-28T15:30:00.000Z',
    selectedCount: entries.filter((e) => e.selected).length,
    selections: entries,
    ...overrides
  };
}

before(async () => {
  try {
    await fsp.access(path.join(SOURCE_B, 'RAW_ONLY_002.NEF'));
  } catch {
    await execFileAsync(process.execPath, [path.join(__dirname, 'generateFixtures.js')]);
  }

  const sources = [
    { sourceId: 'card_a', label: 'Card_A', rootPath: CARD_A },
    { sourceId: 'card_b', label: 'Card_B', rootPath: CARD_B }
  ];
  const { shots } = await new StandardTreeAdapter().resolve(sources);
  const find = (name, label) => {
    const shot = shots.find((s) => s.displayName === name && s.sourceLabel === label);
    assert.ok(shot, `scatto non trovato: ${name} (${label})`);
    return shot;
  };

  const manifest = ManifestManager.build({
    title: 'Matrimonio Rossi',
    sources: sources.map(({ sourceId, label }) => ({ sourceId, label })),
    settings: { softLimit: 30, watermarkEnabled: false, watermarkOpacity: 0.35 },
    results: shots.map((shot, i) => ({ shot, seq: i + 1, width: 1200, height: 800, warning: null }))
  });
  const projectRoot = await makeTemp('project');
  await new ManifestManager(projectRoot).write(manifest);

  const imgA = find('IMG_0001', 'Card_A');
  const cafe = find(CAFE, 'Card_A');
  const imgB = find('IMG_0001', 'Card_B');
  const rawOnly = find('RAW_ONLY_002', 'Card_B');

  const tmpJson = await makeTemp('json');
  const selectionPath = await writeJson(
    tmpJson,
    `selezione_${manifest.projectId}.json`,
    selectionFor([
      { shotId: imgA.shotId, displayName: 'IMG_0001', selected: true, note: 'Togliere riflesso sul vetro' },
      { shotId: cafe.shotId, displayName: CAFE, selected: true, note: 'Schiarire il volto\nSfondo più sfocato' },
      { shotId: imgB.shotId, displayName: 'IMG_0001', selected: true, note: '' },
      { shotId: rawOnly.shotId, displayName: 'RAW_ONLY_002', selected: false, note: 'Forse questa' },
      { shotId: 'ffffffffffff', displayName: 'FANTASMA', selected: true, note: '' }
    ])
  );

  ctx = { projectRoot, projectId: manifest.projectId, selectionPath, tmpJson, imgA, cafe, imgB, rawOnly };
});

after(async () => {
  for (const dir of tempDirs) {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

/* ---------- 1. Riconciliazione ---------- */

test('1a. riconciliazione valida tra manifest.json e selezione del cliente', async () => {
  const rec = await reconcileSelection({
    projectRoot: ctx.projectRoot,
    selectionJsonPath: ctx.selectionPath,
    sourcePaths: [CARD_A, CARD_B]
  });

  assert.equal(rec.projectId, ctx.projectId);
  assert.equal(rec.title, 'Matrimonio Rossi');
  assert.equal(rec.clientName, 'Mario Rossi');
  assert.equal(rec.exportedAt, '2026-11-28T15:30:00.000Z');
  assert.deepEqual(rec.missingSources, []);
  assert.deepEqual(rec.unknownShotIds, ['ffffffffffff']);
  assert.equal(rec.ignoredUnselected, 1);
  assert.equal(rec.totalFilesToCopy, 6);

  assert.deepEqual(rec.matched.map((m) => m.displayName), [CAFE, 'IMG_0001', 'IMG_0001']);
  assert.deepEqual(rec.matched.map((m) => m.sourceId), ['card_a', 'card_a', 'card_b']);

  const [cafe, imgA, imgB] = rec.matched;
  assert.equal(cafe.originals.length, 1);
  assert.equal(cafe.sidecars.length, 1);
  assert.equal(cafe.sidecars[0].name, `${CAFE}.JPG.xmp`);
  assert.equal(cafe.note, 'Schiarire il volto\nSfondo più sfocato');
  assert.deepEqual(imgA.originals.map((o) => o.name), ['IMG_0001.JPG', 'IMG_0001.CR3']);
  assert.deepEqual(imgA.originals.map((o) => o.kind), ['raster', 'raw']);
  assert.deepEqual(imgA.sidecars.map((o) => o.name), ['IMG_0001.xmp']);
  assert.equal(imgB.originals.length, 1);
  assert.equal(imgB.sidecars.length, 0);

  for (const m of rec.matched) {
    assert.deepEqual(m.missingFiles, []);
    assert.ok(path.isAbsolute(m.sourceRoot));
    for (const f of [...m.originals, ...m.sidecars]) {
      assert.ok((await fsp.stat(f.absPath)).isFile());
    }
  }
});

test('1b. projectId diverso: PROJECT_MISMATCH', async () => {
  const file = await writeJson(ctx.tmpJson, 'altro_progetto.json', selectionFor([], { projectId: 'altro-progetto' }));
  await assert.rejects(
    () => reconcileSelection({ projectRoot: ctx.projectRoot, selectionJsonPath: file, sourcePaths: [CARD_A] }),
    { code: 'PROJECT_MISMATCH' }
  );
});

test('1c. file di selezione non valido: errori strutturati', async () => {
  const base = { projectRoot: ctx.projectRoot, sourcePaths: [CARD_A] };

  const notJson = await writeJson(ctx.tmpJson, 'rotto.json', '{ non e json');
  await assert.rejects(() => reconcileSelection({ ...base, selectionJsonPath: notJson }), {
    code: 'SELECTION_INVALID_JSON'
  });

  const v2 = await writeJson(ctx.tmpJson, 'v2.json', { version: 2, projectId: 'x', selections: [] });
  await assert.rejects(() => reconcileSelection({ ...base, selectionJsonPath: v2 }), {
    code: 'SELECTION_VERSION_UNSUPPORTED'
  });

  const noArray = await writeJson(ctx.tmpJson, 'noarray.json', { version: 1, projectId: 'x', selections: {} });
  await assert.rejects(() => reconcileSelection({ ...base, selectionJsonPath: noArray }), {
    code: 'SELECTION_INVALID'
  });

  const badEntry = await writeJson(ctx.tmpJson, 'badentry.json', {
    version: 1,
    projectId: ctx.projectId,
    selections: [{ shotId: 42 }]
  });
  await assert.rejects(() => reconcileSelection({ ...base, selectionJsonPath: badEntry }), {
    code: 'SELECTION_INVALID'
  });

  const big = path.join(ctx.tmpJson, 'grande.json');
  await fsp.writeFile(big, Buffer.alloc(5 * 1024 * 1024 + 1, 0x20));
  await assert.rejects(() => reconcileSelection({ ...base, selectionJsonPath: big }), {
    code: 'SELECTION_TOO_LARGE'
  });

  await assert.rejects(
    () => reconcileSelection({ ...base, selectionJsonPath: path.join(ctx.tmpJson, 'non-esiste.json') }),
    { code: 'SELECTION_UNREADABLE' }
  );

  const emptyProject = await makeTemp('empty');
  await assert.rejects(
    () => reconcileSelection({ projectRoot: emptyProject, selectionJsonPath: ctx.selectionPath, sourcePaths: [CARD_A] }),
    { code: 'MANIFEST_NOT_FOUND' }
  );
});

test('2a. Card_B non passata tra le sorgenti: missingSources esatto', async () => {
  const rec = await reconcileSelection({
    projectRoot: ctx.projectRoot,
    selectionJsonPath: ctx.selectionPath,
    sourcePaths: [CARD_A]
  });

  assert.deepEqual(rec.missingSources, [{ sourceId: 'card_b', label: 'Card_B' }]);
  assert.equal(rec.matched.length, 3);
  assert.equal(rec.totalFilesToCopy, 5);

  const imgB = rec.matched.find((m) => m.sourceId === 'card_b');
  assert.equal(imgB.sourceRoot, null);
  assert.deepEqual(imgB.originals, []);
  assert.deepEqual(imgB.missingFiles, ['IMG_0001.JPG']);
});

test('2b. cartelle rinominate: mappatura per contenuto (relDir + file originale)', async () => {
  const renamedRoot = await makeTemp('renamed');
  const sd1 = path.join(renamedRoot, 'SD_1');
  const sd2 = path.join(renamedRoot, 'SD_2');
  await copyTree(CARD_A, sd1);
  await copyTree(CARD_B, sd2);

  const rec = await reconcileSelection({
    projectRoot: ctx.projectRoot,
    selectionJsonPath: ctx.selectionPath,
    sourcePaths: [sd2, sd1]
  });

  assert.deepEqual(rec.missingSources, []);
  assert.equal(rec.totalFilesToCopy, 6);
  for (const m of rec.matched) {
    assert.equal(m.sourceRoot, m.sourceId === 'card_a' ? sd1 : sd2);
  }
});

/* ---------- 3. Copia non distruttiva ---------- */

async function reconcileBoth() {
  return reconcileSelection({
    projectRoot: ctx.projectRoot,
    selectionJsonPath: ctx.selectionPath,
    sourcePaths: [CARD_A, CARD_B]
  });
}

async function assertSameBytes(a, b) {
  const [bufA, bufB] = await Promise.all([fsp.readFile(a), fsp.readFile(b)]);
  assert.ok(bufA.equals(bufB), `contenuto diverso: ${path.basename(a)}`);
}

test('3a. copia in modalita flat: RAW + JPG + sidecar doppio, collisione risolta, sorgenti intatte', async () => {
  const rec = await reconcileBoth();
  const dest = await makeTemp('dest-flat');
  const beforeA = await snapshot(CARD_A);
  const beforeB = await snapshot(CARD_B);

  const report = await exportSelectedFiles({ reconciliation: rec, destinationRoot: dest, mode: 'flat' });

  assert.equal(report.exportFolderName, 'Selezione_Matrimonio Rossi');
  assert.equal(report.copiedFiles, 6);
  assert.equal(report.skippedMissing, 0);
  assert.equal(report.collisionsRenamed, 1);
  assert.equal(report.renamedShots, 1);
  assert.equal(report.failedFiles, 0);
  assert.equal(report.notesCount, 2);
  assert.equal(report.notesWritten, true);
  assert.ok(Number.isFinite(report.durationMs));

  // Le sorgenti non sono state toccate
  assert.deepEqual(await snapshot(CARD_A), beforeA);
  assert.deepEqual(await snapshot(CARD_B), beforeB);

  const out = path.join(dest, report.exportFolderName);
  assert.deepEqual(
    await listNfc(out),
    [
      `${CAFE}.JPG.xmp`,
      `${CAFE}.jpg`,
      'IMG_0001.CR3',
      'IMG_0001.JPG',
      'IMG_0001.xmp',
      'IMG_0001_card_b.JPG',
      'note_ritocco.txt'
    ].sort()
  );

  // Contenuti identici agli originali, nessuna sovrascrittura tra schede
  await assertSameBytes(path.join(out, 'IMG_0001.JPG'), path.join(SOURCE_A, 'IMG_0001.JPG'));
  await assertSameBytes(path.join(out, 'IMG_0001.CR3'), path.join(SOURCE_A, 'IMG_0001.CR3'));
  await assertSameBytes(path.join(out, 'IMG_0001.xmp'), path.join(SOURCE_A, 'IMG_0001.xmp'));
  await assertSameBytes(path.join(out, 'IMG_0001_card_b.JPG'), path.join(SOURCE_B, 'IMG_0001.JPG'));
  await assertSameBytes(path.join(out, `${CAFE}.jpg`), path.join(SOURCE_A, `${CAFE.normalize('NFD')}.jpg`));
  await assertSameBytes(path.join(out, `${CAFE}.JPG.xmp`), path.join(SOURCE_A, `${CAFE}.JPG.xmp`));
  const jpgA = await fsp.readFile(path.join(out, 'IMG_0001.JPG'));
  const jpgB = await fsp.readFile(path.join(out, 'IMG_0001_card_b.JPG'));
  assert.ok(!jpgA.equals(jpgB), 'le due IMG_0001 devono restare distinte');

  // Timestamp preservati
  const srcStat = await fsp.stat(path.join(SOURCE_A, 'IMG_0001.JPG'));
  const dstStat = await fsp.stat(path.join(out, 'IMG_0001.JPG'));
  assert.ok(Math.abs(srcStat.mtimeMs - dstStat.mtimeMs) < 2000, 'mtime non preservato');

  // note_ritocco.txt: BOM UTF-8, CRLF, intestazione, nomi copiati e note del cliente
  const notesBuf = await fsp.readFile(path.join(out, 'note_ritocco.txt'));
  assert.deepEqual([...notesBuf.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  const notes = notesBuf.toString('utf8');
  assert.ok(notes.includes('\r\n'));
  assert.ok(notes.includes('Progetto: Matrimonio Rossi'));
  assert.ok(notes.includes('Cliente: Mario Rossi'));
  assert.ok(notes.includes('Scatti selezionati: 3'));
  assert.ok(notes.includes('Scatti con note di ritocco: 2'));
  assert.ok(notes.includes('Nota: Togliere riflesso sul vetro'));
  assert.ok(notes.includes('Nota: Schiarire il volto'));
  assert.ok(notes.includes('Sfondo più sfocato'));
  assert.ok(notes.includes('IMG_0001_card_b.JPG'));
  assert.ok(notes.includes(`${CAFE}.JPG.xmp`));
  assert.equal((notes.match(/^\d+\. /gm) || []).length, 3);
  assert.ok(!notes.includes('FANTASMA') && !notes.includes('Forse questa'));
});

test('3b. copia in modalita by-type: RAW/, JPG/, XMP/ con anti-collisione', async () => {
  const rec = await reconcileBoth();
  const dest = await makeTemp('dest-type');

  const report = await exportSelectedFiles({
    reconciliation: rec,
    destinationRoot: dest,
    mode: 'by-type',
    folderName: 'Consegna: Rossi?'
  });

  assert.equal(report.exportFolderName, 'Consegna_ Rossi_');
  assert.equal(report.copiedFiles, 6);
  assert.equal(report.collisionsRenamed, 1);

  const out = path.join(dest, report.exportFolderName);
  assert.deepEqual(await listNfc(out), ['JPG', 'RAW', 'XMP', 'note_ritocco.txt']);
  assert.deepEqual(await listNfc(path.join(out, 'RAW')), ['IMG_0001.CR3']);
  assert.deepEqual(await listNfc(path.join(out, 'JPG')), [`${CAFE}.jpg`, 'IMG_0001.JPG', 'IMG_0001_card_b.JPG'].sort());
  assert.deepEqual(await listNfc(path.join(out, 'XMP')), [`${CAFE}.JPG.xmp`, 'IMG_0001.xmp'].sort());

  await assertSameBytes(path.join(out, 'JPG', 'IMG_0001_card_b.JPG'), path.join(SOURCE_B, 'IMG_0001.JPG'));
  await assertSameBytes(path.join(out, 'RAW', 'IMG_0001.CR3'), path.join(SOURCE_A, 'IMG_0001.CR3'));
});

test('3c. una seconda esportazione non sovrascrive: crea la cartella _2', async () => {
  const rec = await reconcileBoth();
  const dest = await makeTemp('dest-twice');

  const first = await exportSelectedFiles({ reconciliation: rec, destinationRoot: dest });
  const firstFiles = await snapshot(path.join(dest, first.exportFolderName));
  const second = await exportSelectedFiles({ reconciliation: rec, destinationRoot: dest });

  assert.equal(first.exportFolderName, 'Selezione_Matrimonio Rossi');
  assert.equal(second.exportFolderName, 'Selezione_Matrimonio Rossi_2');
  assert.equal(second.copiedFiles, 6);
  assert.deepEqual(await snapshot(path.join(dest, first.exportFolderName)), firstFiles);
});

test('sorgente mancante: si copia il resto e si segnalano i file mancanti', async () => {
  const rec = await reconcileSelection({
    projectRoot: ctx.projectRoot,
    selectionJsonPath: ctx.selectionPath,
    sourcePaths: [CARD_A]
  });
  const dest = await makeTemp('dest-partial');

  const report = await exportSelectedFiles({ reconciliation: rec, destinationRoot: dest });
  assert.equal(report.copiedFiles, 5);
  assert.equal(report.skippedMissing, 1);
  assert.equal(report.collisionsRenamed, 0);

  const notes = (await fsp.readFile(path.join(dest, report.exportFolderName, 'note_ritocco.txt'), 'utf8'));
  assert.ok(notes.includes('File mancanti (non copiati): IMG_0001.JPG'));
});

test('guardie: nulla da copiare, modalita non valida, destinazione dentro la sorgente', async () => {
  const onlyB = await writeJson(
    ctx.tmpJson,
    'solo_b.json',
    selectionFor([{ shotId: ctx.imgB.shotId, displayName: 'IMG_0001', selected: true, note: '' }])
  );
  const recMissing = await reconcileSelection({
    projectRoot: ctx.projectRoot,
    selectionJsonPath: onlyB,
    sourcePaths: [CARD_A]
  });
  assert.equal(recMissing.totalFilesToCopy, 0);
  const dest = await makeTemp('dest-guard');
  await assert.rejects(() => exportSelectedFiles({ reconciliation: recMissing, destinationRoot: dest }), {
    code: 'NOTHING_TO_COPY'
  });
  assert.deepEqual(await fsp.readdir(dest), [], 'nessuna cartella creata se non c\'e nulla da copiare');

  const rec = await reconcileBoth();
  await assert.rejects(() => exportSelectedFiles({ reconciliation: rec, destinationRoot: dest, mode: 'zip' }), {
    code: 'INVALID_MODE'
  });

  const dcim = path.join(CARD_A, 'DCIM');
  const before = await fsp.readdir(dcim);
  await assert.rejects(() => exportSelectedFiles({ reconciliation: rec, destinationRoot: dcim }), {
    code: 'DESTINATION_INSIDE_SOURCE'
  });
  assert.deepEqual(await fsp.readdir(dcim), before, 'nessuna cartella creata dentro la sorgente');
});

test('sanitizeFileName: caratteri vietati, nomi riservati di Windows, punti finali', () => {
  assert.equal(sanitizeFileName('Mario: "Rossi"/Bianchi?'), 'Mario_ _Rossi__Bianchi_');
  assert.equal(sanitizeFileName('CON'), '_CON');
  assert.equal(sanitizeFileName('nul.txt'), '_nul.txt');
  assert.equal(sanitizeFileName('COM1'), '_COM1');
  assert.equal(sanitizeFileName('LPT9'), '_LPT9');
  assert.equal(sanitizeFileName('ok. '), 'ok');
  assert.equal(sanitizeFileName(''), 'Selezione');
  assert.equal(sanitizeFileName('...'), 'Selezione');
  assert.ok(sanitizeFileName('a'.repeat(300)).length <= 120);
});