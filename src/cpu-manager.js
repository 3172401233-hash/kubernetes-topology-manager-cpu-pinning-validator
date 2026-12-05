// Offline re-implementation of the static CPU Manager policy hint and
// allocation logic. Inputs are checkpoints captured from a real node; nothing
// here talks to kubelet or the container runtime.
//
// Reference: k8s.io/kubernetes/pkg/kubelet/cm/cpumanager/policy_static.go

import {
  formatCpuSet,
  intersect,
  parseCpuSet,
  union,
} from './cpuset.js';
import { combinations } from './bitmask.js';
import { hint } from './topology-hint.js';

export function buildCpuTopology(topology) {
  const cpusByNode = new Map();
  for (const node of topology.numaNodes) {
    cpusByNode.set(node.id, parseCpuSet(node.cpus));
  }
  return cpusByNode;
}

function allocatedExclusiveCpus(cpuManagerState) {
  const assignments = cpuManagerState?.assignments ?? {};
  const all = [];
  for (const assignment of Object.values(assignments)) {
    all.push(...parseCpuSet(assignment));
  }
  return new Set(all);
}

export function freeCpusByNode(topology, cpuManagerState) {
  const cpusByNode = buildCpuTopology(topology);
  const taken = allocatedExclusiveCpus(cpuManagerState);
  const reserved = new Set(parseCpuSet(cpuManagerState?.defaultCpuSet));
  const freeByNode = new Map();
  for (const [nodeId, cpus] of cpusByNode) {
    freeByNode.set(nodeId, cpus.filter((cpu) => !taken.has(cpu) && !reserved.has(cpu)));
  }
  return freeByNode;
}

// Mirrors GetTopologyHints in policy_static.go:
//   1. a preferred single-NUMA hint for every node with enough free CPUs
//      (preferred means the request fits inside the node, not exact fit);
//   2. the narrowest multi-NUMA combination that still fits, never preferred;
//   3. empty list when the node simply does not have enough free CPUs.
export function generateCpuHints(requestedCpus, topology, cpuManagerState) {
  if (requestedCpus <= 0) {
    return [];
  }
  const freeByNode = freeCpusByNode(topology, cpuManagerState);
  const nodeIds = topology.numaNodes.map((node) => node.id).sort((a, b) => a - b);
  const hints = [];

  for (const nodeId of nodeIds) {
    const free = freeByNode.get(nodeId);
    if (free.length >= requestedCpus) {
      hints.push(hint([nodeId], true, 'cpu-manager'));
    }
  }
  if (hints.length > 0) {
    return hints;
  }

  const totalFree = nodeIds.reduce((sum, nodeId) => sum + freeByNode.get(nodeId).length, 0);
  if (totalFree < requestedCpus) {
    return [];
  }
  for (let size = 2; size <= nodeIds.length; size += 1) {
    for (const combo of combinations(nodeIds, size)) {
      const available = combo.reduce(
        (cpus, nodeId) => union(cpus, freeByNode.get(nodeId)),
        [],
      );
      if (available.length >= requestedCpus) {
        hints.push(hint(combo, false, 'cpu-manager', true));
      }
    }
    if (hints.length > 0) {
      return hints;
    }
  }
  return [];
}

// Allocate the lowest-numbered free exclusive CPUs that fall inside the
// affinity mask admitted by Topology Manager.
export function allocateCpus(requestedCpus, topology, cpuManagerState, affinityMask) {
  const freeByNode = freeCpusByNode(topology, cpuManagerState);
  const allowedNodes = affinityMask === null
    ? topology.numaNodes.map((node) => node.id)
    : affinityMask.nodes;
  const eligible = allowedNodes
    .flatMap((nodeId) => freeByNode.get(nodeId) ?? [])
    .sort((a, b) => a - b);
  if (eligible.length < requestedCpus) {
    return {
      ok: false,
      cpus: [],
      reason: 'INSUFFICIENT_CPUS_IN_ADMITTED_MASK',
      availableWithinMask: eligible.length,
    };
  }
  return { ok: true, cpus: eligible.slice(0, requestedCpus), reason: null };
}

export function numaNodesForCpus(cpus, topology) {
  const nodes = new Set();
  for (const node of topology.numaNodes) {
    const nodeCpus = new Set(parseCpuSet(node.cpus));
    if (cpus.some((cpu) => nodeCpus.has(cpu))) {
      nodes.add(node.id);
    }
  }
  return [...nodes].sort((a, b) => a - b);
}

