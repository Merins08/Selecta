'use strict';

const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const path = require('node:path');

const DEFAULT_KEYS_DIR = path.join(__dirname, '..', 'keys');
const LICENSE_TYPES = new Set(['annual', 'trial', 'perpetual']);

async function generateKeyPairFiles(options = {}) {
  const keysDir = options.keysDir || DEFAULT_KEYS_DIR;
  const privateKeyPath = path.join(keysDir, 'private.pem');
  const publicKeyPath = path.join(keysDir, 'public.pem');
  await fsp.mkdir(keysDir, { recursive: true });
  try {
    await Promise.all([fsp.access(privateKeyPath), fsp.access(publicKeyPath)]);
    throw new Error('La coppia di chiavi esiste già; non verrà sovrascritta.');
  } catch (err) {
    if (err && err.message.includes('esiste già')) throw err;
    if (err && err.code !== 'ENOENT') throw err;
  }

  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' });
  await fsp.writeFile(privateKeyPath, privatePem, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  try {
    await fsp.writeFile(publicKeyPath, publicPem, { encoding: 'utf8', mode: 0o644, flag: 'wx' });
  } catch (err) {
    await fsp.rm(privateKeyPath, { force: true });
    throw err;
  }
  return { privateKeyPath, publicKeyPath, publicKey: publicPem };
}

async function issueLicenseCode(options = {}) {
  const licensee = typeof options.licensee === 'string' ? options.licensee.trim() : '';
  const days = Number(options.days);
  const type = options.type || 'annual';
  const privateKeyPath = options.privateKeyPath || path.join(DEFAULT_KEYS_DIR, 'private.pem');
  if (!licensee || licensee.length > 200) throw new TypeError('Indica un nome licenziatario da 1 a 200 caratteri.');
  if (!Number.isSafeInteger(days) || days < 0 || days > 36500 || (type !== 'perpetual' && days < 1)) {
    throw new TypeError('I giorni devono essere un intero positivo (perpetual accetta anche 0).');
  }
  if (!LICENSE_TYPES.has(type)) throw new TypeError('Il tipo deve essere annual, trial o perpetual.');

  const payload = {
    v: 1,
    codeId: crypto.randomUUID(),
    licensee,
    days,
    type,
    issuedAt: (options.issuedAt || new Date()).toISOString()
  };
  const payloadBytes = Buffer.from(JSON.stringify(payload), 'utf8');
  const privateKey = await fsp.readFile(privateKeyPath, 'utf8');
  const signature = crypto.sign(null, payloadBytes, privateKey);
  return `SLCT-${payloadBytes.toString('base64url')}.${signature.toString('base64url')}`;
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--init-keys') options.initKeys = true;
    else if (['--days', '--licensee', '--type'].includes(arg)) {
      if (i + 1 >= argv.length) throw new Error(`Valore mancante per ${arg}`);
      options[arg.slice(2)] = argv[++i];
    } else {
      throw new Error(`Argomento non riconosciuto: ${arg}`);
    }
  }
  return options;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.initKeys) {
    const result = await generateKeyPairFiles();
    console.log(`Coppia Ed25519 creata. Chiave privata: ${result.privateKeyPath}`);
    console.log('Incolla questa chiave pubblica in src/main/licenseManager.js:');
    console.log(result.publicKey);
    return;
  }
  if (args.days === undefined || !args.licensee) {
    throw new Error('Uso: node tools/generateLicense.js --days 365 --licensee "Studio Rossi" [--type annual|trial|perpetual]');
  }
  const code = await issueLicenseCode({
    days: Number(args.days),
    licensee: args.licensee,
    type: args.type || 'annual'
  });
  console.log(code);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}

module.exports = { generateKeyPairFiles, issueLicenseCode };
