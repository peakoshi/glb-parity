import { checkPrimitiveSize, integer, requireInput } from './glb.js';

export const DEFAULT_TOLERANCES = Object.freeze({
  position: 1e-6, bounds: 1e-6, uv: 1e-6, attribute: 1e-6, material: 1e-6, transform: 1e-6,
});

export function getTolerances(overrides = {}) {
  requireInput(overrides !== null && typeof overrides === 'object' && !Array.isArray(overrides),
    'Expected a tolerance object');
  const tolerances = { ...DEFAULT_TOLERANCES, ...overrides };
  if (overrides.position !== undefined && overrides.bounds === undefined) tolerances.bounds = overrides.position;
  for (const [key, value] of Object.entries(tolerances)) {
    requireInput(Object.hasOwn(DEFAULT_TOLERANCES, key) && Number.isFinite(value) && value >= 0,
      `Invalid tolerance: ${key}`);
  }
  return tolerances;
}

function cells({ indices, mode = 4, vertexCount }) {
  const count = indices?.length ?? vertexCount;
  const at = i => indices?.[i] ?? i;
  const result = [];
  if (mode === 0) {
    for (let i = 0; i < count; i++) result.push([at(i)]);
  } else if (mode <= 3) {
    const step = mode === 1 ? 2 : 1;
    for (let i = 1; i < count; i += step) result.push([at(i - 1), at(i)]);
    if (mode === 2) result.push([at(count - 1), at(0)]);
  } else if (mode === 4) {
    for (let i = 0; i < count; i += 3) result.push([at(i), at(i + 1), at(i + 2)]);
  } else {
    for (let i = 2; i < count; i++) {
      if (mode === 6) result.push([at(0), at(i - 1), at(i)]);
      else if (i % 2 === 0) result.push([at(i - 2), at(i - 1), at(i)]);
      else result.push([at(i - 1), at(i - 2), at(i)]);
    }
  }
  return result;
}

function cellKey([a, b, c]) {
  if (b === undefined) return String(a);
  if (c === undefined) return a <= b ? `${a},${b}` : `${b},${a}`;
  // Cyclic rotations preserve winding. Reflections generally do not.
  if (a <= b && a <= c && (a !== c || b <= a)) return `${a},${b},${c}`;
  if (b <= a && b <= c) return `${b},${c},${a}`;
  return `${c},${a},${b}`;
}

function cellCounts(topology, map) {
  const counts = new Map();
  for (const cell of topology) {
    const key = cellKey(map ? cell.map(vertex => map[vertex]) : cell);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function equalCounts(a, b) {
  if (a.size !== b.size) return false;
  for (const [key, value] of a) {
    if (b.get(key) !== value) return false;
  }
  return true;
}

function closeRow(a, i, b, j, tolerance) {
  for (let k = 0; k < a.size; k++) {
    if (Math.abs(a.values[i * a.size + k] - b.values[j * b.size + k]) > tolerance) return false;
  }
  return true;
}

function widestAxis(values) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < values.length; i++) {
    const axis = i % 3;
    min[axis] = Math.min(min[axis], values[i]);
    max[axis] = Math.max(max[axis], values[i]);
  }
  const spans = max.map((high, i) => high - min[i]);
  return spans.indexOf(Math.max(...spans));
}

function spatialIndex(a, b, tolerance) {
  const width = tolerance * 4;
  const bucket = value => tolerance === 0 ? value : Math.floor(value / width);
  const safeBucket = value => Math.abs(value / width) <= 2 ** 50;
  if (tolerance === 0 || (a.every(safeBucket) && b.every(safeBucket))) {
    const buckets = new Map();
    for (let i = 0; i < a.length; i += 3) {
      const key = [bucket(a[i]), bucket(a[i + 1]), bucket(a[i + 2])].join(',');
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(i / 3);
    }
    const neighbors = tolerance === 0 ? [0] : [-1, 0, 1];
    return function* (vertex) {
      const x = bucket(b[3 * vertex]);
      const y = bucket(b[3 * vertex + 1]);
      const z = bucket(b[3 * vertex + 2]);
      for (const dx of neighbors) {
        for (const dy of neighbors) {
          for (const dz of neighbors) {
            const group = buckets.get([x + dx, y + dy, z + dz].join(','));
            if (group) yield* group;
          }
        }
      }
    };
  }

  // The axis search avoids rounding cell coordinates outside the safe grid range.
  const axis = widestAxis(a);
  const order = Array.from({ length: a.length / 3 }, (_, i) => i)
    .sort((i, j) => a[3 * i + axis] - a[3 * j + axis]);
  return function* (vertex) {
    const value = b[3 * vertex + axis];
    let low = 0;
    let high = order.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (value - a[3 * order[mid] + axis] > tolerance) low = mid + 1;
      else high = mid;
    }
    for (let k = low; k < order.length; k++) {
      const source = order[k];
      if (a[3 * source + axis] - value > tolerance) break;
      yield source;
    }
  };
}

