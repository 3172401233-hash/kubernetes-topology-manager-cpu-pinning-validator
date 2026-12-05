// Minimal re-implementation of k8s.io/kubernetes/pkg/kubelet/cm/topologymanager/bitmask.
// A bitmask records the set of NUMA node ids involved in an allocation hint.

export class NumaBitmask {
  constructor(numaNodes) {
    const nodes = [...new Set(numaNodes)].sort((a, b) => a - b);
    for (const node of nodes) {
      if (!Number.isInteger(node) || node < 0) {
        throw new RangeError(`Invalid NUMA node id: ${String(node)}`);
      }
    }
    this.nodes = nodes;
  }

  count() {
    return this.nodes.length;
  }

  isNarrowerThan(other) {
    return this.count() < other.count();
  }

  isEqual(other) {
    if (this.nodes.length !== other.nodes.length) {
      return false;
    }
    return this.nodes.every((node, index) => node === other.nodes[index]);
  }

  includes(node) {
    return this.nodes.includes(node);
  }

  toString() {
    return this.nodes.join(',');
  }

  toJSON() {
    return this.nodes;
  }
}

export function newMask(numaNodes) {
  return new NumaBitmask(numaNodes);
}

// bitwise AND across masks, mirroring Topology Manager hint merging.
export function intersectMasks(masks) {
  if (masks.length === 0) {
    return null;
  }
  let common = new Set(masks[0].nodes);
  for (const mask of masks.slice(1)) {
    common = new Set(mask.nodes.filter((node) => common.has(node)));
  }
  if (common.size === 0) {
    return null;
  }
  return new NumaBitmask([...common]);
}

// Enumerate every combination of numa nodes with size from 1 upwards.
// Used by CPU/Device managers to build hints for the smallest fitting mask.
export function* combinations(numaNodeIds, size) {
  if (size <= 0 || size > numaNodeIds.length) {
    return;
  }
  const indices = Array.from({ length: size }, (_, index) => index);
  const limit = numaNodeIds.length;
  while (indices[0] <= limit - size) {
    yield indices.map((index) => numaNodeIds[index]);
    let cursor = size - 1;
    while (cursor >= 0 && indices[cursor] === limit - size + cursor) {
      cursor -= 1;
    }
    if (cursor < 0) {
      break;
    }
    indices[cursor] += 1;
    for (let next = cursor + 1; next < size; next += 1) {
      indices[next] = indices[next - 1] + 1;
    }
  }
}
