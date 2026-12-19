import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compareGlb, matchPrimitive, parseGlb, remapAttribute } from '@peakoshi/glb-parity';
import { cube, cubeGlb, packGlb, png } from '../examples/synthetic.js';

const baseline = cubeGlb();
const repository = fileURLToPath(new URL('..', import.meta.url));
const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));

async function tempFiles(t) {
  const temp = await mkdtemp(join(repository, '.glb-parity-test-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  return async (name, data) => {
    const path = join(temp, name);
    await writeFile(path, data);
    return path;
  };
}

function runCli(...args) {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 10_000 });
  assert.ifError(result.error);
  return result;
}

function edited(edit) {
  const geometry = cube();
  edit(geometry);
  return cubeGlb({ geometry });
}

function jsonEdit(edit) {
  return cubeGlb({ configure: edit });
}

function regress(candidate, codes, options) {
  const result = compareGlb(baseline, candidate, options);
  assert.equal(result.ok, false);
  assert.equal(result.verdict, 'regression');
  for (const code of codes) assert.ok(result.differences.some(d => d.code === code), JSON.stringify(result));
  return result;
}

function jpeg() {
  function segment(marker, data) {
    return [0xff, marker, 0, data.length + 2, ...data];
  }
  const huffman = [1, ...Array(15).fill(0), 0];
  return Buffer.from([
    0xff, 0xd8,
    ...segment(0xe0, [74, 70, 73, 70, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]),
    ...segment(0xdb, [0, ...Array(64).fill(1)]),
    ...segment(0xc0, [8, 0, 1, 0, 1, 1, 1, 0x11, 0]),
    ...segment(0xc4, [0, ...huffman, 0x10, ...huffman]),
    ...segment(0xda, [1, 1, 0, 0, 63, 0]),
    0x3f, 0xff, 0xd9,
  ]);
}

test('GLB container handles unknown chunks, no BIN, BIN padding, and sliced Uint8Array inputs', () => {
  const glb = packGlb({ buffers: [{ byteLength: 1 }] }, [7], true);
  const offset = Buffer.concat([Buffer.alloc(23), glb]).subarray(23);
  assert.equal(parseGlb(offset).document.buffers[0].byteLength, 1);
  assert.equal(compareGlb(packGlb({}), packGlb({}, undefined, true)).ok, true);
});

test('GLB container rejects bad magic, version, lengths, chunk order, padding and JSON', () => {
  const mutations = [
    [0, 0, /Invalid GLB header/],
    [4, 1, /container version/],
    [8, 20, /length does not match/],
    [12, 3, /chunk length/],
    [16, 0x004e4942, /must be JSON/],
  ];
  for (const [offset, value, message] of mutations) {
    const invalid = Buffer.from(baseline);
    invalid.writeUInt32LE(value, offset);
    assert.throws(() => parseGlb(invalid), message);
  }
  const badJson = packGlb({});
  badJson[20] = 0xff;
  assert.throws(() => parseGlb(badJson), /Invalid UTF-8 or JSON/);
  assert.throws(() => parseGlb(packGlb({ asset: { version: '1.0' } })), /asset version/);
  const unpadded = packGlb({ buffers: [{ byteLength: 1 }] }, [7]);
  unpadded[unpadded.length - 1] = 1;
  assert.throws(() => parseGlb(unpadded), /padding/);
});

test('strided and normalized integer accessors decode embedded buffer data', () => {
  const binary = Buffer.from([19, 42, 128, 127, 0, 0, 0, 1, 23, 62, 0, 64, 0, 0, 0, 2]);
  const bytes = packGlb({
    buffers: [{ byteLength: 16, uri: `data:application/octet-stream;base64,${binary.toString('base64')}` }],
    bufferViews: [{ buffer: 0, byteLength: 16, byteStride: 8 }],
    accessors: [{ bufferView: 0, byteOffset: 2, componentType: 5120, normalized: true, count: 2, type: 'VEC2' }],
  });
  assert.deepEqual([...parseGlb(bytes).readAccessor(0).values], [-1, 1, 0, 64 / 127]);
});

