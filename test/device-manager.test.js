import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  allocateDevices,
  deviceNumaNodes,
  findDevice,
  generateDeviceHints,
  validateDeviceAllocation,
} from '../src/device-manager.js';
import { gpuState } from './fixtures.js';

test('devices fitting on one NUMA node produce preferred single-node hints', () => {
  const hints = generateDeviceHints('nvidia.com/gpu', 2, gpuState());
  assert.deepEqual(hints.map((value) => ({
    nodes: value.numaAffinity.nodes,
    preferred: value.preferred,
  })), [
    { nodes: [0], preferred: true },
    { nodes: [1], preferred: true },
  ]);
});

test('a request exceeding any node yields a partial multi-node hint', () => {
  const hints = generateDeviceHints('nvidia.com/gpu', 3, gpuState());
  assert.equal(hints.length, 1);
  assert.deepEqual(hints[0].numaAffinity.nodes, [0, 1]);
  assert.equal(hints[0].partial, true);
  assert.equal(hints[0].preferred, false);
});

test('devices without topology produce a null-affinity hint', () => {
  const state = {
    devices: [{
      resourceName: 'example.com/fpga',
      instances: [
        { id: 'fpga0', healthy: true },
        { id: 'fpga1', healthy: true },
      ],
    }],
    allocations: {},
  };
  const hints = generateDeviceHints('example.com/fpga', 1, state);
  assert.equal(hints.length, 1);
  assert.equal(hints[0].numaAffinity, null);
  assert.equal(hints[0].preferred, true);
});

test('not enough healthy devices means no hint', () => {
  const state = gpuState({
    devices: [{
      resourceName: 'nvidia.com/gpu',
      instances: [{ id: 'gpu0', healthy: true, numaNode: 0 }],
    }],
  });
  assert.deepEqual(generateDeviceHints('nvidia.com/gpu', 2, state), []);
});

test('allocation respects the admitted mask and reports capacity failures', () => {
  const aligned = allocateDevices('nvidia.com/gpu', 2, gpuState(), { nodes: [1] });
  assert.deepEqual(aligned.devices, ['gpu2', 'gpu3']);

  const failed = allocateDevices('nvidia.com/gpu', 3, gpuState(), { nodes: [1] });
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, 'INSUFFICIENT_DEVICES_IN_ADMITTED_MASK');
});

test('validation detects cross-NUMA, unhealthy, unknown and double-allocated devices', () => {
  const state = gpuState({
    devices: [{
      resourceName: 'nvidia.com/gpu',
      instances: [
        { id: 'gpu0', healthy: true, numaNode: 0 },
        { id: 'gpu2', healthy: false, numaNode: 1 },
        { id: 'gpu3', healthy: true, numaNode: 1 },
      ],
    }],
    allocations: { old: { 'nvidia.com/gpu': ['gpu0'] } },
  });
  const issues = validateDeviceAllocation(
    'c1',
    'nvidia.com/gpu',
    ['gpu0', 'gpu2', 'gpu3', 'ghost'],
    state,
  );
  const codes = issues.map((issue) => issue.code);
  assert.ok(codes.includes('CROSS_NUMA_DEVICES'));
  assert.ok(codes.includes('UNHEALTHY_DEVICE_ALLOCATED'));
  assert.ok(codes.includes('DEVICE_ID_UNKNOWN'));
  assert.ok(codes.includes('DEVICE_DOUBLE_ALLOCATION'));
  assert.deepEqual(deviceNumaNodes(['gpu0', 'gpu3'], state), [0, 1]);
  assert.equal(findDevice('gpu0', state).resourceName, 'nvidia.com/gpu');
});
