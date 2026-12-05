import { test } from 'node:test';
import assert from 'node:assert/strict';

import { analyze, parseCpuQuantity } from '../src/analyze.js';
import { admitContainer } from '../src/topology-manager.js';
import { hint } from '../src/topology-hint.js';
import { planRecovery } from '../src/recovery.js';
import {
  emptyCpuState,
  gpuContainer,
  gpuState,
  guaranteedPod,
  twoNodeTopology,
} from './fixtures.js';

test('Guaranteed Pod on a single NUMA node is admitted and pinned correctly', () => {
  const report = analyze({
    topology: twoNodeTopology(),
    policy: 'single-numa-node',
    cpuManagerState: emptyCpuState(),
    deviceManagerState: gpuState(),
    pod: guaranteedPod([gpuContainer({ cpu: '2', gpus: 2 })]),
  });

  assert.equal(report.summary.admitted, true);
  assert.equal(report.pod.qosClass, 'Guaranteed');
  const container = report.containers[0];
  assert.deepEqual(container.cpuAllocation.numaNodes, [0]);
  assert.deepEqual(container.cpuAllocation.cpus, [0, 1]);
  assert.deepEqual(container.deviceAllocations[0].deviceIds, ['gpu0', 'gpu1']);
  assert.deepEqual(container.deviceAllocations[0].numaNodes, [0]);
  assert.equal(report.summary.crossNumaResourceCount, 0);
});

