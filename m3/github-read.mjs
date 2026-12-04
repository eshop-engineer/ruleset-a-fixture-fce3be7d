import assert from 'node:assert/strict';
import { observeScope, verify } from './admission.mjs';

const repository = 'jasonmino-ops/ruleset-a-fixture-fce3be7d';
const api = 'https://api.github.com/repos/' + repository;
const scopeWorkflow = 439808803;

async function get(path) {
  const response = await fetch(api + path, {
    headers: { Accept: 'application/vnd.github+json' },
    redirect: 'error',
    signal: AbortSignal.timeout(10000)
  });
  assert.ok(response.ok, 'GitHub read failed: ' + response.status);
  return response.json();
}

function id(value) {
  assert.ok(Number.isSafeInteger(value) && value > 0, 'Expected a positive GitHub identifier');
  return value;
}

function objectId(value) {
  assert.match(value ?? '', /^[a-f0-9]{40}$/, 'Expected a complete Git SHA');
  return value;
}

// The task and cwd come from the trusted control side. This read-only collector has
// no credential, effect, candidate artifact or evidence override input. In this fixture
// only L1 can use a GitHub-observed decision; L2 requires an independently bound reviewer.
export async function collectL1(cwd, task, runId) {
  assert.equal(task.level, 'L1', 'L2 reviewer is not configured for this collector');
  const [pull, workflow, run] = await Promise.all([
    get('/pulls/' + id(task.pull)),
    get('/actions/workflows/' + scopeWorkflow),
    get('/actions/runs/' + id(runId))
  ]);
  assert.equal(run.id, runId);
  const base = objectId(pull.base.sha);
  const head = objectId(pull.head.sha);
  const candidate = objectId(pull.merge_commit_sha);
  assert.ok(run.pull_requests.some(pr => pr.number === task.pull && pr.base.sha === base && pr.head.sha === head),
    'Workflow run has no exact PR association');
  const [merge, result] = await Promise.all([
    get('/commits/' + candidate),
    get('/actions/runs/' + runId + '/attempts/' + id(run.run_attempt) + '/jobs?per_page=100')
  ]);
  assert.equal(result.total_count, result.jobs.length, 'Incomplete job list');
  const scopeJobs = result.jobs.filter(fixtureJob => fixtureJob.name === 'Fixture Scope Guard');
  assert.equal(scopeJobs.length, 1, 'Expected exactly one Scope job from the trusted run');
  const job = scopeJobs[0];
  const checkLink = new URL(job.check_run_url);
  assert.equal(checkLink.origin, 'https://api.github.com');
  const checkId = checkLink.pathname.split('/').at(-1);
  assert.match(checkId, /^[0-9]+$/, 'Invalid check-run URL');
  const check = await get('/check-runs/' + checkId);
  const trustedScope = observeScope(cwd, base, head, candidate);
  const currentBase = (await get('/git/ref/heads/main')).object.sha;
  return verify({ pull, merge, workflow, run, job, check, currentBase, ...trustedScope },
    { repository, baseRef: 'main', task });
}
