// Imported first, and for its side effect as much as its exports: it redirects every root the
// plugin can resolve into a per-process sandbox and deletes OPENAI_API_KEY from process.env.
// See tools/hermetic-env.mjs for the three leak channels this file used to sit on top of.
import { withCodexAuth } from '../tools/hermetic-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runSessionStart, initSessionState, takeMigrationNotice, usableSessions } from '../lib/session-start.mjs';
import { readUploadStatus, writeUploadStatus } from '../lib/upload-worker.mjs';
import { stateDir, accountDir, beeziCodexHome } from '../lib/paths.mjs';
import { sessionStartDueHandler } from '../lib/session-start-upload.mjs';
import { recordLastAuthState } from '../lib/telemetry-auth.mjs';
import { listUploadDue } from '../lib/upload-due.mjs';
import { CONSENT_VERSION, diagnosticsConsentFile, readConsent, isTelemetryGranted } from '../lib/diagnostics.mjs';
import { ENDPOINTS } from '../lib/config.mjs';
import { tmpHome as sandboxHome } from '../tools/suite-fixtures.mjs';
import { accountSession, fakeKeyring, TEST_KEY, makeHome, linkAccount } from '../tools/account-fixtures.mjs';
import { KINDS } from '../lib/anonymize.mjs';
import { buildHistoryOffer, buildJoinedPrompt, buildWorkspacePrompt, usableRows } from '../lib/workspace-prompt.mjs';
import { startOfferScans } from '../lib/history-trigger.mjs';
import { listAccounts } from '../lib/accounts.mjs';
import { workspaceCommand } from '../lib/workspace-cli.mjs';

// The credential store is NOT sandboxed by BEEZI_CODEX_HOME. A test that reaches the real
// getAuthentication — the forced-refresh retry does, unless it stubs it — spawns `security` against
// the DEVELOPER'S OWN keychain. The fake store is carried by every account bag below so no test in
// this file can reach it, whatever it leaves unstubbed.
const store = { run: fakeKeyring().run, platform: 'darwin' };

// SessionStart resolves every linked account and reports the session to each of them. The seams
// are therefore the ACCOUNT ones: `linkedSessions` for "who can produce a token right now" and
// `listAccounts` for "who is linked at all", which is what lets an account that produced no
// session be explained instead of read as "this machine is not linked".
const ACCOUNT = accountSession(TEST_KEY, 'tok');
const ROW = {
  key: ACCOUNT.key, email: ACCOUNT.email, name: ACCOUNT.name,
  tenantName: ACCOUNT.tenantName, clientId: ACCOUNT.clientId, status: 'linked',
};
// One linked account that resolves. `token` overrides the bearer it hands out.
const linked = (token) => ({
  ...store,
  listAccounts: async () => [ROW],
  linkedSessions: async () => [token === undefined ? ACCOUNT : { ...ACCOUNT, token }],
});
// Linked in the index, but no session this run — the caller says why via getAuthentication.
const unresolved = (getAuthentication) => ({
  ...store,
  listAccounts: async () => [ROW],
  linkedSessions: async () => [],
  getAuthentication,
});
// What a resolved account says at every start: who it is, its workspace, and where rules change. These
// rows carry no workspace list, so where the folder's analytics go is not known and no route line shows.
const banner = (email, workspace = ACCOUNT.tenantName) => `Beezi ✓ ${email}, workspace ${workspace}\n  Change with the settings skill (Rules)`;
// Nothing in the index at all.
const NOT_LINKED = { ...store, listAccounts: async () => [], linkedSessions: async () => [] };

// Tests unrelated to consent start with an explicit denial, so silence assertions stay scoped.
const tmpHome = (t, { askConsent = false } = {}) => {
  const home = sandboxHome(t, 'beezi-start-');
  if (!askConsent) {
    fs.writeFileSync(diagnosticsConsentFile(), JSON.stringify({ version: CONSENT_VERSION, consent: 'denied' }));
  }
  return home;
};

const ok = (body = {}) => ({ ok: true, status: 200, json: async () => body });
const status = (code, body = {}) => ({ ok: code < 400, status: code, json: async () => body });

// A fetch double that answers whoami and /repos/status independently.
function router({ whoami: whoamiRes = () => ok({ email: 'a@b.c' }), repos = () => ok({ connected: false }) } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const u = String(url);
    calls.push(u);
    if (u.endsWith(ENDPOINTS.whoami)) return whoamiRes(init, calls);
    if (u.endsWith(ENDPOINTS.reposStatus)) return repos(init, calls);
    return ok({});
  };
  return { fetchImpl, calls };
}

// Tier 1 of the plan ladder is a SUBPROCESS. Unstubbed it spawns a real `codex app-server` against
// the developer's Codex install — and against the fixture CODEX_HOME, whose temp dir the running
// child then holds open, so the fixture's own cleanup fails with EPERM on Windows. `unavailable` is
// what a machine with no Codex CLI answers, so the tests keep exercising the auth.json tier.
const noAppServer = async () => ({ ok: false, reason: 'unavailable' });

// Defaults that keep the billing nudge out of the way unless a test asks for it. resolveSource is
// the real seam — a resolved api-key source carries no plan, so nothing is stale and nothing nudges.
const quietBilling = {
  resolveSource: () => 'openai_api_key',
  readBillingConfig: () => null,
  writeBillingConfig: () => {},
  isStale: () => false,
  // Always stubbed: unstubbed it reads the real ~/.codex/auth.json and the suite's result would
  // depend on whether the machine running it happens to be signed in to ChatGPT.
  readChatgptAuth: () => null,
  // Tier 1 of the same ladder — see noAppServer above.
  readAccountViaAppServer: noAppServer,
};

const noGit = () => { throw new Error('not a git repository'); };
// A fixed path that does not exist: the banner walks a real cwd up to its .git and reads its config.
const WORK = '/work/app';

// Records every account check-in the hook makes: [token, options, deps]. The DEPS are the point —
// the three seams the hook has to hand over are only assertable on the third argument.
function syncSpy(impl) {
  const calls = [];
  const spy = async (key, session, options, syncDeps) => {
    calls.push({ key, session, token: session && session.token, options: options || {}, deps: syncDeps || {} });
    return impl ? impl() : { synced: true, status: 200 };
  };
  spy.calls = calls;
  return spy;
}

// SessionStart reads no credential and makes no request. What it used to ask the portal is asked
// by the upload worker's `session-start` step, which caches the answers; the NEXT start prints
// from them. So a test of what a start prints runs that step first, with the test's own seams (its
// sessions, fetch, renewal and check-in fakes), and then the hook — with every credential and
// network seam made to refuse, so the text can only come from what the step left on disk.
function workerStep(input, deps) {
  return async () => {
    let sessions = [];
    try { sessions = (await deps.linkedSessions(deps)) || []; } catch { sessions = []; }
    // A linked account has its directory; the step's cache lives in it.
    for (const session of sessions) fs.mkdirSync(accountDir(session.key), { recursive: true });
    const now = Date.now();
    return sessionStartDueHandler(
      { sessionId: input.session_id == null ? null : input.session_id, cwd: input.cwd == null ? null : input.cwd,
        transcriptPath: null, timeline: false, sessionStart: true, markedAt: now - 1000, attempts: 0, owedKeys: null },
      { sessions, deadline: now + 60000, now: Date.now, fetchImpl: deps.fetchImpl, batch: true, status: {}, due: [], deps },
    );
  };
}

async function startWithoutNetwork(input, deps) {
  const touched = [];
  const refuse = (name) => async () => { touched.push(name); throw new Error(`SessionStart must not call ${name}`); };
  const message = await runSessionStart(input, {
    ...deps,
    linkedSessions: refuse('linkedSessions'),
    getAuthentication: refuse('getAuthentication'),
    fetchImpl: refuse('fetch'),
    syncAccount: refuse('syncAccount'),
    checkForUpdate: refuse('checkForUpdate'),
  });
  assert.deepEqual(touched, [], 'SessionStart read a credential or made a request');
  return message;
}

// The worker's step, then the start that prints its answers.
async function startAfterWorker(input, deps) {
  await workerStep(input, deps)();
  return startWithoutNetwork(input, deps);
}

// The start first, then the worker's step: for what the step does with what the start wrote
// (billing.json, which the account check-in reads).
async function workerAfterStart(input, deps) {
  const message = await startWithoutNetwork(input, deps);
  await workerStep(input, deps)();
  return message;
}

// What the token module records about an account's last authentication (lib/telemetry-auth.mjs) —
// what the worker's credential read leaves behind for an account that produced no token.
function lastAuth(key, state, reason) {
  fs.mkdirSync(accountDir(key), { recursive: true });
  recordLastAuthState(key, state, reason);
}

test('an unlinked machine says so and makes no network call', async (t) => {
  tmpHome(t);
  const { fetchImpl, calls } = router();
  const message = await startAfterWorker(
    { session_id: 's1', cwd: null },
    { ...NOT_LINKED, fetchImpl, gitImpl: noGit, ...quietBilling },
  );
  assert.match(message, /not linked/);
  assert.equal(calls.length, 0);
});

// ─── no credential, no request: the worker gets the session ─────────────────────────────────────

test('a start with every credential and network seam refusing prints the same context and marks the session due', async (t) => {
  tmpHome(t);
  const { fetchImpl } = router({ repos: () => ok({ connected: true, projectName: 'Apollo' }) });
  const deps = { ...linked(), fetchImpl, gitImpl: () => 'https://host/org/repo.git', ...quietBilling };
  await workerStep({ session_id: 's1', cwd: WORK }, deps)();
  const message = await startWithoutNetwork({ session_id: 's1', cwd: WORK, transcript_path: 'C:/r/roll.jsonl' }, deps);
  assert.equal(message, [banner('a@b.c'), 'Beezi: repo connected to "Apollo". Sessions here are tracked.'].join('\n'));
  assert.deepEqual(listUploadDue().map(({ markedAt, ...rest }) => [typeof markedAt, rest]), [['number', {
    sessionId: 's1', transcriptPath: 'C:/r/roll.jsonl', cwd: '/work/app', timeline: false, sessionStart: true, attempts: 0, owedKeys: null,
  }]]);
});

