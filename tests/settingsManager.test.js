'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fsp = require('node:fs/promises');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const sharp = require('sharp');
const { SettingsManager, SETTINGS_FILE, LOGO_FILE } = require('../src/main/settingsManager');

const execFileAsync = promisify(execFile);
const FIXTURES = path.join(__dirname, 'fixtures');
const LOGO_PATH = path.join(FIXTURES, 'logo_agency.png');
const XMP_PATH = path.join(FIXTURES, 'Card_A', 'DCIM', '100CANON', 'IMG_0001.xmp');
const tempDirs = [];

async function makeBase() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'selecta-settings-'));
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

function recentEntry(n, extra = {}) {
  return {
    projectId: `project-${n}`,
    title: `Progetto ${n}`,
    createdAt: '2026-11-28T10:00:00.000Z',
    shotCount: n,
    outputPath: path.join(os.tmpdir(), `selecta-out-${n}`),
    ...extra
  };
}

before(async () => {
  if (!(await exists(LOGO_PATH)) || !(await exists(XMP_PATH))) {
    await execFileAsync(process.execPath, [path.join(__dirname, 'generateFixtures.js')]);
  }
});

after(async () => {
  for (const dir of tempDirs) {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('1. default al primo avvio e salvataggio/lettura atomica delle modifiche', async () => {
  const base = await makeBase();
  const manager = new SettingsManager(base);

  const first = await manager.get();
  assert.deepEqual(first, {
    version: 1,
    studioName: '',
    defaultSoftLimit: 0,
    watermarkEnabled: true,
    watermarkOpacity: 0.35,
    hasStudioLogo: false,
    defaultSortMode: 'by-type',
    recentProjects: []
  });
  assert.ok(await exists(path.join(base, SETTINGS_FILE)), 'il file dei default deve essere creato');

  const updated = await manager.update({
    studioName: '  Moon Studio  ',
    defaultSoftLimit: 25.9,
    watermarkEnabled: false,
    defaultSortMode: 'flat',
    recentProjects: [recentEntry(1)],
    sconosciuto: 'ignorato'
  });
  assert.equal(updated.studioName, 'Moon Studio');
  assert.equal(updated.defaultSoftLimit, 25);
  assert.equal(updated.watermarkEnabled, false);
  assert.equal(updated.defaultSortMode, 'flat');
  assert.ok(!('recentProjects' in updated), 'i percorsi non devono uscire verso il renderer');
  assert.ok(!('sconosciuto' in updated));

  // Una nuova istanza rilegge dal disco gli stessi valori; i recenti non sono modificabili con update()
  const reread = await new SettingsManager(base).get();
  assert.equal(reread.studioName, 'Moon Studio');
  assert.equal(reread.defaultSoftLimit, 25);
  assert.equal(reread.watermarkEnabled, false);
  assert.equal(reread.defaultSortMode, 'flat');
  assert.deepEqual(reread.recentProjects, []);

  // Scrittura atomica: nessun .tmp residuo
  assert.deepEqual((await fsp.readdir(base)).sort(), [SETTINGS_FILE]);

  await assert.rejects(() => manager.update({ defaultSortMode: 'zip' }), { code: 'INVALID_SETTINGS' });
  await assert.rejects(() => manager.update({ studioName: 42 }), { code: 'INVALID_SETTINGS' });
  await assert.rejects(() => manager.update({ watermarkEnabled: 'si' }), { code: 'INVALID_SETTINGS' });
  await assert.rejects(() => manager.update(null), { code: 'INVALID_SETTINGS' });
});

test('1b. file corrotto: si riparte dai default e il vecchio file viene conservato', async () => {
  const base = await makeBase();
  await fsp.writeFile(path.join(base, SETTINGS_FILE), '{ non e json');

  const settings = await new SettingsManager(base).get();
  assert.equal(settings.watermarkOpacity, 0.35);
  assert.ok(await exists(path.join(base, `${SETTINGS_FILE}.corrupt`)));
  assert.ok(JSON.parse(await fsp.readFile(path.join(base, SETTINGS_FILE), 'utf8')).version === 1);
});

test('2. opacita del watermark sempre tra 0.10 e 0.80', async () => {
  const manager = new SettingsManager(await makeBase());

  assert.equal((await manager.update({ watermarkOpacity: 0.01 })).watermarkOpacity, 0.1);
  assert.equal((await manager.update({ watermarkOpacity: 0.99 })).watermarkOpacity, 0.8);
  assert.equal((await manager.update({ watermarkOpacity: 0.5 })).watermarkOpacity, 0.5);
  assert.equal((await manager.update({ watermarkOpacity: -3 })).watermarkOpacity, 0.1);
  assert.equal((await manager.update({ watermarkOpacity: 7 })).watermarkOpacity, 0.8);
  await assert.rejects(() => manager.update({ watermarkOpacity: Number.NaN }), { code: 'INVALID_SETTINGS' });
  await assert.rejects(() => manager.update({ watermarkOpacity: '0.5' }), { code: 'INVALID_SETTINGS' });

  // Il clamp vale anche per un file modificato a mano
  const base = await makeBase();
  await fsp.writeFile(path.join(base, SETTINGS_FILE), JSON.stringify({ watermarkOpacity: 0.99, defaultSoftLimit: -5 }));
  const loaded = await new SettingsManager(base).get();
  assert.equal(loaded.watermarkOpacity, 0.8);
  assert.equal(loaded.defaultSoftLimit, 0);
});

test('3. logo: salvataggio e validazione del PNG, rifiuto di file non immagine', async () => {
  const base = await makeBase();
  const manager = new SettingsManager(base);
  const logo = await fsp.readFile(LOGO_PATH);

  // Rifiuti: XMP, byte casuali, buffer vuoto
  await assert.rejects(() => manager.setLogo(await_xmp()), { code: 'LOGO_INVALID' });
  await assert.rejects(() => manager.setLogo(Buffer.from('non sono un\'immagine')), { code: 'LOGO_INVALID' });
  await assert.rejects(() => manager.setLogo(Buffer.alloc(0)), { code: 'LOGO_INVALID' });
  assert.equal((await manager.get()).hasStudioLogo, false);
  assert.ok(!(await exists(path.join(base, 'assets', LOGO_FILE))));

  // Il rifiuto dell'XMP e' verificato anche con il contenuto reale del file
  const xmp = await fsp.readFile(XMP_PATH);
  await assert.rejects(() => manager.setLogo(xmp), { code: 'LOGO_INVALID' });

  const saved = await manager.setLogo(logo);
  assert.equal(saved.hasStudioLogo, true);
  assert.ok(!('recentProjects' in saved));

  const logoFile = path.join(base, 'assets', LOGO_FILE);
  const meta = await sharp(logoFile).metadata();
  assert.equal(meta.format, 'png');
  assert.equal(meta.width, 400);
  assert.equal(meta.height, 120);
  assert.equal(meta.hasAlpha, true);
  assert.deepEqual(await fsp.readdir(path.join(base, 'assets')), [LOGO_FILE]);

  const buffer = await manager.getLogoBuffer();
  assert.ok(Buffer.isBuffer(buffer) && buffer.length > 0);

  const dataUrl = await manager.getLogoPreviewDataUrl();
  assert.match(dataUrl, /^data:image\/png;base64,/);
  const previewMeta = await sharp(Buffer.from(dataUrl.split(',')[1], 'base64')).metadata();
  assert.equal(previewMeta.width, 300);
  assert.equal(previewMeta.height, 90);

  // Persistenza: una nuova istanza vede il logo
  assert.equal((await new SettingsManager(base).get()).hasStudioLogo, true);

  // Un JPEG valido viene accettato e convertito in PNG
  const jpeg = await sharp({ create: { width: 50, height: 20, channels: 3, background: '#336699' } }).jpeg().toBuffer();
  await manager.setLogo(jpeg);
  assert.equal((await sharp(logoFile).metadata()).format, 'png');

  // Rimozione
  const removed = await manager.removeLogo();
  assert.equal(removed.hasStudioLogo, false);
  assert.ok(!(await exists(logoFile)));
  assert.equal(await manager.getLogoBuffer(), null);
  assert.equal(await manager.getLogoPreviewDataUrl(), null);
});

/** Contenuto XMP minimo, usato quando serve un buffer non immagine senza leggere il file. */
function await_xmp() {
  return Buffer.from('<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"></x:xmpmeta>');
}

test('3b. se il file del logo sparisce, il flag viene corretto', async () => {
  const base = await makeBase();
  const manager = new SettingsManager(base);
  await manager.setLogo(await fsp.readFile(LOGO_PATH));
  await fsp.rm(path.join(base, 'assets', LOGO_FILE));

  assert.equal(await manager.getLogoBuffer(), null);
  assert.equal((await manager.get()).hasStudioLogo, false);
});

test('4. progetti recenti: deduplica per projectId e massimo 10', async () => {
  const base = await makeBase();
  const manager = new SettingsManager(base);

  for (let n = 1; n <= 12; n += 1) {
    await manager.addRecentProject(recentEntry(n));
  }
  let recent = await manager.getRecentProjects();
  assert.equal(recent.length, 10);
  assert.deepEqual(
    recent.map((p) => p.projectId),
    ['project-12', 'project-11', 'project-10', 'project-9', 'project-8', 'project-7', 'project-6', 'project-5', 'project-4', 'project-3']
  );

  // Riaggiungere un progetto esistente lo porta in cima, aggiornato e senza duplicati
  await manager.addRecentProject(recentEntry(5, { title: 'Titolo aggiornato', shotCount: 99 }));
  recent = await manager.getRecentProjects();
  assert.equal(recent.length, 10);
  assert.equal(recent[0].projectId, 'project-5');
  assert.equal(recent[0].title, 'Titolo aggiornato');
  assert.equal(recent[0].shotCount, 99);
  assert.equal(recent.filter((p) => p.projectId === 'project-5').length, 1);

  // Persistenza su disco, con outputPath assoluto
  const reread = await new SettingsManager(base).getRecentProjects();
  assert.deepEqual(reread, recent);
  assert.ok(reread.every((p) => path.isAbsolute(p.outputPath)));

  // Voci non valide
  await assert.rejects(() => manager.addRecentProject(recentEntry(1, { outputPath: 'relativo/cartella' })), {
    code: 'INVALID_SETTINGS'
  });
  await assert.rejects(() => manager.addRecentProject(recentEntry(1, { projectId: '' })), { code: 'INVALID_SETTINGS' });
  await assert.rejects(() => manager.addRecentProject(null), { code: 'INVALID_SETTINGS' });
});

test('4b. scritture concorrenti: la coda evita file corrotti e perdite', async () => {
  const base = await makeBase();
  const manager = new SettingsManager(base);

  await Promise.all([
    ...Array.from({ length: 20 }, (_, n) => manager.addRecentProject(recentEntry(n))),
    manager.update({ studioName: 'Studio Concorrente' }),
    manager.update({ defaultSoftLimit: 40 })
  ]);

  const settings = await new SettingsManager(base).get();
  assert.equal(settings.studioName, 'Studio Concorrente');
  assert.equal(settings.defaultSoftLimit, 40);
  assert.equal(settings.recentProjects.length, 10);
  assert.deepEqual(
    settings.recentProjects.map((p) => p.projectId),
    Array.from({ length: 10 }, (_, i) => `project-${19 - i}`)
  );
  assert.deepEqual((await fsp.readdir(base)).sort(), [SETTINGS_FILE]);
});