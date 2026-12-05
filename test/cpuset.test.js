import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  difference,
  formatCpuSet,
  intersect,
  parseCpuSet,
  union,
} from '../src/cpuset.js';

test('parseCpuSet expands ranges and de-duplicates entries', () => {
  assert.deepEqual(parseCpuSet('0-2,4,2'), [0, 1, 2, 4]);
  assert.deepEqual(parseCpuSet(''), []);
  assert.deepEqual(parseCpuSet([5, 5, 1]), [1, 5]);
});

test('parseCpuSet rejects malformed ranges', () => {
  assert.throws(() => parseCpuSet('3-1'), RangeError);
  assert.throws(() => parseCpuSet('x'), RangeError);
});

test('formatCpuSet collapses contiguous runs', () => {
  assert.equal(formatCpuSet([0, 1, 2, 4, 6, 7]), '0-2,4,6-7');
  assert.equal(formatCpuSet([]), '');
});

test('set helpers implement intersect, union and difference', () => {
  assert.deepEqual(intersect('0-3', '2-5'), [2, 3]);
  assert.deepEqual(union('0-1', '1-2', [4]), [0, 1, 2, 4]);
  assert.deepEqual(difference('0-4', '1,3'), [0, 2, 4]);
});
