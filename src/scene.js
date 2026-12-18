import { entry, requireInput } from './glb.js';
import { vector } from './appearance.js';

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function localMatrix(node) {
  if (node.matrix !== undefined) {
    requireInput(node.translation === undefined && node.rotation === undefined && node.scale === undefined,
      'Node must use matrix or TRS');
    return vector(node.matrix, 16, 'node matrix');
  }
  const [tx, ty, tz] = vector(node.translation ?? [0, 0, 0], 3, 'node translation');
  const [sx, sy, sz] = vector(node.scale ?? [1, 1, 1], 3, 'node scale');
  const [x, y, z, w] = vector(node.rotation ?? [0, 0, 0, 1], 4, 'node rotation');
  requireInput(Math.abs(Math.hypot(x, y, z, w) - 1) <= 1e-4, 'Expected a unit node quaternion');
  return [
    sx * (1 - 2 * (y * y + z * z)), sx * 2 * (x * y + z * w), sx * 2 * (x * z - y * w), 0,
    sy * 2 * (x * y - z * w), sy * (1 - 2 * (x * x + z * z)), sy * 2 * (y * z + x * w), 0,
    sz * 2 * (x * z + y * w), sz * 2 * (y * z - x * w), sz * (1 - 2 * (x * x + y * y)), 0,
    tx, ty, tz, 1,
  ];
}

function multiply(a, b) {
  const result = [];
  for (let column = 0; column < 16; column += 4) {
    for (let row = 0; row < 4; row++) {
      result.push(a[row] * b[column] + a[row + 4] * b[column + 1]
        + a[row + 8] * b[column + 2] + a[row + 12] * b[column + 3]);
    }
  }
  return vector(result, 16, 'world matrix');
}

export function bounds({ values, size }, matrix) {
  const min = new Array(size).fill(Infinity);
  const max = new Array(size).fill(-Infinity);
  for (let i = 0; i < values.length; i += size) {
    for (let axis = 0; axis < size; axis++) {
      const value = matrix ? matrix[axis] * values[i] + matrix[axis + 4] * values[i + 1]
        + matrix[axis + 8] * values[i + 2] + matrix[axis + 12] : values[i + axis];
      min[axis] = Math.min(min[axis], value);
      max[axis] = Math.max(max[axis], value);
    }
  }
  return vector([...min, ...max], 2 * size, 'bounds');
}

export function uvBounds(attribute, { rotation, offset, scale }) {
  const cos = Math.cos(rotation);
  const sin = Math.sin(rotation);
  const values = new Float64Array(attribute.values.length);
  for (let i = 0; i < values.length; i += 2) {
    const u = attribute.values[i] * scale[0];
    const v = attribute.values[i + 1] * scale[1];
    values[i] = cos * u - sin * v + offset[0];
    values[i + 1] = sin * u + cos * v + offset[1];
  }
  return bounds({ values, size: 2 });
}

// Names and extras are application metadata, as they are on nodes, meshes and materials.
function cameraSemantics(camera) {
  requireInput(camera !== null && typeof camera === 'object', 'Expected a camera object');
  const { name, extras, ...semantics } = camera;
  for (const projection of ['perspective', 'orthographic']) {
    if (semantics[projection] !== null && typeof semantics[projection] === 'object') {
      const { extras: ignored, ...values } = semantics[projection];
      semantics[projection] = values;
    }
  }
  return semantics;
}

export function readScene(document, meshes) {
  const nodes = (document.nodes ?? []).map(node => {
    const mesh = node.mesh === undefined ? undefined : entry(meshes, node.mesh, 'node mesh');
    const children = node.children ?? [];
    requireInput(Array.isArray(children), 'Expected node children array');
    return {
      mesh: node.mesh ?? null,
      camera: node.camera ?? null,
      children,
      local: localMatrix(node),
      weights: vector(node.weights ?? mesh?.weights ?? [], mesh?.weights.length ?? 0, 'node morph weights'),
    };
  });
  const parents = new Array(nodes.length).fill(-1);
  const cameras = (document.cameras ?? []).map(cameraSemantics);
  for (const [index, node] of nodes.entries()) {
    if (node.camera !== null) entry(cameras, node.camera, 'node camera');
    for (const child of node.children) {
      entry(nodes, child, 'node child');
      requireInput(parents[child] === -1, 'Node hierarchy has multiple parents or duplicate children');
      parents[child] = index;
    }
  }
  const queue = [...nodes.keys()].filter(index => parents[index] === -1);
  for (let next = 0; next < queue.length; next++) {
    const index = queue[next];
    const node = nodes[index];
    node.world = multiply(nodes[parents[index]]?.world ?? IDENTITY, node.local);
    for (const child of node.children) queue.push(child);
  }
  requireInput(queue.length === nodes.length, 'Node hierarchy contains a cycle');

  const scenes = (document.scenes ?? []).map(scene => (scene.nodes ?? []).map(root => {
    entry(nodes, root, 'scene root');
    requireInput(parents[root] === -1, 'Scene root is a child of another node');
    return root;
  }));
  if (document.scene !== undefined) entry(scenes, document.scene, 'default scene');
  return { nodes, scenes, scene: document.scene ?? null, cameras };
}
