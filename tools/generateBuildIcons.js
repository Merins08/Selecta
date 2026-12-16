'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const sharp = require('sharp');

const DEFAULT_OUT_DIR = path.resolve(__dirname, '..', 'build');
const ICO_SIZES = [256, 64, 48, 32, 16];

function createIconSvg(size) {
  const stroke = Math.max(2, Math.round(size * 0.045));
  const pad = Math.round(size * 0.14);
  const corner = Math.round(size * 0.16);
  const inner = size - pad * 2;
  const r = Math.round(size * 0.22);

  return Buffer.from(`
    <svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
      <rect x="0" y="0" width="${size}" height="${size}" rx="${r}" fill="#111215"/>
      <rect x="${pad}" y="${pad}" width="${inner}" height="${inner}" rx="${Math.round(r * 0.6)}"
            fill="none" stroke="#3b82f6" stroke-width="${stroke}"/>
      <circle cx="${size / 2}" cy="${size / 2}" r="${Math.round(size * 0.17)}"
              fill="none" stroke="#f4f4f5" stroke-width="${stroke}"/>
      <circle cx="${size - pad - corner}" cy="${pad + corner}" r="${Math.max(2, Math.round(size * 0.035))}"
              fill="#10b981"/>
    </svg>
  `);
}

function buildIcoBuffer(pngBuffersWithSizes) {
  const count = pngBuffersWithSizes.length;
  const headerSize = 6 + count * 16;
  const header = Buffer.alloc(headerSize);

  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(count, 4);

  let offset = headerSize;
  pngBuffersWithSizes.forEach(({ size, buffer }, index) => {
    const entryOffset = 6 + index * 16;
    header.writeUInt8(size >= 256 ? 0 : size, entryOffset);
    header.writeUInt8(size >= 256 ? 0 : size, entryOffset + 1);
    header.writeUInt8(0, entryOffset + 2);
    header.writeUInt8(0, entryOffset + 3);
    header.writeUInt16LE(1, entryOffset + 4);
    header.writeUInt16LE(32, entryOffset + 6);
    header.writeUInt32LE(buffer.length, entryOffset + 8);
    header.writeUInt32LE(offset, entryOffset + 12);
    offset += buffer.length;
  });

  return Buffer.concat([header, ...pngBuffersWithSizes.map((item) => item.buffer)]);
}

async function generateBuildIcons(outputDir = DEFAULT_OUT_DIR) {
  const resolvedOut = path.resolve(outputDir);
  await fsp.mkdir(resolvedOut, { recursive: true });

  const pngPath = path.join(resolvedOut, 'icon.png');
  const icoPath = path.join(resolvedOut, 'icon.ico');

  const png512 = await sharp(createIconSvg(512))
    .resize(512, 512)
    .ensureAlpha()
    .png()
    .toBuffer();

  await fsp.writeFile(pngPath, png512);

  const entries = [];
  for (const size of ICO_SIZES) {
    const buffer = await sharp(png512)
      .resize(size, size)
      .ensureAlpha()
      .png()
      .toBuffer();
    entries.push({ size, buffer });
  }

  const icoBuffer = buildIcoBuffer(entries);
  await fsp.writeFile(icoPath, icoBuffer);

  return { pngPath, icoPath };
}

function parseCliOutDir(argv) {
  const idx = argv.indexOf('--out');
  if (idx !== -1 && argv[idx + 1]) {
    return argv[idx + 1];
  }
  const eqArg = argv.find((arg) => arg.startsWith('--out='));
  if (eqArg) {
    return eqArg.slice('--out='.length);
  }
  return DEFAULT_OUT_DIR;
}

if (require.main === module) {
  const targetDir = parseCliOutDir(process.argv.slice(2));
  generateBuildIcons(targetDir)
    .then(({ pngPath, icoPath }) => {
      console.log('Icone generate:', pngPath, icoPath);
    })
    .catch((err) => {
      console.error('Errore generazione icone:', err);
      process.exitCode = 1;
    });
}

module.exports = { generateBuildIcons, DEFAULT_OUT_DIR, ICO_SIZES };