// Topology Manager admission decision for one container.
//
// Policies mirror kubelet:
//   none            -> always admit, no alignment
//   best-effort     -> admit, use the narrowest hint even if not preferred
//   restricted      -> reject unless a preferred, single-NUMA hint exists
//   single-numa-node -> like restricted, and the admitted mask must be one node

import {
  mergeHints,
  selectBestEffortHint,
  selectPreferredHint,
  simulateMergeOrderDivergence,
  sortHints,
} from './topology-hint.js';

export const TOPOLOGY_POLICIES = [
  'none',
  'best-effort',
  'restricted',
  'single-numa-node',
];

function emptyProvider(providers) {
  return Object.entries(providers).some(([, hints]) => !Array.isArray(hints) || hints.length === 0);
}

export function admitContainer({ containerId, policy, providerHints }) {
  const result = {
    containerId,
    policy,
    providerHints,
    mergedHints: [],
    admittedHint: null,
    admitted: false,
    reason: null,
    partialHint: false,
    singleNumaInsufficient: false,
    mergeOrderDivergence: { deterministic: true, outcomes: [] },
  };

  if (policy === 'none' || Object.keys(providerHints).length === 0) {
    result.admitted = true;
    result.reason = policy === 'none' ? 'POLICY_NONE_SKIPS_ALIGNMENT' : 'NO_HINT_PROVIDERS';
    return result;
  }

  if (emptyProvider(providerHints)) {
    result.admitted = false;
    result.reason = 'HINT_PROVIDER_RETURNED_NOTHING';
    result.singleNumaInsufficient = true;
    return result;
  }

  const divergence = simulateMergeOrderDivergence(providerHints);
  result.mergeOrderDivergence = {
    deterministic: divergence.deterministic,
    outcomes: [...divergence.selectedByOrder.values()].map((entry) => ({
      numaNodes: entry.hint.numaAffinity === null ? null : entry.hint.numaAffinity.nodes,
      preferred: entry.hint.preferred,
      providerOrders: entry.orders,
    })),
  };

  const merged = sortHints(mergeHints(providerHints));
  result.mergedHints = merged.map((value) => ({
    numaNodes: value.numaAffinity === null ? null : value.numaAffinity.nodes,
    preferred: value.preferred,
  }));

  if (merged.length === 0) {
    result.admitted = false;
    result.reason = 'NO_COMPATIBLE_HINT_INTERSECTION';
    result.singleNumaInsufficient = true;
    return result;
  }

  result.partialHint = merged.some((value) => value.partial === true);

  const preferred = selectPreferredHint(merged);
  const bestEffort = selectBestEffortHint(merged);
  const preferredSingleNuma = preferred !== null
    && preferred.numaAffinity !== null
    && preferred.numaAffinity.count() === 1;

  if (policy === 'best-effort') {
    result.admittedHint = bestEffort;
    result.admitted = true;
    result.reason = preferred !== null ? 'PREFERRED_HINT_AVAILABLE' : 'NON_PREFERRED_HINT_ACCEPTED';
    if (bestEffort.numaAffinity === null || bestEffort.numaAffinity.count() > 1) {
      result.singleNumaInsufficient = true;
    }
    return result;
  }

  if (policy === 'restricted') {
    if (preferred === null) {
      result.admitted = false;
      result.reason = 'RESTRICTED_REQUIRES_PREFERRED_HINT';
      result.singleNumaInsufficient = true;
      return result;
    }
    result.admittedHint = preferred;
    result.admitted = true;
    result.reason = 'PREFERRED_HINT_AVAILABLE';
    if (preferred.numaAffinity === null || preferred.numaAffinity.count() > 1) {
      result.singleNumaInsufficient = true;
    }
    return result;
  }

  if (policy === 'single-numa-node') {
    if (!preferredSingleNuma) {
      result.admitted = false;
      result.reason = 'SINGLE_NUMA_NODE_REQUIRES_ONE_PREFERRED_NODE';
      result.singleNumaInsufficient = true;
      return result;
    }
    result.admittedHint = preferred;
    result.admitted = true;
    result.reason = 'PREFERRED_SINGLE_NUMA_HINT';
    return result;
  }

  result.admitted = false;
  result.reason = `UNKNOWN_POLICY_${policy}`;
  return result;
}
