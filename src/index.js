import { isDeepStrictEqual } from 'node:util';
import { errorMessage, parseGlb, requireInput } from './glb.js';
import { readAppearance, vector } from './appearance.js';
import { getTolerances, matchPrimitive } from './match.js';
import { bounds, readScene, uvBounds } from './scene.js';

export { parseGlb } from './glb.js';
export { DEFAULT_TOLERANCES, matchPrimitive, remapAttribute } from './match.js';

const EXTENSIONS = new Set([
  'EXT_meshopt_compression', 'KHR_mesh_quantization', 'KHR_texture_transform', 'KHR_materials_unlit',
]);

function checkExtensions(document) {
  const check = names => {
    for (const name of names) requireInput(EXTENSIONS.has(name), `Unsupported glTF extension: ${name}`);
  };
  check(document.extensionsUsed ?? []);
  check(document.extensionsRequired ?? []);
  const pending = [document];
  while (pending.length) {
    for (const [key, value] of Object.entries(pending.pop())) {
      if (value === null || typeof value !== 'object' || key === 'extras') continue;
      if (key === 'extensions') check(Object.keys(value));
      else pending.push(value);
    }
  }
}

function snapshot(bytes, options, label) {
  try {
    const glb = parseGlb(bytes, options);
    const { document } = glb;
    checkExtensions(document);
    requireInput(!document.animations?.length && !document.skins?.length, 'Animated and skinned models are unsupported');
    const appearance = readAppearance(glb);
    const counts = { meshes: 0, primitives: 0, vertices: 0, indices: 0, nodes: 0 };
    const meshes = (document.meshes ?? []).map((mesh, meshIndex) => {
      requireInput(Array.isArray(mesh.primitives) && mesh.primitives.length > 0, 'Expected mesh primitives');
      const primitives = mesh.primitives.map((_, index) => {
        const data = glb.readPrimitive(meshIndex, index);
        const material = appearance.material(data.material);
        const uvRanges = Object.fromEntries(Object.entries(data.attributes)
          .filter(([name]) => name.startsWith('TEXCOORD_')).map(([name, attribute]) => [name, bounds(attribute)]));
        const sampledRanges = {};
        for (const [slot, binding] of Object.entries(material.slots)) {
          if (binding === undefined) continue;
          const attribute = data.attributes[`TEXCOORD_${binding.uv.set}`];
          requireInput(attribute, `Texture slot ${slot} needs TEXCOORD_${binding.uv.set}`);
          sampledRanges[slot] = uvBounds(attribute, binding.uv);
        }
        counts.primitives++;
        counts.vertices += data.vertexCount;
        counts.indices += data.indexCount;
        return { data, material, uvRanges, sampledRanges, bounds: bounds(data.attributes.POSITION) };
      });
      const targetCount = primitives[0].data.targetCount;
      requireInput(primitives.every(p => p.data.targetCount === targetCount), 'Inconsistent mesh morph target count');
      const weights = vector(mesh.weights ?? new Array(targetCount).fill(0), targetCount, 'mesh morph weights');
      return { primitives, weights };
    });
    const scene = readScene(document, meshes);
    counts.meshes = meshes.length;
    counts.nodes = scene.nodes.length;
    return { meshes, ...scene, unused: appearance.unreferenced(), counts };
  } catch (cause) {
    throw new Error(`${label}: ${errorMessage(cause)}`, { cause });
  }
}

function differs(a, b, tolerance) {
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) > tolerance;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length !== b.length || a.some((value, index) => differs(value, b[index], tolerance));
  }
  return !isDeepStrictEqual(a, b);
}

const MATCH_MESSAGES = {
  'primitive-mode': 'Primitive drawing mode changed',
  'attribute-layout': 'Attribute names or component counts changed',
  position: 'Decoded positions could not be matched',
  'uv-values': 'Per-vertex texture coordinates changed',
  'attribute-values': 'Per-vertex attribute values changed',
  topology: 'No one-to-one vertex mapping preserves connectivity and winding',
};

