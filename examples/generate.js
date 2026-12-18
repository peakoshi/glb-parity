import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { cube, cubeGlb } from './synthetic.js';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { 'meshopt-encoder': { type: 'string' } },
});
if (positionals.length !== 1) throw new Error('Usage: node examples/generate.js [--meshopt-encoder <file>] <directory>');
const [directory] = positionals;
let encoder;
if (values['meshopt-encoder']) {
  const module = await import(pathToFileURL(resolve(values['meshopt-encoder'])).href);
  encoder = module.MeshoptEncoder ?? module.default;
  await encoder.ready;
}
const flipped = cube();
[flipped.indices[1], flipped.indices[2]] = [flipped.indices[2], flipped.indices[1]];
await mkdir(directory, { recursive: true });
for (const [name, data] of [
  ['baseline.glb', cubeGlb()],
  ['reordered.glb', cubeGlb({ geometry: cube({ reorder: true }), encoder })],
  ['flipped.glb', cubeGlb({ geometry: flipped, encoder })],
]) {
  await writeFile(join(directory, name), data);
}
