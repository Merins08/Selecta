'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { LicenseManager } = require('../src/main/licenseManager');
const { generateKeyPairFiles, issueLicenseCode } = require('../tools/generateLicense');

const DAY_MS = 24 * 60 * 60 * 1000;

async function createContext(t) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'selecta-license-test-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const keysDir = path.join(dir, 'keys');
  const keys = await generateKeyPairFiles({ keysDir });
  let now = Date.parse('2026-01-01T12:00:00.000Z');
  const manager = new LicenseManager({
    userDataPath: path.join(dir, 'user-data'),
    publicKey: keys.publicKey,
    now: () => now
  });
  return {
    dir,
    keys,
    manager,
    setNow(value) {
      now = value;
    },
    issue(days, options = {}) {
      return issueLicenseCode({
        privateKeyPath: keys.privateKeyPath,
        licensee: options.licensee || 'Studio Rossi',
        days,
        type: options.type || 'annual',
        issuedAt: new Date(now)
      });
    }
  };
}

test('emette, attiva e cifra lo stato locale della licenza', async (t) => {
  const ctx = await createContext(t);
  assert.equal((await ctx.manager.getLicenseStatus()).status, 'unlicensed');

  const code = await ctx.issue(365);
  assert.match(code, /^SLCT-[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  const status = await ctx.manager.activateLicenseCode(code);
  assert.equal(status.status, 'active');
  assert.equal(status.canGenerateGallery, true);

  const encrypted = await fsp.readFile(path.join(ctx.dir, 'user-data', 'license.dat'), 'utf8');
  assert.ok(!encrypted.includes('Studio Rossi'));
  assert.ok(!encrypted.includes(code));
  assert.ok(!encrypted.includes('redeemedCodes'));
  assert.equal(JSON.parse(encrypted).iv.length, 16);
  assert.equal(Buffer.from(JSON.parse(encrypted).tag, 'base64').length, 16);
  assert.equal((await ctx.manager.getLicenseStatus()).status, 'active');
});

test('rinnovo anticipato somma i giorni e impedisce il riutilizzo del codice', async (t) => {
  const ctx = await createContext(t);
  const first = await ctx.issue(30);
  const initial = await ctx.manager.activateLicenseCode(first);
  const firstExpiry = Date.parse(initial.expiresAt);

  ctx.setNow(Date.parse('2026-01-06T12:00:00.000Z'));
  const renewal = await ctx.issue(20);
  const extended = await ctx.manager.activateLicenseCode(renewal);
  assert.equal(Date.parse(extended.expiresAt), firstExpiry + 20 * DAY_MS);
  await assert.rejects(ctx.manager.activateLicenseCode(renewal), { code: 'CODE_ALREADY_REDEEMED' });
});

test('rifiuta codici alterati e codici firmati da un’altra chiave', async (t) => {
  const ctx = await createContext(t);
  const original = await ctx.issue(10);
  const [prefix, encoded] = original.slice('SLCT-'.length).split('.');
  const payload = JSON.parse(Buffer.from(prefix, 'base64url').toString('utf8'));
  payload.licensee = 'Studio Alterato';
  const altered = `SLCT-${Buffer.from(JSON.stringify(payload)).toString('base64url')}.${encoded}`;
  await assert.rejects(ctx.manager.activateLicenseCode(altered), { code: 'INVALID_LICENSE_CODE' });

  const otherKeys = crypto.generateKeyPairSync('ed25519');
  const otherKeyPath = path.join(ctx.dir, 'other-private.pem');
  await fsp.writeFile(otherKeyPath, otherKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }));
  const foreignCode = await issueLicenseCode({
    privateKeyPath: otherKeyPath,
    licensee: 'Studio Rossi',
    days: 10,
    type: 'annual'
  });
  await assert.rejects(ctx.manager.activateLicenseCode(foreignCode), { code: 'INVALID_LICENSE_CODE' });
});

test('calcola scadenza prossima, tolleranza e blocco dopo sette giorni', async (t) => {
  const ctx = await createContext(t);
  await ctx.manager.activateLicenseCode(await ctx.issue(40));

  ctx.setNow(Date.parse('2026-01-11T12:00:00.000Z'));
  const expiring = await ctx.manager.getLicenseStatus();
  assert.equal(expiring.status, 'expiring_soon');
  assert.equal(expiring.daysRemaining, 30);
  assert.equal(expiring.showRenewalReminder, true);

  ctx.setNow(Date.parse('2026-02-13T12:00:00.000Z'));
  const grace = await ctx.manager.getLicenseStatus();
  assert.equal(grace.status, 'grace_period');
  assert.equal(grace.canGenerateGallery, true);

  ctx.setNow(Date.parse('2026-02-19T12:00:00.000Z'));
  const expired = await ctx.manager.getLicenseStatus();
  assert.equal(expired.status, 'expired');
  assert.equal(expired.canGenerateGallery, false);
});

test('rileva dati manomessi e rollback dell’orologio', async (t) => {
  const ctx = await createContext(t);
  await ctx.manager.activateLicenseCode(await ctx.issue(365));

  ctx.setNow(Date.parse('2025-12-30T00:00:00.000Z'));
  const rollback = await ctx.manager.getLicenseStatus();
  assert.equal(rollback.status, 'clock_rollback');
  assert.equal(rollback.canGenerateGallery, false);

  await fsp.writeFile(path.join(ctx.dir, 'user-data', 'license.dat'), '{"data":"manomesso"}');
  const tampered = await ctx.manager.getLicenseStatus();
  assert.equal(tampered.status, 'tampered');
  assert.equal(tampered.canGenerateGallery, false);
});

test('rifiuta una coppia chiavi generata sopra file già esistenti', async (t) => {
  const ctx = await createContext(t);
  await assert.rejects(generateKeyPairFiles({ keysDir: path.dirname(ctx.keys.privateKeyPath) }), /esiste già/);
});

test('non accetta codici finché la chiave pubblica dell’app non è configurata', async (t) => {
  const ctx = await createContext(t);
  const manager = new LicenseManager({
    userDataPath: path.join(ctx.dir, 'without-public-key'),
    publicKey: null,
    now: () => Date.parse('2026-01-01T12:00:00.000Z')
  });
  await assert.rejects(manager.activateLicenseCode(await ctx.issue(30)), { code: 'LICENSE_KEY_NOT_CONFIGURED' });
});
