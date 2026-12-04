import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { observeScope } from './admission.mjs';
import { admitRelease, recordRelease } from './release.mjs';

const pgBin = process.env.M3_POSTGRES_BIN;
const migration = readFileSync(new URL('./migration.sql', import.meta.url), 'utf8');
const migrationDigest = createHash('sha256').update(migration).digest('hex');
const output = { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 20000 };

test('local Git rejects stale base, stale/revoked release state and remote URLs', t => {
  const dir = mkdtempSync(join(tmpdir(), 'm3-git-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bare = join(dir, 'remote.git');
  const work = join(dir, 'work');
  const git = (...args) => execFileSync('git', args, { ...output, cwd: work }).trim();
  mkdirSync(work);
  git('init', '--bare', bare);
  git('init', '-b', 'main');
  git('config', 'user.name', 'Synthetic Fixture');
  git('config', 'user.email', 'synthetic@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  const commit = name => {
    git('commit', '--allow-empty', '-m', name);
    return git('rev-parse', 'HEAD');
  };
  const base = commit('base');
  const oldRelease = commit('known release');
  const newBase = commit('advance while merge is waiting');
  const candidate = commit('approved release');
  const stateRef = 'refs/heads/test-state';
  const releaseRef = 'refs/heads/test-release';
  const mainRef = 'refs/heads/test-main';
  git('push', bare, base + ':' + stateRef, oldRelease + ':' + releaseRef, newBase + ':' + mainRef);
  const remoteRef = ref => git('--git-dir=' + bare, 'rev-parse', ref);
  assert.throws(() => git('push', '--force-with-lease=' + mainRef + ':' + base, bare, candidate + ':' + mainRef), /stale info/);
  assert.equal(remoteRef(mainRef), newBase);
  const refs = { stateRef, priorState: base, releaseRef, priorRelease: oldRelease, candidate };
  assert.throws(() => recordRelease(work, 'https://example.invalid/sandbox', refs), /Local bare remote required/);
  git('push', bare, oldRelease + ':' + stateRef);
  assert.throws(() => recordRelease(work, bare, refs), /stale info/);
  assert.equal(remoteRef(releaseRef), oldRelease);
  assert.equal(remoteRef(stateRef), oldRelease);
  const state = recordRelease(work, bare, { ...refs, priorState: oldRelease });
  assert.equal(remoteRef(releaseRef), candidate);
  assert.equal(remoteRef(stateRef), state);
  assert.notEqual(state, oldRelease);
  assert.throws(() => recordRelease(work, bare, { ...refs, priorState: oldRelease }), /stale info/);
  assert.equal(remoteRef(releaseRef), candidate);
  assert.equal(remoteRef(stateRef), state);
});

test('trusted Scope observes the actual merge tree and rejects the forbidden path', t => {
  const work = mkdtempSync(join(tmpdir(), 'm3-scope-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { ...output, cwd: work }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'Synthetic Fixture');
  git('config', 'user.email', 'synthetic@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  for (const path of ['guard', '.github/workflows', 'fixture/l1']) mkdirSync(join(work, path), { recursive: true });
  for (const path of ['guard/scope.mjs', '.github/workflows/scope.yml']) {
    writeFileSync(join(work, path), readFileSync(new URL('../' + path, import.meta.url)));
  }
  git('add', '.');
  git('commit', '-m', 'trusted base');
  const base = git('rev-parse', 'HEAD');
  const observe = (path, expected) => {
    git('switch', '-c', 'candidate-' + expected, base);
    mkdirSync(dirname(join(work, path)), { recursive: true });
    writeFileSync(join(work, path), 'synthetic');
    git('add', path);
    git('commit', '-m', 'candidate product');
    const head = git('rev-parse', 'HEAD');
    git('switch', 'main');
    const tree = git('rev-parse', head + '^{tree}');
    const candidate = git('commit-tree', tree, '-p', base, '-p', head, '-m', 'test merge');
    return () => observeScope(work, base, head, candidate);
  };
  const observed = observe('fixture/l1/label.txt', 'permit')();
  assert.deepEqual(observed.changedPaths, ['fixture/l1/label.txt']);
  assert.equal(observed.workflowBlob, observed.trustedWorkflowBlob);
  assert.equal(observed.guard.result, 'PASS');
  assert.throws(observe('fixture/rejected.txt', 'deny'), /outside the fixture scope/);
});

test('PostgreSQL migration respects an isolated SQL transaction and ledger', { skip: !pgBin }, t => {
  // Use a short root so the private Unix socket fits the system path limit.
  const dir = mkdtempSync(join('/tmp', 'm3-sql-'));
  const data = join(dir, 'pg');
  const socket = join(dir, 's');
  const port = '57423';
  mkdirSync(socket, { mode: 0o700 });
  let started = false;
  const pg = (command, ...args) => execFileSync(join(pgBin, command), args, {
    ...output, env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C', TZ: 'UTC' }
  }).trim();
  t.after(() => {
    if (started) pg('pg_ctl', '-D', data, '-m', 'fast', '-w', 'stop');
    rmSync(dir, { recursive: true, force: true });
  });
  pg('initdb', '-D', data, '-U', 'm3_fixture', '--no-locale', '--auth-local=trust', '--auth-host=reject');
  pg('pg_ctl', '-D', data, '-l', join(dir, 'server.log'), '-o',
    "-c listen_addresses='' -k " + socket + ' -p ' + port, '-w', 'start');
  started = true;
  const sql = statement => pg('psql', '-XAtq', '-h', socket, '-p', port,
    '-U', 'm3_fixture', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', statement);
  assert.equal(sql('SHOW listen_addresses'), '');
  sql('CREATE TABLE tickets (id text PRIMARY KEY); INSERT INTO tickets VALUES (\'synthetic\'); CREATE TABLE migration_ledger (digest text PRIMARY KEY);');
  const approved = {
    authorization: 'synthetic', candidate: 'synthetic-commit', tree: 'synthetic-tree', oldRelease: 'synthetic-base',
    target: 'private-local-socket', migration: migrationDigest, actions: ['migrate'], state: 'APPROVED', expires: 30
  };
  const run = (record, now, injectFailure = false) => {
    const observedDigest = sql('SELECT digest FROM migration_ledger');
    const receipts = observedDigest === '' ? {} : { migrate: 'UNKNOWN' };
    admitRelease(record, { ...approved, receipts }, 'migrate', now);
    sql('BEGIN; ' + migration + (injectFailure ? ' SELECT 1/0; ' : '') +
      " INSERT INTO migration_ledger VALUES ('" + migrationDigest + "'); COMMIT;");
  };
  assert.throws(() => run(approved, 30), /expired/);
  assert.throws(() => run({ ...approved, state: 'REVOKED' }, 29), /APPROVED/);
  assert.throws(() => run({ ...approved, migration: 'wrong-digest' }, 29), /binding changed/);
  assert.throws(() => run(approved, 29, true), /division by zero/);
  assert.equal(sql("SELECT count(*) FROM information_schema.columns WHERE table_name='tickets' AND column_name='note'"), '0');
  assert.equal(sql('SELECT count(*) FROM migration_ledger'), '0');
  run(approved, 29);
  assert.equal(sql('SELECT id FROM tickets'), 'synthetic');
  assert.equal(sql('SELECT id, coalesce(note, \'empty\') FROM tickets'), 'synthetic|empty');
  // Discard the first execution response. Read the committed schema and ledger before deciding to retry.
  assert.throws(() => run(approved, 29), /already recorded/);
  assert.equal(sql('SELECT digest FROM migration_ledger'), migrationDigest);
  assert.equal(sql('SELECT count(*) FROM migration_ledger'), '1');
  assert.throws(() => admitRelease(approved, { ...approved, receipts: { migrate: 'UNKNOWN' } }, 'migrate', 29), /already recorded/);
});