export function compareGlb(before, after, overrides, options) {
  const tolerance = getTolerances(overrides);
  const a = snapshot(before, options, 'Baseline');
  const b = snapshot(after, options, 'Candidate');
  const differences = [];
  function delta(code, path, left, right, epsilon = 0) {
    if (differs(left, right, epsilon)) differences.push({ code, path, before: left, after: right });
  }

  function eachPair(left, right, visit) {
    for (let i = 0; i < Math.min(left.length, right.length); i++) visit(left[i], right[i], i);
  }

  function compareImage(left, right, path) {
    delta('texture-dimensions', `${path}.size`, [left.width, left.height], [right.width, right.height]);
    delta('texture-format', `${path}.format`, left.format, right.format);
    delta('texture-alpha', `${path}.alpha`, left.alpha, right.alpha);
    delta('texture-content', `${path}.sha256`, left.sha256, right.sha256);
  }

  function compareTexture(left, right, path) {
    compareImage(left.image, right.image, `${path}.image`);
    delta('texture-sampler', `${path}.sampler`, left.sampler, right.sampler);
  }

  function compareMaterial(left, right, path) {
    for (const [name, value] of Object.entries(left.factors)) {
      delta('material-factor', `${path}.${name}`, value, right.factors[name], tolerance.material);
    }
    for (const [name, slot] of Object.entries(left.slots)) {
      const other = right.slots[name];
      const slotPath = `${path}.textures.${name}`;
      if (!slot || !other) {
        delta('texture-binding', slotPath, Boolean(slot), Boolean(other));
        continue;
      }
      compareTexture(slot.texture, other.texture, slotPath);
      delta('texture-coordinate-set', `${slotPath}.texCoord`, slot.uv.set, other.uv.set);
      for (const property of ['offset', 'rotation', 'scale']) {
        delta('uv-transform', `${slotPath}.${property}`, slot.uv[property], other.uv[property], tolerance.uv);
      }
    }
  }

  function compareRanges(left, right, path) {
    for (const name of new Set([...Object.keys(left), ...Object.keys(right)])) {
      delta('uv-range', `${path}.${name}`, left[name] ?? null, right[name] ?? null, tolerance.uv);
    }
  }

  delta('mesh-count', 'meshes.length', a.meshes.length, b.meshes.length);
  eachPair(a.meshes, b.meshes, (leftMesh, rightMesh, meshIndex) => {
    const meshPath = `meshes[${meshIndex}]`;
    delta('primitive-count', `${meshPath}.primitives.length`, leftMesh.primitives.length, rightMesh.primitives.length);
    delta('morph-weights', `${meshPath}.weights`, leftMesh.weights, rightMesh.weights, tolerance.attribute);
    eachPair(leftMesh.primitives, rightMesh.primitives, (left, right, i) => {
      const path = `${meshPath}.primitives[${i}]`;
      delta('vertex-count', `${path}.vertexCount`, left.data.vertexCount, right.data.vertexCount);
      delta('index-count', `${path}.indexCount`, left.data.indexCount, right.data.indexCount);
      delta('bounds', `${path}.bounds`, left.bounds, right.bounds, tolerance.bounds);
      compareRanges(left.uvRanges, right.uvRanges, `${path}.uvRanges`);
      compareRanges(left.sampledRanges, right.sampledRanges, `${path}.sampledUvRanges`);
      compareMaterial(left.material, right.material, `${path}.material`);
      for (const code of matchPrimitive(left.data, right.data, tolerance).issues) {
        if (code !== 'vertex-count' && code !== 'index-count') differences.push({ code, path, message: MATCH_MESSAGES[code] });
      }
    });
  });

  delta('node-count', 'nodes.length', a.nodes.length, b.nodes.length);
  eachPair(a.nodes, b.nodes, (left, right, index) => {
    const path = `nodes[${index}]`;
    delta('node-binding', `${path}.mesh`, left.mesh, right.mesh);
    delta('node-binding', `${path}.camera`, left.camera, right.camera);
    delta('node-hierarchy', `${path}.children`, left.children, right.children);
    delta('node-transform', `${path}.localMatrix`, left.local, right.local, tolerance.transform);
    delta('node-transform', `${path}.worldMatrix`, left.world, right.world, tolerance.transform);
    delta('morph-weights', `${path}.weights`, left.weights, right.weights, tolerance.attribute);
    if (left.mesh !== null && right.mesh !== null) {
      eachPair(a.meshes[left.mesh].primitives, b.meshes[right.mesh].primitives, (p, q, primitiveIndex) => {
        const box = (primitive, node) => bounds(primitive.data.attributes.POSITION, node.world);
        delta('world-bounds', `${path}.primitives[${primitiveIndex}].worldBounds`,
          box(p, left), box(q, right), tolerance.bounds);
      });
    }
  });
  delta('scenes', 'scenes', a.scenes, b.scenes);
  delta('scenes', 'scene', a.scene, b.scene);
  delta('cameras', 'cameras', a.cameras, b.cameras);
  const visits = { materials: compareMaterial, textures: compareTexture, images: compareImage };
  for (const [key, visit] of Object.entries(visits)) {
    delta('unused-resource-count', `unreferenced.${key}.length`, a.unused[key].length, b.unused[key].length);
    eachPair(a.unused[key], b.unused[key], (left, right, index) => visit(left, right, `unreferenced.${key}[${index}]`));
  }
  const ok = differences.length === 0;
  return { ok, verdict: ok ? 'pass' : 'regression', counts: { baseline: a.counts, candidate: b.counts }, differences };
}
