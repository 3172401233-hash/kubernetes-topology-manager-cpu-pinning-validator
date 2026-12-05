import { test } from 'node:test';
import assert from 'node:assert/strict';

import { admitContainer } from '../src/topology-manager.js';
import { hint } from '../src/topology-hint.js';

function providers(overrides = {}) {
  return {
    'cpu-manager': [hint([0], true), hint([1], false)],
    'device:nvidia.com/gpu': [hint([0], true), hint([1], false)],
    ...overrides,
  };
}

test('none policy admits without aligning', () => {
  const result = admitContainer({
    containerId: 'c1',
    policy: 'none',
    providerHints: providers(),
  });
  assert.equal(result.admitted, true);
  assert.equal(result.admittedHint, null);
});

test('single-numa-node admits a preferred single-node hint', () => {
  const result = admitContainer({
    containerId: 'c1',
    policy: 'single-numa-node',
    providerHints: providers(),
  });
  assert.equal(result.admitted, true);
  assert.deepEqual(result.admittedHint.numaAffinity.nodes, [0]);
  assert.equal(result.singleNumaInsufficient, false);
});

test('single-numa-node rejects partial multi-NUMA hints and marks capacity insufficient', () => {
  const result = admitContainer({
    containerId: 'c1',
    policy: 'single-numa-node',
    providerHints: {
      'cpu-manager': [hint([0, 1], false, 'cpu-manager', true)],
      'device:nvidia.com/gpu': [hint([0], true), hint([1], true)],
    },
  });
  assert.equal(result.admitted, false);
  assert.equal(result.reason, 'SINGLE_NUMA_NODE_REQUIRES_ONE_PREFERRED_NODE');
  assert.equal(result.singleNumaInsufficient, true);
  assert.equal(result.partialHint, true);
});

test('restricted rejects non-preferred intersections', () => {
  const result = admitContainer({
    containerId: 'c1',
    policy: 'restricted',
    providerHints: {
      'cpu-manager': [hint([0], true), hint([1], false)],
      'device:nvidia.com/gpu': [hint([0], false), hint([1], true)],
    },
  });
  assert.equal(result.admitted, false);
  assert.equal(result.reason, 'RESTRICTED_REQUIRES_PREFERRED_HINT');
});

test('restricted accepts a preferred multi-NUMA hint but flags single NUMA insufficiency', () => {
  const result = admitContainer({
    containerId: 'c1',
    policy: 'restricted',
    providerHints: {
      'cpu-manager': [hint([0, 1], true)],
      'device:nvidia.com/gpu': [hint([0, 1], true)],
    },
  });
  assert.equal(result.admitted, true);
  assert.deepEqual(result.admittedHint.numaAffinity.nodes, [0, 1]);
  assert.equal(result.singleNumaInsufficient, true);
});

test('best-effort admits the narrowest hint even without a preferred one', () => {
  const result = admitContainer({
    containerId: 'c1',
    policy: 'best-effort',
    providerHints: {
      'cpu-manager': [hint([0], false), hint([1], false)],
      'device:nvidia.com/gpu': [hint([0], false), hint([1], false)],
    },
  });
  assert.equal(result.admitted, true);
  assert.deepEqual(result.admittedHint.numaAffinity.nodes, [0]);
});

test('an empty hint provider rejects every aligning policy', () => {
  for (const policy of ['best-effort', 'restricted', 'single-numa-node']) {
    const result = admitContainer({
      containerId: 'c1',
      policy,
      providerHints: { 'cpu-manager': [], 'device:x': [hint([0], true)] },
    });
    assert.equal(result.admitted, false);
    assert.equal(result.reason, 'HINT_PROVIDER_RETURNED_NOTHING');
    assert.equal(result.singleNumaInsufficient, true);
  }
});

test('merge order divergence is surfaced on the admission result', () => {
  const result = admitContainer({
    containerId: 'c1',
    policy: 'best-effort',
    providerHints: {
      'cpu-manager': [hint([0], false), hint([1], false)],
      'device:nvidia.com/gpu': [hint([1], false), hint([0], false)],
    },
  });
  assert.equal(result.mergeOrderDivergence.deterministic, false);
  assert.ok(result.mergeOrderDivergence.outcomes.length >= 2);
});