function candidateSources(before, after, tolerances) {
  const a = before.attributes.POSITION;
  const b = after.attributes.POSITION;
  const nearby = spatialIndex(a.values, b.values, tolerances.position);
  const uvs = Object.keys(before.attributes).filter(name => name.startsWith('TEXCOORD_'));
  const other = Object.keys(before.attributes).filter(name => name !== 'POSITION' && !uvs.includes(name));
  const sources = [];
  const issues = new Set();
  let probes = 0;

  for (let j = 0; j < after.vertexCount; j++) {
    let position = false;
    let uv = false;
    const eligible = [];
    for (const i of nearby(j)) {
      requireInput(++probes <= 10_000_000, 'Vertex candidate comparison limit exceeded');
      if (!closeRow(a, i, b, j, tolerances.position)) continue;
      position = true;
      if (!uvs.every(name => closeRow(before.attributes[name], i, after.attributes[name], j, tolerances.uv))) continue;
      uv = true;
      if (other.every(name => closeRow(before.attributes[name], i, after.attributes[name], j, tolerances.attribute))) {
        eligible.push(i);
      }
    }
    if (!position) issues.add('position');
    else if (!uv) issues.add('uv-values');
    else if (eligible.length === 0) issues.add('attribute-values');
    sources.push(eligible);
  }
  return { sources, issues: [...issues] };
}

function incidentCells(vertexCount, topology) {
  const incidents = Array.from({ length: vertexCount }, () => []);
  for (const cell of topology) {
    for (const vertex of new Set(cell)) incidents[vertex].push(cell);
  }
  return incidents;
}

function topologyOrder(sources, incidents) {
  const seeds = [...sources.keys()].sort((i, j) => sources[i].length - sources[j].length
    || incidents[j].length - incidents[i].length);
  const seen = new Uint8Array(sources.length);
  const order = [];
  for (const seed of seeds) {
    if (seen[seed]) continue;
    let head = order.length;
    order.push(seed);
    seen[seed] = 1;
    // Finish incident cells before branching into unrelated parts of the mesh.
    for (; head < order.length; head++) {
      for (const cell of incidents[order[head]]) {
        for (const vertex of cell) {
          if (seen[vertex]) continue;
          order.push(vertex);
          seen[vertex] = 1;
        }
      }
    }
  }
  return order;
}

function incidentSignatures(topology, groups) {
  const keys = Array.from({ length: groups.length }, () => []);
  for (const cell of topology) {
    const key = cellKey(cell.map(vertex => groups[vertex]));
    for (const vertex of new Set(cell)) keys[vertex].push(key);
  }
  return keys.map(list => list.sort().join('|'));
}

function refineSources(sources, beforeCells, afterCells) {
  const parent = Int32Array.from(sources.keys());
  function root(index) {
    while (parent[index] !== index) {
      parent[index] = parent[parent[index]];
      index = parent[index];
    }
    return index;
  }

  // Any valid mapping preserves the cell counts after overlapping candidate groups are merged.
  for (const group of sources) {
    const first = root(group[0]);
    for (let i = 1; i < group.length; i++) parent[root(group[i])] = first;
  }
  const baselineGroup = parent.map((_, index) => root(index));
  const candidateGroup = sources.map(([source]) => baselineGroup[source]);
  if (!equalCounts(cellCounts(beforeCells, baselineGroup), cellCounts(afterCells, candidateGroup))) return null;

  // A valid correspondence also preserves each vertex's incident cells, including multiplicity.
  const before = incidentSignatures(beforeCells, baselineGroup);
  const after = incidentSignatures(afterCells, candidateGroup);
  return sources.map((group, vertex) => group.filter(source => before[source] === after[vertex]));
}

