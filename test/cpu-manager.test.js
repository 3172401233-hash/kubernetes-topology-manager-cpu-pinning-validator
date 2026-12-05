import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  allocateCpus,
  detectCpuPinningDrift,
  freeCpusByNode,
  generateCpuHints,
  numaNodesForCpus,
  validateCpuAllocation,
} from '../src/cpu-manager.js';
import { emptyCpuState, twoNodeTopology } from './fixtures.js';

test('single NUMA node with exact capacity yields a preferred hint', () => {
  const hints = generateCpuHints(4, twoNodeTopology(), emptyCpuState());
  assert.deepEqual(hints.map((value) => ({
    nodes: value.numaAffinity.nodes,
    preferred: value.preferred,
    partial: value.partial,
  })), [
    { nodes: [0], preferred: true, partial: false },
    { nodes: [1], preferred: true, partial: false },
  ]);
});

test('a request larger than any node falls back to a partial multi-NUMA hint', () => {
  const hints = generateCpuHints(6, twoNodeTopology(), emptyCpuState());
  assert.equal(hints.length, 1);
  assert.deepEqual(hints[0].numaAffinity.nodes, [0, 1]);
  assert.equal(hints[0].preferred, false);
  assert.equal(hints[0].partial, true);
});

test('insufficient cluster-wide CPU capacity returns no hint', () => {
  const hints = generateCpuHints(9, twoNodeTopology(), emptyCpuState());
  assert.deepEqual(hints, []);
});

test('existing exclusive assignments shrink free capacity per NUMA node', () => {
  const state = emptyCpuState({ assignments: { old: '0,1' } });
  const free = freeCpusByNode(twoNodeTopology(), state);
  assert.deepEqual(free.get(0), [2, 3]);
  assert.deepEqual(free.get(1), [4, 5, 6, 7]);
  const hints = generateCpuHints(4, twoNodeTopology(), state);
  assert.deepEqual(hints[0].numaAffinity.nodes, [1]);
  assert.equal(hints[0].preferred, true);
});

test('reserved CPUs in the default cpuset are never offered as exclusive', () => {
  const state = emptyCpuState({ defaultCpuSet: '6-7' });
  const free = freeCpusByNode(twoNodeTopology(), state);
  assert.deepEqual(free.get(1), [4, 5]);
});

test('allocateCpus stays inside the admitted mask and fails when it cannot', () => {
  const ok = allocateCpus(3, twoNodeTopology(), emptyCpuState(), { nodes: [0] });
  assert.deepEqual(ok.cpus, [0, 1, 2]);

  const state = emptyCpuState({ assignments: { old: '0-2' } });
  const failed = allocateCpus(3, twoNodeTopology(), state, { nodes: [0] });
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, 'INSUFFICIENT_CPUS_IN_ADMITTED_MASK');
});

test('validateCpuAllocation flags cross-NUMA, leaked and double-allocated CPUs', () => {
  const state = emptyCpuState({
    defaultCpuSet: '7',
    assignments: { old: '3' },
  });
  const issues = validateCpuAllocation('c1', '0,4,3,7', twoNodeTopology(), state);
  const codes = issues.map((issue) => issue.code);
  assert.ok(codes.includes('ERROR_PINNING_CROSS_NUMA'));
  assert.ok(codes.includes('EXCLUSIVE_CPU_IN_DEFAULT_CPUSET'));
  assert.ok(codes.includes('EXCLUSIVE_CPU_DOUBLE_ALLOCATION'));
  assert.deepEqual(numaNodesForCpus([0, 4], twoNodeTopology()), [0, 1]);
});

test('detectCpuPinningDrift catches missing state and post-restart drift', () => {
  const missing = detectCpuPinningDrift('gone', { nodes: [0] }, twoNodeTopology(), emptyCpuState());
  assert.equal(missing[0].code, 'CPU_MANAGER_STATE_MISSING_AFTER_RESTART');

  const state = emptyCpuState({ assignments: { c1: '4-5' } });
  const drift = detectCpuPinningDrift('c1', { nodes: [0] }, twoNodeTopology(), state);
  assert.equal(drift[0].code, 'CPU_PINNING_DRIFT_FROM_ADMITTED_MASK');
});
