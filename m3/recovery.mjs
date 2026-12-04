import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export function verifyRegistration(record, candidate, contents) {
  assert.equal(record.status, 'ACTIVE');
  assert.equal(record.product, candidate.product);
  assert.equal(record.build, candidate.build);
  assert.equal(record.target, candidate.target);
  assert.equal(record.sha256, createHash('sha256').update(contents).digest('hex'));
}

export function planRecovery(snapshot, approved) {
  assert.ok(approved, 'Recovery requires the appropriate authority');
  assert.equal(snapshot.owner, approved.owner, 'Owner changed');
  assert.equal(snapshot.epoch, approved.epoch, 'Owner epoch changed');
  assert.equal(snapshot.target, approved.target, 'Wrong recovery device');
  assert.ok(snapshot.rollbackVerified, 'Rollback package unverified');
  if (snapshot.unknown.length > 0 || snapshot.queued.some(ticket => ticket.mayHaveCrossed)) {
    return { diagnostic: 'HOLD', authorizeReplay: false, field: 'PENDING' };
  }
  return { diagnostic: 'QUEUE_RECONCILED', authorizeReplay: false, field: 'PENDING' };
}