test('oversubscribed request becomes a cross-NUMA allocation with error pinning', () => {
  const report = analyze({
    topology: twoNodeTopology(),
    policy: 'best-effort',
    cpuManagerState: emptyCpuState(),
    deviceManagerState: gpuState(),
    pod: guaranteedPod([gpuContainer({ cpu: '6', gpus: 4 })]),
  });

  assert.equal(report.summary.admitted, true);
  const admission = report.admission[0];
  assert.deepEqual(admission.admittedHint.numaAffinity.nodes, [0, 1]);
  assert.equal(admission.singleNumaInsufficient, true);

  const container = report.containers[0];
  assert.deepEqual(container.cpuAllocation.numaNodes, [0, 1]);
  assert.deepEqual(container.cpuAllocation.cpus, [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(container.deviceAllocations[0].numaNodes, [0, 1]);

  assert.ok(report.errors.crossNumaResources.some((entry) => entry.resource === 'cpu'));
  assert.ok(report.errors.crossNumaResources.some(
    (entry) => entry.resource === 'nvidia.com/gpu',
  ));
  assert.equal(report.summary.errorPinningCount, 0);

  const codes = report.recoveryActions.map((entry) => entry.code);
  assert.ok(codes.includes('REPIN_TO_SINGLE_NUMA'));
});

test('single-numa-node rejects the Pod when one NUMA node cannot satisfy it', () => {
  const report = analyze({
    topology: twoNodeTopology(),
    policy: 'single-numa-node',
    cpuManagerState: emptyCpuState(),
    deviceManagerState: gpuState(),
    pod: guaranteedPod([gpuContainer({ cpu: '6', gpus: 4 })]),
  });

  assert.equal(report.summary.admitted, false);
  assert.deepEqual(report.summary.rejectedContainers, ['c1']);
  const codes = report.recoveryActions.map((entry) => entry.code);
  assert.ok(codes.includes('REJECT_POD_AND_RETRY_WITH_ALIGNED_REQUEST'));
  assert.ok(codes.includes('CORDON_AND_DRAIN_FOR_CAPACITY'));
});

test('a provider set with reversed hint order exposes the merge ordering bug', () => {
  // Mirrors the historical kubelet defect: CPU Manager and Device Manager
  // enumerate the same two NUMA nodes in opposite order, and the legacy map
  // walk breaks equal-width ties by encounter position.
  const admission = admitContainer({
    containerId: 'c1',
    policy: 'best-effort',
    providerHints: {
      'cpu-manager': [hint([0], false), hint([1], false)],
      'device:nvidia.com/gpu': [hint([1], false), hint([0], false)],
    },
  });
  assert.equal(admission.mergeOrderDivergence.deterministic, false);

  // Recovery planning translates the admission result into an upgrade action.
  const recoveryActions = planRecovery({
    pod: guaranteedPod([gpuContainer({ cpu: '1', gpus: 2 })]),
    events: [],
    cpuManagerState: emptyCpuState(),
    deviceManagerState: gpuState(),
    admission: [admission],
  });
  const pinAction = recoveryActions.find(
    (entry) => entry.code === 'PIN_PROVIDER_MERGE_ORDER',
  );
  assert.ok(pinAction);
});

test('restart with lost CPU assignment requests exclusive CPU reallocation', () => {
  const report = analyze({
    topology: twoNodeTopology(),
    policy: 'single-numa-node',
    cpuManagerState: emptyCpuState(),
    deviceManagerState: gpuState(),
    pod: guaranteedPod([gpuContainer({ cpu: '2', gpus: 2 })]),
    events: [{ type: 'ContainerRestarted', containerId: 'c1' }],
  });

  const codes = report.recoveryActions.map((entry) => entry.code);
  assert.ok(codes.includes('REALLOCATE_EXCLUSIVE_CPUS_AFTER_RESTART'));
  assert.ok(codes.includes('REALLOCATE_DEVICES_AFTER_RESTART'));
});

test('restart that drifted to the other NUMA node is reported as pinning drift', () => {
  const cpuManagerState = emptyCpuState({ assignments: { noisy: '0-1', c1: '2-3' } });
  const deviceManagerState = gpuState({
    devices: [{
      resourceName: 'nvidia.com/gpu',
      instances: [
        { id: 'gpu1', healthy: true, numaNode: 0 },
        { id: 'gpu2', healthy: true, numaNode: 1 },
      ],
    }],
    allocations: { c1: { 'nvidia.com/gpu': ['gpu1'] } },
  });
  const report = analyze({
    topology: twoNodeTopology(),
    policy: 'single-numa-node',
    cpuManagerState,
    deviceManagerState,
    pod: guaranteedPod([gpuContainer({ cpu: '2', gpus: 1 })]),
    events: [{ type: 'KubeletRestarted', containerId: 'c1' }],
  });

  const issueCodes = report.containers[0].issues.map((issue) => issue.code);
  assert.ok(issueCodes.includes('CPU_PINNING_DRIFT_FROM_ADMITTED_MASK'));
  assert.equal(report.summary.errorPinningCount, 1);
});

test('stale checkpoints for dead containers are swept into recovery actions', () => {
  const cpuManagerState = emptyCpuState({ assignments: { dead: '6-7' } });
  const deviceManagerState = gpuState({
    allocations: { dead: { 'nvidia.com/gpu': ['gpu0'] } },
  });
  const report = analyze({
    topology: twoNodeTopology(),
    policy: 'single-numa-node',
    cpuManagerState,
    deviceManagerState,
    pod: guaranteedPod([gpuContainer({ cpu: '2', gpus: 1 })]),
  });

  const codes = report.recoveryActions.map((entry) => entry.code);
  assert.ok(codes.includes('REMOVE_STALE_CPU_ASSIGNMENT'));
  assert.ok(codes.includes('REMOVE_STALE_DEVICE_ALLOCATION'));
});

test('actual cross-NUMA checkpoint assignment produces error pinning findings', () => {
  const cpuManagerState = emptyCpuState({ assignments: { c1: '2-5' } });
  const report = analyze({
    topology: twoNodeTopology(),
    policy: 'best-effort',
    cpuManagerState,
    deviceManagerState: gpuState(),
    pod: guaranteedPod([gpuContainer({ cpu: '4', gpus: 1 })]),
  });

  const issueCodes = report.containers[0].issues.map((issue) => issue.code);
  assert.ok(issueCodes.includes('ERROR_PINNING_CROSS_NUMA'));
  assert.ok(report.errors.errorPinning.some(
    (issue) => issue.code === 'ERROR_PINNING_CROSS_NUMA',
  ));
});

test('BestEffort QoS pods never receive exclusive CPUs', () => {
  const pod = {
    name: 'burstable',
    containers: [{
      name: 'worker',
      containerId: 'c1',
      resources: { requests: { cpu: '500m', memory: '1Gi' } },
    }],
  };
  const report = analyze({
    topology: twoNodeTopology(),
    policy: 'single-numa-node',
    cpuManagerState: emptyCpuState(),
    deviceManagerState: gpuState(),
    pod,
  });
  assert.equal(report.pod.qosClass, 'Burstable');
  assert.equal(report.containers[0].requests.exclusiveCpus, 0);
  assert.equal(report.containers[0].cpuAllocation, null);
});

test('parseCpuQuantity handles whole cores and milliCPU', () => {
  assert.equal(parseCpuQuantity('2'), 2000);
  assert.equal(parseCpuQuantity('250m'), 250);
  assert.equal(parseCpuQuantity(undefined), 0);
});

test('an admitted mask without backing capacity is reported with remediation', () => {
  const deviceManagerState = {
    devices: [{
      resourceName: 'nvidia.com/gpu',
      instances: [
        { id: 'gpu0', healthy: true, numaNode: 0 },
        { id: 'gpu1', healthy: true, numaNode: 0 },
      ],
    }],
    allocations: {},
  };
  const report = analyze({
    topology: twoNodeTopology(),
    policy: 'best-effort',
    // Five exclusive CPUs requested but only CPU 3 remains free on node 0,
    // which the GPU hint forces the admission mask onto.
    cpuManagerState: emptyCpuState({ assignments: { noisy: '0-2' } }),
    deviceManagerState,
    pod: guaranteedPod([gpuContainer({ cpu: '5', gpus: 2 })]),
  });

  const container = report.containers[0];
  assert.deepEqual(container.admission.admittedHint.numaAffinity.nodes, [0]);
  const cpuIssue = container.cpuAllocation.issues.find(
    (issue) => issue.code === 'INSUFFICIENT_CPUS_IN_ADMITTED_MASK',
  );
  assert.ok(cpuIssue);
  const codes = report.recoveryActions.map((action) => action.code);
  assert.ok(codes.includes('CORDON_AND_DRAIN_FOR_CAPACITY'));
});
