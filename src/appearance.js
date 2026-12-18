import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { decodeDataUri, entry, integer, requireInput } from './glb.js';

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const JPEG_FRAMES = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

function pngMetadata(bytes) {
  requireInput(bytes.length >= 33 && bytes.readUInt32BE(8) === 13 && bytes.toString('ascii', 12, 16) === 'IHDR',
    'Invalid PNG header');
  const width = integer(bytes.readUInt32BE(16), 'PNG width', 1);
  const height = integer(bytes.readUInt32BE(20), 'PNG height', 1);
  const color = bytes[25];
  requireInput([0, 2, 3, 4, 6].includes(color), 'Invalid PNG color type');
  let alpha = color === 4 || color === 6;
  let imageData = false;
  for (let offset = 33; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    offset += 12 + length;
    requireInput(offset <= bytes.length, 'Truncated PNG chunk');
    if (type === 'tRNS') alpha = true;
    if (type === 'IDAT') imageData = true;
    if (type === 'IEND' && imageData && length === 0 && offset === bytes.length) return { width, height, alpha };
  }
  throw new Error('PNG is missing image data or its end chunk');
}

function jpegMetadata(bytes) {
  let frame;
  for (let offset = 2; offset < bytes.length;) {
    requireInput(bytes[offset++] === 0xff, 'Invalid JPEG marker');
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    requireInput(offset + 2 <= bytes.length && marker !== 0 && marker !== 0xd9, 'Truncated JPEG');
    const length = bytes.readUInt16BE(offset);
    requireInput(length >= 2 && length <= bytes.length - offset, 'Invalid JPEG segment length');
    if (JPEG_FRAMES.has(marker)) {
      requireInput(length >= 8, 'Truncated JPEG frame');
      frame = {
        width: integer(bytes.readUInt16BE(offset + 5), 'JPEG width', 1),
        height: integer(bytes.readUInt16BE(offset + 3), 'JPEG height', 1),
        alpha: false,
      };
    }
    if (marker === 0xda) {
      requireInput(frame && bytes.readUInt16BE(bytes.length - 2) === 0xffd9, 'Missing JPEG frame or end marker');
      return frame;
    }
    offset += length;
  }
  throw new Error('JPEG is missing scan data');
}

function describeImage(input, mime) {
  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  let format;
  let metadata;
  if (bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    format = 'image/png';
    metadata = pngMetadata(bytes);
  } else if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    format = 'image/jpeg';
    metadata = jpegMetadata(bytes);
  } else {
    throw new Error('Expected embedded PNG or JPEG');
  }
  requireInput(mime === format, 'Image MIME type differs from its binary format');
  return { ...metadata, format, sha256: createHash('sha256').update(bytes).digest('hex') };
}

export function scalar(value, label) {
  requireInput(Number.isFinite(value), `${label}: expected a finite number`);
  return value;
}

export function vector(value, size, label) {
  requireInput(Array.isArray(value) && value.length === size && value.every(Number.isFinite),
    `${label}: expected ${size} finite numbers`);
  return value;
}

export function readAppearance({ document, readView }) {
  const unreferenced = {
    materials: new Set((document.materials ?? []).keys()),
    textures: new Set((document.textures ?? []).keys()),
    images: new Set((document.images ?? []).keys()),
  };
  function image(index) {
    unreferenced.images.delete(index);
    return entry(images, index, 'image');
  }
  function texture(index) {
    unreferenced.textures.delete(index);
    return entry(textures, index, 'texture');
  }

  const images = (document.images ?? []).map((image, index) => {
    try {
      requireInput((image.bufferView !== undefined) !== (image.uri !== undefined), 'Expected one image source');
      if (image.bufferView !== undefined) return describeImage(readView(image.bufferView), image.mimeType);
      const { bytes, mime } = decodeDataUri(image.uri, 'image');
      requireInput(image.mimeType === undefined || image.mimeType === mime, 'Image MIME types disagree');
      return describeImage(bytes, mime);
    } catch (cause) {
      throw new Error(`images[${index}]: ${cause.message}`, { cause });
    }
  });
  const textures = (document.textures ?? []).map(description => {
    const sampler = description.sampler === undefined ? {} : entry(document.samplers, description.sampler, 'sampler');
    return {
      image: image(description.source),
      sampler: {
        magFilter: sampler.magFilter ?? null,
        minFilter: sampler.minFilter ?? null,
        wrapS: sampler.wrapS ?? 10497,
        wrapT: sampler.wrapT ?? 10497,
      },
    };
  });

  function slot(info) {
    if (info === undefined) return undefined;
    const transform = info.extensions?.KHR_texture_transform ?? {};
    return {
      texture: texture(info.index),
      uv: {
        set: integer(transform.texCoord ?? info.texCoord ?? 0, 'texture texCoord'),
        offset: vector(transform.offset ?? [0, 0], 2, 'texture offset'),
        scale: vector(transform.scale ?? [1, 1], 2, 'texture scale'),
        rotation: scalar(transform.rotation ?? 0, 'texture rotation'),
      },
    };
  }

  function material(description) {
    const pbr = description.pbrMetallicRoughness ?? {};
    const alphaMode = description.alphaMode ?? 'OPAQUE';
    const alphaCutoff = scalar(description.alphaCutoff ?? 0.5, 'alphaCutoff');
    return {
      factors: {
        baseColorFactor: vector(pbr.baseColorFactor ?? [1, 1, 1, 1], 4, 'baseColorFactor'),
        metallicFactor: scalar(pbr.metallicFactor ?? 1, 'metallicFactor'),
        roughnessFactor: scalar(pbr.roughnessFactor ?? 1, 'roughnessFactor'),
        emissiveFactor: vector(description.emissiveFactor ?? [0, 0, 0], 3, 'emissiveFactor'),
        alphaMode,
        alphaCutoff: alphaMode === 'MASK' ? alphaCutoff : 0.5, // unused in other modes
        doubleSided: description.doubleSided ?? false,
        normalScale: scalar(description.normalTexture?.scale ?? 1, 'normal scale'),
        occlusionStrength: scalar(description.occlusionTexture?.strength ?? 1, 'occlusion strength'),
        unlit: Object.hasOwn(description.extensions ?? {}, 'KHR_materials_unlit'),
      },
      slots: {
        baseColor: slot(pbr.baseColorTexture),
        metallicRoughness: slot(pbr.metallicRoughnessTexture),
        normal: slot(description.normalTexture),
        occlusion: slot(description.occlusionTexture),
        emissive: slot(description.emissiveTexture),
      },
    };
  }

  const materials = (document.materials ?? []).map(material);
  const defaultMaterial = material({});
  return {
    material(index) {
      if (index === undefined) return defaultMaterial;
      unreferenced.materials.delete(index);
      return entry(materials, index, 'material');
    },
    unreferenced() {
      return {
        materials: [...unreferenced.materials].map(index => materials[index]),
        textures: [...unreferenced.textures].map(index => textures[index]),
        images: [...unreferenced.images].map(index => images[index]),
      };
    },
  };
}
