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

const { generateBuildIcons, DEFAULT_OUT_DIR, ICO_SIZES } = require('../tools/generateBuildIcons');
const { TEMPLATE_PATH } = require('../src/main/galleryBuilder');
const { SafeLogger } = require('../src/main/logger');
const { parseSelfTestArgs, runSelfTest, REPORT_FILE } = require('../src/main/selfTest');

const execFileAsync = promisify(execFile);
const ROOT = path.join(__dirname, '..');
const FIXTURES = path.join(__dirname, 'fixtures');
const CARD_A = path.join(FIXTURES, 'Card_A');
const CARD_B = path.join(FIXTURES, 'Card_B');
const LOGO_PATH = path.join(FIXTURES, 'logo_agency.png');
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const tempDirs = [];

let pkg;

async function makeTemp(prefix) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), `selecta-${prefix}-`));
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

before(async () => {
  pkg = JSON.parse(await fsp.readFile(path.join(ROOT, 'package.json'), 'utf8'));
  if (!(await exists(LOGO_PATH))) {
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

/* ---------- 1. package.json: asar e moduli nativi ---------- */

test('1. build.asar e asarUnpack coprono sharp, @img ed exiftool-vendored', () => {
  assert.equal(pkg.build.asar, true);
  const unpack = pkg.build.asarUnpack;
  assert.ok(Array.isArray(unpack));
  for (const needle of [
    'node_modules/sharp/',
    'node_modules/@img/',
    'node_modules/exiftool-vendored/',
    'node_modules/exiftool-vendored.exe/',
    'node_modules/exiftool-vendored.pl/'
  ]) {
    assert.ok(
      unpack.some((pattern) => pattern.startsWith('**/') && pattern.includes(needle) && pattern.endsWith('/**/*')),
      `asarUnpack non copre ${needle}`
    );
  }
  // I binari precompilati non vanno ricompilati: serve una toolchain C++ che l'utente non ha.
  assert.equal(pkg.build.npmRebuild, false);
});

test('1b. i moduli nativi sono dipendenze di produzione, Electron e il builder solo di sviluppo', () => {
  assert.ok(pkg.dependencies.sharp);
  assert.ok(pkg.dependencies['exiftool-vendored']);
  assert.ok(pkg.devDependencies.electron);
  assert.ok(pkg.devDependencies['electron-builder']);
  assert.equal(pkg.dependencies.electron, undefined);
  assert.equal(pkg.main, 'src/main/main.js');
  assert.ok(await_exists_sync(path.join(ROOT, pkg.main)));
});

function await_exists_sync(p) {
  // Verifica sincrona consentita nei test (il divieto di *Sync vale per il processo Main).
  return require('node:fs').existsSync(p);
}

/* ---------- 2. build.files esclude test e strumenti ---------- */

test('2. build.files include src ed esclude tests, file di test e tools', () => {
  const files = pkg.build.files;
  assert.ok(files.includes('src/**/*'));
  assert.ok(files.includes('package.json'));
  assert.ok(files.includes('!tests/**/*'), 'tests/**/* deve essere escluso');
  assert.ok(files.includes('!**/*.test.js'));
  assert.ok(files.includes('!tools/**/*'));
});

test('2b. il template del viewer sta dentro src: viene impacchettato e letto da app.asar', () => {
  const expected = path.join(ROOT, 'src', 'templates', 'clientGallery.html');
  assert.equal(TEMPLATE_PATH, expected);
  assert.ok(pkg.build.files.includes('src/**/*'));
  assert.ok(await_exists_sync(TEMPLATE_PATH));
});

/* ---------- 3. Configurazione di installer e icone ---------- */

test('3. identita, cartelle, target Windows e installer NSIS', () => {
  const b = pkg.build;
  assert.equal(b.appId, 'it.selecta.desktop');
  assert.equal(b.productName, 'Selecta');
  assert.equal(b.copyright, 'Copyright © 2026 Selecta');
  assert.deepEqual(b.directories, { output: 'dist', buildResources: 'build' });

  assert.deepEqual(b.win.target, [
    { target: 'nsis', arch: ['x64'] },
    { target: 'dir', arch: ['x64'] }
  ]);
  assert.equal(b.win.icon, 'build/icon.ico');

  assert.equal(b.nsis.oneClick, false);
  assert.equal(b.nsis.allowToChangeInstallationDirectory, true);
  assert.equal(b.nsis.createDesktopShortcut, true);
  assert.equal(b.nsis.createStartMenuShortcut, true);
  assert.equal(b.nsis.shortcutName, 'Selecta');
});

test('3b. script di build e risorse extra (icone per la finestra e licenze)', () => {
  assert.equal(pkg.scripts['build:icons'], 'node tools/generateBuildIcons.js');
  assert.equal(pkg.scripts['pack:dir'], 'npm run build:icons && electron-builder --dir');
  assert.equal(pkg.scripts['dist:win'], 'npm run build:icons && electron-builder --win');

  const extras = pkg.build.extraResources.map((r) => `${r.from}>${r.to}`);
  for (const entry of ['LICENSES.txt>LICENSES.txt', 'build/icon.png>icon.png', 'build/icon.ico>icon.ico']) {
    assert.ok(extras.includes(entry), `extraResources senza ${entry}`);
  }
  assert.ok(await_exists_sync(path.join(ROOT, 'LICENSES.txt')));
});

test('3c. .gitignore esclude build, icone generate e fixture', async () => {
  const lines = (await fsp.readFile(path.join(ROOT, '.gitignore'), 'utf8')).split(/\r?\n/).map((l) => l.trim());
  for (const expected of ['node_modules/', 'dist/', 'build/*.ico', 'build/*.png', 'tests/fixtures/']) {
    assert.ok(lines.includes(expected), `.gitignore senza ${expected}`);
  }
});

/* ---------- 4. Generazione delle icone ---------- */

test('4. generateBuildIcons crea icon.png 512x512 e icon.ico con intestazione valida', async () => {
  const out = await makeTemp('icons');
  const result = await generateBuildIcons(out);

  assert.equal(result.pngPath, path.join(out, 'icon.png'));
  assert.equal(result.icoPath, path.join(out, 'icon.ico'));
  assert.deepEqual((await fsp.readdir(out)).sort(), ['icon.ico', 'icon.png']);

  // PNG 512x512 RGBA con angoli trasparenti (rettangolo arrotondato) e centro opaco
  const meta = await sharp(result.pngPath).metadata();
  assert.equal(meta.format, 'png');
  assert.equal(meta.width, 512);
  assert.equal(meta.height, 512);
  assert.equal(meta.channels, 4);
  assert.equal(meta.hasAlpha, true);
  const { data, info } = await sharp(result.pngPath).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.equal(data[3], 0, 'l\'angolo in alto a sinistra deve essere trasparente');
  const center = (Math.floor(info.height / 2) * info.width + Math.floor(info.width / 2)) * info.channels;
  assert.equal(data[center + 3], 255, 'il centro deve essere opaco');

  // ICO: 00 00 01 00, poi il numero di immagini
  const ico = await fsp.readFile(result.icoPath);
  assert.deepEqual([...ico.subarray(0, 4)], [0x00, 0x00, 0x01, 0x00]);
  assert.equal(ico.readUInt16LE(4), ICO_SIZES.length);
  assert.deepEqual(ICO_SIZES, [256, 64, 48, 32, 16]);

  const firstOffset = 6 + 16 * ICO_SIZES.length;
  let expectedOffset = firstOffset;
  for (let i = 0; i < ICO_SIZES.length; i += 1) {
    const size = ICO_SIZES[i];
    const base = 6 + 16 * i;
    const declared = size >= 256 ? 0 : size;
    assert.equal(ico.readUInt8(base), declared, `larghezza voce ${size}`);
    assert.equal(ico.readUInt8(base + 1), declared, `altezza voce ${size}`);
    assert.equal(ico.readUInt16LE(base + 4), 1, 'piani colore');
    assert.equal(ico.readUInt16LE(base + 6), 32, 'bit per pixel');

    const bytes = ico.readUInt32LE(base + 8);
    const offset = ico.readUInt32LE(base + 12);
    assert.equal(offset, expectedOffset, `offset voce ${size}`);
    assert.ok(offset + bytes <= ico.length);

    const image = ico.subarray(offset, offset + bytes);
    assert.ok(image.subarray(0, 8).equals(PNG_SIGNATURE), `la voce ${size} deve contenere un PNG`);
    const imageMeta = await sharp(image).metadata();
    assert.equal(imageMeta.width, size);
    assert.equal(imageMeta.height, size);
    expectedOffset += bytes;
  }
  assert.equal(expectedOffset, ico.length, 'il file ICO non deve avere byte in eccesso');
});

test('4b. lo script da riga di comando scrive nella cartella indicata con --out', async () => {
  assert.equal(path.basename(DEFAULT_OUT_DIR), 'build');
  assert.equal(path.dirname(DEFAULT_OUT_DIR), ROOT);

  const out = await makeTemp('icons-cli');
  await execFileAsync(process.execPath, [path.join(ROOT, 'tools', 'generateBuildIcons.js'), '--out', out]);
  const ico = await fsp.readFile(path.join(out, 'icon.ico'));
  assert.deepEqual([...ico.subarray(0, 4)], [0x00, 0x00, 0x01, 0x00]);
  assert.equal((await sharp(path.join(out, 'icon.png')).metadata()).width, 512);
});

/* ---------- 5. Log: versione dell'app senza aprire la porta ai percorsi ---------- */

test('5. SafeLogger accetta appVersion solo come numero di versione', async () => {
  const dir = await makeTemp('log');
  const logger = new SafeLogger({ dir });
  await logger.init();

  logger.info('APP_READY', {
    metrics: { isPackaged: true, appVersion: '1.0.0', note: 'C:\\Users\\mario\\Foto', cpus: 8 }
  });
  logger.info('APP_READY', { metrics: { appVersion: 'C:\\Users\\mario\\Desktop', isPackaged: false } });
  await logger.flush();

  const text = await fsp.readFile(path.join(dir, 'app.log'), 'utf8');
  const [first, second] = text.trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(first.metrics, { isPackaged: true, appVersion: '1.0.0', cpus: 8 });
  assert.deepEqual(second.metrics, { isPackaged: false });
  assert.ok(!text.includes('mario') && !text.includes('Users'));
});

/* ---------- 6. Autoverifica della build ---------- */

test('6a. parseSelfTestArgs: argomenti validi, non validi e assenti', () => {
  assert.equal(parseSelfTestArgs(['Selecta.exe']), null);

  const abs = (name) => path.join(os.tmpdir(), name);
  const ok = parseSelfTestArgs([
    'Selecta.exe',
    '--self-test',
    '--source',
    abs('a'),
    '--source',
    abs('b'),
    '--out',
    abs('out'),
    '--logo',
    abs('logo.png')
  ]);
  assert.equal(ok.valid, true);
  assert.deepEqual(ok.sources, [abs('a'), abs('b')]);
  assert.equal(ok.outputDir, abs('out'));
  assert.equal(ok.logoPath, abs('logo.png'));

  assert.equal(parseSelfTestArgs(['x', '--self-test']).valid, false);
  assert.equal(parseSelfTestArgs(['x', '--self-test', '--source', abs('a')]).valid, false);
  assert.equal(parseSelfTestArgs(['x', '--self-test', '--source', 'relativo', '--out', abs('o')]).valid, false);
});

test('6b. runSelfTest sulle fixture: moduli nativi, galleria completa e report senza percorsi', async () => {
  const out = await makeTemp('selftest');
  const report = await runSelfTest({ sourceDirs: [CARD_A, CARD_B], outputDir: out, logoPath: LOGO_PATH });

  assert.equal(report.ok, true, JSON.stringify(report.checks));
  assert.equal(report.isPackaged, false);
  assert.equal(report.shots, 4);
  assert.equal(report.succeeded, 3);
  assert.equal(report.failed, 1);
  assert.deepEqual(report.errorCodes, ['PREVIEW_UNAVAILABLE']);
  assert.equal(report.watermark, true);
  assert.equal(report.galleryIndex, true);
  assert.equal(report.error, null);
  assert.deepEqual(
    report.checks.map((c) => c.name),
    ['sharp', 'exiftool', 'scan', 'processing', 'derivatives', 'manifest', 'gallery-index']
  );

  const saved = JSON.parse(await fsp.readFile(path.join(out, REPORT_FILE), 'utf8'));
  assert.equal(saved.ok, true);
  assert.ok(!JSON.stringify(saved).includes(out), 'il report non deve contenere percorsi');
  assert.ok(await exists(path.join(out, '.provini', 'index.html')));
  assert.ok(await exists(path.join(out, '.provini', 'manifest.json')));
});

test('6c. runSelfTest con sorgente inesistente: fallimento controllato, nessuna eccezione', async () => {
  const out = await makeTemp('selftest-bad');
  const report = await runSelfTest({ sourceDirs: [path.join(out, 'non-esiste')], outputDir: out });
  assert.equal(report.ok, false);
  assert.equal(report.error, 'SOURCE_UNREADABLE');
  assert.ok(report.checks.some((c) => c.ok === false));
  assert.ok(await exists(path.join(out, REPORT_FILE)));
});