test('an unlinked machine marks nothing for the worker', async (t) => {
  tmpHome(t);
  await startWithoutNetwork({ session_id: 's1', cwd: null }, { ...NOT_LINKED, gitImpl: noGit, ...quietBilling });
  assert.deepEqual(listUploadDue(), []);
});

test('a single account whose last authentication needs a new sign-in is told its link was rejected', async (t) => {
  tmpHome(t);
  lastAuth(ROW.key, 'reauth_required', 'invalid_grant');
  const message = await startWithoutNetwork({ session_id: 's1', cwd: null }, { ...linked(), gitImpl: noGit, ...quietBilling });
  assert.equal(message, '⚠ Beezi: this machine’s link was rejected — analytics are NOT being tracked. Ask Beezi to sign you in again.');
});

test('a linked row whose credentials are gone reads as not linked', async (t) => {
  tmpHome(t);
  lastAuth(ROW.key, 'unlinked', 'no_credentials');
  const message = await startWithoutNetwork({ session_id: 's1', cwd: null }, { ...linked(), gitImpl: noGit, ...quietBilling });
  assert.equal(message, '⚠ Beezi: this machine is not linked — analytics are NOT being tracked. Ask Beezi to sign you in.');
});

// What the worker leaves for an account whose token it last saw refused, reached under `clientId`.
function cachedRefusal(key, clientId, checkedAt = Date.parse('2026-11-05T10:00:00.000Z')) {
  fs.mkdirSync(accountDir(key), { recursive: true });
  fs.writeFileSync(path.join(accountDir(key), 'session-start.json'), JSON.stringify({ version: 1, checkedAt, verdict: 'rejected', clientId, who: null }));
}

test('a refusal cached under the client the account still reports with is told', async (t) => {
  tmpHome(t);
  cachedRefusal(ROW.key, ROW.clientId);
  const message = await startWithoutNetwork({ session_id: 's1', cwd: null }, { ...linked(), gitImpl: noGit, ...quietBilling });
  assert.equal(message, '⚠ Beezi: this machine’s link was rejected — analytics are NOT being tracked. Ask Beezi to sign you in again.');
});

test('a refusal cached under the client a re-login replaced is not told', async (t) => {
  tmpHome(t);
  cachedRefusal(ROW.key, 'c-dead-client');
  const message = await startWithoutNetwork({ session_id: 's1', cwd: null }, { ...linked(), gitImpl: noGit, ...quietBilling });
  assert.equal(message, banner(ACCOUNT.email));
});

test('a refusal cached before the account was linked is not told', async (t) => {
  tmpHome(t);
  cachedRefusal(ROW.key, null, Date.parse('2026-11-01T00:00:00.000Z'));
  const deps = { ...linked(), listAccounts: async () => [{ ...ROW, linkedAt: '2026-11-02T00:00:00.000Z' }], gitImpl: noGit, ...quietBilling };
  assert.equal(await startWithoutNetwork({ session_id: 's1', cwd: null }, deps), banner(ACCOUNT.email));
});

test('with no answer cached yet, an account reports under its index row identity', async (t) => {
  tmpHome(t);
  const message = await startWithoutNetwork({ session_id: 's1', cwd: null }, { ...linked(), gitImpl: noGit, ...quietBilling });
  assert.equal(message, banner(ACCOUNT.email));
});

test('the update notice comes from the last check the worker cached, with no request', async (t) => {
  tmpHome(t);
  fs.writeFileSync(path.join(beeziCodexHome(), 'update-check.json'), JSON.stringify({ checkedAt: 1, latest: '99.0.0' }));
  const deps = { ...linked(), gitImpl: noGit, ...quietBilling, readPluginJson: () => ({ name: 'beezi', version: '1.0.0' }) };
  assert.equal(await startWithoutNetwork({ session_id: 's1', cwd: null }, deps), [
    banner(ACCOUNT.email),
    'Beezi: version 99.0.0 is published; this machine runs 1.0.0. Run `codex plugin marketplace upgrade`, then start a new Codex thread to apply it. (Installed from a local clone? Pull it instead: `marketplace upgrade` only refreshes Git marketplaces.)',
  ].join('\n'));
  const current = { ...deps, readPluginJson: () => ({ name: 'beezi', version: '99.0.0' }) };
  assert.equal(await startWithoutNetwork({ session_id: 's2', cwd: null }, current), banner(ACCOUNT.email));
});

test('a migration the worker recorded is handed out once, then cleared', async (t) => {
  tmpHome(t);
  writeUploadStatus({ migrationNotice: 'Beezi now reports to the production API.' });
  assert.equal(takeMigrationNotice(), 'Beezi now reports to the production API.');
  assert.equal(takeMigrationNotice(), null);
  assert.equal(readUploadStatus().migrationNotice, null);
});

test('the prompts get the linked accounts tokenless, minus one whose last authentication failed', async (t) => {
  tmpHome(t);
  lastAuth(SECOND.key, 'reauth_required', 'invalid_grant');
  const rows = await usableSessions({ listAccounts: async () => [ROW, SECOND_ROW] });
  assert.deepEqual(rows, [{ ...ROW, tenantId: null, token: null }]);
});

test('a throwing token accessor reports temporary authentication failure', async (t) => {
  tmpHome(t);
  // The worker's getAuthentication threw on the credential store, and recorded so.
  lastAuth(ROW.key, 'unavailable', 'storage_unavailable');
  const { fetchImpl } = router();
  const message = await startAfterWorker(
    { session_id: 's1', cwd: null },
    { ...unresolved(async () => { throw new Error('keyring locked'); }), fetchImpl, gitImpl: noGit, ...quietBilling },
  );
  assert.match(message, /temporarily unavailable/);
});

// ─── the anonymous row's identity is filled from the whoami already being made ───────────────
//
// A row whose email is null — migrated from a pre-0.13 install, or linked while the portal was
// unreachable — can never be matched by lib/accounts.mjs's findByEmail, so a re-login as its own
// user mints a SECOND linked row and the machine fans out two reports of every session into one
// workspace. Session start is where a valid whoami per account already happens.

test('a valid whoami fills an anonymous account row in', async (t) => {
  tmpHome(t);
  const { fetchImpl } = router({ whoami: () => ok({ email: 'filled@example.com', name: 'Dev', tenantId: 't-9', tenantName: 'Acme' }) });
  const patches = [];
  const message = await startAfterWorker(
    { session_id: 's1', cwd: null },
    {
      ...linked(),
      // What linkedSessions hands out for a migrated row: a usable token, and nobody named.
      linkedSessions: async () => [{ ...ACCOUNT, email: null, name: null, tenantName: null }],
      updateAccount: async (key, patch) => { patches.push({ key, patch }); },
      fetchImpl,
      gitImpl: noGit,
      ...quietBilling,
    },
  );
  assert.equal(message, banner('filled@example.com', 'Acme'), 'a healthy account says only who it is');
  assert.equal(patches.length, 1, 'the row is written exactly once');
  assert.equal(patches[0].key, ACCOUNT.key);
  assert.deepEqual(patches[0].patch, {
    email: 'filled@example.com', name: 'Dev', tenantId: 't-9', tenantName: 'Acme', tenants: null, anonymization: null,
  });
});

test('a valid whoami refreshes an already-named account and its workspace membership', async (t) => {
  tmpHome(t);
  const tenants = [{ id: 't-9', name: 'Current workspace', role: 'User', type: 'analytics' }];
  const { fetchImpl } = router({ whoami: () => ok({ email: 'someone@example.com', name: 'Dev', tenants }) });
  const patches = [];
  const message = await startAfterWorker(
    { session_id: 's1', cwd: null },
    { ...linked(), updateAccount: async (key, patch) => { patches.push({ key, patch }); },
      fetchImpl, gitImpl: noGit, ...quietBilling },
  );
  assert.equal(message, banner('someone@example.com', 'Current workspace'));
  assert.deepEqual(patches, [{ key: ACCOUNT.key, patch: {
    email: 'someone@example.com', name: 'Dev', tenantId: null, tenantName: null, tenants: [{ ...tenants[0], joinedAt: null, anonymization: null }],
    anonymization: null,
  } }], 'known identities still refresh membership on every valid answer');
});

test('a rejected token is renewed once before the link is called bad', async (t) => {
  tmpHome(t);
  // expires_at is only ever our estimate — the server's 401 is better evidence, so take its
  // word and refresh rather than reporting a rejection a single renewal would have fixed.
  let issued = 0;
  const { fetchImpl } = router({
    whoami: (init) => (init.headers.Authorization === 'Bearer fresh' ? ok({}) : status(401)),
  });
  const message = await startAfterWorker(
    { session_id: 's1', cwd: null },
    {
      ...linked('stale'),
      getAuthentication: async (_key, _deps, options) => {
        issued += 1;
        return { accessToken: options?.forceRefresh ? 'fresh' : 'stale', state: 'ready' };
      },
      fetchImpl,
      gitImpl: noGit,
      ...quietBilling,
    },
  );
  assert.equal(issued, 1, 'the initial bearer rides on the session; only the refresh is a read');
  assert.equal(message, banner(ACCOUNT.email), 'a recovered link says nothing more');
});

test('a token still rejected after renewal reports a rejection, not a revocation', async (t) => {
  tmpHome(t);
  const { fetchImpl } = router({ whoami: () => status(401) });
  const message = await startAfterWorker(
    { session_id: 's1', cwd: null },
    { ...linked('stale'), getAuthentication: async () => ({ accessToken: 'stale', state: 'ready' }),
      fetchImpl, gitImpl: noGit, ...quietBilling },
  );
  assert.match(message, /was rejected/);
  assert.doesNotMatch(message, /revoked/);
});

