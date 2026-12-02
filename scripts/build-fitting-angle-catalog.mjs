import { readdir, readFile, rename, writeFile } from 'node:fs/promises';

const directory = new URL('../assets/fitting-angles/', import.meta.url);
const files = (await readdir(directory)).sort();
const grouped = {};

for (const file of files) {
  const match = /^([a-z]+-\d+(?:--[a-z]+-\d+)+)--(front|side|back)\.webp$/.exec(file);
  if (!match) continue;

  const image = await readFile(new URL(file, directory));
  if (image.length < 12 || image.toString('ascii', 0, 4) !== 'RIFF' ||
      image.toString('ascii', 8, 12) !== 'WEBP' || image.readUInt32LE(4) + 8 !== image.length) continue;

  const [, outfit, angle] = match;
  (grouped[outfit] ??= {})[angle] = `assets/fitting-angles/${file}`;
}

const catalog = Object.fromEntries(Object.entries(grouped).filter(([, views]) => views.side && views.back));
const temporary = new URL(`catalog-${process.pid}.tmp`, directory);
await writeFile(temporary, `window.ondoFittingAngles = ${JSON.stringify(catalog, null, 2)};\n`);
await rename(temporary, new URL('catalog.js', directory));
console.log(`${Object.keys(catalog).length} 착장에 추가 각도 사진 연결`);
