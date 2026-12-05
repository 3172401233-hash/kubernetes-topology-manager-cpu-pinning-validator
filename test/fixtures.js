// Reusable node snapshots for the validator tests.

export function twoNodeTopology() {
  return {
    numaNodes: [
      { id: 0, cpus: '0-3' },
      { id: 1, cpus: '4-7' },
    ],
  };
}

export function gpuState(overrides = {}) {
  return {
    devices: [
      {
        resourceName: 'nvidia.com/gpu',
        instances: [
          { id: 'gpu0', healthy: true, numaNode: 0 },
          { id: 'gpu1', healthy: true, numaNode: 0 },
          { id: 'gpu2', healthy: true, numaNode: 1 },
          { id: 'gpu3', healthy: true, numaNode: 1 },
        ],
      },
    ],
    allocations: {},
    ...overrides,
  };
}

export function emptyCpuState(overrides = {}) {
  return {
    policyName: 'static',
    defaultCpuSet: '',
    assignments: {},
    ...overrides,
  };
}

export function guaranteedPod(containers, overrides = {}) {
  return {
    uid: 'pod-uid-1',
    name: 'workload',
    namespace: 'default',
    containers,
    ...overrides,
  };
}

export function gpuContainer({
  containerId = 'c1',
  cpu = '4',
  gpus = 2,
  memory = '4Gi',
} = {}) {
  return {
    name: `worker-${containerId}`,
    containerId,
    resources: {
      requests: { cpu, memory, 'nvidia.com/gpu': gpus },
      limits: { cpu, memory, 'nvidia.com/gpu': gpus },
    },
  };
}
