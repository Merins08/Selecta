'use strict';

const path = require('node:path');
const fsp = require('node:fs/promises');
const sharp = require('sharp');

const FIXTURES_ROOT = path.join(__dirname, 'fixtures');

/* ---------- Generatori di contenuto ---------- */

/**
 * SVG di una "foto" sintetica: gradiente, cerchio, linea d'orizzonte e un quadrato rosso
 * nell'angolo in alto a sinistra dei pixel memorizzati. Con `arrowLeft` aggiunge un triangolo
 * che punta a sinistra nei pixel memorizzati: con EXIF orientation 6 un lettore corretto
 * lo mostra rivolto verso l'alto.
 */
function buildPhotoSvg({ width, height, colorA, colorB, accent, arrowLeft = false }) {
  const cx = width / 2;
  const cy = height / 2;
  const r = Math.round(Math.min(width, height) * 0.22);
  const arrow = arrowLeft
    ? `<polygon points="${cx - r * 1.4},${cy} ${cx + r * 0.6},${cy - r} ${cx + r * 0.6},${cy + r}" fill="#ffffff" fill-opacity="0.92"/>`
    : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="${colorA}"/>
      <stop offset="1" stop-color="${colorB}"/>
    </linearGradient>
  </defs>
  <rect width="${width}" height="${height}" fill="url(#g)"/>
  <rect x="0" y="${Math.round(height * 0.68)}" width="${width}" height="4" fill="#ffffff" fill-opacity="0.35"/>
  <circle cx="${cx}" cy="${cy}" r="${r}" fill="${accent}" fill-opacity="0.85"/>
  ${arrow}
  <rect x="24" y="24" width="72" height="72" fill="#e11d48"/>
</svg>`;
}

function buildLogoSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="120" viewBox="0 0 400 120">
  <rect x="4" y="4" width="392" height="112" rx="22" ry="22" fill="#0f172a" fill-opacity="0.55" stroke="#ffffff" stroke-opacity="0.9" stroke-width="4"/>
  <path d="M70 20 A40 40 0 0 0 70 100 A56 56 0 0 1 70 20 Z" fill="#ffffff"/>
  <rect x="140" y="34" width="210" height="14" rx="7" fill="#ffffff"/>
  <rect x="140" y="58" width="160" height="14" rx="7" fill="#ffffff" fill-opacity="0.85"/>
  <rect x="140" y="82" width="110" height="14" rx="7" fill="#ffffff" fill-opacity="0.7"/>
</svg>`;
}

function mockRawBuffer(tag, size = 64 * 1024) {
  const header = Buffer.from(`SELECTA-MOCK-RAW:${tag}\n`, 'utf8');
  const body = Buffer.alloc(size - header.length);
  for (let i = 0; i < body.length; i += 1) {
    body[i] = (i * 31 + tag.length) & 0xff;
  }
  return Buffer.concat([header, body]);
}

function buildXmp(rating, label) {
  return `<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="Selecta Fixture">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmp:Rating="${rating}" xmp:Label="${label}"/>
  </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>
`;
}

/* ---------- Scrittura file ---------- */

async function writeJpeg(filePath, svg, orientation) {
  let pipeline = sharp(Buffer.from(svg)).jpeg({ quality: 88 });
  if (orientation) {
    pipeline = pipeline.withMetadata({ orientation });
  }
  await pipeline.toFile(filePath);
}

async function resetFixturesDir() {
  // Guardia di sicurezza: si cancella solo ed esclusivamente tests/fixtures.
  if (path.basename(FIXTURES_ROOT) !== 'fixtures' || path.dirname(FIXTURES_ROOT) !== __dirname) {
    throw new Error('FIXTURES_PATH_GUARD');
  }
  await fsp.rm(FIXTURES_ROOT, { recursive: true, force: true });
  await fsp.mkdir(FIXTURES_ROOT, { recursive: true });
}

async function listFiles(dir, base = dir) {
  const out = [];
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await listFiles(full, base)));
    } else {
      const st = await fsp.stat(full);
      out.push({ rel: path.relative(base, full), size: st.size });
    }
  }
  return out;
}

/* ---------- Main ---------- */

