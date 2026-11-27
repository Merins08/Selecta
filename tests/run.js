'use strict';

const path = require('node:path');
const fsp = require('node:fs/promises');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

/**
 * Esegue tutti i tests/*.test.js con il runner nativo di Node, in modo identico su
 * Windows, macOS e Linux e senza dipendere dall'espansione dei glob della shell.
 * Genera le fixture una sola volta prima di avviare i file di test (che girano in parallelo).
 */
async function main() {
  try {
    await fsp.access(path.join(__dirname, 'fixtures', 'Card_B', 'DCIM', '101CANON', 'RAW_ONLY_002.NEF'));
  } catch {
    await execFileAsync(process.execPath, [path.join(__dirname, 'generateFixtures.js')]);
  }

  const entries = await fsp.readdir(__dirname);
  const files = entries
    .filter((name) => name.endsWith('.test.js'))
    .sort()
    .map((name) => path.join(__dirname, name));

  if (files.length === 0) {
    console.error('Nessun file *.test.js trovato in tests/');
    process.exitCode = 1;
    return;
  }

  const extraArgs = process.argv.slice(2);
  const child = spawn(process.execPath, ['--test', ...extraArgs, ...files], { stdio: 'inherit' });
  child.on('exit', (code, signal) => {
    process.exitCode = code !== null ? code : signal ? 1 : 0;
  });
}

main().catch((err) => {
  console.error(`Esecuzione test fallita: ${err && err.message ? err.message : err}`);
  process.exitCode = 1;
});