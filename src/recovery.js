// Turn admission events and checkpoint anomalies into concrete recovery
// actions. Everything is computed offline from supplied snapshots; the
// operator decides which action to execute on the node.

function action(code, severity, target, message, details = {}) {
  return { code, severity, target, message, ...details };
}

const RESTART_EVENTS = new Set([
  'ContainerStarted',
  'KubeletRestarted',
  'ContainerRestarted',
]);

export function planRecovery({
  pod,
  events = [],
  cpuManagerState,
  deviceManagerState,
  admission,
  containerIssues = [],
}) {
  const actions = [];
  const containerIds = pod.containers.map((container) => container.containerId);
  const liveContainers = new Set(containerIds);

  const cpuAssignments = cpuManagerState?.assignments ?? {};
  for (const [containerId, cpuSet] of Object.entries(cpuAssignments)) {
    if (!liveContainers.has(containerId)) {
      actions.push(action(
        'REMOVE_STALE_CPU_ASSIGNMENT',
        'warning',
        containerId,
        `CPU assignment ${cpuSet} belongs to a container that no longer exists; clear it during CPU manager reconcile`,
        { staleCpuSet: cpuSet },
      ));
    }
  }

  const deviceAllocations = deviceManagerState?.allocations ?? {};
  for (const [containerId, resourceMap] of Object.entries(deviceAllocations)) {
    if (!liveContainers.has(containerId)) {
      actions.push(action(
        'REMOVE_STALE_DEVICE_ALLOCATION',
        'warning',
        containerId,
        `device allocation ${JSON.stringify(resourceMap)} belongs to a dead container; release the devices`,
        { staleResources: Object.keys(resourceMap ?? {}) },
      ));
    }
  }

  const restarted = new Set(
    events
      .filter((event) => RESTART_EVENTS.has(event.type))
      .map((event) => event.containerId)
      .filter((containerId) => containerId !== undefined),
  );

  for (const containerId of restarted) {
    const hadExclusiveRequest = pod.containers.some(
      (container) => container.containerId === containerId
        && Number(container.resources?.requests?.cpu ?? 0) > 0,
    );
    if (hadExclusiveRequest && cpuAssignments[containerId] === undefined) {
      actions.push(action(
        'REALLOCATE_EXCLUSIVE_CPUS_AFTER_RESTART',
        'error',
        containerId,
        'container restarted without a CPU manager assignment; re-run static policy allocation before starting workload',
      ));
    }
    const deviceAllocation = deviceAllocations[containerId];
    const requestedResources = pod.containers.find(
      (container) => container.containerId === containerId,
    )?.resources?.requests ?? {};
    const requestedDeviceResources = Object.keys(requestedResources).filter(
      (name) => name !== 'cpu' && name !== 'memory',
    );
    const missingResource = requestedDeviceResources.find(
      (resourceName) => !deviceAllocation || !deviceAllocation[resourceName],
    );
    if (missingResource !== undefined) {
      actions.push(action(
        'REALLOCATE_DEVICES_AFTER_RESTART',
        'error',
        containerId,
        `device allocation for ${missingResource} did not survive the restart; re-run device manager Allocate`,
        { resourceName: missingResource },
      ));
    }
  }

  for (const containerAdmission of admission ?? []) {
    if (containerAdmission.singleNumaInsufficient) {
      const mask = containerAdmission.admittedHint?.numaAffinity ?? null;
      actions.push(action(
        'CORDON_AND_DRAIN_FOR_CAPACITY',
        'warning',
        containerAdmission.containerId,
        'no single NUMA node satisfies the request; cordon the node and drain workloads before adding capacity',
        { admittedNumaNodes: mask === null ? null : mask.nodes },
      ));
    }

    if (!containerAdmission.admitted) {
      actions.push(action(
        'REJECT_POD_AND_RETRY_WITH_ALIGNED_REQUEST',
        'error',
        containerAdmission.containerId,
        `topology policy ${containerAdmission.policy} rejected the container: ${containerAdmission.reason}`,
        { admissionReason: containerAdmission.reason },
      ));
      continue;
    }

    if (containerAdmission.mergeOrderDivergence?.deterministic === false) {
      actions.push(action(
        'PIN_PROVIDER_MERGE_ORDER',
        'warning',
        containerAdmission.containerId,
        'hint providers produce different admitted masks under different merge orders; upgrade kubelet so providers merge in sorted order',
        { outcomes: containerAdmission.mergeOrderDivergence.outcomes },
      ));
    }

    const mask = containerAdmission.admittedHint?.numaAffinity ?? null;
    const multiNuma = mask !== null && mask.count() > 1;
    if (multiNuma) {
      actions.push(action(
        'REPIN_TO_SINGLE_NUMA',
        'error',
        containerAdmission.containerId,
        `admitted mask ${mask.toString()} spans multiple NUMA nodes; rebalance so CPU and devices come from one node`,
        { admittedNumaNodes: mask === null ? null : mask.nodes },
      ));
    }
  }

  for (const issue of containerIssues) {
    if (issue.code === 'ERROR_PINNING_CROSS_NUMA'
      || issue.code === 'CPU_PINNING_DRIFT_FROM_ADMITTED_MASK'
      || issue.code === 'CROSS_NUMA_DEVICES') {
      if (!actions.some((action) => action.target === issue.containerId
        && action.code === 'REPIN_TO_SINGLE_NUMA')) {
        actions.push(action(
          'REPIN_TO_SINGLE_NUMA',
          'error',
          issue.containerId,
          `observed pinning anomaly (${issue.code}); reallocate exclusive CPUs onto a single NUMA node`,
          { issueCode: issue.code },
        ));
      }
    }
    if (issue.code === 'CPU_MANAGER_STATE_MISSING_AFTER_RESTART'
      && !actions.some((entry) => entry.target === issue.containerId
        && entry.code === 'REALLOCATE_EXCLUSIVE_CPUS_AFTER_RESTART')) {
      actions.push(action(
        'REALLOCATE_EXCLUSIVE_CPUS_AFTER_RESTART',
        'error',
        issue.containerId,
        'CPU manager checkpoint lost the exclusive assignment; reallocate before the container runs',
      ));
    }
    if (issue.code === 'INSUFFICIENT_CPUS_IN_ADMITTED_MASK'
      || issue.code === 'INSUFFICIENT_DEVICES_IN_ADMITTED_MASK') {
      if (!actions.some((entry) => entry.target === issue.containerId
        && entry.code === 'CORDON_AND_DRAIN_FOR_CAPACITY')) {
        actions.push(action(
          'CORDON_AND_DRAIN_FOR_CAPACITY',
          'warning',
          issue.containerId,
          'admitted mask cannot be backed by free resources; cordon and drain the node before rebalancing',
          { issueCode: issue.code },
        ));
      }
    }
  }

  return actions;
}
