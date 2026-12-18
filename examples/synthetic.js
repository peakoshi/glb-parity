import { Buffer } from 'node:buffer';
import { deflateSync } from 'node:zlib';

export function packGlb(document, binary, unknown = false) {
  function chunk(type, input, pad) {
    const bytes = Buffer.from(input);
    const output = Buffer.alloc(8 + Math.ceil(bytes.length / 4) * 4, pad);
    output.writeUInt32LE(output.length - 8, 0);
    output.writeUInt32LE(type, 4);
    bytes.copy(output, 8);
    return output;
  }
  const chunks = [chunk(0x4e4f534a, JSON.stringify({ asset: { version: '2.0' }, ...document }), 0x20)];
  if (binary !== undefined) chunks.push(chunk(0x004e4942, binary, 0));
  if (unknown) chunks.push(chunk(0x000000ff, [1, 2, 3, 4], 0));
  const header = Buffer.alloc(12);
  header.write('glTF');
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + chunks.reduce((sum, bytes) => sum + bytes.length, 0), 8);
  return Buffer.concat([header, ...chunks]);
}

export function png({ width = 1, height = 1, alpha = false, transparent = false, red = 125 } = {}) {
  function chunk(type, payload) {
    const bytes = Buffer.alloc(payload.length + 12);
    bytes.writeUInt32BE(payload.length);
    bytes.write(type, 4);
    payload.copy(bytes, 8);
    let crc = 0xffffffff;
    for (const byte of bytes.subarray(4, -4)) {
      crc ^= byte;
      for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    bytes.writeUInt32BE((~crc) >>> 0, bytes.length - 4);
    return bytes;
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header.set([8, alpha ? 6 : 2], 8);
  const pixel = alpha ? [red, 160, 220, 255] : [red, 160, 220];
  const stride = 1 + width * pixel.length;
  const pixels = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) pixels.set(pixel, y * stride + 1 + x * pixel.length);
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    ...(transparent ? [chunk('tRNS', Buffer.from([0, red, 0, 160, 0, 220]))] : []),
    chunk('IDAT', deflateSync(pixels)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

export function cube({ reorder = false } = {}) {
  const positions = [];
  const uv = [];
  const normals = [];
  const color = [];
  const indices = [];
  const frames = [
    [[1, 0, 0], [0, 1, 0], [0, 0, 1]], [[-1, 0, 0], [0, -1, 0], [0, 0, 1]],
    [[0, 1, 0], [0, 0, 1], [1, 0, 0]], [[0, -1, 0], [0, 0, 1], [-1, 0, 0]],
    [[0, 0, 1], [1, 0, 0], [0, 1, 0]], [[0, 0, -1], [-1, 0, 0], [0, 1, 0]],
  ];
  const corners = [[0, 0], [1, 0], [1, 1], [0, 1]];
  for (const [face, [normal, u, v]] of frames.entries()) {
    for (const [index, [s, t]] of corners.entries()) {
      positions.push(normal.map((n, i) => n + (2 * s - 1) * u[i] + (2 * t - 1) * v[i]));
      uv.push(corners[(index + face) % corners.length].slice());
      normals.push(normal);
      color.push([40 * face, 50 + 10 * index, 220, 255]);
    }
    indices.push(...[0, 1, 2, 0, 2, 3].map(i => i + 4 * face));
  }
  if (!reorder) return { positions, uv, normals, color, indices };
  const order = positions.map((_, i) => (i * 5 + 7) % positions.length);
  const triangles = [];
  for (let i = indices.length - 3; i >= 0; i -= 3) {
    triangles.push(...[indices[i + 1], indices[i + 2], indices[i]].map(index => order.indexOf(index)));
  }
  const permute = rows => order.map(i => rows[i]);
  return { positions: permute(positions), uv: permute(uv), normals: permute(normals), color: permute(color), indices: triangles };
}

export function cubeGlb({ geometry = cube(), texture = png(), mime = 'image/png', dataUri = false,
  encoder, configure = () => {} } = {}) {
  const chunks = [];
  let offset = 0;
  let decodedLength = 0;
  const extension = 'EXT_meshopt_compression';
  const document = {
    buffers: [{ byteLength: 0 }],
    bufferViews: [],
    accessors: [],
    meshes: [{ primitives: [{ attributes: {}, material: 0 }] }],
    nodes: [{ children: [1] }, { mesh: 0 }],
    scenes: [{ nodes: [0] }],
    scene: 0,
    images: [],
    textures: [{ source: 0 }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
  };
  function write(bytes) {
    const start = offset;
    const chunk = Buffer.alloc(Math.ceil(bytes.length / 4) * 4);
    chunk.set(bytes);
    chunks.push(chunk);
    offset += chunk.length;
    return { buffer: 0, byteOffset: start, byteLength: bytes.length };
  }

  function view(bytes, count, stride, mode) {
    let descriptor;
    if (encoder && mode) {
      descriptor = {
        buffer: 1, byteOffset: decodedLength, byteLength: bytes.length,
        extensions: {
          [extension]: { ...write(encoder.encodeGltfBuffer(bytes, count, stride, mode)), count, byteStride: stride, mode },
        },
      };
      decodedLength += Math.ceil(bytes.length / 4) * 4;
    } else descriptor = write(bytes);
    if (mode === 'ATTRIBUTES') descriptor.byteStride = stride;
    if (mode) descriptor.target = mode === 'ATTRIBUTES' ? 34962 : 34963;
    return document.bufferViews.push(descriptor) - 1;
  }

  function attribute(rows, type, componentType, target) {
    const size = rows[0].length;
    const width = { 5126: 4, 5123: 2, 5121: 1 }[componentType];
    const stride = target === 'ATTRIBUTES' ? Math.ceil(size * width / 4) * 4 : size * width;
    const bytes = Buffer.alloc(rows.length * stride);
    const write = { 5126: 'writeFloatLE', 5123: 'writeUInt16LE', 5121: 'writeUInt8' }[componentType];
    rows.forEach((row, i) => row.forEach((num, j) => bytes[write](num, i * stride + j * width)));
    const descriptor = { bufferView: view(bytes, rows.length, stride, target), count: rows.length, type, componentType };
    return document.accessors.push(descriptor) - 1;
  }

  const primitive = document.meshes[0].primitives[0];
  primitive.attributes.POSITION = attribute(geometry.positions, 'VEC3', 5126, 'ATTRIBUTES');
  const position = document.accessors[primitive.attributes.POSITION];
  position.min = [0, 1, 2].map(i => geometry.positions.reduce((n, row) => Math.min(n, row[i]), Infinity));
  position.max = [0, 1, 2].map(i => geometry.positions.reduce((n, row) => Math.max(n, row[i]), -Infinity));
  primitive.attributes.NORMAL = attribute(geometry.normals, 'VEC3', 5126, 'ATTRIBUTES');
  primitive.attributes.TEXCOORD_0 = attribute(geometry.uv, 'VEC2', 5126, 'ATTRIBUTES');
  primitive.attributes.COLOR_0 = attribute(geometry.color, 'VEC4', 5121, 'ATTRIBUTES');
  document.accessors[primitive.attributes.COLOR_0].normalized = true;
  primitive.indices = attribute(geometry.indices.map(index => [index]), 'SCALAR', 5123, 'TRIANGLES');
  document.images.push(dataUri ? { uri: `data:${mime};base64,${texture.toString('base64')}` }
    : { bufferView: view(texture), mimeType: mime });
  if (encoder) {
    document.buffers.push({ byteLength: decodedLength, extensions: { [extension]: { fallback: true } } });
    document.extensionsUsed = [extension];
    document.extensionsRequired = [extension];
  }
  document.buffers[0].byteLength = offset;
  configure(document);
  return packGlb(document, Buffer.concat(chunks));
}
