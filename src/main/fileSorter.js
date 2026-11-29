'use strict';

const path = require('node:path');
const fsp = require('node:fs/promises');
const { constants: fsConstants } = require('node:fs');
const { classifyFile } = require('./scanner');

const NOTES_FILE = 'note_ritocco.txt';
const MODES = new Set(['flat', 'by-type']);
const TYPE_DIRS = { raw: 'RAW', raster: 'JPG', sidecar: 'XMP' };
const RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const MAX_FOLDER_NAME = 120;
const MAX_FILE_NAME = 200;
const MAX_FOLDER_ATTEMPTS = 1000;
const MAX_SHOT_SUFFIX_ATTEMPTS = 50;
const ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/;

/** Errore strutturato: il messaggio coincide con il codice e non contiene mai percorsi. */
class SorterError extends Error {
  constructor(code) {
    super(code);
    this.name = 'SorterError';
    this.code = code;
  }
}

/**
 * Nome sicuro per Windows e macOS: niente caratteri vietati o di controllo, niente punti o spazi
 * finali, niente nomi riservati di Windows (CON, NUL, PRN, AUX, COM1-9, LPT1-9).
 */
function sanitizeFileName(value, options = {}) {
  const fallback = options.fallback || 'Selezione';
  const maxLength = options.maxLength || MAX_FOLDER_NAME;
  let name = String(value)
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  if (name.length > maxLength) name = name.slice(0, maxLength);
  name = name.replace(/[. ]+$/g, '');
  if (!name) return fallback;
  const base = name.split('.')[0].trim();
  if (RESERVED_NAMES.test(base)) name = `_${name}`;
  return name;
}

/** Inserisce il suffisso prima dell'estensione. Per gli sidecar stem.EXT.xmp lo mette sullo stem. */
function applySuffix(name, suffix) {
  const info = classifyFile(name);
  if (info && info.stem && name.startsWith(info.stem)) {
    return info.stem + suffix + name.slice(info.stem.length);
  }
  const ext = path.extname(name);
  return name.slice(0, name.length - ext.length) + suffix + ext;
}

function codeOf(err) {
  return err && typeof err.code === 'string' && ERROR_CODE_PATTERN.test(err.code) ? err.code : 'COPY_FAILED';
}

