// Hint providers (CPU Manager, Device Manager) emit TopologyHints.
// Topology Manager merges provider hints per container and applies a policy.
//
// Reference: k8s.io/kubernetes/pkg/kubelet/cm/topologymanager/topology_manager.go
// and merge/topology_pod_hint_merge.go.

import { NumaBitmask, intersectMasks, newMask } from './bitmask.js';

export function hint(maskNodes, preferred, provider, partial = false) {
  return {
    numaAffinity: maskNodes === null ? null : newMask(maskNodes),
    preferred: Boolean(preferred),
    provider: provider ?? null,
    partial: Boolean(partial),
  };
}

function hintKey(value) {
  const affinity = value.numaAffinity === null ? 'null' : value.numaAffinity.toString();
  return `${affinity}|${value.preferred ? 1 : 0}`;
}

function dedupe(hints) {
  const seen = new Map();
  for (const value of hints) {
    const key = hintKey(value);
    const existing = seen.get(key);
    if (existing === undefined) {
      seen.set(key, { ...value });
    } else if (value.partial) {
      existing.partial = true;
    }
  }
  return [...seen.values()];
}

// Deterministic merge: every provider hint is cross-joined and AND-ed.
// The logical result itself does not depend on provider iteration order,
// mirroring current kubelet code which merges over a sorted provider list.
export function mergeHints(providers) {
  const names = Object.keys(providers).sort();
  if (names.length === 0) {
    return [];
  }
  for (const name of names) {
    if (!Array.isArray(providers[name]) || providers[name].length === 0) {
      return [];
    }
  }
  let merged = providers[names[0]].map((value) => ({
    numaAffinity: value.numaAffinity,
    preferred: value.preferred,
    partial: value.partial === true,
  }));
  for (const name of names.slice(1)) {
    const next = [];
    for (const left of merged) {
      for (const right of providers[name]) {
        let affinity = null;
        if (left.numaAffinity !== null && right.numaAffinity !== null) {
          affinity = intersectMasks([left.numaAffinity, right.numaAffinity]);
          if (affinity === null) {
            continue;
          }
        }
        next.push({
          numaAffinity: affinity,
          preferred: left.preferred && right.preferred,
          partial: left.partial === true || right.partial === true,
        });
      }
    }
    merged = next;
    if (merged.length === 0) {
      return [];
    }
  }
  return dedupe(merged).map((value) => ({ ...value, provider: null }));
}

function compareHints(left, right) {
  if (left.numaAffinity === null && right.numaAffinity === null) {
    return 0;
  }
  if (left.numaAffinity === null) {
    return 1;
  }
  if (right.numaAffinity === null) {
    return -1;
  }
  const widthDifference = left.numaAffinity.count() - right.numaAffinity.count();
  if (widthDifference !== 0) {
    return widthDifference;
  }
  const leftNodes = left.numaAffinity.nodes;
  const rightNodes = right.numaAffinity.nodes;
  for (let index = 0; index < leftNodes.length; index += 1) {
    if (leftNodes[index] !== rightNodes[index]) {
      return leftNodes[index] - rightNodes[index];
    }
  }
  return 0;
}

export function sortHints(hints) {
  return [...hints].sort(compareHints);
}

// policy-narrowest picks the narrowest non-null mask, falling back to a
// null-affinity hint when nothing aligns.
function narrowest(hints) {
  const aligned = hints.filter((value) => value.numaAffinity !== null);
  if (aligned.length > 0) {
    return sortHints(aligned)[0];
  }
  return hints.find((value) => value.numaAffinity === null) ?? null;
}

export function selectPreferredHint(hints) {
  const preferred = hints.filter((value) => value.preferred);
  if (preferred.length === 0) {
    return null;
  }
  return narrowest(preferred);
}

export function selectBestEffortHint(hints) {
  return narrowest(hints);
}

// Simulates the legacy pre-#99386 kubelet behaviour. Providers were walked in
// randomized Go map iteration order, each step cross-joining the accumulated
// hints with the next provider's list while preserving encounter order. The
// policy then picked the narrowest (preferred-first) hint from that unsorted
// slice, so equal-width ties were broken by whichever provider was visited
// first and the admission could flip between kubelet runs.
function legacyOrderedMerge(providerOrder, providers) {
  let accumulated = providers[providerOrder[0]].map((value) => ({
    numaAffinity: value.numaAffinity,
    preferred: value.preferred,
    partial: value.partial === true,
  }));
  for (const name of providerOrder.slice(1)) {
    const next = [];
    for (const left of accumulated) {
      for (const right of providers[name]) {
        let affinity = null;
        if (left.numaAffinity !== null && right.numaAffinity !== null) {
          affinity = intersectMasks([left.numaAffinity, right.numaAffinity]);
          if (affinity === null) {
            continue;
          }
        }
        next.push({
          numaAffinity: affinity,
          preferred: left.preferred && right.preferred,
          partial: left.partial || right.partial === true,
        });
      }
    }
    accumulated = next;
    if (accumulated.length === 0) {
      return [];
    }
  }
  return accumulated;
}

// Linear scan over an unsorted hint slice where equal-rank entries keep their
// encounter position. Preferred hints are considered first, then the
// narrowest aligned mask; ties are never reordered, which is what made the
// legacy kubelet decision depend on Go map iteration order.
function firstBestHint(hints) {
  if (hints.length === 0) {
    return null;
  }
  const preferred = hints.filter((value) => value.preferred);
  const pool = preferred.length > 0 ? preferred : hints;
  const aligned = pool.filter((value) => value.numaAffinity !== null);
  const target = aligned.length > 0 ? aligned : pool;
  let best = target[0];
  for (const candidate of target.slice(1)) {
    const bestWidth = best.numaAffinity === null ? Number.POSITIVE_INFINITY : best.numaAffinity.count();
    const candidateWidth = candidate.numaAffinity === null
      ? Number.POSITIVE_INFINITY
      : candidate.numaAffinity.count();
    if (candidateWidth < bestWidth) {
      best = candidate;
    }
  }
  return { ...best, provider: 'legacy-merge' };
}

function permute(items) {
  if (items.length <= 1) {
    return [items];
  }
  const result = [];
  for (let index = 0; index < items.length; index += 1) {
    const head = items[index];
    const rest = [...items.slice(0, index), ...items.slice(index + 1)];
    for (const tail of permute(rest)) {
      result.push([head, ...tail]);
    }
  }
  return result;
}

// Returns the distinct admission hints reachable through different provider
// orders, plus a flag when the choice was non-deterministic.
export function simulateMergeOrderDivergence(providers) {
  const names = Object.keys(providers);
  if (names.some((name) => !Array.isArray(providers[name]) || providers[name].length === 0)) {
    return { orders: [], deterministic: true, selectedByOrder: new Map() };
  }
  const selectedByOrder = new Map();
  for (const order of permute(names)) {
    const selected = firstBestHint(legacyOrderedMerge(order, providers));
    if (selected === null) {
      continue;
    }
    const key = selected.numaAffinity === null
      ? 'null'
      : `${selected.numaAffinity.toString()}|${selected.preferred ? 1 : 0}`;
    if (!selectedByOrder.has(key)) {
      selectedByOrder.set(key, { hint: selected, orders: [] });
    }
    selectedByOrder.get(key).orders.push(order);
  }
  return {
    orders: permute(names),
    deterministic: selectedByOrder.size <= 1,
    selectedByOrder,
  };
}

export function isPartialHint(value) {
  return Boolean(value && value.partial);
}

export { NumaBitmask };
