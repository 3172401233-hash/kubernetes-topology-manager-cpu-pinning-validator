// End-to-end offline analysis: Pod request -> provider hints -> Topology
// Manager admission -> allocation reconciliation -> issues and recovery.

import { formatCpuSet, parseCpuSet } from './cpuset.js';
import {
  allocateCpus,
  detectCpuPinningDrift,
  freeCpusByNode,
  generateCpuHints,
  numaNodesForCpus,
  validateCpuAllocation,
} from './cpu-manager.js';
import {
  allocateDevices,
  deviceNumaNodes,
  generateDeviceHints,
  validateDeviceAllocation,
} from './device-manager.js';
import { admitContainer } from './topology-manager.js';
import { planRecovery } from './recovery.js';

export function parseCpuQuantity(value) {
  if (value === undefined || value === null || value === '') {
    return 0;
  }
  if (typeof value === 'number') {
    return Math.round(value * 1000);
  }
  const text = String(value).trim();
  if (text.endsWith('m')) {
    return Math.round(Number(text.slice(0, -1)));
  }
  return Math.round(Number(text) * 1000);
}

function parseCount(value) {
  if (value === undefined || value === null || value === '') {
    return 0;
  }
  return Number(value);
}

function isExtendedResource(name) {
  return name !== 'cpu' && name !== 'memory' && name !== 'ephemeral-storage';
}

function computeQosClass(pod) {
  if (pod.qosClass) {
    return pod.qosClass;
  }
  const containers = pod.containers ?? [];
  if (containers.length === 0) {
    return 'BestEffort';
  }
  let hasRequest = false;
  let guaranteed = true;
  for (const container of containers) {
    const requests = container.resources?.requests ?? {};
    const limits = container.resources?.limits ?? {};
    const requestKeys = Object.keys(requests);
    if (requestKeys.length > 0) {
      hasRequest = true;
    }
    if (requests.cpu === undefined || requests.memory === undefined) {
      guaranteed = false;
      continue;
    }
    const cpuMillis = parseCpuQuantity(requests.cpu);
    if (!Number.isInteger(cpuMillis / 1000) || cpuMillis % 1000 !== 0) {
      guaranteed = false;
    }
    if (limits.cpu !== undefined && String(limits.cpu) !== String(requests.cpu)) {
      guaranteed = false;
    }
    if (limits.memory !== undefined && String(limits.memory) !== String(requests.memory)) {
      guaranteed = false;
    }
  }
  if (guaranteed) {
    return 'Guaranteed';
  }
  return hasRequest ? 'Burstable' : 'BestEffort';
}

function requestedExtendedResources(container) {
  const requests = container.resources?.requests ?? {};
  return Object.keys(requests)
    .filter(isExtendedResource)
    .map((name) => ({ resourceName: name, count: parseCount(requests[name]) }))
    .filter((entry) => entry.count > 0);
}

