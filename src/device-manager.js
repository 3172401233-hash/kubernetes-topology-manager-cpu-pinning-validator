// Offline model of kubelet Device Manager topology hints and allocations.
// Device plugins report healthy devices plus an optional NUMA topology.
//
// Reference: k8s.io/kubernetes/pkg/kubelet/cm/devicemanager/topology_hints.go

import { combinations } from './bitmask.js';
import { hint } from './topology-hint.js';

export function normalizeDevices(deviceManagerState) {
  const devices = [];
  for (const resource of deviceManagerState?.devices ?? []) {
    for (const instance of resource.instances ?? []) {
      devices.push({
        resourceName: resource.resourceName,
        id: instance.id,
        healthy: instance.healthy !== false,
        numaNode: instance.numaNode === undefined ? null : instance.numaNode,
      });
    }
  }
  return devices;
}

function healthyPool(resourceName, deviceManagerState) {
  return normalizeDevices(deviceManagerState).filter(
    (device) => device.resourceName === resourceName && device.healthy,
  );
}

// Hints for one extended resource request:
//   - single NUMA node with enough healthy devices is preferred;
//   - multi-NUMA combinations are partial/non-preferred;
//   - devices without topology produce a null-affinity hint;
//   - nothing healthy means no hint (admission must fail).
export function generateDeviceHints(resourceName, requestedCount, deviceManagerState) {
  if (requestedCount <= 0) {
    return [];
  }
  const pool = healthyPool(resourceName, deviceManagerState);
  if (pool.length < requestedCount) {
    return [];
  }

  const byNode = new Map();
  let untopologized = 0;
  for (const device of pool) {
    if (device.numaNode === null) {
      untopologized += 1;
      continue;
    }
    if (!byNode.has(device.numaNode)) {
      byNode.set(device.numaNode, []);
    }
    byNode.get(device.numaNode).push(device);
  }

  if (byNode.size === 0) {
    return [hint(null, true, `device:${resourceName}`)];
  }

  const nodeIds = [...byNode.keys()].sort((a, b) => a - b);
  const hints = [];
  for (const nodeId of nodeIds) {
    if (byNode.get(nodeId).length >= requestedCount) {
      hints.push(hint([nodeId], true, `device:${resourceName}`));
    }
  }
  if (hints.length > 0) {
    return hints;
  }

  for (let size = 2; size <= nodeIds.length; size += 1) {
    for (const combo of combinations(nodeIds, size)) {
      const available = combo.reduce(
        (count, nodeId) => count + byNode.get(nodeId).length,
        untopologized,
      );
      if (available >= requestedCount) {
        hints.push(hint(combo, false, `device:${resourceName}`, true));
      }
    }
    if (hints.length > 0) {
      return hints;
    }
  }
  return hints;
}

export function allocateDevices(resourceName, requestedCount, deviceManagerState, affinityMask) {
  const pool = healthyPool(resourceName, deviceManagerState);
  const matchesMask = (device) => {
    if (affinityMask === null || device.numaNode === null) {
      return true;
    }
    return affinityMask.nodes.includes(device.numaNode);
  };
  const aligned = pool.filter(matchesMask);
  if (aligned.length < requestedCount) {
    return {
      ok: false,
      devices: [],
      reason: 'INSUFFICIENT_DEVICES_IN_ADMITTED_MASK',
      availableWithinMask: aligned.length,
    };
  }
  return {
    ok: true,
    devices: aligned.slice(0, requestedCount).map((device) => device.id),
    reason: null,
  };
}

export function findDevice(deviceId, deviceManagerState) {
  return normalizeDevices(deviceManagerState).find((device) => device.id === deviceId) ?? null;
}

// Validate an allocation recorded in the device manager checkpoint.
export function validateDeviceAllocation(containerId, resourceName, deviceIds, deviceManagerState) {
  const issues = [];
  const usedNodes = new Set();
  for (const deviceId of deviceIds) {
    const device = findDevice(deviceId, deviceManagerState);
    if (device === null) {
      issues.push({
        code: 'DEVICE_ID_UNKNOWN',
        severity: 'error',
        resourceName,
        deviceId,
        containerId,
        message: `allocated device ${deviceId} is absent from the device manager checkpoint`,
      });
      continue;
    }
    if (device.resourceName !== resourceName) {
      issues.push({
        code: 'DEVICE_RESOURCE_MISMATCH',
        severity: 'error',
        deviceId,
        expectedResource: resourceName,
        actualResource: device.resourceName,
        message: `device ${deviceId} belongs to ${device.resourceName}, not ${resourceName}`,
      });
    }
    if (!device.healthy) {
      issues.push({
        code: 'UNHEALTHY_DEVICE_ALLOCATED',
        severity: 'error',
        deviceId,
        resourceName,
        message: `allocated device ${deviceId} is unhealthy`,
      });
    }
    if (device.numaNode !== null) {
      usedNodes.add(device.numaNode);
    }
  }

  const allocations = deviceManagerState?.allocations ?? {};
  for (const [otherContainer, resourceMap] of Object.entries(allocations)) {
    if (otherContainer === containerId) {
      continue;
    }
    const otherDevices = resourceMap?.[resourceName] ?? [];
    const shared = deviceIds.filter((deviceId) => otherDevices.includes(deviceId));
    if (shared.length > 0) {
      issues.push({
        code: 'DEVICE_DOUBLE_ALLOCATION',
        severity: 'error',
        deviceIds: shared,
        conflictingContainer: otherContainer,
        message: `devices ${shared.join(',')} are also allocated to ${otherContainer}`,
      });
    }
  }

  if (usedNodes.size > 1) {
    issues.push({
      code: 'CROSS_NUMA_DEVICES',
      severity: 'error',
      resourceName,
      numaNodes: [...usedNodes].sort((a, b) => a - b),
      deviceIds,
      message: `${resourceName} allocation spans NUMA nodes ${[...usedNodes].sort((a, b) => a - b).join(',')}`,
    });
  }
  return issues;
}

export function deviceNumaNodes(deviceIds, deviceManagerState) {
  const nodes = new Set();
  for (const deviceId of deviceIds) {
    const device = findDevice(deviceId, deviceManagerState);
    if (device && device.numaNode !== null) {
      nodes.add(device.numaNode);
    }
  }
  return [...nodes].sort((a, b) => a - b);
}
