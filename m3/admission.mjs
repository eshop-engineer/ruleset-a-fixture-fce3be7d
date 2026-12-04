import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const repository = 'jasonmino-ops/ruleset-a-fixture-fce3be7d';
const scopeWorkflow = { id: 439808803, path: '.github/workflows/scope.yml' };
const scopeJob = 'Fixture Scope Guard';
const actionsApp = 15368;

function oid(value) {
  assert.match(value ?? '', /^[0-9a-f]{40}$/, 'Expected a complete Git SHA');
  return value;
}

export function classify(paths) {
  assert.ok(paths.length > 0 && new Set(paths).size === paths.length, 'Invalid changed paths');
  if (paths.every(path => /^fixture\/l1\/[a-z0-9-]+\.txt$/.test(path))) return 'L1';
  if (paths.every(path => /^fixture\/l2\/[a-z0-9-]+\.(mjs|test\.mjs)$/.test(path))) return 'L2';
  return 'L3';
}

// Run only in a trusted checkout with the three immutable objects already fetched.
export function observeScope(cwd, base, head, candidate) {
  for (const sha of [base, head, candidate]) oid(sha);
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 10000 });
  assert.equal(git('rev-parse', 'HEAD').trim(), base, 'Expected trusted base checkout');
  git('merge-base', '--is-ancestor', base, head);
  const guardPath = 'guard/scope.mjs';
  assert.equal(git('rev-parse', candidate + ':' + guardPath), git('rev-parse', base + ':' + guardPath), 'Candidate changes the trusted Scope Guard');
  const script = git('show', base + ':' + guardPath);
  const result = execFileSync(process.execPath, ['--input-type=module', '-', base, head, candidate], {
    cwd, input: script, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 10000
  }).trimEnd();
  const paths = git('diff', '--no-renames', '--name-only', '-z', base, candidate).split('\0').filter(Boolean);
  const expected = ['SYNTHETIC POLICY V1', base, head, candidate, paths.join(',')].join(' ').trimEnd();
  assert.equal(result, expected, 'Trusted Scope output does not bind this merge object');
  return {
    headTree: git('rev-parse', head + '^{tree}').trim(),
    workflowBlob: git('rev-parse', candidate + ':' + scopeWorkflow.path).trim(),
    trustedWorkflowBlob: git('rev-parse', base + ':' + scopeWorkflow.path).trim(),
    changedPaths: paths.sort(),
    guard: { base, head, candidate, result: 'PASS' }
  };
}

// All objects come from the trusted checkout and a read-only GitHub client. In particular,
// candidate-owned artifacts or comments are not an input to the independent reviewer lane.
export function verify(evidence, policy) {
  const { pull, merge, changedPaths, guard, workflow, run, job, check, review } = evidence;
  const base = oid(pull.base.sha);
  const head = oid(pull.head.sha);
  const candidate = oid(pull.merge_commit_sha);
  assert.equal(policy.repository, repository);
  assert.equal(pull.base.repo.full_name, repository);
  assert.equal(pull.head.repo.full_name, repository, 'Source must be the same sandbox repository');
  assert.equal(pull.base.ref, policy.baseRef);
  assert.equal(evidence.currentBase, base, 'Base has advanced');
  assert.equal(pull.head.ref, policy.task.headRef, 'Wrong head branch for the authorized task');
  assert.equal(pull.user.id, policy.task.authorId, 'Wrong author for the authorized task');
  assert.equal(pull.state, 'open');
  assert.equal(pull.draft, false);
  assert.equal(pull.mergeable, true);
  assert.deepEqual(merge.parents.map(parent => parent.sha), [base, head], 'GitHub merge parents differ');
  assert.equal(merge.sha, candidate);
  assert.equal(oid(merge.commit.tree.sha), evidence.headTree, 'PR must contain the current base');
  assert.deepEqual(guard, { base, head, candidate, result: 'PASS' });
  assert.equal(oid(evidence.workflowBlob), oid(evidence.trustedWorkflowBlob), 'Candidate workflow differs from trusted base');
  assert.equal(workflow.id, scopeWorkflow.id);
  assert.equal(workflow.path, scopeWorkflow.path);
  assert.equal(workflow.state, 'active');
  assert.equal(run.repository.full_name, repository);
  assert.equal(run.head_repository.full_name, repository);
  assert.equal(run.workflow_id, scopeWorkflow.id, 'Wrong workflow ID');
  assert.equal(run.path, scopeWorkflow.path, 'Wrong workflow path');
  assert.equal(run.event, 'pull_request', 'Wrong workflow event');
  assert.equal(run.head_branch, pull.head.ref);
  assert.equal(run.head_sha, head);
  assert.equal(run.status, 'completed');
  assert.equal(run.conclusion, 'success');
  assert.equal(job.run_id, run.id);
  assert.equal(job.run_attempt, run.run_attempt);
  assert.equal(job.name, scopeJob);
  assert.equal(job.conclusion, 'success');
  assert.ok(job.steps.some(step => step.name === 'Validate with the policy from the base commit' && step.conclusion === 'success'), 'Trusted scope step missing');
  assert.equal(new URL(job.check_run_url).pathname, `/repos/${repository}/check-runs/${check.id}`);
  assert.equal(check.name, scopeJob);
  assert.equal(check.app.id, actionsApp);
  assert.equal(check.check_suite.id, run.check_suite_id, 'Check belongs to a different suite');
  // GitHub's PR-event check metadata can identify head even when its runner checked out
  // the merge object. Exact merge verification comes from observeScope above.
  assert.equal(check.head_sha, run.head_sha, 'Check is not bound to the workflow run head');
  assert.equal(check.conclusion, 'success');
  assert.deepEqual(changedPaths, Array.from(changedPaths).sort(), 'Changed paths are not in canonical order');
  const level = classify(changedPaths);
  assert.equal(policy.task.pull, pull.number, 'Wrong PR for the authorized task');
  assert.deepEqual(policy.task.paths, changedPaths, 'Outside the approved task scope');
  assert.equal(policy.task.level, level);
  assert.notEqual(level, 'L3', 'Protected paths use the existing exact owner approval');
  if (level === 'L2') {
    assert.ok(policy.reviewerId, 'No trusted reviewer configured');
    assert.deepEqual(review?.identity, { reviewerId: policy.reviewerId, credentialMode: 'read-only' });
    assert.equal(review.origin, 'trusted-review-job');
    assert.ok(Number.isSafeInteger(review.runId) && review.runId === evidence.reviewRunId, 'Unexpected review run');
    assert.equal(review.verdict, 'PASS');
    assert.equal(review.pull, pull.number);
    assert.equal(review.base, base);
    assert.equal(review.head, head);
    assert.equal(review.candidate, candidate);
    assert.notEqual(review.identity.reviewerId, pull.user.id, 'Author cannot independently review');
  }
  return { repository, pull: pull.number, base, head, candidate, level };
}