// Reconcile a persisted CPU Manager assignment against topology and the rest
// of the checkpoint. Emits one issue object per detected anomaly.
export function validateCpuAllocation(containerId, assignmentCpuSet, topology, cpuManagerState) {
  const issues = [];
  const assigned = parseCpuSet(assignmentCpuSet);
  const reserved = parseCpuSet(cpuManagerState?.defaultCpuSet);
  const machineCpus = new Set(union(...topology.numaNodes.map((node) => parseCpuSet(node.cpus))));

  const unknown = assigned.filter((cpu) => !machineCpus.has(cpu));
  if (unknown.length > 0) {
    issues.push({
      code: 'CPU_ID_UNKNOWN_TO_TOPOLOGY',
      severity: 'error',
      cpus: unknown,
      message: `assigned CPUs ${formatCpuSet(unknown)} do not exist in the machine topology`,
    });
  }

  const leaked = intersect(assigned, reserved);
  if (leaked.length > 0) {
    issues.push({
      code: 'EXCLUSIVE_CPU_IN_DEFAULT_CPUSET',
      severity: 'error',
      cpus: leaked,
      message: `exclusive CPUs ${formatCpuSet(leaked)} overlap the shared default cpuset`,
    });
  }

  const assignments = cpuManagerState?.assignments ?? {};
  for (const [otherId, otherSet] of Object.entries(assignments)) {
    if (otherId === containerId) {
      continue;
    }
    const overlap = intersect(assigned, otherSet);
    if (overlap.length > 0) {
      issues.push({
        code: 'EXCLUSIVE_CPU_DOUBLE_ALLOCATION',
        severity: 'error',
        cpus: overlap,
        conflictingContainer: otherId,
        message: `CPUs ${formatCpuSet(overlap)} are also assigned to ${otherId}`,
      });
    }
  }

  const nodes = numaNodesForCpus(assigned, topology);
  if (nodes.length > 1) {
    issues.push({
      code: 'ERROR_PINNING_CROSS_NUMA',
      severity: 'error',
      numaNodes: nodes,
      cpus: assigned,
      message: `exclusive cpuset ${formatCpuSet(assigned)} spans NUMA nodes ${nodes.join(',')}`,
    });
  }
  return issues;
}

// Compare the admitted mask with the assignment recorded after restart.
export function detectCpuPinningDrift(containerId, admittedMask, topology, cpuManagerState) {
  const raw = cpuManagerState?.assignments?.[containerId];
  if (raw === undefined) {
    return [{
      code: 'CPU_MANAGER_STATE_MISSING_AFTER_RESTART',
      severity: 'error',
      containerId,
      message: 'no CPU Manager assignment survived the kubelet/container restart',
    }];
  }
  const assigned = parseCpuSet(raw);
  const actualNodes = numaNodesForCpus(assigned, topology);
  const issues = [];
  if (admittedMask !== null) {
    const outside = assigned.filter((cpu) => {
      const cpuNodes = numaNodesForCpus([cpu], topology);
      return !cpuNodes.every((node) => admittedMask.nodes.includes(node));
    });
    if (outside.length > 0) {
      issues.push({
        code: 'CPU_PINNING_DRIFT_FROM_ADMITTED_MASK',
        severity: 'error',
        cpus: outside,
        admittedNumaNodes: admittedMask.nodes,
        actualNumaNodes: actualNodes,
        message: `CPUs ${formatCpuSet(outside)} lie outside the admitted NUMA mask ${admittedMask.toString()}`,
      });
    }
  }
  if (actualNodes.length > 1 && !issues.some((issue) => issue.code === 'CPU_PINNING_DRIFT_FROM_ADMITTED_MASK')) {
    issues.push({
      code: 'ERROR_PINNING_CROSS_NUMA',
      severity: 'error',
      numaNodes: actualNodes,
      cpus: assigned,
      message: `recovered cpuset ${formatCpuSet(assigned)} spans NUMA nodes ${actualNodes.join(',')}`,
    });
  }
  return issues;
}

export function rebuildStateWithAssignment(cpuManagerState, containerId, cpus) {
  const assignments = { ...(cpuManagerState?.assignments ?? {}) };
  assignments[containerId] = formatCpuSet(cpus);
  return { ...(cpuManagerState ?? {}), assignments };
}