test('sparse, implicit zero and padded column-major matrix accessors', () => {
  const bytes = packGlb({
    buffers: [{ byteLength: 24 }],
    bufferViews: [
      { buffer: 0, byteLength: 2 }, { buffer: 0, byteOffset: 4, byteLength: 8 },
      { buffer: 0, byteOffset: 12, byteLength: 11 },
    ],
    accessors: [
      { count: 4, type: 'SCALAR', componentType: 5126, sparse: {
        count: 2, indices: { bufferView: 0, componentType: 5121 }, values: { bufferView: 1 },
      } },
      { count: 1, type: 'MAT3', componentType: 5121, bufferView: 2 },
      { count: 2, type: 'VEC3', componentType: 5126 },
    ],
  }, [1, 3, 0, 0, 0, 0, 128, 63, 0, 0, 0, 64, 1, 2, 3, 88, 4, 5, 6, 99, 7, 8, 9, 0]);
  const glb = parseGlb(bytes);
  assert.deepEqual([...glb.readAccessor(0).values], [0, 1, 0, 2]);
  assert.deepEqual([...glb.readAccessor(1).values], [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual([...glb.readAccessor(2).values], [0, 0, 0, 0, 0, 0]);
  const duplicate = Buffer.from(bytes);
  duplicate[duplicate.length - 23] = 1;
  assert.throws(() => parseGlb(duplicate).readAccessor(0), /sparse indices must increase/);
});

test('accessor reads reject oversized layouts, misalignment, non-finite values and unsafe allocations', () => {
  assert.throws(() => compareGlb(baseline, jsonEdit(d => { d.accessors[0].count++; })), /exceeds its buffer view/);
  assert.throws(() => compareGlb(baseline, jsonEdit(d => { d.accessors[0].byteOffset = 1; })), /misaligned/);
  assert.throws(() => compareGlb(baseline, edited(g => { g.positions[0][0] = NaN; })), /non-finite/);
  const zero = packGlb({ accessors: [{ count: 20_000_000, type: 'SCALAR', componentType: 5126 }] });
  assert.throws(() => parseGlb(zero).readAccessor(0), /exceeds component limit/);
});

test('reordered triangles and vertices preserve parity across UV seams and vertex colors', () => {
  const reordered = cubeGlb({ geometry: cube({ reorder: true }), dataUri: true });
  assert.deepEqual(compareGlb(baseline, reordered), {
    ok: true, verdict: 'pass',
    counts: { baseline: { meshes: 1, primitives: 1, vertices: 24, indices: 36, nodes: 2 },
      candidate: { meshes: 1, primitives: 1, vertices: 24, indices: 36, nodes: 2 } },
    differences: [],
  });
  const a = parseGlb(baseline).readPrimitive(0, 0);
  const b = parseGlb(reordered).readPrimitive(0, 0);
  const match = matchPrimitive(a, b);
  assert.equal(match.ambiguous, false);
  assert.deepEqual(match.candidateToBaseline, Array.from({ length: 24 }, (_, i) => (i * 5 + 7) % 24));
  const sidecar = Array.from({ length: 24 }, (_, i) => i ** 2);
  const remapped = remapAttribute(sidecar, match);
  assert.deepEqual(remapped, match.candidateToBaseline.map(i => sidecar[i]));
  assert.notDeepEqual(sidecar, remapped, 'An unchanged sidecar must fail a candidate-order check');
});

test('mesh, primitive, vertex and index counts each trip the gate', () => {
  regress(jsonEdit(d => d.meshes.push(structuredClone(d.meshes[0]))), ['mesh-count']);
  regress(jsonEdit(d => d.meshes[0].primitives.push(structuredClone(d.meshes[0].primitives[0]))), ['primitive-count']);
  regress(edited(g => {
    for (const key of ['positions', 'uv', 'normals', 'color']) g[key].push(g[key][0]);
  }), ['vertex-count']);
  regress(edited(g => g.indices.splice(0, 3)), ['index-count']);
});

test('topology detects flipped winding, rewiring and changed triangle multiplicity', () => {
  regress(edited(g => { [g.indices[1], g.indices[2]] = [g.indices[2], g.indices[1]]; }), ['topology']);
  regress(edited(g => { g.indices[0] = 4; }), ['topology']);
  regress(edited(g => { g.indices.splice(3, 3, ...g.indices.slice(0, 3)); }), ['topology']);
});

function shuffle(items, seed) {
  for (let i = items.length - 1; i > 0; i--) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const j = seed % (i + 1);
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

function unweldedGrid(width, height, order = 'original', flip = false) {
  const positions = [];
  const triangles = [];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = [x, y, 0], q = [x + 1, y, 0], r = [x + 1, y + 1, 0], s = [x, y + 1, 0];
      const i = positions.length;
      triangles.push([i, i + 1, i + 2], [i + 3, i + 4, i + 5]);
      positions.push(p, q, r, p, r, s);
    }
  }
  const vertices = Array.from(positions.keys());
  if (order === 'reversed') triangles.reverse();
  if (order === 'shuffled') {
    shuffle(vertices, 20);
    shuffle(triangles, 21);
  }
  const remap = [];
  vertices.forEach((vertex, index) => { remap[vertex] = index; });
  const indices = triangles.flatMap(([a, b, c]) => [remap[b], remap[c], remap[a]]);
  if (flip) {
    const end = indices.length - 1;
    [indices[end - 1], indices[end]] = [indices[end], indices[end - 1]];
  }
  return cubeGlb({
    geometry: {
      positions: vertices.map(i => positions[i]),
      normals: vertices.map(() => [0, 0, 1]),
      uv: vertices.map(i => positions[i].slice(0, 2)),
      color: vertices.map(() => [255, 0, 0, 255]),
      indices,
    },
    configure(d) {
      if (flip) d.materials[0].doubleSided = true;
    },
  });
}

function positionPrimitive(positions, indices) {
  return {
    vertexCount: positions.length / 3, indexCount: indices.length, indices, mode: 4,
    attributes: { POSITION: { size: 3, values: positions } },
  };
}

test('reversed non-indexed grid matches without losing winding', () => {
  const triangles = [];
  for (let y = 0; y < 100; y++) {
    for (let x = 0; x < 100; x++) {
      const p = [x, y, 0], q = [x + 1, y, 0], r = [x + 1, y + 1, 0], s = [x, y + 1, 0];
      triangles.push([p, q, r], [p, r, s]);
    }
  }
  const mesh = () => {
    const values = triangles.flat(2);
    return { vertexCount: values.length / 3, indexCount: 0, mode: 4, attributes: { POSITION: { size: 3, values } } };
  };
  const before = mesh();
  triangles.reverse();
  const match = matchPrimitive(before, mesh());
  assert.equal(match.ok, true);
  assert.equal(match.ambiguous, false);
  triangles[0].reverse();
  assert.deepEqual(matchPrimitive(before, mesh()).issues, ['topology']);
});

test('unwelded duplicates preserve winding multiplicity', () => {
  const positions = Array.from({ length: 24 }, () => [0, 0, 0, 1, 0, 0, 0, 1, 0]).flat();
  const triangles = Array.from({ length: 24 }, (_, i) => {
    const k = 3 * i;
    return i < 12 ? [k, k + 1, k + 2] : [k, k + 2, k + 1];
  });
  const original = positionPrimitive(positions, triangles.flat());
  const reversed = triangles.toReversed();
  const match = matchPrimitive(original, positionPrimitive(positions, reversed.flat()));
  assert.equal(match.ok, true);
  assert.equal(match.ambiguous, true);
  const [a, b, c] = reversed[0];
  reversed[0] = [a, c, b];
  assert.deepEqual(matchPrimitive(original, positionPrimitive(positions, reversed.flat())).issues, ['topology']);
});

test('coincident welded shells support vertex shuffling and shell swaps', () => {
  for (const width of [8, 32]) {
    const side = width + 1;
    const shellSize = side ** 2;
    const positions = Array.from({ length: shellSize }, (_, i) => [i % side, Math.floor(i / side), 0]);
    const indices = [];
    for (let y = 0; y < width; y++) {
      for (let x = 0; x < width; x++) {
        const v = y * side + x;
        indices.push(v, v + 1, v + side + 1, v, v + side + 1, v + side);
      }
    }
    const rows = [...positions, ...positions];
    const both = [...indices, ...indices.map(i => i + shellSize)];
    const original = positionPrimitive(rows.flat(), both);
    const order = width === 8 ? shuffle(Array.from(rows.keys()), 14)
      : Array.from(rows.keys(), i => (i + shellSize) % rows.length);
    const toCandidate = [];
    order.forEach((source, i) => { toCandidate[source] = i; });
    const remapped = positionPrimitive(order.flatMap(i => rows[i]), both.map(i => toCandidate[i]));
    const match = matchPrimitive(original, remapped);
    assert.equal(match.ok, true, `shell width ${width}`);
    assert.equal(match.ambiguous, true);
  }
});

for (const [width, height] of [[3, 3], [100, 100]]) {
  const count = 2 * width * height;
  for (const order of count === 18 ? ['reversed', 'shuffled'] : ['shuffled']) {
    test(`${count} ${order} unwelded triangles preserve parity`, async t => {
      const file = await tempFiles(t);
      const before = await file('Before.glb', unweldedGrid(width, height));
      const after = await file('After.glb', unweldedGrid(width, height, order));
      const result = runCli('--json', before, after);
      assert.equal(result.status, 0, result.stdout);
      assert.equal(JSON.parse(result.stdout).verdict, 'pass');
    });
  }
  test(`${count} shuffled unwelded triangles report a flipped triangle as a regression`, async t => {
    const file = await tempFiles(t);
    const before = await file('Before.glb', unweldedGrid(width, height));
    const flipped = await file('Flipped.glb', unweldedGrid(width, height, 'shuffled', true));
    const result = runCli('--json', before, flipped);
    assert.equal(result.status, 1, result.stdout);
    assert.equal(JSON.parse(result.stdout).verdict, 'regression');
    assert.deepEqual(JSON.parse(result.stdout).differences.map(d => d.code), ['material-factor', 'topology']);
  });
}

test('line direction, cyclic degenerate triangles and point order are stable', () => {
  for (const [mode, a, b] of [
    [0, [0, 1, 2], [2, 0, 1]], [1, [0, 1, 1, 2], [2, 1, 1, 0]], [4, [0, 1, 0], [0, 0, 1]],
    [2, [0, 1, 2], [2, 1, 0]], [3, [0, 1, 2], [2, 1, 0]],
    [5, [0, 1, 2, 3], [3, 2, 1, 0]], [6, [0, 1, 2, 3], [0, 1, 2, 3]],
  ]) {
    const build = indices => cubeGlb({ geometry: { ...cube(), indices },
      configure: d => { d.meshes[0].primitives[0].mode = mode; } });
    assert.equal(compareGlb(build(a), build(b)).ok, true, `mode ${mode}`);
  }
});

test('coincident vertices are disambiguated with topology, including failed initial choices', () => {
  const build = indices => cubeGlb({
    geometry: {
      positions: [[0, 0, 0], [0, 0, 0], [0, 0, 1], [0, 1, 0], [1, 0, 0]],
      normals: Array(5).fill([0, 1, 0]), uv: Array(5).fill([0, 0]), color: Array(5).fill([0, 0, 0, 255]), indices,
    },
  });
  const a = parseGlb(build([0, 2, 3, 1, 3, 4])).readPrimitive(0, 0);
  const b = parseGlb(build([1, 2, 3, 0, 3, 4])).readPrimitive(0, 0);
  const c = parseGlb(build([0, 2, 3, 0, 3, 4])).readPrimitive(0, 0);
  assert.deepEqual(matchPrimitive(a, b).candidateToBaseline, [1, 0, 2, 3, 4]);
  assert.deepEqual(matchPrimitive(a, c).issues, ['topology']);
});

test('ambiguous matches require equal values or an explicit merge policy', () => {
  const fixture = cubeGlb({
    geometry: {
      positions: [[0, 0, 0], [0, 0, 0]], normals: [[0, 1, 0], [0, 1, 0]],
      uv: [[0, 0], [0, 0]], color: [[255, 0, 0, 255], [255, 0, 0, 255]], indices: [0, 1],
    },
    configure: d => { d.meshes[0].primitives[0].mode = 0; },
  });
  const primitive = parseGlb(fixture).readPrimitive(0, 0);
  const result = matchPrimitive(primitive, primitive);
  assert.equal(result.ambiguous, true);
  assert.deepEqual(remapAttribute([9, 9], result), [9, 9]);
  assert.throws(() => remapAttribute([5, 7], result), /conflicting source values/);
  assert.deepEqual(remapAttribute([5, 7], result, xs => Math.max(...xs)), [7, 7]);
  assert.deepEqual(remapAttribute(['a', 'b'], [[1], [0], [1]]), ['b', 'a', 'b']);
  assert.throws(() => remapAttribute(['a'], [[2]]), /missing attribute value/);
});

test('bounds derive from binary positions and tolerances are inclusive', () => {
  const candidate = edited(g => { g.positions[0][0] += 0.25; });
  regress(candidate, ['position', 'bounds', 'world-bounds'], { position: 0.249 });
  assert.equal(compareGlb(baseline, candidate, { position: 0.25 }).ok, true);
  regress(candidate, ['bounds'], { position: 0.25, bounds: 0.01 });
  const interior = edited(g => { g.positions[0][1] = 0; });
  regress(interior, ['position']);
  assert.equal(compareGlb(baseline, jsonEdit(d => { d.accessors[0].min = [-100, -100, -100]; })).ok, true);
});

test('position matching crosses signed bucket boundaries without rounding away the tolerance', () => {
  function build(x) {
    return cubeGlb({
      geometry: { positions: [[x, 0, 0]], normals: [[0, 0, 1]], uv: [[0, 0]], color: [[0, 0, 0, 255]], indices: [0] },
      configure: d => { d.meshes[0].primitives[0].mode = 0; },
    });
  }
  assert.equal(compareGlb(build(-0.25), build(0), { position: 0.25 }).ok, true);
  assert.equal(compareGlb(build(0), build(-0.25), { position: 0.25 }).ok, true);
  assert.equal(compareGlb(build(-0.25), build(0), { position: 0 }).ok, false);
  const far = build(2 ** 40);
  assert.equal(compareGlb(far, far, { position: 1e-40 }).ok, true);
});

test('per-vertex attributes, UV range, interior UV edits and tiling', () => {
  regress(edited(g => { g.color[0][0] = 25; }), ['attribute-values']);
  regress(jsonEdit(d => { delete d.meshes[0].primitives[0].attributes.NORMAL; }), ['attribute-layout']);
  regress(edited(g => { g.uv[0][0] = -0.5; }), ['uv-range', 'uv-values']);
  const interior = regress(edited(g => { g.uv[0][0] = 0.25; }), ['uv-values']);
  assert.ok(!interior.differences.some(d => d.code === 'uv-range'));
  const tiled = edited(g => { g.uv.forEach(row => { row[0] *= 2; }); });
  assert.equal(compareGlb(tiled, tiled).ok, true);
});

test('core PBR factors normalize defaults and detect numeric or enum drift', () => {
  const explicit = jsonEdit(d => {
    Object.assign(d.materials[0].pbrMetallicRoughness, { baseColorFactor: [1, 1, 1, 1], roughnessFactor: 1 });
    Object.assign(d.materials[0], { alphaMode: 'OPAQUE', alphaCutoff: 0.5, doubleSided: false });
  });
  assert.equal(compareGlb(baseline, explicit).ok, true);
  const changed = jsonEdit(d => {
    d.materials[0].pbrMetallicRoughness.metallicFactor = 0.75;
    d.materials[0].alphaMode = 'MASK';
  });
  const result = regress(changed, ['material-factor'], { material: 0.25 });
  assert.equal(result.differences.length, 1);
  assert.match(result.differences[0].path, /alphaMode/);
  regress(jsonEdit(d => { d.materials[0].pbrMetallicRoughness.roughnessFactor = 0.5; }), ['material-factor']);
});

test('alpha cutoff is compared only for masked materials', () => {
  const alpha = (alphaMode, alphaCutoff) => jsonEdit(d => {
    Object.assign(d.materials[0], { alphaMode, alphaCutoff });
  });
  for (const mode of ['OPAQUE', 'BLEND']) {
    assert.deepEqual(compareGlb(alpha(mode, 0.5), alpha(mode, 0.9)).differences, []);
  }
  const masked = compareGlb(alpha('MASK', 0.5), alpha('MASK', 0.9)).differences;
  assert.deepEqual(masked.map(d => d.code), ['material-factor']);
  assert.match(masked[0].path, /alphaCutoff/);
  assert.throws(() => compareGlb(baseline, alpha('OPAQUE', 'x')), /alphaCutoff/);
});

test('bound texture dimensions, format, alpha capability, sampler, and content', () => {
  regress(cubeGlb({ texture: png({ width: 2, height: 3 }) }), ['texture-dimensions']);
  regress(cubeGlb({ texture: png({ alpha: true }) }), ['texture-alpha']);
  regress(cubeGlb({ texture: png({ transparent: true }) }), ['texture-alpha']);
  regress(cubeGlb({ texture: png({ red: 175 }) }), ['texture-content']);
  regress(cubeGlb({ texture: jpeg(), mime: 'image/jpeg' }), ['texture-format']);
  regress(jsonEdit(d => { d.samplers = [{ wrapS: 33071 }]; d.textures[0].sampler = 0; }), ['texture-sampler']);
  regress(jsonEdit(d => { delete d.materials[0].pbrMetallicRoughness.baseColorTexture; }), ['texture-binding']);
  const falseMime = cubeGlb({ texture: jpeg(), mime: 'image/png' });
  assert.throws(() => compareGlb(baseline, falseMime), /MIME type differs/);
  assert.throws(() => compareGlb(baseline, cubeGlb({ texture: png().subarray(0, -2) })), /PNG is missing/);
});

test('transformed UV range uses the referenced UV set, scale, rotation and offset', () => {
  const candidate = jsonEdit(d => {
    d.extensionsUsed = ['KHR_texture_transform'];
    d.materials[0].pbrMetallicRoughness.baseColorTexture.extensions = {
      KHR_texture_transform: { offset: [2, 0], rotation: Math.PI / 2, scale: [2, 1] },
    };
  });
  const result = regress(candidate, ['uv-range', 'uv-transform']);
  const range = result.differences.find(d => d.path.endsWith('sampledUvRanges.baseColor')).after;
  assert.ok(range.every((value, i) => Math.abs(value - [1, 0, 2, 2][i]) <= 1e-10));
});

test('local and inherited node transforms, matrix equivalence, and cycles', () => {
  const translated = jsonEdit(d => { d.nodes[0].translation = [0, 3, 0]; });
  const result = regress(translated, ['node-transform', 'world-bounds']);
  assert.ok(result.differences.some(d => d.path === 'nodes[1].worldMatrix'));
  const matrix = jsonEdit(d => { d.nodes[0].matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 3, 0, 1]; });
  assert.equal(compareGlb(translated, matrix).ok, true);
  assert.throws(() => compareGlb(baseline, jsonEdit(d => { d.nodes[1].children = [0]; })), /contains a cycle/);
});

