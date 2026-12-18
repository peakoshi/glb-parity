#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { errorMessage } from './glb.js';
import { compareGlb, DEFAULT_TOLERANCES } from './index.js';

const usage = `Usage: glb-parity [options] <baseline.glb> <candidate.glb>

  --json                   Emit one JSON verdict on stdout
  --position <number>      Decoded vertex position tolerance
  --bounds <number>        Local and world bounds tolerance
  --uv <number>            UV values, ranges and texture transform tolerance
  --attribute <number>     Other vertex attribute and morph weight tolerance
  --material <number>      Material factor tolerance
  --transform <number>     Node matrix component tolerance
  --meshopt-decoder <file> Local module exporting MeshoptDecoder or a default decoder
  -h, --help               Show help

Exit codes: 0 pass, 1 regression, 2 input or usage error.`;

function reportHuman(result) {
  const total = result.differences.length;
  console.log(result.ok ? 'PASS: GLB semantic parity' : `FAIL: ${total} semantic ${total === 1 ? 'difference' : 'differences'}`);
  const noun = (count, singular, plural) => count + ' ' + (count === 1 ? singular : plural);
  const model = count => [
    noun(count.meshes, 'mesh', 'meshes'), noun(count.primitives, 'primitive', 'primitives'),
    noun(count.vertices, 'vertex', 'vertices'), noun(count.indices, 'index', 'indices'),
  ].join(', ');
  console.log(`  Baseline:  ${model(result.counts.baseline)}`);
  console.log(`  Candidate: ${model(result.counts.candidate)}`);
  for (const difference of result.differences) {
    const detail = difference.message ?? `${JSON.stringify(difference.before)} -> ${JSON.stringify(difference.after)}`;
    console.log(`  [${difference.code}] ${difference.path}: ${detail}`);
  }
}

const args = process.argv.slice(2);
const separator = args.indexOf('--');
const jsonRequested = (separator < 0 ? args : args.slice(0, separator)).includes('--json');
async function readInput(file, label) {
  try {
    return await readFile(file);
  } catch (cause) {
    throw new Error(`${label}: unable to read file (${cause.code ?? 'read error'})`, { cause });
  }
}

async function loadDecoder(file) {
  async function initialize() {
    const module = await import(pathToFileURL(resolve(file)).href);
    const decoder = module.MeshoptDecoder ?? module.default;
    if (typeof decoder?.decodeGltfBuffer !== 'function') throw new Error('Invalid Meshopt decoder export');
    await decoder.ready;
    return decoder;
  }

  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Meshopt decoder initialization timed out')), 5_000);
  });
  try {
    return await Promise.race([initialize(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

try {
  const flags = Object.keys(DEFAULT_TOLERANCES);
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      json: { type: 'boolean' },
      'meshopt-decoder': { type: 'string' },
      ...Object.fromEntries(flags.map(key => [key, { type: 'string' }])),
    },
  });
  if (values.help) {
    console.log(usage);
  } else {
    if (positionals.length !== 2) throw new Error('Expected a baseline and a candidate GLB');
    const tolerances = {};
    for (const name of flags) {
      if (values[name] === undefined) continue;
      if (!/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(values[name])) {
        throw new Error(`--${name} expects a finite non-negative number`);
      }
      tolerances[name] = Number(values[name]);
    }
    const decoderFile = values['meshopt-decoder'];
    const meshoptDecoder = decoderFile === undefined ? undefined : await loadDecoder(decoderFile);
    const before = await readInput(positionals[0], 'Baseline');
    const after = await readInput(positionals[1], 'Candidate');
    const result = compareGlb(before, after, tolerances, { meshoptDecoder });
    if (values.json) console.log(JSON.stringify(result, null, 2));
    else reportHuman(result);
    process.exitCode = result.ok ? 0 : 1;
  }
} catch (error) {
  const message = errorMessage(error);
  process.exitCode = 2;
  const stream = jsonRequested ? process.stdout : process.stderr;
  const output = jsonRequested ? JSON.stringify({ ok: false, verdict: 'error', error: message }) : `ERROR: ${message}`;
  // Flush the verdict before exiting even if a decoder left active handles.
  stream.write(`${output}\n`, () => process.exit(2));
}
