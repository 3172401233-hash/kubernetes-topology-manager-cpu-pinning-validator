#!/usr/bin/env node

import { readFileSync } from 'node:fs';
import { analyze } from './analyze.js';

function printUsage() {
  process.stderr.write(
    [
      'Usage: topo-validate <snapshot.json> [--pretty]',
      '',
      'Reads Pod requests, CPU manager state, device hints/state, NUMA topology',
      'and admission events from a local JSON snapshot. The tool is fully offline',
      'and never connects to kubelet, the API server or the container runtime.',
      '',
      'Exit codes:',
      '  0 analysis completed, no error-pinning or cross-NUMA findings',
      '  1 analysis completed with findings or rejected containers',
      '  2 invalid input or usage error',
      '',
    ].join('\n'),
  );
}

function main(argv) {
  const args = argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    printUsage();
    return 0;
  }
  const file = args.find((arg) => !arg.startsWith('--'));
  if (!file) {
    printUsage();
    return 2;
  }
  let snapshot;
  try {
    snapshot = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    process.stderr.write(`Failed to read snapshot: ${error.message}\n`);
    return 2;
  }

  let report;
  try {
    report = analyze(snapshot);
  } catch (error) {
    process.stderr.write(`Analysis failed: ${error.message}\n`);
    return 2;
  }

  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  const hasFindings = report.summary.errorPinningCount > 0
    || report.summary.crossNumaResourceCount > 0
    || !report.summary.admitted;
  if (hasFindings) {
    process.stderr.write(
      `Findings: ${report.summary.errorPinningCount} pinning errors, `
      + `${report.summary.crossNumaResourceCount} cross-NUMA resources, `
      + `${report.summary.rejectedContainers.length} rejected containers, `
      + `${report.summary.recoveryActionCount} recovery actions\n`,
    );
    return 1;
  }
  return 0;
}

process.exitCode = main(process.argv);