function analyzeContainer(container, context) {
  const { topology, policy, cpuManagerState, deviceManagerState } = context;
  const requests = container.resources?.requests ?? {};
  const cpuMillis = parseCpuQuantity(requests.cpu);
  const exclusiveCpus = context.qosClass === 'Guaranteed'
    && cpuMillis > 0
    && cpuMillis % 1000 === 0
    ? cpuMillis / 1000
    : 0;

  const providerHints = {};
  if (exclusiveCpus > 0) {
    providerHints['cpu-manager'] = generateCpuHints(exclusiveCpus, topology, cpuManagerState);
  }
  const extended = requestedExtendedResources(container);
  for (const { resourceName, count } of extended) {
    providerHints[`device:${resourceName}`] = generateDeviceHints(
      resourceName,
      count,
      deviceManagerState,
    );
  }

  const admission = admitContainer({
    containerId: container.containerId,
    policy,
    providerHints,
  });

  const report = {
    containerId: container.containerId,
    containerName: container.name,
    requests: {
      cpuMillis,
      exclusiveCpus,
      extendedResources: extended,
    },
    admission,
    cpuAllocation: null,
    deviceAllocations: [],
    issues: [],
  };

  if (!admission.admitted) {
    report.issues.push({
      code: 'POD_ADMISSION_REJECTED',
      severity: 'error',
      reason: admission.reason,
      message: `container rejected by ${policy} policy: ${admission.reason}`,
    });
    return report;
  }

  const admittedMask = admission.admittedHint?.numaAffinity ?? null;

  if (exclusiveCpus > 0) {
    const existing = cpuManagerState?.assignments?.[container.containerId];
    if (existing !== undefined) {
      const issues = [
        ...validateCpuAllocation(container.containerId, existing, topology, cpuManagerState),
        ...detectCpuPinningDrift(container.containerId, admittedMask, topology, cpuManagerState),
      ];
      const cpus = parseCpuSet(existing);
      report.cpuAllocation = {
        mode: 'actual',
        requestedCpus: exclusiveCpus,
        cpus,
        cpuSet: formatCpuSet(cpus),
        numaNodes: numaNodesForCpus(cpus, topology),
        issues,
      };
      report.issues.push(...issues);
    } else {
      const allocation = allocateCpus(exclusiveCpus, topology, cpuManagerState, admittedMask);
      const issues = [];
      if (!allocation.ok) {
        issues.push({
          code: allocation.reason,
          severity: 'error',
          message: `only ${allocation.availableWithinMask} free CPUs exist inside admitted mask, ${exclusiveCpus} requested`,
          admittedNumaNodes: admittedMask === null ? null : admittedMask.nodes,
        });
      }
      report.cpuAllocation = {
        mode: 'simulated',
        requestedCpus: exclusiveCpus,
        cpus: allocation.cpus,
        cpuSet: formatCpuSet(allocation.cpus),
        numaNodes: allocation.ok ? numaNodesForCpus(allocation.cpus, topology) : [],
        admittedNumaNodes: admittedMask === null ? null : admittedMask.nodes,
        issues,
      };
      report.issues.push(...issues);
    }
  }

  for (const { resourceName, count } of extended) {
    const existing = deviceManagerState?.allocations?.[container.containerId]?.[resourceName];
    if (existing !== undefined) {
      const issues = validateDeviceAllocation(
        container.containerId,
        resourceName,
        existing,
        deviceManagerState,
      );
      report.deviceAllocations.push({
        resourceName,
        mode: 'actual',
        requestedCount: count,
        deviceIds: existing,
        numaNodes: deviceNumaNodes(existing, deviceManagerState),
        issues,
      });
      report.issues.push(...issues);
    } else {
      const allocation = allocateDevices(resourceName, count, deviceManagerState, admittedMask);
      const issues = [];
      if (!allocation.ok) {
        issues.push({
          code: allocation.reason,
          severity: 'error',
          resourceName,
          message: `only ${allocation.availableWithinMask} healthy ${resourceName} devices exist inside admitted mask, ${count} requested`,
          admittedNumaNodes: admittedMask === null ? null : admittedMask.nodes,
        });
      }
      report.deviceAllocations.push({
        resourceName,
        mode: 'simulated',
        requestedCount: count,
        deviceIds: allocation.devices,
        numaNodes: allocation.ok
          ? deviceNumaNodes(allocation.devices, deviceManagerState)
          : [],
        admittedNumaNodes: admittedMask === null ? null : admittedMask.nodes,
        issues,
      });
      report.issues.push(...issues);
    }
  }

  return report;
}

