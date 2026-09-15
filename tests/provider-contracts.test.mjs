import test from 'node:test';
import assert from 'node:assert/strict';
import { assertProvider } from '../app/src/providers/contracts.mjs';

test('provider interfaces fail fast when an external adapter is incomplete', () => {
  assert.equal(assertProvider({ id: 'ok', synthesize() {} }, 'tts').id, 'ok');
  assert.throws(
    () => assertProvider({ id: 'broken' }, 'visualImmediate'),
    (error) => error.code === 'INVALID_PROVIDER' && error.details.missing.includes('generate'),
  );
});
