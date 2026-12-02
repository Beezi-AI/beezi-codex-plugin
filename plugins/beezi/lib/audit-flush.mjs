import { recordCoverageAttempts } from './session-coverage.mjs';
import { fetchCompat } from './fetch-compat.mjs';
import { apiBase, ENDPOINTS } from './config.mjs';
import { postJson } from './http.mjs';
import { getAccessToken as _getAccessToken } from './token.mjs';
import { orDefault } from './compat.mjs';
import { recordIssue, DIAGNOSTIC_CODES, DIAGNOSTIC_SOURCES } from './diagnostics.mjs';
import { ANONYMIZATION_KEY_MISSING, kindsOf, sessionAnonymization, withoutMarker } from './anonymization.mjs';
import { anonymizeReport } from './anonymize.mjs';

// The backfill route caps chunks at 100 array items and mounts a 5mb body limit; 50 items with
// 1MB of headroom keeps every chunk comfortably inside both.
export const MAX_CHUNK_ITEMS = 50;
export const MAX_BODY_BYTES = 4 * 1024 * 1024;

// postJson's 3s default exists to protect the 10s hook budget. The audit is a foreground command
// and the server ingests a chunk's reports sequentially, which is seconds to tens of seconds.
const DEFAULT_BACKFILL_TIMEOUT_MS = 60_000;

// One in-run retry for transport-level failures (stale keep-alive socket, momentary server or
// DB blip): the chunk is idempotent server-side, and the fresh dial escapes a dead pooled
// connection. A second failure defers the sessions to the next login.
const RETRY_BACKOFF_MS = 500;

// Bisection depth guard: ceil(log2(50)) = 6 splits isolate any single poison session; anything
// deeper is a pathological server, not a payload problem.
const MAX_BISECT_DEPTH = 8;

// Per-session verdicts derived from the chunk response. ACCEPTED deliberately covers both
// "stored" and the server's benign zero-token skip — the response's stored/skipped are chunk
// totals with no per-session attribution, so claiming "stored" per session would assert
// something the wire never said.
export const BackfillSessionStatus = Object.freeze({
  ACCEPTED: 'accepted',
  PARTIAL: 'partial',
  REJECTED: 'rejected',
  FAILED: 'failed',
  UNATTRIBUTED: 'unattributed',
});

// Run-ending conditions — the caller stops sending and reports these distinctly.
export const BackfillHalt = Object.freeze({
  ALREADY_COMPLETED: 'already-completed',
  NOT_ALLOWED: 'not-allowed',
  UNSUPPORTED_SERVER: 'unsupported-server',
  FORBIDDEN: 'forbidden',
  // Client-side, and the only member this module never sets itself: the caller's run lock was
  // taken over mid-run, so another process now owns this machine's history upload. It is a halt
  // rather than a failure because the work is not lost — the surviving owner is doing it.
  LOCK_LOST: 'lock-lost',
  // Client-side too: the run's workspace is anonymized and no key is cached, so nothing is sent.
  ANONYMIZATION_KEY_MISSING,
});

// A run stopped for a missing anonymization key, at the account check-in (reason) or at the upload (halt).
export const isKeyMissing = (result) =>
  result.reason === BackfillHalt.ANONYMIZATION_KEY_MISSING || result.halt === BackfillHalt.ANONYMIZATION_KEY_MISSING;

export const KEY_MISSING_MESSAGE = 'Beezi: this workspace receives de-identified data but this machine has no key yet. '
  + 'Sign in to Beezi again (login skill); if this repeats, contact your workspace admin.';

const wireBytes = (reports, timelines = []) =>
  Buffer.byteLength(JSON.stringify({ sessions: reports, timelines }), 'utf-8');

