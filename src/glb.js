import { Buffer } from 'node:buffer';

const JSON_CHUNK = 0x4e4f534a;
const BIN_CHUNK = 0x004e4942;
const MESHOPT = 'EXT_meshopt_compression';
const MAX_COMPONENTS = 16_000_000;
const MAX_DOCUMENT_COMPONENTS = 4_000_000;
const MAX_DOCUMENT_MESHOPT_BYTES = 64 * 1024 * 1024;
const MAX_PRIMITIVE_VERTICES = 250_000;
const MAX_PRIMITIVE_CELLS = 250_000;
const COMPONENTS = new Map([
  [5120, [1, 'getInt8', 127]], [5121, [1, 'getUint8', 255]],
  [5122, [2, 'getInt16', 32767]], [5123, [2, 'getUint16', 65535]],
  [5125, [4, 'getUint32']], [5126, [4, 'getFloat32']],
]);
const SHAPES = new Map([
  ['SCALAR', [1, 1]], ['VEC2', [2, 1]], ['VEC3', [3, 1]], ['VEC4', [4, 1]],
  ['MAT2', [2, 2]], ['MAT3', [3, 3]], ['MAT4', [4, 4]],
]);

export function requireInput(condition, detail) {
  if (!condition) throw new Error(detail);
}

export function errorMessage(error) {
  try {
    return String(error?.message ?? error);
  } catch {
    return 'Unknown error';
  }
}

export function checkPrimitiveSize(mode, elements, vertices) {
  requireInput(Number.isInteger(mode) && mode >= 0 && mode <= 6
    && Number.isSafeInteger(elements) && elements >= [1, 2, 2, 2, 3, 3, 3][mode]
    && (mode !== 1 || elements % 2 === 0) && (mode !== 4 || elements % 3 === 0),
  'Invalid primitive mode or element count');
  requireInput(vertices <= MAX_PRIMITIVE_VERTICES, 'Primitive vertex limit exceeded');
  const cells = [elements, elements / 2, elements, elements - 1, elements / 3, elements - 2, elements - 2][mode];
  requireInput(cells <= MAX_PRIMITIVE_CELLS, 'Primitive cell limit exceeded');
}

export function integer(value, label, min = 0) {
  requireInput(Number.isSafeInteger(value) && value >= min, `${label}: invalid integer`);
  return value;
}

export function entry(list, index, label) {
  integer(index, label);
  requireInput(Array.isArray(list) && index < list.length, `${label}: index out of range`);
  return list[index];
}

export function decodeDataUri(uri, label) {
  const match = typeof uri === 'string' && /^data:([^;,]+);base64,([a-z0-9+/]*={0,2})$/i.exec(uri);
  requireInput(match && match[2].length % 4 === 0, `${label}: expected an embedded base64 data URI`);
  return { mime: match[1].toLowerCase(), bytes: Buffer.from(match[2], 'base64') };
}

function readChunks(bytes) {
  requireInput(bytes instanceof Uint8Array, 'Expected a Uint8Array or Buffer');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  requireInput(view.byteLength >= 20 && view.getUint32(0, true) === 0x46546c67, 'Invalid GLB header');
  requireInput(view.getUint32(4, true) === 2, 'Expected GLB container version 2');
  requireInput(view.getUint32(8, true) === bytes.byteLength, 'GLB length does not match header');

  let document;
  let binary;
  let chunkIndex = 0;
  for (let offset = 12; offset < bytes.length; chunkIndex++) {
    requireInput(offset + 8 <= bytes.length, 'Truncated GLB chunk header');
    const size = view.getUint32(offset, true);
    const type = view.getUint32(offset + 4, true);
    const end = offset + 8 + size;
    requireInput(size % 4 === 0 && end <= bytes.length, 'Invalid GLB chunk length');
    const data = bytes.subarray(offset + 8, end);
    if (chunkIndex === 0) requireInput(type === JSON_CHUNK, 'First GLB chunk must be JSON');
    if (type === JSON_CHUNK) {
      requireInput(chunkIndex === 0, 'Unexpected second JSON chunk');
      try {
        document = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
      } catch (cause) {
        throw new Error('Invalid UTF-8 or JSON in GLB', { cause });
      }
    }
    if (type === BIN_CHUNK) {
      requireInput(chunkIndex === 1, 'BIN must be the second GLB chunk');
      binary = data;
    }
    offset = end;
  }
  requireInput(document?.asset?.version === '2.0', 'Expected glTF asset version 2.0');
  requireInput(document.asset.minVersion === undefined || document.asset.minVersion === '2.0',
    'Unsupported glTF minimum version');
  return { document, binary };
}