test('a 403 never deletes credentials', async (t) => {
  tmpHome(t);
  // whoami reports invalid for 401 and 403 alike. A 403 is authenticated-but-not-permitted —
  // a workspace permission change or a wrong-environment token — and wiping the credential
  // store for it costs the user a full re-login. Regression guard.
  let deleted = false;
  const { fetchImpl } = router({ whoami: () => status(403) });
  const message = await startAfterWorker(
    { session_id: 's1', cwd: null },
    {
      ...linked(),
      getAuthentication: async () => ({ state: 'ready', accessToken: 'tok', clientId: ACCOUNT.clientId }),
      deleteCredentials: async () => { deleted = true; },
      fetchImpl,
      gitImpl: noGit,
      ...quietBilling,
    },
  );
  assert.match(message, /was rejected/);
  assert.equal(deleted, false);
});

test('an unreachable whoami is treated as valid and stays silent', async (t) => {
  tmpHome(t);
  const { fetchImpl } = router({ whoami: () => { throw new Error('offline'); } });
  const message = await startAfterWorker(
    { session_id: 's1', cwd: null },
    { ...linked(), fetchImpl, gitImpl: noGit, ...quietBilling },
  );
  assert.equal(message, banner(ACCOUNT.email));
});

test('a connected repo is announced with its project name', async (t) => {
  tmpHome(t);
  const { fetchImpl } = router({ repos: () => ok({ connected: true, projectName: 'Apollo' }) });
  const message = await startAfterWorker(
    { session_id: 's1', cwd: WORK },
    {
      ...linked(),
      fetchImpl,
      gitImpl: () => 'https://host/org/repo.git',
      ...quietBilling,
    },
  );
  assert.match(message, /repo connected to "Apollo"/);
});

test('a repo with no Beezi project is announced, without claiming it is untracked', async (t) => {
  tmpHome(t);
  const { fetchImpl } = router({ repos: () => ok({ connected: false }) });
  const message = await startAfterWorker(
    { session_id: 's1', cwd: WORK },
    {
      ...linked(),
      fetchImpl,
      gitImpl: () => 'https://host/org/repo.git',
      ...quietBilling,
    },
  );
  // Nothing gates on `connected` — the checkpoint reports every repo either way, so the old
  // "No analytics tracked here" wording was simply false.
  assert.match(message, /not connected to a Beezi project/);
  assert.match(message, /still tracked/);
});

test('a cwd outside any repo is not announced, while crash consent is offered only once', async (t) => {
  const home = tmpHome(t, { askConsent: true }); // no repo for discoverRepos to announce
  const { fetchImpl, calls } = router();
  const message = await startAfterWorker(
    { session_id: 's1', cwd: home },
    { ...linked(), fetchImpl, gitImpl: noGit, ...quietBilling },
  );
  assert.match(message, /Beezi can send crash reports/);
  assert.match(message, /settings skill/);
  assert.doesNotMatch(message, /repo connected|not connected to a Beezi project/);
  assert.ok(readConsent().askedAt, 'showing the prompt records that it was offered');
  assert.equal(readConsent().consent, undefined, 'showing a prompt does not grant consent');
  assert.equal(isTelemetryGranted(), false);
  const again = await startAfterWorker(
    { session_id: 's2', cwd: home },
    { ...linked(), fetchImpl, gitImpl: noGit, ...quietBilling },
  );
  assert.equal(again, banner('a@b.c'), 'the same unconnected folder does not re-prompt');
  assert.ok(!calls.some((u) => u.endsWith(ENDPOINTS.reposStatus)), 'no repo probe without an origin');
});

test('a repo probe that fails adds no repo line', async (t) => {
  tmpHome(t);
  const { fetchImpl } = router({ repos: () => { throw new Error('offline'); } });
  const message = await startAfterWorker(
    { session_id: 's1', cwd: WORK },
    {
      ...linked(),
      fetchImpl,
      gitImpl: () => 'https://host/org/repo.git',
      ...quietBilling,
    },
  );
  assert.equal(message, banner('a@b.c'));
});

// ─── the banner and the repo probe ──────────────────────────────────────────────────────────────
//
// An analytics workspace answers "connected" for every repo, so its probe is a wasted round trip
// inside the hook budget: the banner already says where the analytics go. A platform workspace's
// repo→project line still means something and keeps its probe.

const workspaceOf = (type) => [{ id: 'A', name: 'Acme', type }];

test('an analytics workspace gets the banner and no /repos/status call', async (t) => {
  const home = tmpHome(t);
  const { fetchImpl, calls } = router({
    whoami: () => ok({ email: 'dev@acme.io', tenants: workspaceOf('analytics') }),
    repos: () => ok({ connected: true, projectName: 'Apollo' }),
  });
  const message = await startAfterWorker(
    { session_id: 's1', cwd: home, source: 'startup' },
    { ...linked(), fetchImpl, gitImpl: () => 'https://host/org/repo.git', ...quietBilling },
  );
  // The hermetic home is a temp dir, which keys as outside a project.
  assert.equal(message, [
    'Beezi ✓ dev@acme.io, workspace Acme',
    '  Sessions outside a project → Acme (default)',
    '  Change with the settings skill (Rules)',
  ].join('\n'));
  assert.ok(!calls.some((u) => u.endsWith(ENDPOINTS.reposStatus)), 'no repo probe for an analytics workspace');
});

test('a platform workspace keeps its repo probe and line, after the banner', async (t) => {
  const home = tmpHome(t);
  const { fetchImpl, calls } = router({
    whoami: () => ok({ email: 'dev@acme.io', tenants: workspaceOf('platform') }),
    repos: () => ok({ connected: true, projectName: 'Apollo' }),
  });
  const message = await startAfterWorker(
    { session_id: 's1', cwd: home, source: 'startup' },
    { ...linked(), fetchImpl, gitImpl: () => 'https://host/org/repo.git', ...quietBilling },
  );
  assert.equal(message, [
    'Beezi ✓ dev@acme.io, workspace Acme',
    '  Sessions outside a project → Acme (default)',
    '  Change with the settings skill (Rules)',
    'Beezi: repo connected to "Apollo". Sessions here are tracked.',
  ].join('\n'));
  assert.equal(calls.filter((u) => u.endsWith(ENDPOINTS.reposStatus)).length, 1);
});

const kindsOn = (on) => Object.fromEntries(KINDS.map((kind) => [kind, on.includes(kind)]));
const anonymizedWorkspace = (type, on) => [{ id: 'A', name: 'Acme', type, anonymization: { kinds: kindsOn(on), key: 'ab'.repeat(32), machineName: 'Laptop 7' } }];

async function startIn(t, tenants) {
  const home = tmpHome(t);
  const { fetchImpl, calls } = router({
    whoami: () => ok({ email: 'dev@acme.io', tenants }),
    repos: () => ok({ connected: true, projectName: 'Apollo' }),
  });
  const message = await startAfterWorker(
    { session_id: 's1', cwd: home, source: 'startup' },
    { ...linked(), fetchImpl, gitImpl: () => 'https://host/org/repo.git', ...quietBilling },
  );
  return { message, probes: calls.filter((u) => u.endsWith(ENDPOINTS.reposStatus)).length };
}

const ACME_BANNER = [
  'Beezi ✓ dev@acme.io, workspace Acme',
  '  Sessions outside a project → Acme (default)',
  '  Change with the settings skill (Rules)',
];

test('a platform workspace hiding repos says so and is never sent the remote', async (t) => {
  const { message, probes } = await startIn(t, anonymizedWorkspace('platform', ['repos']));
  assert.equal(message, [...ACME_BANNER, 'Beezi: this workspace receives de-identified data.'].join('\n'));
  assert.equal(probes, 0, 'no /repos/status call when repos is on');
});

test('a platform workspace with only branches on keeps its repo probe and shows the notice', async (t) => {
  const { message, probes } = await startIn(t, anonymizedWorkspace('platform', ['branches']));
  assert.equal(message, [...ACME_BANNER, 'Beezi: this workspace receives de-identified data.'].join('\n'));
  assert.equal(probes, 1);
});

test('an anonymized analytics workspace says so too', async (t) => {
  const { message, probes } = await startIn(t, anonymizedWorkspace('analytics', KINDS));
  assert.equal(message, [...ACME_BANNER, 'Beezi: this workspace receives de-identified data.'].join('\n'));
  assert.equal(probes, 0);
});

test('a workspace with every kind off gets no notice and keeps its repo probe', async (t) => {
  const { message, probes } = await startIn(t, anonymizedWorkspace('platform', []));
  assert.equal(message, [...ACME_BANNER, 'Beezi: repo connected to "Apollo". Sessions here are tracked.'].join('\n'));
  assert.equal(probes, 1);
});

// The checkout's folder name differs from its remote's, so only repo routing (the warmed map) prints
// `labacus-suite`; without it the banner would fall back to the folder, `checkout`. Prune is stubbed
// because no real .git exists at the fixed path, and the save never lands, so the map on disk stays
// empty: the banner can only learn the repo from the map this start warmed.
async function bannerAfterPrewarm(t, saveRepoMap) {
  tmpHome(t); // empty repo map
  const checkout = '/work/checkout';
  const { fetchImpl } = router({ whoami: () => ok({ email: 'dev@acme.io', tenants: workspaceOf('analytics') }) });
  const gitImpl = (args) => {
    if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return checkout;
    if (args[0] === 'remote') return 'https://github.com/acme/labacus-suite.git';
    throw new Error('not a git repository');
  };
  const message = await startAfterWorker(
    { session_id: 's1', cwd: checkout, source: 'startup' },
    { ...linked(), fetchImpl, gitImpl, ...quietBilling, pruneRepoMap: () => 0, saveRepoMap },
  );
  return message.split('\n')[1];
}

