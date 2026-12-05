import { test } from 'node:test';
import assert from 'node:assert/strict';

import { planRecovery } from '../src/recovery.js';
import { emptyCpuState, gpuContainer, gpuState, guaranteedPod } from './fixtures.js';
import { admitContainer } from '../src/topology-manager.js';

test('stale CPU and device assignments produce cleanup actions', () => {
  const actions = planRecovery({
    pod: guaranteedPod([gpuContainer()]),
    events: [],
    cpuManagerState: emptyCpuState({ assignments: { ghost: '6-7' } }),
    deviceManagerState: gpuState({
      allocations: { ghost: { 'nvidia.com/gpu': ['gpu0'] } },
    }),
    admission: [],
  });
  const codes = actions.map((action) => action.code);
  assert.deepEqual(codes.sort(), [
    'REMOVE_STALE_CPU_ASSIGNMENT',
    'REMOVE_STALE_DEVICE_ALLOCATION',
  ]);
});

test('restart without checkpoints triggers CPU and device reallocation', () => {
  const actions = planRecovery({
    pod: guaranteedPod([gpuContainer()]),
    events: [{ type: 'ContainerRestarted', containerId: 'c1' }],
    cpuManagerState: emptyCpuState(),
    deviceManagerState: gpuState(),
    admission: [],
  });
  const codes = actions.map((action) => action.code);
  assert.ok(codes.includes('REALLOCATE_EXCLUSIVE_CPUS_AFTER_RESTART'));
  assert.ok(codes.includes('REALLOCATE_DEVICES_AFTER_RESTART'));
});

test('rejected admission yields a retry action and capacity remediation', () => {
  const admission = [admitContainer({
    containerId: 'c1',
    policy: 'single-numa-node',
    providerHints: {
      'cpu-manager': [],
      'device:nvidia.com/gpu': [{ numaAffinity: { nodes: [0] }, preferred: true }],
    },
  })];
  const actions = planRecovery({
    pod: guaranteedPod([gpuContainer()]),
    events: [],
    cpuManagerState: emptyCpuState(),
    deviceManagerState: gpuState(),
    admission,
  });
  const codes = actions.map((action) => action.code);
  assert.ok(codes.includes('REJECT_POD_AND_RETRY_WITH_ALIGNED_REQUEST'));
  assert.ok(codes.includes('CORDON_AND_DRAIN_FOR_CAPACITY'));
});

test('admitted multi-NUMA mask asks for re-pinning to one node', () => {
  const admission = [{
    containerId: 'c1',
    policy: 'restricted',
    admitted: true,
    singleNumaInsufficient: false,
    admittedHint: { numaAffinity: { count: () => 2, nodes: [0, 1] }, preferred: true },
    mergeOrderDivergence: { deterministic: true, outcomes: [] },
  }];
  const actions = planRecovery({
    pod: guaranteedPod([gpuContainer()]),
    events: [],
    cpuManagerState: emptyCpuState(),
    deviceManagerState: gpuState(),
    admission,
  });
  assert.ok(actions.some((action) => action.code === 'REPIN_TO_SINGLE_NUMA'));
});

test('topology is accepted as-is when nothing is wrong', () => {
  const admission = [{
    containerId: 'c1',
    policy: 'single-numa-node',
    admitted: true,
    singleNumaInsufficient: false,
    admittedHint: { numaAffinity: { count: () => 1, nodes: [0] }, preferred: true },
    mergeOrderDivergence: { deterministic: true, outcomes: [] },
  }];
  const actions = planRecovery({
    pod: guaranteedPod([gpuContainer()]),
    events: [],
    cpuManagerState: emptyCpuState(),
    deviceManagerState: gpuState(),
    admission,
  });
  assert.deepEqual(actions, []);
});
