import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { classify, verify } from './admission.mjs';
import { admitRelease } from './release.mjs';
import { planRecovery, verifyRegistration } from './recovery.mjs';

const repo = 'jasonmino-ops/ruleset-a-fixture-fce3be7d';
const oid = n => n.repeat(40);
const base = oid('a');
const head = oid('b');
const candidate = oid('c');
const tree = oid('d');
const branch = 'fixture-l2';
const repository = { full_name: repo };
const path = '.github/workflows/scope.yml';
const jobName = 'Fixture Scope Guard';

function positive() {
  const policy = {
    repository: repo, baseRef: 'main', reviewerId: 9,
    task: { pull: 14, headRef: branch, authorId: 7, paths: ['fixture/l2/total.mjs'], level: 'L2' }
  };
  const evidence = {
    pull: {
      state: 'open', draft: false, mergeable: true, number: 14,
      merge_commit_sha: candidate, user: { id: 7 }, base: { ref: 'main', sha: base, repo: repository },
      head: { ref: branch, sha: head, repo: repository }
    },
    currentBase: base, headTree: tree, workflowBlob: oid('e'), trustedWorkflowBlob: oid('e'), changedPaths: [...policy.task.paths],
    guard: { base, head, candidate, result: 'PASS' },
    merge: { sha: candidate, parents: [{ sha: base }, { sha: head }], commit: { tree: { sha: tree } } },
    workflow: { id: 439808803, path, state: 'active' },
    run: {
      id: 16, check_suite_id: 22, run_attempt: 2, repository, head_repository: repository, workflow_id: 439808803,
      path, event: 'pull_request', head_branch: branch, head_sha: head, status: 'completed', conclusion: 'success'
    },
    job: {
      run_id: 16, check_suite_id: 22, run_attempt: 2, name: jobName, conclusion: 'success',
      check_run_url: 'https://api.github.com/repos/' + repo + '/check-runs/19',
      steps: [{ name: 'Validate with the policy from the base commit', conclusion: 'success' }]
    },
    check: { id: 19, name: jobName, app: { id: 15368 }, check_suite: { id: 22 }, head_sha: head, conclusion: 'success' },
    reviewRunId: 25,
    review: {
      identity: { reviewerId: 9, credentialMode: 'read-only' },
      origin: 'trusted-review-job', runId: 25, verdict: 'PASS', pull: 14, base, head, candidate
    }
  };
  return { evidence: structuredClone(evidence), policy: structuredClone(policy) };
}

test('L1 uses CI and Scope without a reviewer', () => {
  const { evidence, policy } = positive();
  policy.task.level = 'L1';
  policy.task.paths = ['fixture/l1/label.txt'];
  evidence.changedPaths = [...policy.task.paths];
  delete evidence.review;
  assert.equal(verify(evidence, policy).level, 'L1');
});

test('L2 uses the trusted reviewer and the exact merge candidate', () => {
  const { evidence, policy } = positive();
  assert.equal(verify(evidence, policy).candidate, candidate);
});

const denials = [
  ['another PR with the same head', e => { e.pull.number++; }, /Wrong PR for the authorized task/],
  ['base drift', e => { e.currentBase = oid('f'); }, /Base has advanced/],
  ['wrong merge tree', e => { e.merge.commit.tree.sha = oid('f'); }, /contain the current base/],
  ['wrong parent', e => { e.merge.parents[1].sha = oid('f'); }, /merge parents/],
  ['wrong check head', e => { e.check.head_sha = candidate; }, /workflow run head/],
  ['candidate workflow change', e => { e.workflowBlob = oid('f'); }, /differs from trusted base/],
  ['same check name on wrong suite', e => { e.check.check_suite.id++; }, /different suite/],
  ['same job name, different workflow', e => { e.run.workflow_id++; }, /Wrong workflow ID/],
  ['same App, wrong event', e => { e.run.event = 'workflow_dispatch'; }, /Wrong workflow event/],
  ['stale job attempt', e => { e.job.run_attempt--; }, /1 !== 2/],
  ['wrong check producer', e => { e.check.app.id++; }, /15369 !== 15368/],
  ['skipped trusted verification', e => { e.job.steps[0].conclusion = 'skipped'; }, /step missing/],
  ['unrelated successful check', e => { e.check.id++; }, /check-runs/],
  ['candidate-provided review', e => { e.review.origin = 'candidate'; }, /trusted-review-job/],
  ['unknown reviewer run', e => { e.review.runId++; }, /Unexpected review run/],
  ['stale review', e => { e.review.head = oid('f'); }, /strictly equal/],
  ['no review', e => { delete e.review; }, /deep-equal/]
];
for (const [name, change, expected] of denials) {
  test('denies ' + name, () => {
    const { evidence, policy } = positive();
    change(evidence);
    assert.throws(() => verify(evidence, policy), expected);
  });
}