test('the banner names a repo the pre-warm just discovered', async (t) => {
  const saved = [];
  assert.equal(await bannerAfterPrewarm(t, (map) => { saved.push(map); }), '  labacus-suite → Acme (default)');
  assert.equal(saved.length, 1, 'the discovered root is saved');
});

test('a repo-map save that fails still lets the banner name the repo', async (t) => {
  assert.equal(await bannerAfterPrewarm(t, () => { throw new Error('disk full'); }), '  labacus-suite → Acme (default)');
});

test('compact shows no banner', async (t) => {
  tmpHome(t);
  const { fetchImpl } = router();
  const message = await startAfterWorker(
    { session_id: 's1', cwd: null, source: 'compact' },
    { ...linked(), fetchImpl, gitImpl: noGit, ...quietBilling },
  );
  assert.equal(message, null);
});

test('a stale subscription plan the account cannot name is nudged about', async (t) => {
  tmpHome(t);
  const { fetchImpl } = router();
  const message = await startAfterWorker(
    { session_id: 's1', cwd: null },
    {
      ...linked(),
      fetchImpl,
      gitImpl: noGit,
      resolveSource: () => 'subscription',
      readBillingConfig: () => ({ source: 'subscription' }),
      writeBillingConfig: () => {},
      isStale: () => true,
      readAccountViaAppServer: noAppServer,
      readChatgptAuth: () => null, // auth.json says nothing — the auto-capture cannot help
    },
  );
  // The nudge points at signing in, not at a refresh: the refresh is what just failed.
  assert.match(message, /could not read your ChatGPT plan/);
  assert.match(message, /sign you in/);
});

test('a stale plan is captured from auth.json without asking anyone', async (t) => {
  // The fixture is now belt-and-braces rather than load-bearing: captureFromCodexAccount is handed
  // runSessionStart's own `resolveSource` and `env` (session-start.mjs:223-232), so the inner
  // resolution can no longer reach the real ~/.codex/auth.json or the real environment behind the
  // outer one's back. The dedicated proof of that seam is the api-key test below.
  withCodexAuth(t, { auth_mode: 'chatgpt' });
  tmpHome(t);
  const { fetchImpl } = router();
  const written = [];
  const message = await startAfterWorker(
    { session_id: 's1', cwd: null },
    {
      ...linked(),
      fetchImpl,
      gitImpl: noGit,
      resolveSource: () => 'subscription',
      // The real isStale, deliberately: the point of capturing here is that the nudge below then
      // sees a fresh config and stays quiet. Stubbing it would assert nothing about that.
      readBillingConfig: () => ({ version: 1, source: 'subscription' }),
      writeBillingConfig: (c) => written.push(c),
      readAccountViaAppServer: noAppServer,
      readChatgptAuth: () => ({ authMode: 'chatgpt', subscriptionType: 'pro', plan: 'pro', expiresAt: null }),
    },
  );
  const captured = written.find((c) => c.capturedBy === 'session-start');
  assert.ok(captured, 'the plan was captured');
  assert.equal(captured.plan, 'pro_20x', "Codex's bare `pro` is the $200 20× tier");
  assert.equal(captured.source, 'subscription');
  assert.equal(message, banner('a@b.c'), 'and no nudge is emitted for a machine we just resolved');
});

// G-10-1 L1/L3 for this path. runSessionStart resolves the source ONCE and then captures the plan;
// before the seam was threaded, the capture reached billing-capture.mjs's module-level
// resolveSource and the real process.env, so a second, unseen resolution could contradict the first
// and drop the plan fields it had just earned. The auth.json on disk says the opposite of the
// injected resolver on purpose: only the injected one may decide.
test('the capture follows the session-start resolution, not a second one of its own', async (t) => {
  withCodexAuth(t, { auth_mode: 'apikey', OPENAI_API_KEY: 'sk-live-not-a-real-key' });
  tmpHome(t);
  const { fetchImpl } = router();
  const written = [];
  await startAfterWorker(
    { session_id: 's1', cwd: null },
    {
      ...linked(),
      fetchImpl,
      gitImpl: noGit,
      env: { OPENAI_API_KEY: 'sk-live-not-a-real-key' },
      resolveSource: () => 'subscription',
      readBillingConfig: () => ({ version: 1, source: 'subscription' }),
      writeBillingConfig: (c) => written.push(c),
      readAccountViaAppServer: noAppServer,
      readChatgptAuth: () => ({ authMode: 'chatgpt', subscriptionType: 'plus', plan: 'plus', expiresAt: null }),
    },
  );
  const captured = written.find((c) => c.capturedBy === 'session-start');
  assert.ok(captured, 'the capture ran');
  assert.equal(captured.source, 'subscription', 'the inner resolution used the injected ladder');
  assert.equal(captured.plan, 'plus', 'a contradicted resolution would have written plan: null');
});

test('ChatGPT Go is a real plan, not "unknown"', async (t) => {
  withCodexAuth(t, { auth_mode: 'chatgpt' }); // L1 + L3 — see the first auto-capture test above
  tmpHome(t);
  const { fetchImpl } = router();
  const written = [];
  await startAfterWorker(
    { session_id: 's1', cwd: null },
    {
      ...linked(),
      fetchImpl,
      gitImpl: noGit,
      resolveSource: () => 'subscription',
      readBillingConfig: () => ({ version: 1, source: 'subscription' }),
      writeBillingConfig: (c) => written.push(c),
      readAccountViaAppServer: noAppServer,
      readChatgptAuth: () => ({ authMode: 'chatgpt', subscriptionType: 'go', plan: 'go', expiresAt: null }),
    },
  );
  // Go used to normalize to 'unknown', so nothing was captured and the nudge fired forever.
  assert.equal(written.find((c) => c.capturedBy === 'session-start')?.plan, 'go');
});

test('auto-capture never overrides a plan the user reported by hand', async (t) => {
  tmpHome(t);
  const { fetchImpl } = router();
  let read = 0;
  await startAfterWorker(
    { session_id: 's1', cwd: null },
    {
      ...linked(),
      fetchImpl,
      gitImpl: noGit,
      resolveSource: () => 'subscription',
      readBillingConfig: () => ({ version: 1, source: 'subscription', plan: 'team', selfReported: true }),
      writeBillingConfig: () => {},
      isStale: () => true,
      readAccountViaAppServer: noAppServer,
      readChatgptAuth: () => { read += 1; return { plan: 'plus', subscriptionType: 'plus' }; },
      // The counter now has a second, legitimate consumer: the account check-in reads the same
      // file for accountUuid/email on every session. Stub it out so this stays a statement about
      // the AUTO-CAPTURE, which is what the assertion is about.
      syncAccount: async () => ({ synced: false }),
    },
  );
  // Deliberately narrower than it used to read. "auth.json is not even read" stopped being true
  // of production the moment the check-in landed — it reads the same file every session for
  // accountUuid/email. What still holds, and what this proves, is that the AUTO-CAPTURE does not.
  assert.equal(read, 0, 'the auto-capture does not read auth.json for a self-reported machine');
});

test('auto-capture leaves an api-key machine alone', async (t) => {
  tmpHome(t);
  const { fetchImpl } = router();
  let read = 0;
  await startAfterWorker(
    { session_id: 's1', cwd: null },
    {
      ...linked(),
      fetchImpl,
      gitImpl: noGit,
      resolveSource: () => 'openai_api_key',
      readBillingConfig: () => ({ version: 1, source: 'openai_api_key' }),
      writeBillingConfig: () => {},
      isStale: () => true,
      readAccountViaAppServer: noAppServer,
      readChatgptAuth: () => { read += 1; return { plan: 'pro', subscriptionType: 'pro' }; },
      // Scoped to the auto-capture — see the self-reported test above. The check-in reading this
      // file is not a stamping: billing.json's null subscriptionType is already the ladder's
      // decision, so no plan claim reaches the payload on an api-key machine either way.
      syncAccount: async () => ({ synced: false }),
    },
  );
  assert.equal(read, 0, 'the auto-capture never stamps a machine paying per token with a tier');
});

test('auto-capture does not re-read auth.json when the plan is fresh', async (t) => {
  tmpHome(t);
  const { fetchImpl } = router();
  let read = 0;
  await startAfterWorker(
    { session_id: 's1', cwd: null },
    {
      ...linked(),
      fetchImpl,
      gitImpl: noGit,
      resolveSource: () => 'subscription',
      readBillingConfig: () => ({ version: 1, source: 'subscription', plan: 'pro', userId: null }),
      writeBillingConfig: () => {},
      isStale: () => false,
      readAccountViaAppServer: noAppServer,
      readChatgptAuth: () => { read += 1; return { plan: 'pro', subscriptionType: 'pro' }; },
      // Scoped to the auto-capture — see the self-reported test above.
      syncAccount: async () => ({ synced: false }),
    },
  );
  assert.equal(read, 0);
});

test('a newer auth.json refreshes the account before check-in even when the plan is fresh', async (t) => {
  tmpHome(t);
  const { fetchImpl } = router();
  const sync = syncSpy();
  let probes = 0;
  const existing = {
    version: 1,
    source: 'subscription',
    subscriptionType: 'plus',
    plan: 'plus',
    accountId: 'account-A',
    email: 'a@example.com',
    capturedAt: new Date().toISOString(),
    authFileMtimeMs: 100,
  };
  // billing.json: the start captures into it, and the worker's check-in reads it afterwards.
  let stored = existing;

  await workerAfterStart(
    { session_id: 'account-switch', cwd: null },
    {
      ...linked(),
      fetchImpl,
      gitImpl: noGit,
      resolveSource: () => 'subscription',
      readBillingConfig: () => stored,
      writeBillingConfig: (config) => { stored = config; },
      isStale: () => false,
      readAuthFileMtimeMs: () => 200,
      readAccountViaAppServer: async () => {
        probes += 1;
        return {
          ok: true,
          reason: 'ok',
          authType: 'chatgpt',
          subscriptionType: 'pro',
          plan: 'pro',
          accountId: 'account-B',
          email: 'b@example.com',
        };
      },
      readChatgptAuth: () => null,
      syncAccount: sync,
    },
  );

  assert.equal(probes, 1, 'the newer auth file must trigger live account discovery');
  const checkedIn = sync.calls[0].deps.readBillingConfig();
  assert.equal(checkedIn.accountId, 'account-B');
  assert.equal(checkedIn.email, 'b@example.com');
  assert.equal(checkedIn.authFileMtimeMs, 200);
  assert.equal(sync.calls[0].options.force, false,
    'the changed account moves the payload hash; an unchanged token refresh must stay network-free');
});