test('a rotated parent correctly rotates a translated child and its bounds', () => {
  const rotated = jsonEdit(d => {
    d.nodes[0].rotation = [0, 0, Math.SQRT1_2, Math.SQRT1_2];
    d.nodes[1].translation = [2, 0, 0];
  });
  const equivalent = jsonEdit(d => {
    d.nodes[0].matrix = [0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    d.nodes[1].translation = [2, 0, 0];
  });
  assert.equal(compareGlb(rotated, equivalent).ok, true);
  const result = regress(rotated, ['node-transform', 'world-bounds']);
  const { after } = result.differences.find(d => d.code === 'world-bounds');
  assert.ok(after.every((value, i) => Math.abs(value - [-1, 1, -1, 1, 3, 1][i]) < 1e-14));
});

test('camera names and extras are metadata while projection values are compared', () => {
  const camera = edit => jsonEdit(d => {
    d.cameras = [{ type: 'perspective', perspective: { yfov: 0.7, znear: 0.1 } }];
    d.nodes.push({ camera: 0 });
    edit(d.cameras[0]);
  });
  const plain = camera(() => {});
  const labelled = camera(c => {
    c.name = 'Main';
    c.extras = { tool: 1 };
    c.perspective.extras = { note: 'x' };
  });
  assert.deepEqual(compareGlb(plain, labelled).differences, []);
  assert.deepEqual(compareGlb(labelled, plain).differences, []);
  const zoomed = camera(c => { c.perspective.yfov = 0.8; });
  assert.ok(compareGlb(plain, zoomed).differences.some(d => d.code === 'cameras'));
  assert.throws(() => compareGlb(plain, jsonEdit(d => { d.cameras = [null]; })), /Candidate: Expected a camera object/);
});

test('morph deltas and default weights are checked', () => {
  function withMorph(position, weight) {
    return jsonEdit(d => {
      const primitive = d.meshes[0].primitives[0];
      primitive.targets = [{ POSITION: primitive.attributes[position] }];
      d.meshes[0].weights = [weight];
    });
  }
  const a = withMorph('POSITION', 0);
  assert.ok(compareGlb(a, withMorph('NORMAL', 0)).differences.some(d => d.code === 'attribute-values'));
  assert.ok(compareGlb(a, withMorph('POSITION', 0.5)).differences.some(d => d.code === 'morph-weights'));
});

test('missing mode-specific indices, external resources and unhandled extensions fail closed', () => {
  assert.throws(() => compareGlb(baseline, edited(g => { g.indices[0] = 65535; })), /out of range or reserved/);
  assert.throws(() => compareGlb(baseline, edited(g => { g.indices.pop(); })), /element count/);
  assert.throws(() => compareGlb(baseline, jsonEdit(d => { d.images[0] = { uri: '../outside.png' }; })), /base64 data URI/);
  assert.throws(() => compareGlb(baseline, jsonEdit(d => { d.extensionsUsed = ['TEST_new_extension']; })),
    /Unsupported glTF extension/);
  assert.throws(() => compareGlb(baseline, jsonEdit(d => { d.skins = [{}]; })), /skinned models/);
  assert.throws(() => compareGlb(baseline, baseline, { uv: Infinity }), /Invalid tolerance/);
});

test('Meshopt adapter must be explicit and its emitted bytes drive comparison', () => {
  // Identity codec for the adapter contract. The optional demo uses a real encoder.
  const encoder = { encodeGltfBuffer: bytes => bytes };
  const fixture = cubeGlb({ geometry: cube({ reorder: true }), encoder });
  assert.throws(() => compareGlb(baseline, fixture), /needs a decoder/);
  const meshoptDecoder = {
    decodeGltfBuffer(target, count, stride, source, mode, filter) {
      assert.equal(target.length, count * stride);
      assert.ok(['ATTRIBUTES', 'TRIANGLES'].includes(mode));
      assert.equal(filter, 'NONE');
      target.set(source);
    },
  };
  assert.equal(compareGlb(baseline, fixture, {}, { meshoptDecoder }).ok, true);
  const malformed = cubeGlb({ encoder, configure(d) {
    d.bufferViews[0].extensions.EXT_meshopt_compression.byteLength = 999_000;
  } });
  assert.throws(() => compareGlb(baseline, malformed, {}, { meshoptDecoder }), /outside buffer/);
});

test('implicit fan cells are capped even in tiny GLBs', async t => {
  function fan(count) {
    return packGlb({
      accessors: [
        { count: 3, type: 'VEC3', componentType: 5126 },
        { count, type: 'SCALAR', componentType: 5125 },
      ],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, mode: 6 }] }],
      extras: 'Implicit zero indices require no binary chunk'.padEnd(125),
    });
  }
  const file = await tempFiles(t);
  const limit = fan(250_002);
  assert.equal(parseGlb(limit).readPrimitive(0, 0).indexCount, 250_002);
  for (const count of [250_003, 16_000_000]) {
    const bytes = fan(count);
    assert.equal(bytes.length, 380);
    const path = await file(`Fan ${count}.glb`, bytes);
    const result = runCli('--json', path, path);
    assert.equal(result.status, 2, result.stdout);
    assert.equal(result.stderr, '');
    const verdict = JSON.parse(result.stdout);
    assert.equal(verdict.verdict, 'error');
    assert.match(verdict.error, /primitive cell limit/i);
  }
});

