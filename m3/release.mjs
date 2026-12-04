import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';

export function admitRelease(record, observed, action, now) {
  assert.ok(Number.isSafeInteger(now) && Number.isSafeInteger(record.expires), 'Invalid clock or expiry');
  assert.equal(record.state, 'APPROVED');
  assert.ok(now < record.expires, 'Release authorization expired');
  assert.ok(record.actions.includes(action), 'Action not authorized');
  for (const key of ['authorization', 'candidate', 'tree', 'oldRelease', 'target', 'migration']) {
    assert.ok(Object.hasOwn(record, key), `Missing ${key}`);
    assert.equal(observed[key], record[key], `Release binding changed: ${key}`);
  }
  assert.ok(observed.receipts && typeof observed.receipts === 'object', 'No trusted action receipts');
  assert.ok(!Object.hasOwn(observed.receipts, action), 'Action already recorded; reconcile instead');
  if (action === 'promote' && record.migration !== null) {
    assert.equal(observed.receipts.migrate, 'VERIFIED', 'Migration outcome is not verified');
  }
  if (action === 'record-release') {
    assert.equal(observed.receipts.promote, 'VERIFIED', 'Deployment has not been read back');
  }
}

// Local integration use only. Git's server-side transaction is tested with a local bare
// remote. A hosted connector must prove support for the same transaction independently.
export function recordRelease(cwd, remote, refs) {
  assert.ok(isAbsolute(remote), 'Local bare remote required');
  const localRemote = realpathSync(remote);
  assert.equal(execFileSync('git', ['-C', localRemote, 'rev-parse', '--is-bare-repository'], { encoding: 'utf8' }).trim(), 'true');
  const { stateRef, priorState, releaseRef, priorRelease, candidate } = refs;
  for (const value of [priorState, priorRelease, candidate]) {
    assert.match(value, /^[0-9a-f]{40}$/);
  }
  assert.notEqual(candidate, priorRelease, 'Release must advance');
  assert.notEqual(stateRef, releaseRef, 'State and release must be different refs');
  for (const ref of [stateRef, releaseRef]) assert.match(ref, /^refs\/heads\/[a-z0-9/-]+$/);
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();
  // A new object on every execution is required: Git omits a no-op ref from an atomic push.
  git('merge-base', '--is-ancestor', priorRelease, candidate);
  const tree = git('rev-parse', priorState + '^{tree}');
  const nextState = git('commit-tree', tree, '-p', priorState,
    '-m', JSON.stringify({ attempt: randomUUID(), action: 'record-release', priorRelease, candidate }));
  git('push', '--atomic', '--force-with-lease=' + stateRef + ':' + priorState,
    '--force-with-lease=' + releaseRef + ':' + priorRelease, localRemote,
    nextState + ':' + stateRef, candidate + ':' + releaseRef);
  return nextState;
}
