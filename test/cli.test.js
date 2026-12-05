import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  emptyCpuState,
  gpuContainer,
  gpuState,
  guaranteedPod,
  twoNodeTopology,
} from './fixtures.js';

const cliPath = join(import.meta.dirname, '..', 'src', 'cli.js');

function writeSnapshot(payload) {
  const directory = mkdtempSync(join(tmpdir(), 'topo-validate-'));
  const file = join(directory, 'snapshot.json');
  writeFileSync(file, JSON.stringify(payload));
  return file;
}

function runCli(file) {
  try {
    const stdout = execFileSync(process.execPath, [cliPath, file], { encoding: 'utf8' });
    return { code: 0, stdout, stderr: '' };
  } catch (error) {
    return { code: error.status, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}

test('CLI exits 0 and prints a report for a healthy single-NUMA Pod', () => {
  const file = writeSnapshot({
    topology: twoNodeTopology(),
    policy: 'single-numa-node',
    cpuManagerState: emptyCpuState(),
    deviceManagerState: gpuState(),
    pod: guaranteedPod([gpuContainer({ cpu: '2', gpus: 2 })]),
  });
  const result = runCli(file);
  assert.equal(result.code, 0);
  const report = JSON.parse(result.stdout);
  assert.equal(report.summary.admitted, true);
  assert.equal(report.summary.crossNumaResourceCount, 0);
});

test('CLI exits 1 when cross-NUMA findings are present', () => {
  const file = writeSnapshot({
    topology: twoNodeTopology(),
    policy: 'best-effort',
    cpuManagerState: emptyCpuState(),
    deviceManagerState: gpuState(),
    pod: guaranteedPod([gpuContainer({ cpu: '6', gpus: 4 })]),
  });
  const result = runCli(file);
  assert.equal(result.code, 1);
  const report = JSON.parse(result.stdout);
  assert.ok(report.summary.crossNumaResourceCount > 0);
  assert.match(result.stderr, /Findings:/);
});

test('CLI exits 2 on missing file argument or malformed JSON', () => {
  const bad = writeSnapshot({ topology: {} });
  const result = runCli(bad);
  assert.equal(result.code, 2);

  let usageCode = 0;
  try {
    execFileSync(process.execPath, [cliPath], { encoding: 'utf8' });
  } catch (error) {
    usageCode = error.status;
  }
  assert.equal(usageCode, 2);
});