function solve(sources, beforeCells, afterCells) {
  if (sources.some(group => group.length > 1)) {
    sources = refineSources(sources, beforeCells, afterCells);
    if (!sources || sources.some(group => group.length === 0)) return {};
  }
  if (sources.every(group => group.length === 1)) {
    const map = sources.map(([source]) => source);
    return new Set(map).size === map.length && equalCounts(cellCounts(beforeCells), cellCounts(afterCells, map))
      ? { map, ambiguous: false } : {};
  }

  const remaining = cellCounts(beforeCells);
  const map = new Array(sources.length).fill(-1);
  const used = new Uint8Array(sources.length);
  const incidents = incidentCells(sources.length, afterCells);
  const order = topologyOrder(sources, incidents);
  const nextChoice = new Uint32Array(order.length);
  const applied = new Array(order.length);
  let first;
  let depth = 0;
  let attempts = 0;

  function undo(level) {
    const vertex = order[level];
    used[map[vertex]] = 0;
    map[vertex] = -1;
    for (const key of applied[level]) remaining.set(key, remaining.get(key) + 1);
  }

  // Iteration keeps long forced assignments off the call stack.
  while (depth >= 0) {
    if (depth === order.length) {
      if (first) return { map: first, ambiguous: true };
      first = [...map];
      undo(--depth);
      continue;
    }
    const vertex = order[depth];
    if (nextChoice[depth] === sources[vertex].length) {
      nextChoice[depth] = 0;
      if (--depth >= 0) undo(depth);
      continue;
    }
    if (++attempts > 1_000_000 + sources.length) {
      requireInput(first, 'Topology correspondence search limit exceeded');
      return { map: first, ambiguous: true };
    }
    const source = sources[vertex][nextChoice[depth]++];
    if (used[source]) continue;

    map[vertex] = source;
    used[source] = 1;
    const keys = [];
    let valid = true;
    for (const cell of incidents[vertex]) {
      if (cell.some(index => map[index] === -1)) continue;
      const key = cellKey(cell.map(index => map[index]));
      const count = remaining.get(key) ?? 0;
      if (count === 0) {
        valid = false;
        break;
      }
      remaining.set(key, count - 1);
      keys.push(key);
    }
    applied[depth] = keys;
    if (valid) depth++;
    else undo(depth);
  }
  return { map: first, ambiguous: false };
}

export function matchPrimitive(before, after, overrides) {
  const tolerances = getTolerances(overrides);
  for (const primitive of [before, after]) {
    const { mode = 4, indices, vertexCount } = primitive;
    checkPrimitiveSize(mode, indices?.length ?? vertexCount, vertexCount);
  }
  const issues = [];
  if (before.vertexCount !== after.vertexCount) issues.push('vertex-count');
  if (before.indexCount !== after.indexCount) issues.push('index-count');
  if (before.mode !== after.mode) issues.push('primitive-mode');
  const names = Object.keys(before.attributes);
  if (names.length !== Object.keys(after.attributes).length
    || names.some(name => after.attributes[name]?.size !== before.attributes[name].size)) {
    issues.push('attribute-layout');
  }
  if (issues.length) return { ok: false, issues };

  const candidates = candidateSources(before, after, tolerances);
  if (candidates.issues.length) return { ok: false, issues: candidates.issues };
  const { map, ambiguous } = solve(candidates.sources, cells(before), cells(after));
  if (!map) return { ok: false, issues: ['topology'] };
  return { ok: true, issues: [], ambiguous, candidateToBaseline: map,
    possibleSources: ambiguous ? candidates.sources : map.map(index => [index]) };
}

export function remapAttribute(values, correspondence, mergePolicy) {
  const groups = Array.isArray(correspondence) ? correspondence : correspondence?.possibleSources;
  requireInput(Array.isArray(groups), 'Expected a successful correspondence or an array of source-index groups');
  requireInput(mergePolicy === undefined || typeof mergePolicy === 'function', 'Expected a merge function');
  return groups.map((group, candidate) => {
    requireInput(Array.isArray(group) && group.length > 0, `Candidate vertex ${candidate}: no source`);
    const matches = group.map(source => {
      integer(source, 'Source vertex');
      requireInput(Object.hasOwn(values, source), `Source vertex ${source}: missing attribute value`);
      return values[source];
    });
    if (matches.every(value => Object.is(value, matches[0]))) return matches[0];
    requireInput(mergePolicy, `Candidate vertex ${candidate}: conflicting source values`);
    return mergePolicy(matches, candidate, group);
  });
}