test('an already validated auth.json does not trigger account discovery', async (t) => {
  tmpHome(t);
  const { fetchImpl } = router();
  let probes = 0;
  await startAfterWorker(
    { session_id: 'unchanged-auth', cwd: null },
    {
      ...linked(),
      fetchImpl,
      gitImpl: noGit,
      resolveSource: () => 'subscription',
      readBillingConfig: () => ({
        version: 1,
        source: 'subscription',
        plan: 'plus',
        userId: null,
        capturedAt: new Date().toISOString(),
        authFileMtimeMs: 200,
      }),
      writeBillingConfig: () => {},
      isStale: () => false,
      readAuthFileMtimeMs: () => 200,
      readAccountViaAppServer: async () => { probes += 1; return liveAppServer(); },
      readChatgptAuth: () => null,
      syncAccount: async () => ({ synced: false }),
    },
  );
  assert.equal(probes, 0);
});

test('the first mtime validation does not force a token-only account check-in', async (t) => {
  tmpHome(t);
  const { fetchImpl } = router();
  const sync = syncSpy();
  const existing = {
    version: 1,
    source: 'subscription',
    subscriptionType: 'plus',
    plan: 'plus',
    accountId: 'account-A',
    email: 'a@example.com',
    capturedAt: new Date().toISOString(),
  };

  await startAfterWorker(
    { session_id: 'first-mtime-validation', cwd: null },
    {
      ...linked(),
      fetchImpl,
      gitImpl: noGit,
      resolveSource: () => 'subscription',
      readBillingConfig: () => existing,
      writeBillingConfig: () => {},
      isStale: () => false,
      readAuthFileMtimeMs: () => 200,
      readAccountViaAppServer: async () => ({
        ok: true,
        reason: 'ok',
        authType: 'chatgpt',
        subscriptionType: 'plus',
        plan: 'plus',
        accountId: 'account-A',
        email: 'a@example.com',
      }),
      readChatgptAuth: () => null,
      syncAccount: sync,
    },
  );

  assert.equal(sync.calls[0].options.force, false,
    'the unchanged payload hash may suppress the migration check-in');
});

test('a failed auth.json revalidation leaves its old marker so the next session retries', async (t) => {
  tmpHome(t);
  const { fetchImpl } = router();
  let stored = {
    version: 1,
    source: 'subscription',
    subscriptionType: 'plus',
    plan: 'plus',
    accountId: 'account-A',
    capturedAt: new Date().toISOString(),
    authFileMtimeMs: 100,
  };
  let probes = 0;
  const deps = {
    ...linked(),
    fetchImpl,
    gitImpl: noGit,
    resolveSource: () => 'subscription',
    readBillingConfig: () => stored,
    writeBillingConfig: (config) => { stored = config; },
    isStale: () => false,
    readAuthFileMtimeMs: () => 200,
    readAccountViaAppServer: async () => {
      probes += 1;
      if (probes === 1) return { ok: false, reason: 'unavailable' };
      return {
        ok: true,
        reason: 'ok',
        authType: 'chatgpt',
        subscriptionType: 'pro',
        plan: 'pro',
        accountId: 'account-B',
      };
    },
    readChatgptAuth: () => null,
    syncAccount: async () => ({ synced: false }),
  };

  await startAfterWorker({ session_id: 'retry-1', cwd: null }, deps);
  assert.equal(stored.authFileMtimeMs, 100, 'a failed validation must not seal the newer file');
  await startAfterWorker({ session_id: 'retry-2', cwd: null }, deps);
  assert.equal(probes, 2);
  assert.equal(stored.accountId, 'account-B');
  assert.equal(stored.authFileMtimeMs, 200);
});

test('a throwing readChatgptAuth does not break session start', async (t) => {
  tmpHome(t);
  const { fetchImpl } = router();
  const message = await startAfterWorker(
    { session_id: 's1', cwd: null },
    {
      ...linked(),
      fetchImpl,
      gitImpl: noGit,
      resolveSource: () => 'subscription',
      readBillingConfig: () => ({ version: 1, source: 'subscription' }),
      writeBillingConfig: () => {},
      readAccountViaAppServer: noAppServer,
      readChatgptAuth: () => { throw new Error('unreadable'); },
    },
  );
  // The billing block is best-effort: the throw is swallowed and session start still returns. The
  // source was resolved before it, so the machine is still correctly nudged.
  assert.match(message, /could not read your ChatGPT plan/);
});

test('a machine with no billing signal is nudged, not silently guessed at', async (t) => {
  tmpHome(t);
  const { fetchImpl } = router();
  const message = await startAfterWorker(
    { session_id: 's1', cwd: null },
    {
      ...linked(),
      fetchImpl,
      gitImpl: noGit,
      resolveSource: () => 'unknown',
      readBillingConfig: () => null,
      writeBillingConfig: () => {},
      isStale: () => false,
      // `unknown` is exactly the source shouldProbeAccount fires on, so without this the tier-1
      // ladder SPAWNS A REAL `codex app-server` from the suite — lib/session-start.mjs says so at
      // its own `readAccountViaAppServer` seam.
      readAccountViaAppServer: noAppServer,
    },
  );
  assert.match(message, /cannot determine how this machine bills Codex/);
});

test('billing.json is realigned to the resolved source at session start', async (t) => {
  tmpHome(t);
  const { fetchImpl } = router();
  let written = null;
  await startAfterWorker(
    { session_id: 's1', cwd: null },
    {
      ...linked(),
      fetchImpl,
      gitImpl: noGit,
      // The user exported a key since the last session; the stored source still says subscription.
      resolveSource: () => 'openai_api_key',
      readBillingConfig: () => ({ version: 1, source: 'subscription', plan: 'plus', capturedAt: '2026-01-01T00:00:00.000Z' }),
      writeBillingConfig: (cfg) => { written = cfg; },
      isStale: () => false,
    },
  );
  assert.equal(written.source, 'openai_api_key');
  assert.equal(written.plan, 'plus', 'the captured plan detail survives the realignment');
  assert.equal(written.capturedAt, '2026-01-01T00:00:00.000Z', 'capturedAt tracks the plan, not the source');
});

test('an already-correct billing.json is not rewritten', async (t) => {
  tmpHome(t);
  const { fetchImpl } = router();
  let wrote = false;
  await startAfterWorker(
    { session_id: 's1', cwd: null },
    {
      ...linked(),
      fetchImpl,
      gitImpl: noGit,
      resolveSource: () => 'openai_api_key',
      readBillingConfig: () => ({ version: 1, source: 'openai_api_key' }),
      writeBillingConfig: () => { wrote = true; },
      isStale: () => false,
    },
  );
  assert.equal(wrote, false);
});

test('initSessionState never resets an existing cursor', async (t) => {
  tmpHome(t);
  fs.mkdirSync(stateDir(), { recursive: true });
  fs.writeFileSync(path.join(stateDir(), 's1.json'), JSON.stringify({ cursor: 42 }));

  initSessionState('s1', { cwd: 'C:/work', transcriptPath: 'C:/roll.jsonl' });

  const state = JSON.parse(fs.readFileSync(path.join(stateDir(), 's1.json'), 'utf-8'));
  assert.equal(state.cursor, 42, 'a resume must not re-report the whole session');
  assert.equal(state.cwd, 'C:/work');
  assert.equal(state.transcriptPath, 'C:/roll.jsonl');
});

test('initSessionState seeds a new session at cursor 0', async (t) => {
  tmpHome(t);
  initSessionState('fresh', { cwd: 'C:/work' });
  const state = JSON.parse(fs.readFileSync(path.join(stateDir(), 'fresh.json'), 'utf-8'));
  assert.equal(state.cursor, 0);
});

// The real shape observed on a live machine: an expired id_token still asserting a plan whose
// subscription window closed weeks ago. Believing it files a paying user under `free`, and `free`
// is valid enough that nothing would ever ask again.
const expiredAccount = (expiresAt) => () => ({
  authMode: 'chatgpt', subscriptionType: 'free', plan: 'free', expiresAt,
});

test('an expired plan claim records the expiry but not the stale plan label', async (t) => {
  withCodexAuth(t, { auth_mode: 'chatgpt' }); // L1 + L3 — see the first auto-capture test above
  tmpHome(t);
  const { fetchImpl } = router();
  const written = [];
  const expiresAt = Date.now() - 42 * 24 * 60 * 60 * 1000;
  const message = await startAfterWorker(
    { session_id: 's1', cwd: null },
    {
      ...linked(),
      fetchImpl,
      gitImpl: noGit,
      resolveSource: () => 'subscription',
      readBillingConfig: () => ({ version: 1, source: 'subscription' }),
      writeBillingConfig: (c) => written.push(c),
      readAccountViaAppServer: noAppServer,
      readChatgptAuth: expiredAccount(expiresAt),
    },
  );
  const captured = written.find((c) => c.capturedBy === 'session-start');
  assert.ok(captured, 'the observation is recorded rather than discarded');
  assert.equal(captured.plan, 'unknown', 'the stale label is NOT believed');
  assert.equal(captured.credentialsExpiresAt, expiresAt, 'but its expiry is kept');
  // Naming the date matters: re-signing in to Codex fixes this at the source and is far cheaper
  // than answering a tier questionnaire.
  assert.match(message, /Codex sign-in expired on \d{4}-\d{2}-\d{2}/);
});