function collectCrossNuma(containerReports) {
  const crossNumaResources = [];
  for (const report of containerReports) {
    if (report.cpuAllocation && report.cpuAllocation.numaNodes.length > 1) {
      crossNumaResources.push({
        containerId: report.containerId,
        resource: 'cpu',
        numaNodes: report.cpuAllocation.numaNodes,
        detail: report.cpuAllocation.cpuSet,
      });
    }
    for (const device of report.deviceAllocations) {
      if (device.numaNodes.length > 1) {
        crossNumaResources.push({
          containerId: report.containerId,
          resource: device.resourceName,
          numaNodes: device.numaNodes,
          detail: device.deviceIds,
        });
      }
    }
    const admittedNodes = report.admission?.admittedHint?.numaAffinity?.nodes;
    if (Array.isArray(admittedNodes) && admittedNodes.length > 1) {
      crossNumaResources.push({
        containerId: report.containerId,
        resource: 'admitted-hint',
        numaNodes: admittedNodes,
        detail: `policy ${report.admission.policy} admitted a multi-NUMA mask`,
      });
    }
  }
  return crossNumaResources;
}

export function analyze(input) {
  const topology = input.topology;
  if (!topology || !Array.isArray(topology.numaNodes) || topology.numaNodes.length === 0) {
    throw new Error('input.topology.numaNodes is required');
  }
  const policy = input.policy ?? 'none';
  const cpuManagerState = input.cpuManagerState ?? {};
  const deviceManagerState = input.deviceManagerState ?? {};
  const pod = input.pod;
  if (!pod || !Array.isArray(pod.containers)) {
    throw new Error('input.pod.containers is required');
  }

  const qosClass = computeQosClass(pod);
  const context = { topology, policy, cpuManagerState, deviceManagerState, qosClass };
  const containerReports = pod.containers.map((container) => analyzeContainer(container, context));

  const errorPinning = containerReports.flatMap((report) =>
    report.issues.filter((issue) =>
      issue.code === 'ERROR_PINNING_CROSS_NUMA'
      || issue.code === 'CPU_PINNING_DRIFT_FROM_ADMITTED_MASK'
      || issue.code === 'CPU_MANAGER_STATE_MISSING_AFTER_RESTART'
      || issue.code === 'INSUFFICIENT_CPUS_IN_ADMITTED_MASK'
      || issue.code === 'INSUFFICIENT_DEVICES_IN_ADMITTED_MASK'),
  );

  const crossNumaResources = collectCrossNuma(containerReports);
  const containerIssues = containerReports.flatMap((report) =>
    report.issues.map((issue) => ({ ...issue, containerId: report.containerId })));
  const recoveryActions = planRecovery({
    pod,
    events: input.events ?? [],
    cpuManagerState,
    deviceManagerState,
    admission: containerReports.map((report) => report.admission),
    containerIssues,
  });

  const rejected = containerReports.filter((report) => !report.admission.admitted);
  const freeByNode = freeCpusByNode(topology, cpuManagerState);

  return {
    node: {
      topologyPolicy: policy,
      cpuManagerPolicy: cpuManagerState.policyName ?? 'static',
      numaNodeIds: topology.numaNodes.map((node) => node.id),
      defaultCpuSet: cpuManagerState.defaultCpuSet ?? '',
      freeExclusiveCpusByNode: Object.fromEntries(
        [...freeByNode.entries()].map(([nodeId, cpus]) => [nodeId, cpus]),
      ),
    },
    pod: {
      uid: pod.uid ?? null,
      name: pod.name,
      namespace: pod.namespace ?? 'default',
      qosClass,
      exclusiveCpuEligible: qosClass === 'Guaranteed',
    },
    admission: containerReports.map((report) => report.admission),
    containers: containerReports,
    errors: {
      errorPinning,
      crossNumaResources,
      allIssues: containerIssues,
    },
    recoveryActions,
    summary: {
      admitted: rejected.length === 0,
      rejectedContainers: rejected.map((report) => report.containerId),
      errorPinningCount: errorPinning.length,
      crossNumaResourceCount: crossNumaResources.length,
      recoveryActionCount: recoveryActions.length,
      mergeOrderNonDeterministic: containerReports.some(
        (report) => report.admission.mergeOrderDivergence?.deterministic === false,
      ),
    },
  };
}