test('candidate touching frozen or control assets cannot use ordinary admission', () => {
  const { evidence, policy } = positive();
  evidence.changedPaths = ['.github/CODEOWNERS', 'fixture/owned.txt'];
  policy.task.paths = [...evidence.changedPaths];
  policy.task.level = 'L3';
  assert.equal(classify(evidence.changedPaths), 'L3');
  assert.throws(() => verify(evidence, policy), /exact owner approval/);
});

test('same RC6 fixture bytes can move through a new PR without another product approval', () => {
  const contents = Buffer.from('synthetic exact installer registration\n');
  const candidate = { target: 'synthetic-01', product: oid('a'), build: oid('b') };
  const record = { ...candidate, status: 'ACTIVE', sha256: createHash('sha256').update(contents).digest('hex') };
  verifyRegistration(record, candidate, contents);
  verifyRegistration(record, candidate, contents);
  assert.throws(() => verifyRegistration(record, candidate, Buffer.from('changed')));
  assert.throws(() => verifyRegistration({ ...record, status: 'CLOSED' }, candidate, contents));
});

test('emergency recovery fences unknown outcomes and preserves FIELD', () => {
  const approved = { target: 'synthetic-01', owner: 'owner-1', epoch: 3 };
  const snapshot = { ...approved, rollbackVerified: true, queued: [], unknown: ['fixture-ticket'] };
  assert.deepEqual(planRecovery(snapshot, approved), { diagnostic: 'HOLD', authorizeReplay: false, field: 'PENDING' });
  assert.throws(() => planRecovery({ ...snapshot, epoch: 4 }, approved), /Owner epoch changed/);
  assert.equal(planRecovery({ ...snapshot, unknown: [] }, approved).authorizeReplay, false);
});

test('release rejects expiry, revocation, drift, duplicates and uncertain migration', () => {
  const record = {
    authorization: oid('c'), candidate, tree, oldRelease: base, target: 'lab-only',
    migration: oid('f'), expires: 30, state: 'APPROVED', actions: ['migrate', 'promote', 'record-release']
  };
  const observed = { ...record, receipts: {} };
  assert.doesNotThrow(() => admitRelease(record, observed, 'migrate', 29));
  assert.throws(() => admitRelease(record, observed, 'migrate', 30), /expired/);
  assert.throws(() => admitRelease({ ...record, state: 'REVOKED' }, observed, 'migrate', 29));
  for (const key of ['authorization', 'candidate', 'tree', 'oldRelease', 'target', 'migration']) {
    assert.throws(() => admitRelease(record, { ...observed, [key]: 'wrong' }, 'migrate', 29), /binding changed/);
  }
  assert.throws(() => admitRelease(record, { ...observed, receipts: { migrate: 'UNKNOWN' } }, 'migrate', 29), /already recorded/);
  assert.throws(() => admitRelease(record, { ...observed, receipts: { migrate: 'UNKNOWN' } }, 'promote', 29), /not verified/);
  assert.throws(() => admitRelease(record, observed, 'record-release', 29), /not been read back/);
  assert.doesNotThrow(() => admitRelease(record, { ...observed, receipts: { migrate: 'VERIFIED' } }, 'promote', 29));
});

test('the read-only collector denies L2 with no independently bound reviewer', async () => {
  const { collectL1 } = await import('./github-read.mjs');
  await assert.rejects(collectL1('/unused', { level: 'L2' }, 9), /reviewer is not configured/);
});

test('the read-only collector rejects a run attached to a different PR before using its job', async t => {
  const { collectL1 } = await import('./github-read.mjs');
  const { evidence, policy } = positive();
  const get = t.mock.method(globalThis, 'fetch', async url => {
    const path = new URL(url).pathname.split('/').slice(4).join('/');
    const inputs = {
      'pulls/14': evidence.pull,
      'actions/runs/16': { ...evidence.run, pull_requests: [{ number: 15, head: { sha: head }, base: { sha: base } }] },
      'actions/workflows/439808803': evidence.workflow
    };
    assert.ok(Object.hasOwn(inputs, path), 'collector queried an unrelated GitHub resource');
    return Response.json(inputs[path]);
  });
  await assert.rejects(collectL1('/unused', { ...policy.task, level: 'L1' }, 16), /no exact PR association/);
  assert.equal(get.mock.callCount(), 3);
});