test('an expired claim stays stale, so the next session start re-reads auth.json', async (t) => {
  withCodexAuth(t, { auth_mode: 'chatgpt' }); // L1 + L3 — see the first auto-capture test above
  tmpHome(t);
  const { fetchImpl } = router();
  // Session 1 wrote the unknown-plan config above; session 2 must not treat it as settled, because
  // Codex refreshes auth.json on use and the real plan appears the moment it does.
  const afterExpired = { version: 1, source: 'subscription', plan: 'unknown', credentialsExpiresAt: Date.now() - 1000, capturedBy: 'session-start' };
  const written = [];
  await startAfterWorker(
    { session_id: 's1', cwd: null },
    {
      ...linked(),
      fetchImpl,
      gitImpl: noGit,
      resolveSource: () => 'subscription',
      readBillingConfig: () => afterExpired,
      writeBillingConfig: (c) => written.push(c),
      // The token has since been refreshed and now names a real, still-valid plan.
      readAccountViaAppServer: noAppServer,
      readChatgptAuth: () => ({ authMode: 'chatgpt', subscriptionType: 'pro', plan: 'pro', expiresAt: Date.now() + 86_400_000 }),
    },
  );
  assert.equal(written.find((c) => c.capturedBy === 'session-start')?.plan, 'pro_20x',
    'the refreshed plan is picked up with no user action');
});