test('indexed primitives also enforce the vertex limit', () => {
  const points = count => packGlb({
    accessors: [
      { count, type: 'VEC3', componentType: 5126 },
      { count: 3, type: 'SCALAR', componentType: 5125 },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
  });
  assert.equal(parseGlb(points(250_000)).readPrimitive(0, 0).vertexCount, 250_000);
  assert.throws(() => parseGlb(points(250_001)).readPrimitive(0, 0), /primitive vertex limit/i);
});

test('decoded accessor budget is shared by distinct accessors, including sparse data', () => {
  const scalar = count => ({ count, type: 'SCALAR', componentType: 5126 });
  const bytes = packGlb({
    accessors: [scalar(4_000_000), scalar(1), {
      ...scalar(3_999_997),
      sparse: { count: 1, indices: { bufferView: 0, componentType: 5121 }, values: { bufferView: 1 } },
    }],
    buffers: [{ byteLength: 8 }],
    bufferViews: [{ buffer: 0, byteLength: 1 }, { buffer: 0, byteOffset: 4, byteLength: 4 }],
  }, Buffer.alloc(8));
  const full = parseGlb(bytes);
  const first = full.readAccessor(0);
  assert.equal(full.readAccessor(0), first);
  assert.throws(() => full.readAccessor(1), /document decoded component limit/i);
  const sparse = parseGlb(bytes);
  assert.equal(sparse.readAccessor(2).values[0], 0);
  assert.equal(sparse.readAccessor(1).count, 1);
  assert.throws(() => sparse.readAccessor(0), /document decoded component limit/i);
});

test('Meshopt views share one decoded byte budget and cached views consume it once', () => {
  function view(byteLength) {
    return {
      buffer: 1, byteLength,
      extensions: { EXT_meshopt_compression: {
        buffer: 0, byteLength: 1, count: byteLength / 4, byteStride: 4, mode: 'ATTRIBUTES',
      } },
    };
  }
  const half = 32 * 1024 * 1024;
  const bytes = packGlb({
    buffers: [{ byteLength: 1 }, { byteLength: half }],
    bufferViews: [view(half), view(half), view(4)],
  }, [0]);
  let decodes = 0;
  const glb = parseGlb(bytes, { meshoptDecoder: { decodeGltfBuffer() { decodes++; } } });
  const first = glb.readView(0);
  assert.equal(glb.readView(0), first);
  assert.equal(glb.readView(1).byteLength, half);
  assert.throws(() => glb.readView(2), /document decoded Meshopt byte limit/i);
  assert.equal(decodes, 2);
});

const compressed = cubeGlb({ encoder: { encodeGltfBuffer: bytes => bytes } });

test('library rejects asynchronous decoding without leaving an unhandled rejection', async () => {
  const meshoptDecoder = {
    async decodeGltfBuffer() { throw new Error('decode rejected'); },
  };
  assert.throws(() => compareGlb(baseline, compressed, {}, { meshoptDecoder }), /decode synchronously/);
  await setImmediate();
});

for (const [name, source, message] of [
  ['async decode rejection', 'export default { async decodeGltfBuffer() { throw new Error("rejected"); } };',
    /decode synchronously/],
  ['null import throw', 'throw null;', /null/],
  ['string decode throw', 'export default { decodeGltfBuffer() { throw "invalid data"; } };', /invalid data/],
  ['readiness rejection', 'export default { ready: Promise.reject(new Error("not ready")), decodeGltfBuffer() {} };',
    /not ready/],
  ['unsettled readiness', 'export default { ready: new Promise(() => {}), decodeGltfBuffer() {} };',
    /Meshopt decoder.*timed out/i],
]) {
  test(`CLI returns exit 2 and one JSON error for ${name}`, async t => {
    const file = await tempFiles(t);
    const before = await file('Before.glb', baseline);
    const after = await file('After.glb', compressed);
    const decoder = await file('Local Decoder.mjs', source);
    const result = runCli('--json', '--meshopt-decoder', decoder, before, after);
    assert.equal(result.status, 2, result.stderr || result.stdout);
    if (name === 'null import throw') {
      // Node 26+ prints a 3-line internal ESM evaluateSync source snippet when an imported module throws null.
      assert.ok(
        result.stderr === '' || /^[\r\n]*node:internal\/modules\/esm\/module_job:\d+[\r\n]+.*evaluateSync\(\);[\r\n]+\s*\^[\r\n]*$/.test(result.stderr),
        `Unexpected stderr for ${name}: ${JSON.stringify(result.stderr)}`,
      );
    } else {
      assert.equal(result.stderr, '');
    }
    const verdict = JSON.parse(result.stdout);
    assert.equal(verdict.ok, false);
    assert.equal(verdict.verdict, 'error');
    assert.match(verdict.error, message);
  });
}

test('CLI human output, JSON, status, unreadable input, and spaced or mixed-case paths', async t => {
  const temp = await mkdtemp(join(repository, '.glb-parity-test-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const before = join(temp, 'Mixed Case Baseline.GLB');
  const after = join(temp, 'Candidate.glb');
  const flipped = join(temp, 'Flipped.glb');
  await writeFile(before, baseline);
  await writeFile(after, cubeGlb({ geometry: cube({ reorder: true }) }));
  await writeFile(flipped, edited(g => { [g.indices[0], g.indices[1]] = [g.indices[1], g.indices[0]]; }));
  const passed = runCli(before, after);
  assert.equal(passed.status, 0);
  assert.match(passed.stdout, /^PASS: GLB semantic parity/);
  const changed = runCli('--json', before, flipped);
  assert.equal(changed.status, 1);
  assert.equal(changed.stderr, '');
  assert.equal(JSON.parse(changed.stdout).differences[0].code, 'topology');
  const missing = runCli('--json', before, join(temp, 'Missing.glb'));
  assert.equal(missing.status, 2);
  assert.match(JSON.parse(missing.stdout).error, /^Candidate: unable to read file/);
  const badFlag = runCli('--json', '--uv=NaN', before, after);
  assert.equal(badFlag.status, 2);
  assert.equal(JSON.parse(badFlag.stdout).verdict, 'error');
  assert.equal(runCli('--help').status, 0);
  if (process.platform !== 'win32') {
    const link = join(temp, 'parity link');
    await symlink(relative(dirname(link), cli), link);
    const result = spawnSync(link, [before, after], { encoding: 'utf8', timeout: 10_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0);
  }
});