// Pack whole sessions into request-sized chunks of at most `maxItems` payloads / `maxBytes`.
//
// A session stays an indivisible packing unit so the ledger can attribute a whole chunk's
// verdict to whole sessions — the server dedupes via its upsert keys and needs no such
// grouping itself. Only a session too large for one request splits; its continuations carry
// `partialOf` so the caller accepts the session only when every part was accepted.
//
// A group's optional `timeline` rides in the chunk that carries its reports (the FIRST part of
// a split session — the server applies it once the session has stored anything). Timelines are
// small next to the 1MB headroom over the route's 5mb limit, so the split path does not re-run
// its byte math over them; the normal path counts them.
export function planChunks(sessionGroups, { maxItems = MAX_CHUNK_ITEMS, maxBytes = MAX_BODY_BYTES } = {}) {
  const chunks = [];
  let current = null;

  const flushCurrent = () => {
    if (current && current.reports.length > 0) chunks.push(current);
    current = null;
  };

  for (const group of sessionGroups) {
    const reports = group.reports || [];
    if (reports.length === 0) continue;

    if (reports.length > maxItems || wireBytes(reports) > maxBytes) {
      // Over-budget session: emit it alone, split by whichever cap binds first.
      flushCurrent();
      let part = [];
      let first = true;
      const emitPart = (partReports) => {
        chunks.push({
          reports: partReports,
          sessionIds: [group.sessionId],
          partialOf: group.sessionId,
          timelines: first && group.timeline ? [group.timeline] : [],
        });
        first = false;
      };
      for (const report of reports) {
        // A single report over the byte budget is still sent alone — it will be refused with a
        // definite status rather than looping forever trying to make it fit.
        if (part.length > 0 && (part.length >= maxItems || wireBytes([...part, report]) > maxBytes)) {
          emitPart(part);
          part = [];
        }
        part.push(report);
      }
      if (part.length > 0) emitPart(part);
      continue;
    }

    if (
      current &&
      (current.reports.length + reports.length > maxItems ||
        wireBytes(
          [...current.reports, ...reports],
          group.timeline ? [...current.timelines, group.timeline] : current.timelines,
        ) > maxBytes)
    ) {
      flushCurrent();
    }
    if (!current) current = { reports: [], sessionIds: [], timelines: [] };
    current.reports.push(...reports);
    current.sessionIds.push(group.sessionId);
    if (group.timeline) current.timelines.push(group.timeline);
  }
  flushCurrent();
  return chunks;
}

// Read a response body ONCE as text, then opportunistically as JSON. Never throws. The Nest
// error filter only covers requests that reach the router — an over-limit or malformed body is
// answered by Express itself with an HTML page, so `code`/`message` are null there and `raw`
// carries a capped excerpt for the summary line.
//
// Always { code, message, raw, body }: `body` is the parsed JSON when there was some, and null on
// every other branch — unreadable, or not JSON at all — so a caller may read it without first
// checking that the key exists.
async function readResponseBody(res) {
  let raw = '';
  try {
    raw = await res.text();
  } catch {
    return { code: null, message: null, raw: '', body: null };
  }
  try {
    const body = JSON.parse(raw);
    // `body` is arbitrary JSON (may legitimately be null/0/''), so property reads guard on it.
    const msg = (body || {}).message;
    const message = Array.isArray(msg) ? msg[0] : orDefault(msg, null);
    return { code: orDefault((body || {}).code, null), message, raw: raw.slice(0, 2000), body };
  } catch {
    return { code: null, message: null, raw: raw.slice(0, 2000), body: null };
  }
}

