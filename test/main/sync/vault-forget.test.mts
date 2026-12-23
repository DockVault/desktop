import test from 'node:test';
import assert from 'node:assert/strict';
import { createVaultForget } from '#built/daemon/vault-forget.js';

test('a forget with no run in flight happens at once and says whether it worked', () => {
  const forgot: string[] = [];
  const f = createVaultForget((v) => {
    forgot.push(v);
    return v !== 'bad';
  });
  assert.equal(f.request('a', false), 'done');
  assert.equal(f.request('bad', false), 'failed');
  assert.deepEqual(forgot, ['a', 'bad']);
});

test('a forget during a run waits for the run to end, once per vault, and is not repeated after', () => {
  const forgot: string[] = [];
  const f = createVaultForget((v) => {
    forgot.push(v);
    return true;
  });
  assert.equal(f.request('a', true), 'after-run');
  assert.equal(f.request('b', true), 'after-run');
  assert.equal(f.request('a', true), 'after-run');
  assert.deepEqual(forgot, [], 'nothing while the run is in flight');
  f.runEnded();
  assert.deepEqual(forgot, ['a', 'b']);
  f.runEnded();
  assert.deepEqual(forgot, ['a', 'b'], 'a later run end does not forget again');
});

test('a forget that throws counts as failed and does not stop the others that waited', () => {
  const forgot: string[] = [];
  const f = createVaultForget((v) => {
    if (v === 'a') throw new Error('locked file');
    forgot.push(v);
    return true;
  });
  assert.equal(f.request('a', false), 'failed');
  f.request('a', true);
  f.request('b', true);
  f.runEnded();
  assert.deepEqual(forgot, ['b']);
});
