# @peakoshi/glb-parity

[![CI](https://github.com/peakoshi/glb-parity/actions/workflows/ci.yml/badge.svg)](https://github.com/peakoshi/glb-parity/actions/workflows/ci.yml)

Compare the geometry, triangle winding, vertex attributes, transforms, and PBR materials of two self-contained static GLB 2.0 files in CI after an export or lossless repack. Vertex IDs, triangle order, and buffer layout can change while geometry and per-vertex data stay equivalent.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/glb-parity-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/glb-parity-light.png">
  <img alt="Baseline cube versus reordered copy passing and flipped-triangle copy failing winding parity in glb-parity" src="docs/glb-parity-light.png" width="100%">
</picture>

Requires Node.js 22 or later. The CLI and library have zero runtime dependencies. Pair this tool with [Khronos glTF-Validator](https://github.com/KhronosGroup/glTF-Validator) for schema checks; `glb-parity` checks whether two exports agree semantically.

## Install

Install the [GitHub release](https://github.com/peakoshi/glb-parity/releases/tag/v0.1.1) to compare your own exports.

```sh
npm install --global https://github.com/peakoshi/glb-parity/releases/download/v0.1.1/peakoshi-glb-parity-0.1.1.tgz
glb-parity baseline.glb candidate.glb
```

## Try the sample models

From a checkout, generate a cube with UV seams and vertex colors, a reordered copy, and a copy with one flipped triangle:

```sh
node examples/generate.js .glb-parity-demo
node src/cli.js .glb-parity-demo/baseline.glb .glb-parity-demo/reordered.glb
```

```text
PASS: GLB semantic parity
  Baseline:  1 mesh, 1 primitive, 24 vertices, 36 indices
  Candidate: 1 mesh, 1 primitive, 24 vertices, 36 indices
```

```sh
node src/cli.js .glb-parity-demo/baseline.glb .glb-parity-demo/flipped.glb
```

```text
FAIL: 1 semantic difference
  Baseline:  1 mesh, 1 primitive, 24 vertices, 36 indices
  Candidate: 1 mesh, 1 primitive, 24 vertices, 36 indices
  [topology] meshes[0].primitives[0]: No one-to-one vertex mapping preserves connectivity and winding
```

In CI, add `--json` to get one JSON verdict on stdout with `ok`, `verdict`, model counts, and named differences. Exit status is **0** for parity, **1** for a regression, or **2** for invalid input, unsupported data, or incorrect usage.

```sh
glb-parity --json --position 0.00001 --uv 0.0001 baseline.glb candidate.glb > parity.json
```

Tolerances are absolute per component and include the boundary. Defaults are `1e-6` for `position`, `bounds`, `uv`, `attribute`, `material`, and `transform`. If you supply `position` alone, `bounds` inherits it. Transform tolerances apply to matrix components. World bounds have their own comparison using the bounds tolerance.

## Library

```js
import { readFile } from 'node:fs/promises';
import { compareGlb, parseGlb, matchPrimitive, remapAttribute } from '@peakoshi/glb-parity';

const before = await readFile('baseline.glb');
const after = await readFile('candidate.glb');
const verdict = compareGlb(before, after, { position: 1e-5 });

const source = parseGlb(before).readPrimitive(0, 0);
const candidate = parseGlb(after).readPrimitive(0, 0);
const match = matchPrimitive(source, candidate);
if (!match.ok) throw new Error(match.issues.join(', '));

const sidecar = Array.from({ length: source.vertexCount }, (_, id) => id * id);
const expectedCandidateSidecar = remapAttribute(sidecar, match);
```

`compareGlb(before, after, tolerances?, options?)` accepts byte arrays and throws on unreadable or unsupported content. `parseGlb(bytes, options?)` returns the JSON `document` and lazy `readView`, `readAccessor`, and `readPrimitive` methods. `matchPrimitive(before, after, tolerances?)` takes two decoded primitives and reports candidate-to-baseline vertex indices. It flags ambiguity when multiple mappings work or the search finds a match but cannot rule out alternatives.

For ambiguous matches, `possibleSources` is a conservative list of eligible baseline indices for each candidate vertex. `remapAttribute` accepts a match or an explicit array of source-index groups. It rejects conflicting values unless given a `mergePolicy(values, candidateIndex, sourceIndices)` callback. To verify a sidecar, compare its candidate values with the remapped result. Copying the baseline cube's sidecar unchanged leaves it in the wrong order.

### Optional Meshopt adapter

To compare `EXT_meshopt_compression`, provide a trusted local module exporting `MeshoptDecoder` or a default decoder. With the upstream Meshopt package available, the same demo can encode the reordered and flipped fixtures:

```sh
node examples/generate.js --meshopt-encoder node_modules/meshoptimizer/index.js .glb-parity-compressed
glb-parity --meshopt-decoder node_modules/meshoptimizer/index.js \
  .glb-parity-compressed/baseline.glb .glb-parity-compressed/reordered.glb
```

The CLI allows five seconds for the module to load and its `ready` promise to settle. For library use, await `ready` and pass `{ meshoptDecoder }` as the fourth argument to `compareGlb` or the second argument to `parseGlb`. The decoder must implement synchronous `decodeGltfBuffer`. The comparison uses the decoded payload and requires a decoder even when a fallback buffer exists.

## What it checks

- Mesh, primitive, vertex, and index counts, plus connectivity and triangle winding.
- Bounds from decoded positions, all vertex attributes and morph deltas, and local and inherited node transforms.
- Core PBR factors, material assignments, samplers, and embedded PNG or JPEG dimensions, format, alpha capability, and exact image bytes.
- Raw UV bounds and per-vertex values, plus the ranges after material texture transforms. Matching tiled UVs pass.
- Strided, sparse, normalized, and matrix accessor layouts, with support for `KHR_mesh_quantization`, `KHR_texture_transform`, and `KHR_materials_unlit`.

Mesh, primitive, node, and scene slots are paired by index. Material and image references resolve through their usage. Bounds describe base geometry. Morph deltas and weights are checked separately. Texture alpha capability comes from format metadata. An image re-encode changes the byte digest even if it produces the same pixels.

The comparison covers self-contained static GLB 2.0 assets. External files, animations, skins, and unrecognized extensions produce input errors.

Each input GLB has a budget of 4 million decoded accessor components and 64 MiB of decoded Meshopt views. The accessor budget includes implicit zeros and sparse indices and overrides. Each primitive is limited to 250,000 vertices and 250,000 topology cells. A cell is a point, line segment, or triangle after expanding the drawing mode. Exceeding a budget produces an input error even for a small file. Ambiguous matching also uses bounded search.

Run the synthetic test suite with `npm test`. Licensed under [MIT](LICENSE).