function isInside(child, parent) {
  const rel = path.relative(parent, child);
  if (rel === '') return true;
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

async function realOrResolved(p) {
  try {
    return await fsp.realpath(p);
  } catch {
    return path.resolve(p);
  }
}

/** La destinazione deve essere una cartella scrivibile e NON dentro una sorgente (es. la scheda SD). */
async function assertDestination(destinationRoot, matched) {
  if (typeof destinationRoot !== 'string' || !path.isAbsolute(destinationRoot)) {
    throw new SorterError('INVALID_INPUT');
  }
  let st;
  try {
    st = await fsp.stat(destinationRoot);
  } catch {
    throw new SorterError('DESTINATION_UNREADABLE');
  }
  if (!st.isDirectory()) {
    throw new SorterError('DESTINATION_NOT_DIRECTORY');
  }
  try {
    await fsp.access(destinationRoot, fsConstants.W_OK);
  } catch {
    throw new SorterError('DESTINATION_NOT_WRITABLE');
  }

  const destReal = await realOrResolved(destinationRoot);
  const roots = new Set(matched.map((m) => m.sourceRoot).filter(Boolean));
  for (const root of roots) {
    if (isInside(destReal, await realOrResolved(root))) {
      throw new SorterError('DESTINATION_INSIDE_SOURCE');
    }
  }
  return destReal;
}

/**
 * Pianifica nome e sottocartella di destinazione di ogni file. Se anche un solo file di uno
 * scatto collide con un file gia' pianificato, tutto lo scatto (RAW, JPG, XMP) viene rinominato
 * con il suffisso _<sourceId>, cosi' le coppie restano coerenti. Nessun file ne sovrascrive un altro.
 */
function planCopies(matched, mode) {
  const used = new Set();
  const plans = [];

  for (const shot of matched) {
    const files = [...shot.originals, ...shot.sidecars];
    if (files.length === 0) continue;

    const place = (file, suffix) => {
      const baseName = suffix ? applySuffix(file.name, suffix) : file.name;
      const destName = sanitizeFileName(baseName, { fallback: 'file', maxLength: MAX_FILE_NAME });
      const subdir = mode === 'by-type' ? TYPE_DIRS[file.kind] || TYPE_DIRS.raster : '';
      return { file, subdir, destName, key: `${subdir}/${destName.toLowerCase()}` };
    };

    let items = files.map((f) => place(f, ''));
    if (items.some((it) => used.has(it.key))) {
      for (let n = 1; n <= MAX_SHOT_SUFFIX_ATTEMPTS; n += 1) {
        const suffix = n === 1 ? `_${shot.sourceId}` : `_${shot.sourceId}_${n}`;
        items = files.map((f) => place(f, suffix));
        if (!items.some((it) => used.has(it.key))) break;
      }
    }

    // Ultima rete di sicurezza: qualunque conflitto residuo viene risolto per singolo file.
    for (const item of items) {
      let n = 2;
      while (used.has(item.key)) {
        item.destName = sanitizeFileName(applySuffix(item.destName, `_${n}`), {
          fallback: 'file',
          maxLength: MAX_FILE_NAME
        });
        item.key = `${item.subdir}/${item.destName.toLowerCase()}`;
        n += 1;
      }
      used.add(item.key);
    }

    plans.push({ shot, items, copiedNames: [], failedNames: [] });
  }
  return plans;
}

async function createExportDir(destinationRoot, baseName) {
  for (let n = 1; n <= MAX_FOLDER_ATTEMPTS; n += 1) {
    const name = n === 1 ? baseName : `${baseName}_${n}`;
    const dir = path.join(destinationRoot, name);
    try {
      await fsp.mkdir(dir);
      return { dir, name };
    } catch (err) {
      if (err && err.code === 'EEXIST') continue;
      throw new SorterError('EXPORT_DIR_FAILED');
    }
  }
  throw new SorterError('EXPORT_DIR_FAILED');
}

/**
 * Copia non distruttiva: COPYFILE_EXCL non sovrascrive mai, la dimensione della copia viene
 * verificata e i timestamp originali vengono preservati. Il file sorgente non viene toccato.
 */
async function copyOne(src, dest) {
  const srcStat = await fsp.stat(src);
  await fsp.copyFile(src, dest, fsConstants.COPYFILE_EXCL | fsConstants.COPYFILE_FICLONE);

  const destStat = await fsp.stat(dest);
  if (destStat.size !== srcStat.size) {
    // La copia e' stata creata da noi (EXCL): si puo' rimuovere senza rischi per gli originali.
    await fsp.rm(dest, { force: true }).catch(() => {});
    throw new SorterError('COPY_SIZE_MISMATCH');
  }
  try {
    await fsp.utimes(dest, srcStat.atime, srcStat.mtime);
  } catch {
    // Alcuni file system non consentono di impostare i timestamp: la copia resta valida.
  }
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatLocal(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function buildNotesText(reconciliation, plans) {
  const lines = [];
  const notesCount = plans.filter((p) => p.shot.note.length > 0).length;
  const received = reconciliation.exportedAt ? new Date(reconciliation.exportedAt) : null;

  lines.push('NOTE DI RITOCCO');
  lines.push('===============');
  lines.push(`Progetto: ${reconciliation.title || '(senza titolo)'}`);
  lines.push(`Cliente: ${reconciliation.clientName || '(non indicato)'}`);
  lines.push(`Selezione ricevuta: ${received && !Number.isNaN(received.getTime()) ? formatLocal(received) : '(data non disponibile)'}`);
  lines.push(`Esportazione: ${formatLocal(new Date())}`);
  lines.push(`Scatti selezionati: ${reconciliation.matched.length}`);
  lines.push(`Scatti con note di ritocco: ${notesCount}`);
  lines.push('');

  reconciliation.matched.forEach((shot, index) => {
    const plan = plans.find((p) => p.shot === shot);
    const copied = plan ? plan.copiedNames : [];
    lines.push(`${index + 1}. ${shot.displayName}`);
    lines.push(`   File: ${copied.length > 0 ? copied.join(', ') : '(nessun file copiato)'}`);
    if (plan && plan.failedNames.length > 0) {
      lines.push(`   Copia non riuscita: ${plan.failedNames.join(', ')}`);
    }
    if (shot.missingFiles.length > 0) {
      lines.push(`   File mancanti (non copiati): ${shot.missingFiles.join(', ')}`);
    }
    if (shot.note) {
      const noteLines = shot.note.split('\n');
      lines.push(`   Nota: ${noteLines[0]}`);
      for (const extra of noteLines.slice(1)) lines.push(`         ${extra}`);
    }
    lines.push('');
  });

  // CRLF e BOM UTF-8: il file si apre correttamente anche nel Blocco Note di Windows.
  return `\uFEFF${lines.join('\r\n')}`;
}

/**
 * Esporta (solo copiando) i file originali selezionati.
 * collisionsRenamed = numero di file copiati con un nome diverso dall'originale per evitare collisioni.
 *
 * @param {{ reconciliation: object, destinationRoot: string, mode?: 'flat' | 'by-type', folderName?: string }} options
 */
async function exportSelectedFiles({ reconciliation, destinationRoot, mode = 'flat', folderName } = {}) {
  const startedAt = Date.now();

  if (!reconciliation || !Array.isArray(reconciliation.matched)) {
    throw new SorterError('INVALID_RECONCILIATION');
  }
  if (!MODES.has(mode)) {
    throw new SorterError('INVALID_MODE');
  }

  await assertDestination(destinationRoot, reconciliation.matched);

  const plans = planCopies(reconciliation.matched, mode);
  const itemCount = plans.reduce((sum, p) => sum + p.items.length, 0);
  if (itemCount === 0) {
    throw new SorterError('NOTHING_TO_COPY');
  }

  const defaultName = reconciliation.title ? `Selezione_${reconciliation.title}` : 'Selezione';
  const baseName = sanitizeFileName(typeof folderName === 'string' && folderName.trim() ? folderName : defaultName);
  const exportDir = await createExportDir(destinationRoot, baseName);

  const createdSubdirs = new Set();
  const errors = [];
  let copiedFiles = 0;
  let renamedFiles = 0;
  let renamedShots = 0;

  for (const plan of plans) {
    let shotRenamed = false;
    for (const item of plan.items) {
      const targetDir = item.subdir ? path.join(exportDir.dir, item.subdir) : exportDir.dir;
      try {
        if (item.subdir && !createdSubdirs.has(item.subdir)) {
          await fsp.mkdir(targetDir, { recursive: true });
          createdSubdirs.add(item.subdir);
        }
        await copyOne(item.file.absPath, path.join(targetDir, item.destName));
        copiedFiles += 1;
        plan.copiedNames.push(item.destName);
        const originalName = sanitizeFileName(item.file.name, { fallback: 'file', maxLength: MAX_FILE_NAME });
        if (item.destName !== originalName) {
          renamedFiles += 1;
          shotRenamed = true;
        }
      } catch (err) {
        plan.failedNames.push(item.file.name);
        errors.push({ displayName: plan.shot.displayName, code: codeOf(err) });
      }
    }
    if (shotRenamed) renamedShots += 1;
  }

  let notesWritten = false;
  try {
    await fsp.writeFile(path.join(exportDir.dir, NOTES_FILE), buildNotesText(reconciliation, plans), {
      encoding: 'utf8',
      flag: 'wx'
    });
    notesWritten = true;
  } catch {
    notesWritten = false;
  }

  return {
    copiedFiles,
    skippedMissing: reconciliation.matched.reduce((sum, m) => sum + m.missingFiles.length, 0),
    collisionsRenamed: renamedFiles,
    renamedShots,
    failedFiles: errors.length,
    errors,
    notesCount: reconciliation.matched.filter((m) => m.note && m.note.length > 0).length,
    notesWritten,
    exportFolderName: exportDir.name,
    durationMs: Date.now() - startedAt
  };
}

module.exports = { exportSelectedFiles, sanitizeFileName, SorterError, NOTES_FILE };