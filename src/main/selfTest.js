'use strict';

const path = require('node:path');
const fsp = require('node:fs/promises');
const sharp = require('sharp');
const { exiftool } = require('exiftool-vendored');
const { StandardTreeAdapter } = require('./ingestAdapter');
const { JobRunner } = require('./jobRunner');
const { ManifestManager } = require('./manifestManager');
const { buildClientGallery } = require('./galleryBuilder');
const { uniqueSourceId } = require('./sourceIds');

const REPORT_FILE = 'selftest-report.json';
const MAX_SOURCES = 8;

/**
 * Argomenti della modalita' di autoverifica:
 *   Selecta.exe --self-test --source <cartella> [--source <cartella>...] --out <cartella> [--logo <file.png>]
 * Tutti i percorsi devono essere assoluti. Restituisce null se --self-test non e' presente.
 * @param {string[]} argv
 */
function parseSelfTestArgs(argv) {
  if (!Array.isArray(argv) || !argv.includes('--self-test')) return null;

  const sources = [];
  let outputDir = null;
  let logoPath = null;
  let valid = true;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg !== '--source' && arg !== '--out' && arg !== '--logo') continue;
    const value = argv[i + 1];
    if (typeof value !== 'string' || !path.isAbsolute(value)) {
      valid = false;
      continue;
    }
    i += 1;
    if (arg === '--source') sources.push(value);
    else if (arg === '--out') outputDir = value;
    else logoPath = value;
  }
  if (sources.length === 0 || sources.length > MAX_SOURCES || !outputDir) valid = false;
  return { valid, sources, outputDir, logoPath };
}

async function exists(p) {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Autoverifica end-to-end con i moduli reali: sharp, exiftool, scansione, elaborazione,
 * manifest e index.html. Serve a provare la build pacchettizzata senza interfaccia.
 * Scrive <outputDir>/selftest-report.json (senza percorsi) e restituisce lo stesso report.
 *
 * @param {{ sourceDirs: string[], outputDir: string, logoPath?: string | null, isPackaged?: boolean }} options
 */
async function runSelfTest({ sourceDirs, outputDir, logoPath = null, isPackaged = false }) {
  const startedAt = Date.now();
  const report = {
    ok: false,
    isPackaged: Boolean(isPackaged),
    platform: process.platform,
    electron: process.versions.electron || null,
    node: process.versions.node,
    sharp: null,
    exiftool: null,
    sources: Array.isArray(sourceDirs) ? sourceDirs.length : 0,
    shots: 0,
    succeeded: 0,
    failed: 0,
    errorCodes: [],
    watermark: false,
    galleryIndex: false,
    checks: [],
    error: null,
    durationMs: 0
  };
  const check = (name, ok) => report.checks.push({ name, ok: Boolean(ok) });

  try {
    await fsp.mkdir(outputDir, { recursive: true });

    // Moduli nativi: devono caricarsi e rispondere anche dalla build pacchettizzata.
    report.sharp = sharp.versions;
    check('sharp', sharp.versions && typeof sharp.versions === 'object');
    report.exiftool = await exiftool.version();
    check('exiftool', typeof report.exiftool === 'string' && report.exiftool.length > 0);

    const usedIds = new Set();
    const sources = sourceDirs.map((rootPath) => {
      const label = path.basename(rootPath).normalize('NFC') || 'source';
      return { sourceId: uniqueSourceId(label, usedIds), label, rootPath };
    });
    const { shots } = await new StandardTreeAdapter().resolve(sources);
    report.shots = shots.length;
    check('scan', shots.length > 0);

    let watermark;
    if (logoPath) {
      watermark = { logoBuffer: await fsp.readFile(logoPath), opacity: 0.35 };
      report.watermark = true;
    }

    const summary = await new JobRunner({ concurrency: 3 }).run({ shots, outputRoot: outputDir, watermark });
    report.succeeded = summary.succeeded;
    report.failed = summary.failed;
    report.errorCodes = [...new Set(summary.errors.map((e) => e.code))];
    check('processing', summary.status === 'completed' && summary.succeeded > 0);

    let derivatives = summary.results.length > 0;
    for (const r of summary.results) {
      derivatives =
        derivatives &&
        (await exists(path.join(outputDir, '.provini', 'grid', r.fileName))) &&
        (await exists(path.join(outputDir, '.provini', 'view', r.fileName)));
    }
    check('derivatives', derivatives);

    const manifest = await new ManifestManager(outputDir).write(
      ManifestManager.build({
        title: 'Autoverifica',
        sources: sources.map(({ sourceId, label }) => ({ sourceId, label })),
        settings: { softLimit: 0, watermarkEnabled: report.watermark, watermarkOpacity: 0.35 },
        results: summary.results
      })
    );
    check('manifest', manifest.shots.length === summary.succeeded);

    // Il template del viewer viene letto dall'interno di app.asar nella build pacchettizzata.
    const { indexPath, shotCount } = await buildClientGallery({ outputRoot: outputDir, manifest });
    report.galleryIndex = await exists(indexPath);
    check('gallery-index', report.galleryIndex && shotCount === summary.succeeded);
  } catch (err) {
    check('self-test', false);
    report.error = err && typeof err.code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(err.code) ? err.code : 'SELF_TEST_FAILED';
  }

  report.ok = report.checks.length > 0 && report.checks.every((c) => c.ok);
  report.durationMs = Date.now() - startedAt;

  try {
    await fsp.writeFile(path.join(outputDir, REPORT_FILE), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  } catch {
    // Senza il file il codice di uscita resta comunque affidabile.
  }
  return report;
}

module.exports = { runSelfTest, parseSelfTestArgs, REPORT_FILE };