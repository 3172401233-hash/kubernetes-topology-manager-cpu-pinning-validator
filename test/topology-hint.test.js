import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  hint,
  mergeHints,
  selectBestEffortHint,
  selectPreferredHint,
  simulateMergeOrderDivergence,
  sortHints,
} from '../src/topology-hint.js';

test('mergeHints intersects NUMA masks and ANDs preferred flags', () => {
  const merged = mergeHints({
    'cpu-manager': [hint([0], true), hint([1], false)],
    'device:nvidia.com/gpu': [hint([0], false), hint([1], true)],
  });
  const nodes = merged.map((value) => ({
    nodes: value.numaAffinity.nodes,
    preferred: value.preferred,
  }));
  assert.deepEqual(nodes, [
    { nodes: [0], preferred: false },
    { nodes: [1], preferred: false },
  ]);
});

test('mergeHints returns empty when no mask intersection exists', () => {
  const merged = mergeHints({
    'cpu-manager': [hint([0], true)],
    'device:nvidia.com/gpu': [hint([1], true)],
  });
  assert.deepEqual(merged, []);
});

test('an empty provider hint list blocks the merge', () => {
  assert.deepEqual(mergeHints({ 'cpu-manager': [], 'device:x': [hint([0], true)] }), []);
});

test('sortHints prefers the narrowest aligned mask before null affinity', () => {
  const sorted = sortHints([
    hint(null, true),
    hint([0, 1], false),
    hint([1], true),
    hint([0], true),
  ]);
  assert.deepEqual(sorted[0].numaAffinity.nodes, [0]);
  assert.deepEqual(sorted[1].numaAffinity.nodes, [1]);
  assert.deepEqual(sorted[2].numaAffinity.nodes, [0, 1]);
  assert.equal(sorted[3].numaAffinity, null);
});

test('preferred and best-effort selection follow the kubelet policy rules', () => {
  const hints = [hint([0, 1], false), hint([1], false), hint(null, false)];
  assert.equal(selectPreferredHint(hints), null);
  assert.deepEqual(selectBestEffortHint(hints).numaAffinity.nodes, [1]);

  const preferred = [hint([0, 1], true), hint([1], true)];
  assert.deepEqual(selectPreferredHint(preferred).numaAffinity.nodes, [1]);
});

test('legacy merge order changes the admitted hint when equal-width ties exist', () => {
  // Historical CPU Manager / Device Manager ordering bug: providers were
  // visited in randomized Go map order. Both providers can serve node 0 or
  // node 1 but enumerate them in opposite order; after cross-joining the
  // equal-width tie was broken by encounter position, flipping the node.
  const providers = {
    'cpu-manager': [hint([0], false), hint([1], false)],
    'device:nvidia.com/gpu': [hint([1], false), hint([0], false)],
  };
  const divergence = simulateMergeOrderDivergence(providers);
  assert.equal(divergence.deterministic, false);
  const keys = [...divergence.selectedByOrder.keys()];
  assert.ok(keys.includes('0|0'));
  assert.ok(keys.includes('1|0'));

  const merged = mergeHints(providers);
  assert.deepEqual(merged.map((value) => value.numaAffinity.nodes), [[0], [1]]);
});

test('divergence stays deterministic when all orders converge', () => {
  const divergence = simulateMergeOrderDivergence({
    'cpu-manager': [hint([0], true)],
    'device:nvidia.com/gpu': [hint([0], true)],
  });
  assert.equal(divergence.deterministic, true);
});