async function main() {
  await resetFixturesDir();

  const cardA = path.join(FIXTURES_ROOT, 'Card_A', 'DCIM', '100CANON');
  const cardB = path.join(FIXTURES_ROOT, 'Card_B', 'DCIM', '101CANON');
  await fsp.mkdir(cardA, { recursive: true });
  await fsp.mkdir(cardB, { recursive: true });

  // Card_A: coppia RAW+JPG con sidecar stem.xmp
  await writeJpeg(
    path.join(cardA, 'IMG_0001.JPG'),
    buildPhotoSvg({ width: 1600, height: 1066, colorA: '#f59e0b', colorB: '#b45309', accent: '#fde68a' })
  );
  await fsp.writeFile(path.join(cardA, 'IMG_0001.CR3'), mockRawBuffer('IMG_0001_CR3'));
  await fsp.writeFile(path.join(cardA, 'IMG_0001.xmp'), buildXmp(3, 'Red'), 'utf8');

  // Card_A: scatto verticale. I pixel memorizzati sono 1600x1066 con EXIF Orientation=6,
  // come farebbe una fotocamera: dopo la rotazione corretta l'immagine e' 1066x1600.
  // Il nome JPG e' in forma NFD (come su macOS) e lo sidecar in NFC: lo scanner deve
  // normalizzare entrambi in NFC per raggrupparli. Lo sidecar usa la forma stem.EXT.xmp
  // con estensione in maiuscolo, diversa dal JPG in minuscolo.
  const portraitName = 'Caffè_Revì & Co';
  await writeJpeg(
    path.join(cardA, `${portraitName.normalize('NFD')}.jpg`),
    buildPhotoSvg({
      width: 1600,
      height: 1066,
      colorA: '#10b981',
      colorB: '#047857',
      accent: '#a7f3d0',
      arrowLeft: true
    }),
    6
  );
  await fsp.writeFile(path.join(cardA, `${portraitName.normalize('NFC')}.JPG.xmp`), buildXmp(5, 'Green'), 'utf8');

  // Card_B: stesso nome file di Card_A, colore diverso (test anti-collisione multi-scheda)
  await writeJpeg(
    path.join(cardB, 'IMG_0001.JPG'),
    buildPhotoSvg({ width: 1600, height: 1066, colorA: '#3b82f6', colorB: '#1e3a8a', accent: '#bfdbfe' })
  );

  // Card_B: solo RAW, senza JPG accoppiato (richiede la preview incorporata)
  await fsp.writeFile(path.join(cardB, 'RAW_ONLY_002.NEF'), mockRawBuffer('RAW_ONLY_002_NEF'));
  await fsp.writeFile(path.join(cardB, 'RAW_ONLY_002.xmp'), buildXmp(2, 'Blue'), 'utf8');

  // Logo trasparente per il watermark
  await sharp(Buffer.from(buildLogoSvg())).png().toFile(path.join(FIXTURES_ROOT, 'logo_agency.png'));

  /* ---------- Verifiche ---------- */
  const failures = [];
  const expectEqual = (name, actual, expected) => {
    if (actual !== expected) failures.push(`${name}: atteso ${expected}, trovato ${actual}`);
  };

  const landscape = await sharp(path.join(cardA, 'IMG_0001.JPG')).metadata();
  expectEqual('Card_A/IMG_0001.JPG larghezza', landscape.width, 1600);
  expectEqual('Card_A/IMG_0001.JPG altezza', landscape.height, 1066);

  const portrait = await sharp(path.join(cardA, `${portraitName.normalize('NFD')}.jpg`)).metadata();
  expectEqual('Caffe larghezza memorizzata', portrait.width, 1600);
  expectEqual('Caffe altezza memorizzata', portrait.height, 1066);
  expectEqual('Caffe EXIF orientation', portrait.orientation, 6);

  const rotated = await sharp(path.join(cardA, `${portraitName.normalize('NFD')}.jpg`)).rotate().toBuffer({ resolveWithObject: true });
  expectEqual('Caffe larghezza dopo rotate()', rotated.info.width, 1066);
  expectEqual('Caffe altezza dopo rotate()', rotated.info.height, 1600);

  const other = await sharp(path.join(cardB, 'IMG_0001.JPG')).metadata();
  expectEqual('Card_B/IMG_0001.JPG larghezza', other.width, 1600);

  const logo = await sharp(path.join(FIXTURES_ROOT, 'logo_agency.png')).metadata();
  expectEqual('logo larghezza', logo.width, 400);
  expectEqual('logo altezza', logo.height, 120);
  expectEqual('logo canale alpha', logo.hasAlpha, true);

  const files = await listFiles(FIXTURES_ROOT);
  console.log('Fixture generate in tests/fixtures:\n');
  for (const f of files) {
    console.log(`  ${f.rel}  (${f.size} byte)`);
  }
  console.log(`\nTotale file: ${files.length}`);

  if (failures.length > 0) {
    console.error('\nVERIFICHE FALLITE:');
    for (const f of failures) console.error(`  - ${f}`);
    process.exitCode = 1;
  } else {
    console.log('Tutte le verifiche sulle immagini sono passate.');
  }
}

main().catch((err) => {
  console.error(`Generazione fixture fallita: ${err && err.message ? err.message : err}`);
  process.exitCode = 1;
});