test('a plan claim with no expiry at all is still captured', async (t) => {
  withCodexAuth(t, { auth_mode: 'chatgpt' }); // L1 + L3 — see the first auto-capture test above
  tmpHome(t);
  const { fetchImpl } = router();
  const written = [];
  await startAfterWorker(
    { session_id: 's1', cwd: null },
    {
      ...linked(),
      fetchImpl,
      gitImpl: noGit,
      resolveSource: () => 'subscription',
      readBillingConfig: () => ({ version: 1, source: 'subscription' }),
      writeBillingConfig: (c) => written.push(c),
      readAccountViaAppServer: noAppServer,
      readChatgptAuth: () => ({ authMode: 'chatgpt', subscriptionType: 'team', plan: 'team', expiresAt: null }),
    },
  );
  assert.equal(written.find((c) => c.capturedBy === 'session-start')?.plan, 'team');
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// The account check-in (G-2-1 wiring).
//
// Every test here injects `syncAccount`. Unstubbed it runs the real module, and while the seams
// below keep that hermetic, a spy is the only way to assert WHAT was handed over — and the three
// things handed over are each independently droppable in a later edit without any assertion going
// red. Hence one test per seam rather than one test for the call.
// ─────────────────────────────────────────────────────────────────────────────────────────────

test('session start checks the account in, after billing, on the token it ended up with', async (t) => {
  tmpHome(t);
  const { fetchImpl } = router();
  const sync = syncSpy();
  await startAfterWorker(
    { session_id: 's1', cwd: null },
    { ...linked(), fetchImpl, gitImpl: noGit, ...quietBilling, syncAccount: sync },
  );
  assert.equal(sync.calls.length, 1);
  assert.equal(sync.calls[0].token, 'tok');
});

test('the check-in rides the RENEWED token, not the one the server just rejected', async (t) => {
  tmpHome(t);
  const { fetchImpl } = router({
    whoami: (init) => (init.headers.Authorization === 'Bearer fresh' ? ok({}) : status(401)),
  });
  const sync = syncSpy();
  await startAfterWorker(
    { session_id: 's1', cwd: null },
    {
      ...linked('stale'),
      getAuthentication: async (_key, _deps, options) => ({ accessToken: options && options.forceRefresh ? 'fresh' : 'stale', state: 'ready' }),
      fetchImpl,
      gitImpl: noGit,
      ...quietBilling,
      syncAccount: sync,
    },
  );
  assert.equal(sync.calls[0].token, 'fresh', 'a check-in on the stale token would 401 for no reason');
});

test('an unlinked machine never checks in', async (t) => {
  tmpHome(t);
  const { fetchImpl } = router();
  const sync = syncSpy();
  await startAfterWorker(
    { session_id: 's1', cwd: null },
    { ...NOT_LINKED, fetchImpl, gitImpl: noGit, ...quietBilling, syncAccount: sync },
  );
  assert.equal(sync.calls.length, 0);
});

test('the check-in gets the hook OWN fetch and account reader, never the module defaults', async (t) => {
  tmpHome(t);
  const { fetchImpl } = router();
  const readChatgptAuth = () => null;
  const sync = syncSpy();
  await startAfterWorker(
    { session_id: 's1', cwd: null },
    {
      ...linked(),
      fetchImpl,
      gitImpl: noGit,
      ...quietBilling,
      readAccountViaAppServer: noAppServer,
      readChatgptAuth,
      syncAccount: sync,
    },
  );
  // Identity, not truthiness. A bare call would fall back to fetchCompat and the real
  // ~/.codex/auth.json reader — reopening exactly the hermeticity class G-10-1 closed on this
  // path, and doing it in a way that fails no assertion, only the runner's exit status.
  assert.equal(sync.calls[0].deps.fetchImpl, fetchImpl);
  assert.equal(sync.calls[0].deps.readChatgptAuth, readChatgptAuth);
});

test('the check-in is bounded at 1500ms, well inside the hook budget', async (t) => {
  tmpHome(t);
  const { fetchImpl } = router();
  const sync = syncSpy();
  await startAfterWorker(
    { session_id: 's1', cwd: null },
    { ...linked(), fetchImpl, gitImpl: noGit, ...quietBilling, syncAccount: sync },
  );
  // Not optional. A refusal never seals the marker, so an unreachable API costs this on EVERY
  // session start, forever — at postJson's own 3s default that is a third of the hook's budget.
  assert.equal(sync.calls[0].deps.timeoutMs, 1500);
});

test('the check-in reads the billing config the hook already resolved', async (t) => {
  tmpHome(t);
  const { fetchImpl } = router();
  const sync = syncSpy();
  const stored = { version: 1, source: 'subscription', subscriptionType: 'pro', plan: 'pro' };
  await startAfterWorker(
    { session_id: 's1', cwd: null },
    {
      ...linked(),
      fetchImpl,
      gitImpl: noGit,
      resolveSource: () => 'subscription',
      readBillingConfig: () => stored,
      writeBillingConfig: () => {},
      isStale: () => false,
      readAccountViaAppServer: noAppServer,
      readChatgptAuth: () => null,
      syncAccount: sync,
    },
  );
  // One fewer read, and — the part that matters — the check-in cannot disagree with the hook
  // about which plan this machine is on.
  assert.equal(sync.calls[0].deps.readBillingConfig(), stored);
});

test('a billing read that throws leaves the check-in with no config, not a stale one', async (t) => {
  tmpHome(t);
  const { fetchImpl } = router();
  const sync = syncSpy();
  await startAfterWorker(
    { session_id: 's1', cwd: null },
    {
      ...linked(),
      fetchImpl,
      gitImpl: noGit,
      resolveSource: () => 'subscription',
      readBillingConfig: () => { throw new Error('EACCES'); },
      writeBillingConfig: () => {},
      isStale: () => false,
      readAccountViaAppServer: noAppServer,
      readChatgptAuth: () => null,
      syncAccount: sync,
    },
  );
  // The caveat the reuse buys: the billing `try` threw before its read, so there is no config and
  // the module falls through to the id_token decode — the right answer for a machine with none.
  assert.equal(sync.calls[0].deps.readBillingConfig(), null);
});

test('a plan captured after an auth.json change relies on its changed payload hash', async (t) => {
  withCodexAuth(t, { auth_mode: 'chatgpt' });
  tmpHome(t);
  const { fetchImpl } = router();
  const sync = syncSpy();
  await startAfterWorker(
    { session_id: 's1', cwd: null },
    {
      ...linked(),
      fetchImpl,
      gitImpl: noGit,
      resolveSource: () => 'subscription',
      readBillingConfig: () => ({ version: 1, source: 'subscription' }),
      writeBillingConfig: () => {},
      readAccountViaAppServer: noAppServer,
      readChatgptAuth: () => ({ authMode: 'chatgpt', subscriptionType: 'pro', plan: 'pro', expiresAt: null }),
      syncAccount: sync,
    },
  );
  assert.equal(sync.calls[0].options.force, false,
    'the new plan changes the payload hash without forcing token-only refreshes to POST');
});

test('an ordinary session start does NOT force — the payload hash is gate enough', async (t) => {
  tmpHome(t);
  const { fetchImpl } = router();
  const sync = syncSpy();
  await startAfterWorker(
    { session_id: 's1', cwd: null },
    { ...linked(), fetchImpl, gitImpl: noGit, ...quietBilling, syncAccount: sync },
  );
  // Any content change — an account switch, a plan change — moves the hash on its own. Forcing
  // every session would defeat the resync suppression that makes the steady state zero network.
  assert.equal(sync.calls[0].options.force, false);
});

test('realigning billing.json is not a capture, so it does not force', async (t) => {
  tmpHome(t);
  const { fetchImpl } = router();
  const sync = syncSpy();
  await startAfterWorker(
    { session_id: 's1', cwd: null },
    {
      ...linked(),
      fetchImpl,
      gitImpl: noGit,
      // The user exported a key since the last session: the source is rewritten, the plan fields
      // survive untouched — so the check-in payload cannot have moved.
      resolveSource: () => 'openai_api_key',
      readBillingConfig: () => ({ version: 1, source: 'subscription', plan: 'plus' }),
      writeBillingConfig: () => {},
      isStale: () => false,
      readAccountViaAppServer: noAppServer,
      readChatgptAuth: () => null,
      syncAccount: sync,
    },
  );
  assert.equal(sync.calls[0].options.force, false);
});

test('a check-in that throws does not break session start', async (t) => {
  tmpHome(t);
  const { fetchImpl } = router({ repos: () => ok({ connected: true, projectName: 'Apollo' }) });
  const message = await startAfterWorker(
    { session_id: 's1', cwd: WORK },
    {
      ...linked(),
      fetchImpl,
      gitImpl: () => 'https://host/org/repo.git',
      ...quietBilling,
      // The module never throws by contract; this asserts the hook does not RELY on that.
      syncAccount: async () => { throw new Error('boom'); },
    },
  );
  assert.match(message, /repo connected to "Apollo"/, 'the message is assembled after the check-in');
});

test('a check-in that throws does not swallow the billing nudge either', async (t) => {
  tmpHome(t);
  const { fetchImpl } = router();
  const message = await startAfterWorker(
    { session_id: 's1', cwd: null },
    {
      ...linked(),
      fetchImpl,
      gitImpl: noGit,
      resolveSource: () => 'unknown',
      readBillingConfig: () => null,
      writeBillingConfig: () => {},
      isStale: () => false,
      readAccountViaAppServer: noAppServer,
      readChatgptAuth: () => null,
      syncAccount: async () => { throw new Error('boom'); },
    },
  );
  assert.match(message, /cannot determine how this machine bills Codex/);
});

// ─── the machine the app-server tier exists for ───────────────────────────────────────────────
// Codex kept this machine's credentials in the OS keychain, so there is NO ~/.codex/auth.json. The
// source ladder has nothing to read and answers `unknown`. Before the probe gate was widened and
// step 4b was added, that machine could never capture a plan: session start skipped the capture
// (gated on `subscription`), and a plan captured by hand was overwritten back to `unknown` on the
// very next session.
const liveAppServer = async () => ({
  ok: true,
  reason: 'ok',
  authType: 'chatgpt',
  plan: 'plus',
  subscriptionType: 'plus',
  accountId: 'eb76c91d-9f94-4807-99aa-ed350b779ecd',
  email: 'live@example.com',
});

test('a machine with no auth.json captures its plan from the app server', async (t) => {
  withCodexAuth(t, null); // no auth.json at all
  tmpHome(t);
  const { fetchImpl } = router();
  const written = [];
  const message = await startAfterWorker(
    { session_id: 's1', cwd: null },
    {
      ...linked(),
      fetchImpl,
      gitImpl: noGit,
      // The REAL ladder and the REAL gate, deliberately: they are what this asserts.
      readBillingConfig: () => null,
      writeBillingConfig: (c) => written.push(c),
      readAccountViaAppServer: liveAppServer,
      readChatgptAuth: () => null,
      syncAccount: async () => ({ synced: false }),
    },
  );
  const captured = written.find((c) => c.capturedBy === 'session-start');
  assert.ok(captured, 'the probe ran and its answer was written');
  assert.equal(captured.plan, 'plus');
  assert.equal(captured.source, 'subscription', 'resolved from what Codex itself said');
  assert.equal(captured.authType, 'chatgpt', 'recorded so the NEXT session resolves the same way');
  assert.equal(captured.accountId, 'eb76c91d-9f94-4807-99aa-ed350b779ecd');
  assert.equal(message, banner('a@b.c'), 'and the machine is not nudged about a plan it just captured');
});

test('the plan captured on such a machine survives the next session', async (t) => {
  withCodexAuth(t, null);
  tmpHome(t);
  const { fetchImpl } = router();
  const written = [];
  // What the run above wrote, fed back in as the existing config.
  const existing = {
    version: 1,
    source: 'subscription',
    subscriptionType: 'plus',
    plan: 'plus',
    capturedAt: new Date().toISOString(),
    capturedBy: 'session-start',
    authType: 'chatgpt',
    userId: null,
  };
  let probes = 0;
  const message = await startAfterWorker(
    { session_id: 's2', cwd: null },
    {
      ...linked(),
      fetchImpl,
      gitImpl: noGit,
      readBillingConfig: () => existing,
      writeBillingConfig: (c) => written.push(c),
      // The probe must NOT run again — the plan is fresh.
      readAccountViaAppServer: async () => { probes += 1; throw new Error('the probe must not run'); },
      readChatgptAuth: () => null,
      syncAccount: async () => ({ synced: false }),
    },
  );
  const reverted = written.find((c) => c.source === 'unknown');
  assert.equal(reverted, undefined, 'syncBillingSource must not overwrite the captured source');
  assert.equal(message, banner('a@b.c'), 'and no nudge — the machine knows what it bills');
  assert.equal(probes, 0);
});

test('a config from before the seat id is probed once, and a failed probe raises no plan nudge', async (t) => {
  withCodexAuth(t, null);
  tmpHome(t);
  const { fetchImpl } = router();
  let probes = 0;
  const message = await startAfterWorker(
    { session_id: 's3', cwd: null },
    {
      ...linked(),
      fetchImpl,
      gitImpl: noGit,
      readBillingConfig: () => ({
        version: 1, source: 'subscription', subscriptionType: 'team', plan: 'team',
        capturedAt: new Date().toISOString(), capturedBy: 'session-start', authType: 'chatgpt', accountId: 'ws',
      }),
      writeBillingConfig: () => {},
      readAccountViaAppServer: async () => { probes += 1; return { ok: false, reason: 'timeout' }; },
      readChatgptAuth: () => null,
      syncAccount: async () => ({ synced: false }),
    },
  );
  assert.equal(probes, 1);
  assert.equal(message, banner('a@b.c'), 'the plan is known, so no "could not read your plan" line');
});

test('a machine that neither Codex nor auth.json can name is still nudged, not guessed at', async (t) => {
  withCodexAuth(t, null);
  tmpHome(t);
  const { fetchImpl } = router();
  const message = await startAfterWorker(
    { session_id: 's3', cwd: null },
    {
      ...linked(),
      fetchImpl,
      gitImpl: noGit,
      readBillingConfig: () => null,
      writeBillingConfig: () => {},
      readAccountViaAppServer: async () => ({ ok: false, reason: 'no-credentials' }),
      readChatgptAuth: () => null,
      syncAccount: async () => ({ synced: false }),
    },
  );
  assert.match(message, /cannot determine how this machine bills/);
});

// ─── the fan-out ─────────────────────────────────────────────────────────────────────────────
//
// One session, reported to every linked account: one whoami each under that account's own client
// id, one queue drain each, one check-in each, and one repo announce each — because the repo→
// project mapping is a fact about a TENANT and two workspaces answer it differently.

const SECOND = accountSession('99887766', 'tok-b');
const SECOND_ROW = {
  key: SECOND.key, email: SECOND.email, name: SECOND.name,
  tenantName: SECOND.tenantName, clientId: SECOND.clientId, status: 'linked',
};
const both = (sessions) => ({
  listAccounts: async () => [ROW, SECOND_ROW],
  linkedSessions: async () => (sessions || [ACCOUNT, SECOND]),
});

test('two linked accounts are each checked in, under their own client id', async (t) => {
  tmpHome(t);
  const seen = [];
  const { fetchImpl } = router({
    whoami: (init) => { seen.push(init.headers['X-Beezi-Client']); return ok({}); },
  });
  const sync = syncSpy();

  await startAfterWorker(
    { session_id: 's1', cwd: null },
    { ...both(), fetchImpl, gitImpl: noGit, ...quietBilling, syncAccount: sync },
  );

  assert.deepEqual(seen, ['c-a1b2c3d4', 'c-99887766'],
    'each whoami carries its own account client id, never one shared machine id');
  assert.deepEqual(sync.calls.map((c) => c.key), ['a1b2c3d4', '99887766']);
  assert.deepEqual(sync.calls.map((c) => c.token), ['tok', 'tok-b']);
});

test('one rejected account is named and skipped; the other still reports', async (t) => {
  tmpHome(t);
  const { fetchImpl } = router({
    // The second account's bearer is refused, and refused again after the renewal.
    whoami: (init) => (init.headers.Authorization === 'Bearer tok' ? ok({}) : status(401)),
    repos: () => ok({ connected: true, projectName: 'App' }),
  });
  const sync = syncSpy();

  const message = await startAfterWorker(
    { session_id: 's1', cwd: 'C:/work/app' },
    {
      ...both(),
      getAuthentication: async () => ({ accessToken: 'tok-b', state: 'ready' }),
      fetchImpl,
      gitImpl: () => 'https://host/org/repo.git',
      ...quietBilling,
      syncAccount: sync,
    },
  );

  assert.match(message, /W-99887766 is not reporting/, 'the broken workspace is named');
  assert.deepEqual(sync.calls.map((c) => c.key), ['a1b2c3d4'],
    'the rejected account is skipped for the session, and the healthy one is not');
  assert.match(message, /W-a1b2c3d4 — Beezi: repo connected to "App"/,
    'each announcement names the workspace it came from');
});

test('the warnings come first, then the banner, then the repo lines', async (t) => {
  tmpHome(t);
  const { fetchImpl } = router({
    whoami: (init) => (init.headers.Authorization === 'Bearer tok' ? ok({}) : status(401)),
    repos: () => ok({ connected: true, projectName: 'App' }),
  });
  // A cwd of its own: the worker resolves the remote in the session's recorded folder, never its own.
  const message = await startAfterWorker(
    { session_id: 's1', cwd: 'C:/work/app' },
    {
      ...both(),
      getAuthentication: async () => ({ accessToken: 'tok-b', state: 'ready' }),
      fetchImpl,
      gitImpl: () => 'https://host/org/repo.git',
      ...quietBilling,
      syncAccount: syncSpy(),
    },
  );
  const lines = message.split('\n');
  assert.match(lines[0], /W-99887766 is not reporting/);
  assert.deepEqual(lines.slice(1, 3), banner(ACCOUNT.email).split('\n'));
  assert.match(lines[3], /^W-a1b2c3d4 — Beezi: repo connected to "App"/);
});

test('an account that is linked but produced no session is explained, not reported as unlinked', async (t) => {
  tmpHome(t);
  // The worker's read of the second account answered refreshing, and the token module recorded it.
  lastAuth(SECOND.key, 'refreshing', 'refresh_in_progress');
  const { fetchImpl } = router();
  const sync = syncSpy();

  const message = await startAfterWorker(
    { session_id: 's1', cwd: null },
    {
      ...both([ACCOUNT]),              // the second account could not produce a token this run
      getAuthentication: async () => ({ state: 'refreshing' }),
      fetchImpl,
      gitImpl: noGit,
      ...quietBilling,
      syncAccount: sync,
    },
  );

  assert.match(message, /W-99887766 is temporarily unavailable or refreshing/);
  assert.doesNotMatch(message, /not linked/, 'one account mid-refresh is not an unlinked machine');
  assert.deepEqual(sync.calls.map((c) => c.key), ['a1b2c3d4']);
});

// ── The session-start history offer ─────────────────────────────────────────────────────────────
const CHANGED_AT = '2026-10-01T00:00:00.000Z';
const READY = { state: 'ready', changedAt: CHANGED_AT, offeredIds: ['s1', 's2'], summary: { n: 2 } };
const pastBlock = (choice) => ({
  tenantId: 't1',
  kinds: { repos: true, branches: true, sessions: true, hosts: true, accounts: true },
  pastSessions: { choice, changedAt: CHANGED_AT },
});
function offerHome(t, choice) {
  linkAccount(makeHome(t), TEST_KEY, {
    tenants: [{ id: 't1', name: 'Acme', anonymization: pastBlock(choice) }],
    historyOffers: { t1: READY },
  });
  return { pluginRoot: '/plugin', linkedSessions: async () => [{ key: TEST_KEY }] };
}

test('a ready offer is shown as an instruction to run the offer command, and nothing is recorded', async (t) => {
  const deps = offerHome(t, 'offer');
  const offer = await buildHistoryOffer({ source: 'startup' }, deps);
  assert.deepEqual(Object.keys(offer), ['context', 'keys']);
  assert.deepEqual(offer.keys, [TEST_KEY]);
  assert.equal(offer.status, undefined);
  assert.ok(offer.context.includes(`sync.mjs" --offer --past --account ${TEST_KEY}`), offer.context);
  assert.ok(offer.context.includes('--accept --background --account <key> --tenant <id> --token <token>'), offer.context);
  assert.ok(offer.context.includes('`<token>` is the `token=` value of that `offer` line'), offer.context);
  assert.ok(offer.context.includes('--decline --account <key> --tenant <id>'), offer.context);
  assert.match(offer.context, /non-interactive run where no user can answer, and run nothing/);
  const [row] = await listAccounts();
  assert.deepEqual(row.historyOffers, { t1: READY });
  assert.deepEqual(await buildHistoryOffer({ source: 'startup' }, deps), offer);
});

test('the session-start offer uploads no-ask workspaces in the background and relays their notice', async (t) => {
  const { context } = await buildHistoryOffer({ source: 'startup' }, offerHome(t, 'upload'));
  assert.ok(context.includes(`sync.mjs" --offer --past --account ${TEST_KEY} --background\``), context);
  assert.ok(context.includes('If it prints `offers=0` and no `notices=` line, say nothing about past sessions.'), context);
  assert.ok(context.includes('not a `Q `, `QM `, `QM-all=`, `offer `, `notices=` or `offers=` line verbatim'), context);
  assert.ok(context.includes('"Choose for each" (description "One question per workspace, as today.")'), context);
  assert.ok(context.includes('choose for each, or not now.'), context);
});

test('a ready offer under skip is not shown, and no scan is spawned', async (t) => {
  const spawned = [];
  const deps = { ...offerHome(t, 'skip'), spawnImpl: (exe, args) => { spawned.push(args); return { unref() {} }; } };
  assert.equal(await buildHistoryOffer({ source: 'startup' }, deps), null);
  assert.equal(await startOfferScans(await usableRows(deps), deps), 0);
  assert.deepEqual(spawned, []);
  assert.deepEqual((await listAccounts())[0].historyOffers, { t1: READY });
});

test('the offer asks the credential store only when an offer is ready', async (t) => {
  for (const [choice, expected] of [['skip', 0], ['offer', 1]]) {
    await t.test(choice, async (tt) => {
      let asked = 0;
      const deps = { ...offerHome(tt, choice), linkedSessions: async () => { asked += 1; return [{ key: TEST_KEY }]; } };
      await buildHistoryOffer({ source: 'startup' }, deps);
      assert.equal(asked, expected);
    });
  }
});

test('the offer is never built on resume', async (t) => {
  const deps = offerHome(t, 'offer');
  assert.equal(await buildHistoryOffer({ source: 'resume' }, deps), null);
  assert.equal(await buildHistoryOffer({ source: 'compact' }, deps), null);
});

test('the session-start hook puts the offer only into additionalContext, never into systemMessage', () => {
  const source = fs.readFileSync(new URL('../scripts/session-start.mjs', import.meta.url), 'utf8');
  assert.match(source, /\[joinedPrompt, workspacePrompt, offerContext\]/);
  for (const line of source.split('\n').filter((l) => /systemMessage|const status =/.test(l))) {
    assert.doesNotMatch(line, /offer/i, line);
  }
});

test('the session-start hook shares one check pass and skips accounts already offered to (M-1, M-7, C-8)', () => {
  const source = fs.readFileSync(new URL('../scripts/session-start.mjs', import.meta.url), 'utf8');
  assert.match(source, /buildHistoryOffer\(input, deps, \{ checks, skipKeys: joinedKeys \}\)/);
  assert.match(source, /joinedKeys\.concat\(historyOffer\.keys\)/);
  assert.match(source, /startOfferScans\(scanRows\(rows, offered\), deps, \{ checks \}\)/);
});

test('the joined prompt hands the past sessions to the offer command', async (t) => {
  linkAccount(makeHome(t), TEST_KEY, {
    linkedAt: '2026-10-01T00:00:00.000Z',
    tenants: [{ id: 'A', name: 'Acme', joinedAt: '2026-01-01T00:00:00.000Z' }, { id: 'B', name: 'NewCo', joinedAt: '2026-10-10T00:00:00.000Z' }],
  });
  const { context: text } = await buildJoinedPrompt({ source: 'startup' }, { pluginRoot: '/plugin', linkedSessions: async () => [{ key: TEST_KEY }] });
  assert.ok(text.includes('`node "/plugin/scripts/sync.mjs" --offer --past --account <key> --background`'), text);
  assert.doesNotMatch(text, /the upload starts by itself/);
});

test('an account the joined pass offers to gets no second offer instruction; another account still does (M-7)', async (t) => {
  const home = makeHome(t);
  const JOINED_KEY = 'aaaa1111';
  const OTHER_KEY = 'bbbb2222';
  const block = (tenantId) => ({ ...pastBlock('offer'), tenantId });
  linkAccount(home, JOINED_KEY, {
    linkedAt: '2026-10-01T00:00:00.000Z',
    tenants: [
      { id: 'A', name: 'Acme', joinedAt: '2026-01-01T00:00:00.000Z', anonymization: block('A') },
      { id: 'B', name: 'NewCo', joinedAt: '2026-10-10T00:00:00.000Z', anonymization: block('B') },
    ],
    historyOffers: { A: READY },
  });
  linkAccount(home, OTHER_KEY, { tenants: [{ id: 't1', name: 'Acme', anonymization: pastBlock('offer') }], historyOffers: { t1: READY } });
  const deps = { pluginRoot: '/plugin', linkedSessions: async () => [{ key: JOINED_KEY }, { key: OTHER_KEY }] };
  const joined = await buildJoinedPrompt({ source: 'startup' }, deps);
  assert.deepEqual(joined.keys, [JOINED_KEY]);
  assert.ok(joined.context.includes('--offer --past'), joined.context);
  const offer = await buildHistoryOffer({ source: 'startup' }, deps, { skipKeys: joined.keys });
  assert.deepEqual(offer.keys, [OTHER_KEY]);
  assert.ok(offer.context.includes(`--offer --past --account ${OTHER_KEY}`), offer.context);
  assert.ok(!offer.context.includes(JOINED_KEY), offer.context);
  assert.equal(await buildHistoryOffer({ source: 'startup' }, deps, { skipKeys: [JOINED_KEY, OTHER_KEY] }), null);
});

test('the folder question writes the rule and owes no history', async (t) => {
  const home = makeHome(t);
  linkAccount(home, TEST_KEY, { tenants: [{ id: 't1', name: 'Acme', role: 'owner' }, { id: 't2', name: 'Beta', role: 'admin' }] });
  const cwd = path.join(home, 'project');
  fs.mkdirSync(cwd);
  const text = await buildWorkspacePrompt({ session_id: 'session-1', cwd, source: 'startup' }, {
    pluginRoot: '/plugin',
    linkedSessions: async () => [{ key: TEST_KEY }],
  });
  const command = /`node "\/plugin\/scripts\/workspace\.mjs" (rule add [^`]*)`/.exec(text);
  assert.ok(command, text);
  assert.doesNotMatch(command[1], /--defer-upload/);
  const argv = command[1].split(' ').map((arg) => (arg === '<ids>' ? 't1' : arg));
  const out = await workspaceCommand(argv, {
    cwd,
    getAuthentication: async () => null,
    syncAccountIfNeeded: async () => {},
    startHistoryWorker: async () => false,
  });
  assert.equal(out.ok, true, out.stderr.join('\n'));
  const [row] = await listAccounts();
  assert.equal(row.workspaceRules.length, 1);
  assert.equal(row.pendingHistory, undefined);
});