export function parseGlb(bytes, { meshoptDecoder } = {}) {
  const { document, binary } = readChunks(bytes);
  const buffers = new Map();
  const views = new Map();
  const accessors = new Map();
  let decodedComponents = 0;
  let decodedMeshoptBytes = 0;
  if (binary !== undefined) {
    const first = document.buffers?.[0];
    const length = integer(first?.byteLength, 'buffers[0].byteLength', 1);
    requireInput(first.uri === undefined && binary.length >= length && binary.length - length <= 3
      && binary.subarray(length).every(byte => byte === 0), 'Invalid GLB BIN buffer or padding');
    buffers.set(0, binary.subarray(0, length));
  }

  function bufferSlice(description, label) {
    const index = description.buffer;
    const buffer = entry(document.buffers, index, label);
    const offset = integer(description.byteOffset ?? 0, `${label}.byteOffset`);
    const length = integer(description.byteLength, `${label}.byteLength`, 1);
    const limit = integer(buffer.byteLength, `buffers[${index}].byteLength`, 1);
    requireInput(length <= limit - offset, `${label}: outside buffer`);
    if (!buffers.has(index)) {
      const { mime, bytes: data } = decodeDataUri(buffer.uri, `buffers[${index}]`);
      requireInput(['application/octet-stream', 'application/gltf-buffer'].includes(mime) && data.length >= limit,
        `buffers[${index}]: invalid buffer data`);
      buffers.set(index, data);
    }
    return buffers.get(index).subarray(offset, offset + length);
  }

  function readView(index) {
    if (views.has(index)) return views.get(index);
    const label = `bufferViews[${index}]`;
    const description = entry(document.bufferViews, index, label);
    const compression = description.extensions?.[MESHOPT];
    if (!compression) {
      views.set(index, bufferSlice(description, label));
      return views.get(index);
    }
    requireInput(typeof meshoptDecoder?.decodeGltfBuffer === 'function', `${label}: ${MESHOPT} needs a decoder`);
    const count = integer(compression.count, `${label} compression count`, 1);
    const stride = integer(compression.byteStride, `${label} compression stride`, 1);
    const { mode, filter = 'NONE' } = compression;
    requireInput(
      (mode === 'ATTRIBUTES' && stride % 4 === 0 && stride <= 256)
        || (mode === 'INDICES' && [2, 4].includes(stride))
        || (mode === 'TRIANGLES' && [2, 4].includes(stride) && count % 3 === 0),
      `${label}: invalid compression mode, stride or count`);
    requireInput(filter === 'NONE' || (mode === 'ATTRIBUTES' &&
      ((filter === 'OCTAHEDRAL' && [4, 8].includes(stride))
        || (filter === 'QUATERNION' && stride === 8)
        || filter === 'EXPONENTIAL')), `${label}: invalid compression filter`);
    const size = count * stride;
    const parent = entry(document.buffers, description.buffer, label);
    const offset = integer(description.byteOffset ?? 0, `${label}.byteOffset`);
    requireInput(Number.isSafeInteger(size) && size === description.byteLength
      && size <= integer(parent.byteLength, `${label} buffer length`, 1) - offset
      && (description.byteStride === undefined || description.byteStride === stride),
    `${label}: invalid or oversized decoded view`);
    requireInput(size <= MAX_DOCUMENT_MESHOPT_BYTES - decodedMeshoptBytes,
      `${label}: document decoded Meshopt byte limit exceeded`);
    const source = bufferSlice(compression, `${label} compression`);
    const target = new Uint8Array(size);
    const status = meshoptDecoder.decodeGltfBuffer(target, count, stride, source, mode, filter);
    if (typeof status?.then === 'function') {
      Promise.resolve(status).catch(() => {});
      throw new Error('Meshopt decoder must decode synchronously');
    }
    decodedMeshoptBytes += size;
    views.set(index, target);
    return target;
  }

  function readElements(index, offset, count, component, shape, normalized, packed = false) {
    const [width, getter, normalization] = component;
    const [rows, columns] = shape;
    const columnStride = columns === 1 ? rows * width : Math.ceil(rows * width / 4) * 4;
    const size = rows * columns;
    const dataLength = (columns - 1) * columnStride + rows * width;
    const description = entry(document.bufferViews, index, 'accessor bufferView');
    const data = readView(index);
    const stride = description.byteStride ?? columns * columnStride;
    const alignment = columns === 1 ? width : 4;
    const viewOffset = integer(description.byteOffset ?? 0, 'bufferView.byteOffset');
    requireInput(
      offset % width === 0 && (viewOffset + offset) % alignment === 0
        && (description.byteStride === undefined
          || (!packed && Number.isInteger(stride) && stride >= 4 && stride <= 252 && stride % 4 === 0))
        && stride >= columns * columnStride
        && offset + (count - 1) * stride + dataLength <= data.byteLength,
      'Accessor layout exceeds its buffer view or is misaligned');
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const values = new Float64Array(count * size);
    for (let i = 0; i < count; i++) {
      for (let column = 0; column < columns; column++) {
        for (let row = 0; row < rows; row++) {
          const value = view[getter](offset + i * stride + column * columnStride + row * width, true);
          requireInput(Number.isFinite(value), 'Accessor contains a non-finite value');
          values[i * size + column * rows + row] = normalized ? Math.max(-1, value / normalization) : value;
        }
      }
    }
    return values;
  }

  function readAccessor(index) {
    if (accessors.has(index)) return accessors.get(index);
    const label = `accessors[${index}]`;
    const description = entry(document.accessors, index, label);
    const { type, componentType, normalized = false, bufferView, sparse } = description;
    const component = COMPONENTS.get(componentType);
    const shape = SHAPES.get(type);
    requireInput(component && shape && typeof normalized === 'boolean' && (!normalized || component[2]),
      `${label}: invalid type, component type or normalization`);
    const size = shape[0] * shape[1];
    const count = integer(description.count, `${label}.count`, 1);
    requireInput(count <= Math.floor(MAX_COMPONENTS / size), `${label}: accessor exceeds component limit`);
    const offset = integer(description.byteOffset ?? 0, `${label}.byteOffset`);
    requireInput(bufferView !== undefined || description.byteOffset === undefined, `${label}: offset without buffer view`);
    let sparseCount = 0;
    if (sparse !== undefined) {
      sparseCount = integer(sparse?.count, `${label}.sparse.count`, 1);
      requireInput(sparseCount <= count && [5121, 5123, 5125].includes(sparse.indices?.componentType) && sparse.values,
        `${label}: invalid sparse accessor`);
    }
    const components = count * size + sparseCount * (size + 1);
    requireInput(components <= MAX_DOCUMENT_COMPONENTS - decodedComponents,
      `${label}: document decoded component limit exceeded`);
    const values = bufferView === undefined ? new Float64Array(count * size)
      : readElements(bufferView, offset, count, component, shape, normalized);
    if (sparse !== undefined) {
      const getOffset = part => integer(part.byteOffset ?? 0, `${label}.sparse.byteOffset`);
      const indices = readElements(sparse.indices.bufferView, getOffset(sparse.indices), sparseCount,
        COMPONENTS.get(sparse.indices.componentType), [1, 1], false, true);
      const overrides = readElements(sparse.values.bufferView, getOffset(sparse.values), sparseCount,
        component, shape, normalized, true);
      let previous = -1;
      for (const [i, vertex] of indices.entries()) {
        requireInput(vertex < count && vertex > previous, `${label}: sparse indices must increase within accessor`);
        values.set(overrides.subarray(i * size, (i + 1) * size), vertex * size);
        previous = vertex;
      }
    }
    const result = { type, componentType, normalized, count, size, values };
    decodedComponents += components;
    accessors.set(index, result);
    return result;
  }

  function readPrimitive(meshIndex, primitiveIndex) {
    const mesh = entry(document.meshes, meshIndex, 'mesh');
    const primitive = entry(mesh.primitives, primitiveIndex, 'primitive');
    const mode = primitive.mode ?? 4;
    const attributes = Object.fromEntries(Object.entries(primitive.attributes ?? {})
      .map(([name, index]) => [name, readAccessor(index)]));
    for (const [targetIndex, target] of (primitive.targets ?? []).entries()) {
      for (const [name, index] of Object.entries(target)) {
        attributes[`targets[${targetIndex}].${name}`] = readAccessor(index);
      }
    }
    const position = attributes.POSITION;
    requireInput(position?.type === 'VEC3', 'Primitive POSITION must be VEC3');
    for (const [name, attribute] of Object.entries(attributes)) {
      requireInput(attribute.count === position.count, `${name}: vertex count differs from POSITION`);
      if (name.startsWith('TEXCOORD_')) requireInput(attribute.type === 'VEC2', `${name}: expected VEC2`);
    }
    const elementCount = primitive.indices === undefined ? position.count
      : integer(entry(document.accessors, primitive.indices, 'primitive indices')?.count, 'Primitive index count', 1);
    checkPrimitiveSize(mode, elementCount, position.count);
    let indices;
    if (primitive.indices !== undefined) {
      const accessor = readAccessor(primitive.indices);
      requireInput(accessor.type === 'SCALAR' && !accessor.normalized && [5121, 5123, 5125].includes(accessor.componentType),
        'Primitive indices must be unsigned scalars');
      const restart = { 5121: 255, 5123: 65535, 5125: 4294967295 }[accessor.componentType];
      requireInput(accessor.values.every(index => index < position.count && index !== restart),
        'Primitive index is out of range or reserved');
      indices = accessor.values;
    }
    return { attributes, indices, mode, vertexCount: position.count,
      indexCount: indices?.length ?? 0, material: primitive.material, targetCount: primitive.targets?.length ?? 0 };
  }

  return { document, readView, readAccessor, readPrimitive };
}