// POST the planned chunks and derive per-session verdicts from the real backfill contract:
// 2xx bodies carry chunk totals plus errors[{sessionId, segmentId, reason}] — a session is
// accepted unless it appears there.
//
// sessionGroups: [{ sessionId, reports: payload[] }] — order preserved.
// `key` names the account this history is being uploaded to and is used for one thing: the 401
// renewal below, which has to renew THAT account's token rather than "the" token. `session` is
// { token, clientId } — the bearer and the machine row it belongs to, inseparable since 0.13 — and,
// on a multi-workspace account, the caller's per-workspace clone: its `tenantId` becomes
// X-Beezi-Tenant on every chunk (lib/http.mjs authHeaders) and survives the renewal's spread.
// `deps.renewSession(stale)`, when given, replaces that per-call renewal with the caller's run-wide one.
// Returns { chunks, stored, skipped, itemErrors, retryableFailures, permanentRejections,
//           unattributed, bySession: Map, halt, lastError }.
export async function flushBackfillChunks(sessionGroups, key, session, deps = {}, options = {}) {
  const postJsonImpl = deps.postJsonImpl || postJson;
  const getAccessToken = deps.getAccessToken || _getAccessToken;
  const fetchImpl = deps.fetchImpl || fetchCompat;
  const onChunk = deps.onChunk || (() => {});
  const sleep = deps.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  // Consent-gated and structural — it can only ever record the status code, never a response body,
  // a session id or a URL. Off by default; see lib/diagnostics.mjs.
  const recordIssueImpl = deps.recordIssue || recordIssue;
  const timeoutMs = orDefault(options.timeoutMs, DEFAULT_BACKFILL_TIMEOUT_MS);

  const result = {
    chunks: 0,
    stored: 0,
    skipped: 0,
    timelines: 0,
    // Timelines this run deliberately abandoned to save the usage they rode with. Counted so the
    // summary can say the sessions landed but their timelines did not, instead of leaving an
    // unexplained gap between offered and attached.
    timelinesDropped: 0,
    itemErrors: 0,
    retryableFailures: 0,
    permanentRejections: 0,
    unattributed: 0,
    bySession: new Map(),
    halt: null,
    lastError: null,
  };
  const block = sessionAnonymization(session);
  const kinds = kindsOf(block);
  if (kinds.length > 0 && !block.key) {
    result.halt = BackfillHalt.ANONYMIZATION_KEY_MISSING;
    result.lastError = BackfillHalt.ANONYMIZATION_KEY_MISSING;
    return result;
  }
  // Hashed before planning so chunk sizes are the wire's; sessionId, to_line and agent_id stay raw for the verdicts and coverage.
  const forWire = kinds.length > 0 ? (r) => anonymizeReport(r, block.key, kinds) : withoutMarker;
  const groups = sessionGroups.map((g) => ({ ...g, reports: (g.reports || []).map(forWire) }));
  const chunks = planChunks(groups, options);
  if (chunks.length === 0) return result;

  // Parameterised rather than hardcoded (G-8-6): the ~250 lines below — chunking, bisect-on-400,
  // 401 renewal and per-session verdicts — are route-agnostic, and a repeatable history sync wants
  // every one of them. Defaults to the sync route, read from ENDPOINTS, never spelled out here.
  const endpointPath = orDefault(options.endpoint, ENDPOINTS.sessionsSync);
  const url = `${apiBase()}${endpointPath}`;
  // A 401 is authentication, not a verdict on the payload. Renew once for this call (or per stale
  // token through deps.renewSession) and retry; if renewal fails, the chunk counts as failed and stays eligible.
  let renewed = false;
  const renewToken = async () => {
    // The run-level renewal bounds refreshes itself (once per stale token), so no per-call guard here.
    if (deps.renewSession) {
      const next = await deps.renewSession(session).catch(() => null);
      if (!next || next.token === session.token) return null;
      session = next;
      return session;
    }
    if (renewed) return null;
    renewed = true;
    const next = await getAccessToken(key, {}, { forceRefresh: true }).catch(() => null);
    if (next && next !== session.token) {
      // Only the bearer moves; a refresh does not mint a new client id.
      session = { ...session, token: next };
      return session;
    }
    return null;
  };

  // Shared with the run's other flushes: a chunk goes out gzipped only while it is enabled.
  const compression = deps.compression || null;
  // Set by sendChunk before each attempt; true sends plain JSON whatever the shared flag says.
  let sendPlain = false;
  // Whether the latest post went out gzipped; one flush posts strictly one request at a time.
  let lastPostCompressed = false;

  // `timelines` is omitted when empty so a chunk without them stays byte-identical to the
  // pre-timeline wire shape.
  const post = async (chunk) => {
    // Nothing is on the wire until postJsonImpl runs, so a failed coverage write never reads as a gzip failure.
    lastPostCompressed = false;
    if (!recordCoverageAttempts(key, session, chunk.reports)) {
      throw new Error('Could not save workspace replay evidence; upload deferred.');
    }
    lastPostCompressed = !sendPlain && compression != null && compression.enabled === true;
    return postJsonImpl(
      url,
      session,
      chunk.timelines && chunk.timelines.length
        ? { sessions: chunk.reports, timelines: chunk.timelines }
        : { sessions: chunk.reports },
      lastPostCompressed ? { fetchImpl, timeoutMs, gzip: true } : { fetchImpl, timeoutMs },
    );
  };

  const setSession = (sessionId, status, reason) => {
    const existing = result.bySession.get(sessionId);
    // A split session downgrades: any non-accepted part taints the whole session.
    if (existing && existing.status !== BackfillSessionStatus.ACCEPTED) return;
    if (existing && status === BackfillSessionStatus.ACCEPTED) return;
    result.bySession.set(sessionId, { status, reason: orDefault(reason, null) });
  };

  const markChunk = (chunk, status, reason) => {
    for (const sessionId of chunk.sessionIds) setSession(sessionId, status, reason);
  };

  // Fold one judged 2xx response: a session is accepted unless errors[] names it; the server's
  // `skipped` already includes the errored items, so the counters are not disjoint.
  const mergeChunkResponse = (chunk, parsed) => {
    result.stored += orDefault(parsed.stored, 0);
    result.skipped += orDefault(parsed.skipped, 0);
    result.timelines += orDefault(parsed.timelines, 0);
    const errors = Array.isArray(parsed.errors) ? parsed.errors : [];
    result.itemErrors += errors.length;
    const errorsBySession = new Map();
    for (const entry of errors) {
      if (!entry || !entry.sessionId) continue;
      errorsBySession.set(entry.sessionId, [...(errorsBySession.get(entry.sessionId) || []), entry]);
    }
    const sentBySession = new Map();
    for (const report of chunk.reports) {
      sentBySession.set(report.sessionId, orDefault(sentBySession.get(report.sessionId), 0) + 1);
    }
    for (const sessionId of new Set(chunk.sessionIds)) {
      const sessionErrors = errorsBySession.get(sessionId) || [];
      const failedSegments = sessionErrors.length;
      const sent = orDefault(sentBySession.get(sessionId), 0);
      const reason = orDefault((sessionErrors[0] || {}).reason, null);
      if (failedSegments === 0) setSession(sessionId, BackfillSessionStatus.ACCEPTED);
      else if (failedSegments >= sent) setSession(sessionId, BackfillSessionStatus.REJECTED, reason);
      else setSession(sessionId, BackfillSessionStatus.PARTIAL, reason);
    }
  };

  // One chunk, one verdict. Returns true to continue the run, false to halt it.
  // `plain` sends this chunk, its retry and its resends/splits uncompressed; `fellBack` marks a stand-in for refused gzip.
  const sendChunk = async (chunk, depth = 0, plain = false, fellBack = false) => {
    // Under deps.renewSession a chunk still retries after a renewal at most once.
    let renewedHere = false;
    const attemptPost = async () => {
      let attempt = await post(chunk);
      if (attempt.status === 401 && !renewedHere) {
        const next = await renewToken();
        if (next) {
          renewedHere = Boolean(deps.renewSession);
          attempt = await post(chunk);
        }
      }
      return attempt;
    };

    // A thrown fetch or a 5xx gets ONE immediate in-run retry after a short backoff before the
    // chunk is written off as FAILED for this run.
    let res;
    let transportError = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      transportError = null;
      sendPlain = plain;
      try {
        res = await attemptPost();
      } catch (error) {
        // A gzipped attempt that failed in transit is retried plain, standing in for gzip.
        if (lastPostCompressed) { plain = true; fellBack = true; }
        // A timeout and a socket reset need different follow-up (a 60s stall points at the
        // server, a reset at the connection) — keep them apart in the ledger and summary.
        transportError = (error || {}).name === 'AbortError' ? 'timeout' : 'network';
        if (attempt === 0) await sleep(RETRY_BACKOFF_MS);
        continue;
      }
      if (res.status >= 500 && attempt === 0) {
        // A gzipped attempt answered 5xx is retried plain, standing in for gzip.
        if (lastPostCompressed) { plain = true; fellBack = true; }
        // Drain the body so the pooled socket is clean before the retry.
        try { await res.text(); } catch { /* best-effort */ }
        await sleep(RETRY_BACKOFF_MS);
        continue;
      }
      break;
    }
    if (transportError) {
      markChunk(chunk, BackfillSessionStatus.FAILED, transportError);
      result.retryableFailures += 1;
      result.lastError = transportError;
      return true;
    }

    if (res.status >= 200 && res.status < 300) {
      // A plain request standing in for a refused or failed gzip one landed: plain JSON for the rest of the run.
      if (fellBack) compression.enabled = false;
      const { body } = await readResponseBody(res);
      if (!body || !Array.isArray(body.errors)) {
        // The server accepted the chunk but we cannot attribute it — never ledger an outcome
        // we did not receive.
        markChunk(chunk, BackfillSessionStatus.UNATTRIBUTED, 'unreadable-response');
        result.unattributed += 1;
        result.lastError = 'unreadable-response';
        return true;
      }
      mergeChunkResponse(chunk, body);
      return true;
    }

    const { code, message, raw } = await readResponseBody(res);

    const apiCoded403 = res.status === 403
      && (code === 'BACKFILL_ALREADY_COMPLETED' || code === 'BACKFILL_NOT_ALLOWED' || code === 'TRACKING_DISABLED');
    if (lastPostCompressed && res.status >= 400 && res.status < 500 && res.status !== 401 && res.status !== 429 && !apiCoded403) {
      // Any other 4xx to a gzip body may be a proxy's doing: resend this chunk plain once and judge by that reply.
      return sendChunk(chunk, depth, true, true);
    }

    if (res.status === 401) {
      // Still unauthenticated after a renewal attempt — never judged, so retryable.
      markChunk(chunk, BackfillSessionStatus.FAILED, `HTTP ${res.status}`);
      result.retryableFailures += 1;
      result.lastError = `HTTP ${res.status}`;
      return true;
    }

    if (res.status === 403) {
      // Only the coded 403s are actionable; a code-less 403 (seat revoked, deactivated user)
      // must never read as "history uploads are refused" or "tracking is off".
      // BACKFILL_ALREADY_COMPLETED is the portal's refusal of history uploads for this workspace.
      if (code === 'BACKFILL_ALREADY_COMPLETED') {
        result.halt = BackfillHalt.ALREADY_COMPLETED;
      } else if (code === 'BACKFILL_NOT_ALLOWED' || code === 'TRACKING_DISABLED') {
        // TRACKING_DISABLED should be unreachable here (the backfill routes are ungated);
        // defensively treat it as not-allowed rather than inventing a new state.
        result.halt = BackfillHalt.NOT_ALLOWED;
      } else {
        markChunk(chunk, BackfillSessionStatus.FAILED, orDefault(message, `HTTP ${res.status}`));
        result.retryableFailures += 1;
        result.halt = BackfillHalt.FORBIDDEN;
      }
      result.lastError = orDefault(message, `HTTP ${res.status}`);
      return false;
    }

    if (res.status === 404 || res.status === 405) {
      // Old server without the backfill routes — nothing may be ledgered off this run.
      markChunk(chunk, BackfillSessionStatus.FAILED, `HTTP ${res.status}`);
      result.retryableFailures += 1;
      result.halt = BackfillHalt.UNSUPPORTED_SERVER;
      result.lastError = `HTTP ${res.status}`;
      return false;
    }

    if (res.status === 400 && chunk.timelines && chunk.timelines.length && raw.includes('timelines')) {
      // A server predating the in-band timelines 400s the whole chunk on the unknown field
      // (forbidNonWhitelisted). Retry once without them — losing timelines beats losing the
      // usage; the ledger then counts these sessions delivered, so a later run does not resend
      // their timelines. Acceptable for a deploy-order violation.
      result.timelinesDropped += chunk.timelines.length;
      return sendChunk({ ...chunk, timelines: [] }, depth, plain);
    }

    if (res.status === 400 && new Set(chunk.sessionIds).size > 1 && depth < MAX_BISECT_DEPTH) {
      // Whole-chunk validation failure: one malformed field anywhere 400s all 50 sessions.
      // Split at the session boundary nearest the midpoint and isolate the poison session
      // instead of losing (or endlessly resending) the innocent ones.
      const ids = [...new Set(chunk.sessionIds)];
      const splitIds = new Set(ids.slice(0, Math.ceil(ids.length / 2)));
      const first = { reports: [], sessionIds: [], timelines: [] };
      const second = { reports: [], sessionIds: [], timelines: [] };
      for (const report of chunk.reports) {
        (splitIds.has(report.sessionId) ? first : second).reports.push(report);
      }
      for (const timeline of chunk.timelines || []) {
        (splitIds.has(timeline.sessionId) ? first : second).timelines.push(timeline);
      }
      first.sessionIds = chunk.sessionIds.filter((id) => splitIds.has(id));
      second.sessionIds = chunk.sessionIds.filter((id) => !splitIds.has(id));
      const goOn = await sendChunk(first, depth + 1, plain);
      if (!goOn) return false;
      return sendChunk(second, depth + 1, plain);
    }

    // 408 and 429 are "not now", never a verdict on the payload: they fall through to the retryable path below.
    if (res.status < 500 && res.status !== 408 && res.status !== 429) {
      // 400 single-session floor, 413, and the rest of the permanent 4xx family.
      // Nested orDefault mirrors the original `message ?? raw.slice(...) ?? HTTP` chain.
      markChunk(chunk, BackfillSessionStatus.REJECTED,
        orDefault(orDefault(message, raw.slice(0, 200)), `HTTP ${res.status}`));
      result.permanentRejections += 1;
      result.lastError = orDefault(message, `HTTP ${res.status}`);
      // A permanent refusal of a whole session's analytics is the field failure this plugin has no
      // other way to learn about: the user sees a summary line and the sessions are ledgered as
      // rejected. Only the status travels — `message` and `raw` are server text and stay local.
      recordIssueImpl({
        code: DIAGNOSTIC_CODES.QUEUE_FLUSH_HTTP_ERROR,
        source: DIAGNOSTIC_SOURCES.BACKFILL,
        httpStatus: res.status,
      });
      return true;
    }

    markChunk(chunk, BackfillSessionStatus.FAILED, `HTTP ${res.status}`);
    result.retryableFailures += 1;
    result.lastError = `HTTP ${res.status}`;
    recordIssueImpl({
      code: DIAGNOSTIC_CODES.QUEUE_FLUSH_HTTP_ERROR,
      source: DIAGNOSTIC_SOURCES.BACKFILL,
      httpStatus: res.status,
    });
    return true;
  };

  for (const chunk of chunks) {
    result.chunks += 1;
    const goOn = await sendChunk(chunk);
    onChunk({ ...result, sent: result.chunks, total: chunks.length });
    if (!goOn) break;
  }

  return result;
}
