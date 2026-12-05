import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sum, max, mean } from '../lib/math.js';

test('sum', () => assert.equal(sum([1, 2, 3]), 6));
test('max', () => assert.equal(max([1, 5, 3]), 5));
test('mean', () => assert.equal(mean([2, 4, 6]), 4));
