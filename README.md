# kubernetes-topology-manager-cpu-pinning-validator

离线校验 Kubernetes Topology Manager 的准入决策、CPU Manager 独占核绑定（exclusive CPU pinning）与 Device Manager 设备的 NUMA 对齐情况。

## 重要说明：完全离线

本工具 **不连接 kubelet、不调用 Kubernetes API、不访问容器运行时或设备插件**。所有结论都来自你在问题节点上采集后手工提供的 JSON 快照（Pod request、CPU Manager checkpoint、Device Manager checkpoint、NUMA 拓扑和准入/生命周期事件）。它把 kubelet 内部的 hint 生成、合并、policy 准入和分配对账逻辑在本地重新演算一遍，适合做事故复盘和变更前预检。

## 解决的问题

当一个 Guaranteed Pod 同时请求独占 CPU 和 GPU 时，Topology Manager 需要让 CPU Manager 与 Device Manager 的 TopologyHint 落在同一个 NUMA 节点上。历史上（修复 #99386 之前的 kubelet）hint provider 通过 Go map 遍历，合并与等宽 tie-break 的顺序不稳定，可能出现：

- Topology Manager 选定了同一 NUMA，但 CPU Manager 与 Device Manager 的 hint 合并顺序不同，最终实际分配跨 NUMA；
- 单个 NUMA 节点资源不足，只能产生 partial（多 NUMA、非 preferred）hint；
- kubelet/容器重启后 checkpoint 丢失或与准入时的掩码不一致，产生错误 pinning。

本工具对这些情况分别给出错误 pinning、跨 NUMA 资源清单和可执行的恢复动作。

## 输入快照格式

顶层字段：

- `policy`：Topology Manager policy，取值 `none` / `best-effort` / `restricted` / `single-numa-node`
- `topology.numaNodes`：每个 NUMA 节点的 id 与 CPU 列表（Linux cpuset 语法，如 `"0-3"`）
- `cpuManagerState`：CPU Manager checkpoint 摘要，`policyName`、`defaultCpuSet`、`assignments`（容器 id -> cpuset）
- `deviceManagerState`：`devices`（资源名、设备 id、`healthy`、`numaNode`）与 `allocations`（容器 id -> 资源 -> 设备 id）
- `pod`：`uid`、`name`、`namespace`、`containers`，每个容器含 `containerId` 和 `resources.requests/limits`
- `events`：`ContainerStarted` / `ContainerRestarted` / `KubeletRestarted` 等生命周期事件

完整示例见 `examples/healthy-single-numa.json` 和 `examples/cross-numa-failure.json`。

## 检测与输出

对每个容器输出：

- 各 provider 的 TopologyHint、确定性合并结果、legacy 遍历顺序下的合并分歧（`mergeOrderDivergence`）
- 四种 policy 的准入结论、`partialHint` 与 `singleNumaInsufficient` 标记
- 独占 CPU 与设备的实际（checkpoint 已存在）或模拟分配，以及所在 NUMA 节点

汇总区 `errors`：

- `errorPinning`：`ERROR_PINNING_CROSS_NUMA`、`CPU_PINNING_DRIFT_FROM_ADMITTED_MASK`、重启后状态丢失、掩码内资源不足等
- `crossNumaResources`：所有横跨多个 NUMA 节点的 CPU、设备和准入掩码

`recoveryActions` 给出恢复动作，例如：

- `REMOVE_STALE_CPU_ASSIGNMENT` / `REMOVE_STALE_DEVICE_ALLOCATION`：清理死容器残留
- `REALLOCATE_EXCLUSIVE_CPUS_AFTER_RESTART` / `REALLOCATE_DEVICES_AFTER_RESTART`：重启后重跑分配
- `REPIN_TO_SINGLE_NUMA`：把跨 NUMA 的独占核/设备重新收敛到单节点
- `REJECT_POD_AND_RETRY_WITH_ALIGNED_REQUEST`：policy 拒绝后的重试建议
- `CORDON_AND_DRAIN_FOR_CAPACITY`：单 NUMA 容量不足时先 cordon/drain
- `PIN_PROVIDER_MERGE_ORDER`：检测到合并顺序非确定时建议升级 kubelet

## 运行

要求 Node.js >= 20（开发与验证使用 Node.js 24.16.0），零第三方依赖。

```bash
node --test
node src/cli.js examples/healthy-single-numa.json
node src/cli.js examples/cross-numa-failure.json
```

CLI 退出码：`0` 无异常；`1` 存在错误 pinning、跨 NUMA 资源或被拒容器；`2` 输入或用法错误。

## 代码结构

- `src/cpuset.js` / `src/bitmask.js`：cpuset 语法与 NUMA 位掩码（对应 kubelet `bitmask` 包）
- `src/topology-hint.js`：hint 表示、确定性合并、legacy 顺序分歧模拟、policy 选择
- `src/cpu-manager.js`：static CPU policy 的 hint、掩码内分配、checkpoint 对账
- `src/device-manager.js`：设备 hint、按拓扑分配、健康/重复/跨 NUMA 校验
- `src/topology-manager.js`：四种 policy 的准入决策
- `src/recovery.js`：从事件与异常生成恢复动作
- `src/analyze.js`：端到端编排，汇总错误 pinning、跨 NUMA 资源与恢复动作
- `src/cli.js`：命令行入口
