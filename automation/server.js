'use strict';

/**
 * Agentplace test task — reference implementation of the intake workflow.
 *
 * This is the same graph as workflows/agentplace-request-intake.n8n.json, written
 * as plain Node so the failure cases can actually be executed and inspected
 * (n8n needs a hosted instance + external credentials to prove the same thing).
 *
 *   Webhook -> Validate -> Dedupe guard -> Append row (retry x3) -> Notify -> Respond
 *                              |                    |                  |
 *                        duplicate: 200        exhausted: DLQ      failed: row kept,
 *                        no row, no notify      + 502, no row      notify retried later
 *
 * Zero dependencies. Run: node automation/server.js
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const RECEIVING_MAX_ATTEMPTS = 3;
const RETRY_BACKOFF_MS = [0, 60, 150];
const RETRY_JITTER_MS = 40;
const STALE_IN_FLIGHT_MS = 60_000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{6,64}$/;
const PHONE_RE = /^[+()\d][+()\d\s.-]{5,23}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// -------------------------------------------------------- priority scale
const PRIORITIES = ['low', 'medium', 'high', 'urgent'];
const PRIORITY_RANK = { low: 0, medium: 1, high: 2, urgent: 3 };

/** Values the form might send, mapped onto the four-step scale. */
const PRIORITY_ALIASES = {
  low: 'low', minor: 'low', 'low priority': 'low', 'not urgent': 'low',
  medium: 'medium', normal: 'medium', standard: 'medium', moderate: 'medium',
  high: 'high', important: 'high', 'high priority': 'high',
  urgent: 'urgent', asap: 'urgent', critical: 'urgent', emergency: 'urgent',
};

/** Words that make an agent/integration request an emergency regardless of the dropdown. */
const URGENT_SIGNALS = [
  'outage', 'not working', "isn't working", 'stopped working', 'broken',
  'data loss', 'security breach', 'locked out', 'double charge', 'charged twice',
  'refund failed', 'emergency', 'agent is down', 'site is down',
];
const HIGH_SIGNALS = [
  'urgent', 'asap', 'today', 'tonight', 'tomorrow', 'same day', 'this week',
  'deadline', 'demo', 'pilot', 'go live', 'goes live', 'launch', 'blocked',
];

/** The exact column order the receiving spreadsheet expects. */
const CSV_COLUMNS = [
  'request_id',
  'customer_name',
  'email',
  'phone',
  'service_category',
  'description',
  'preferred_date',
  'priority',
  'status',
  'submitted_at',
];

// ---------------------------------------------------------------- helpers

/** Minimal .env reader so the demo needs no dependency. Existing env wins. */
function loadEnvFile(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (value.length > 1 && (value[0] === '"' || value[0] === "'") && value.endsWith(value[0])) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) process.env[key] = value;
  }
}

/** Production webhook, when the form should drive the real n8n workflow. */
function remoteWebhook() {
  return (process.env.REMOTE_WEBHOOK_URL || '').trim();
}

/** Serialises every state transition so two concurrent deliveries can't both write. */
function createMutex() {
  let tail = Promise.resolve();
  return function run(fn) {
    const result = tail.then(fn, fn);
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
}

function csvCell(value) {
  const s = value == null ? '' : String(value);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Fallback identity for agents that forget to send a request_id: same content => same key. */
function contentFingerprint(p) {
  const normalised = [
    String(p.email ?? '').trim().toLowerCase(),
    String(p.service_category ?? '').trim().toLowerCase(),
    String(p.description ?? '').trim().replace(/\s+/g, ' ').toLowerCase(),
    String(p.preferred_date ?? '').trim(),
  ].join('|');
  return crypto.createHash('sha256').update(normalised).digest('hex').slice(0, 32);
}

function asText(value) {
  if (value == null) return '';
  return typeof value === 'string' ? value.trim() : String(value).trim();
}

/** Accepts 2026-03-14 or any parseable timestamp; returns YYYY-MM-DD or null. */
function normaliseDate(value) {
  if (value == null || value === '') return '';
  const s = asText(value);
  const parsed = DATE_RE.test(s) ? new Date(`${s}T00:00:00Z`) : new Date(s);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString().slice(0, 10);
}

/**
 * Two tiers of validation on purpose.
 *
 * Blocking errors mean we cannot act on the request at all (no name, no address,
 * no description) - the caller gets a 422 and nothing is written.
 *
 * Soft problems (bad phone, unparseable date, unknown priority) must never drop a
 * real customer, so they are coerced to a safe default and reported as warnings.
 * Losing a lead because a dropdown sent "High" instead of "high" would be worse
 * than the bad field itself.
 */
function validate(payload) {
  const errors = [];
  const warnings = [];

  const customer_name = asText(payload.customer_name);
  const email = asText(payload.email);
  const service_category = asText(payload.service_category);
  const description = asText(payload.description);

  if (!customer_name || customer_name.length > 120) errors.push('customer_name: required, max 120 chars');
  if (!email || !EMAIL_RE.test(email)) errors.push('email: required, must look like an address');
  if (!service_category || service_category.length > 120) {
    errors.push('service_category: required, max 120 chars');
  }
  if (!description || description.length > 4000) errors.push('description: required, max 4000 chars');

  const rawId = asText(payload.request_id);
  if (rawId && !REQUEST_ID_RE.test(rawId)) {
    errors.push('request_id: 6-64 chars of A-Z a-z 0-9 _ -');
  }

  // --- soft fields -------------------------------------------------------
  let phone = asText(payload.phone).replace(/[^+\d()\s.-]/g, '');
  const digits = phone.replace(/\D/g, '');
  if (!phone) {
    warnings.push('phone: missing - row saved without a callback number');
  } else if (!PHONE_RE.test(phone) || digits.length < 7 || digits.length > 15) {
    warnings.push('phone: not a usable number - stored as given, check before calling');
  } else {
    // Spaces, dashes and brackets break sheets and diallers: store +919876543210.
    phone = '+' + digits.replace(/^00/, '');
  }

  let preferred_date = normaliseDate(payload.preferred_date);
  if (preferred_date === null) {
    warnings.push('preferred_date: unparseable - stored empty');
    preferred_date = '';
  }

  const priority_raw = asText(payload.priority).toLowerCase();

  let submitted_at = new Date().toISOString();
  const rawSubmitted = asText(payload.submitted_at);
  if (rawSubmitted) {
    const parsed = new Date(rawSubmitted);
    if (Number.isNaN(parsed.getTime())) warnings.push('submitted_at: unparseable - using receipt time');
    else submitted_at = parsed.toISOString();
  } else {
    warnings.push('submitted_at: missing - using receipt time');
  }

  // status is owned by this workflow, never trusted from the caller.
  return {
    errors,
    warnings,
    customer_name,
    email,
    phone,
    service_category,
    description,
    preferred_date,
    priority_raw,
    submitted_at,
  };
}

/**
 * Priority evaluation.
 *
 * The dropdown is a hint, not the truth: a customer who picks "low" and then
 * writes "burst pipe, water everywhere" is an emergency, and the ops team should
 * not have to read the text to find that out.
 *
 * The scale is low < medium < high < urgent. Two independent inputs are scored:
 *   1. what the customer declared (aliases like "normal"/"asap" mapped onto it)
 *   2. what the text and the requested date imply
 * The result is the HIGHER of the two. An explicit choice is never downgraded -
 * arguing a customer out of their own urgency is not this workflow's job.
 */
function evaluatePriority(input = {}) {
  const warnings = [];
  const raw = asText(input.priority).toLowerCase();

  let declared = null;
  if (raw) {
    declared = PRIORITY_ALIASES[raw] || null;
    if (!declared) {
      warnings.push(`priority: "${raw}" is not one of ${PRIORITIES.join('/')} - evaluated from the request instead`);
    }
  }

  const haystack = `${asText(input.description)} ${asText(input.service_category)}`.toLowerCase();
  let derived = null;
  let reason = '';

  const urgentHit = URGENT_SIGNALS.find((s) => haystack.includes(s));
  const highHit = HIGH_SIGNALS.find((s) => haystack.includes(s));

  if (urgentHit) {
    derived = 'urgent';
    reason = `description mentions "${urgentHit}"`;
  } else if (highHit) {
    derived = 'high';
    reason = `description mentions "${highHit}"`;
  }

  // The requested date can escalate on its own (the text often won't say it).
  const date = normaliseDate(input.preferred_date);
  if (date) {
    // Compare calendar dates, not instants: "tomorrow" must be 1 day away even
    // when the request arrives late in the evening.
    const today = new Date().toISOString().slice(0, 10);
    const daysUntil = Math.round(
      (Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000,
    );
    if (daysUntil <= 0 && (!derived || PRIORITY_RANK[derived] < PRIORITY_RANK.urgent)) {
      derived = 'urgent';
      reason = `requested for ${daysUntil === 0 ? 'today' : 'a past date'}`;
    } else if (daysUntil <= 2 && (!derived || PRIORITY_RANK[derived] < PRIORITY_RANK.high)) {
      derived = 'high';
      reason = `requested within ${daysUntil} day${daysUntil === 1 ? '' : 's'}`;
    }
  }

  if (declared && derived) {
    const winner = PRIORITY_RANK[declared] >= PRIORITY_RANK[derived] ? declared : derived;
    if (winner === declared) {
      return { priority: declared, reason: 'as declared by the customer', warnings };
    }
    return { priority: winner, reason: `${reason} (declared ${declared})`, warnings };
  }
  if (declared) return { priority: declared, reason: 'as declared by the customer', warnings };
  if (derived) return { priority: derived, reason, warnings };
  return { priority: 'medium', reason: 'no urgency signals - default', warnings };
}

// ---------------------------------------------------------------- service

function createService(options = {}) {
  const dataDir = options.dataDir || path.join(__dirname, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  const files = {
    rows: path.join(dataDir, 'requests.csv'),
    state: path.join(dataDir, 'state.json'),
    outbox: path.join(dataDir, 'notifications.jsonl'),
    dlq: path.join(dataDir, 'dead-letter.jsonl'),
  };

  const mutex = createMutex();
  let chaos = { receiving: null, notify: null }; // 'always' | 'once'

  // --- durable state -----------------------------------------------------
  let state = { requests: {} };
  if (fs.existsSync(files.state)) {
    try {
      state = JSON.parse(fs.readFileSync(files.state, 'utf8'));
    } catch {
      state = { requests: {} };
    }
  }

  function saveState() {
    const tmp = `${files.state}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, files.state); // atomic replace: no half-written state
  }

  if (!fs.existsSync(files.rows)) {
    fs.writeFileSync(files.rows, `${CSV_COLUMNS.join(',')}\n`);
  }

  const written = new Set(
    fs
      .readFileSync(files.rows, 'utf8')
      .split('\n')
      .slice(1)
      .filter(Boolean)
      .map((line) => line.slice(0, line.indexOf(',') || undefined))
      .map((cell) => cell.replace(/^"|"$/g, '')),
  );

  // --- receiving system (the "spreadsheet") ------------------------------
  function shouldFailReceiving() {
    if (chaos.receiving === 'always') {
      return { message: 'Spreadsheet API responded 503 Service Unavailable', retryable: true };
    }
    if (chaos.receiving === 'once') {
      chaos.receiving = null;
      return { message: 'Spreadsheet API responded 503 Service Unavailable', retryable: true };
    }
    return null;
  }

  async function appendRowOnce(row) {
    const failure = shouldFailReceiving();
    if (failure) throw Object.assign(new Error(failure.message), { retryable: failure.retryable });
    if (written.has(row.request_id)) {
      // Second line of defence behind the dedupe guard. Retrying this is pointless
      // and would burn two more seconds, so it is marked non-retryable.
      throw Object.assign(new Error(`Duplicate row rejected by spreadsheet: ${row.request_id}`), {
        retryable: false,
      });
    }
    const line = CSV_COLUMNS.map((c) => csvCell(row[c])).join(',');
    fs.appendFileSync(files.rows, `${line}\n`);
    written.add(row.request_id);
  }

  /**
   * Retries the append only on transient faults, with backoff plus jitter so a
   * burst of failed submissions does not hammer the spreadsheet in lockstep.
   */
  async function appendRowWithRetry(row) {
    let lastError;
    for (let attempt = 1; attempt <= RECEIVING_MAX_ATTEMPTS; attempt += 1) {
      try {
        await appendRowOnce(row);
        return { attempts: attempt };
      } catch (err) {
        lastError = err;
        if (err.retryable === false) break;
        if (attempt < RECEIVING_MAX_ATTEMPTS) {
          const base = RETRY_BACKOFF_MS[attempt] ?? 150;
          await new Promise((r) => setTimeout(r, base + Math.random() * RETRY_JITTER_MS));
        }
      }
    }
    throw Object.assign(lastError, { attempts: RECEIVING_MAX_ATTEMPTS });
  }

  // --- notification ------------------------------------------------------
  function shouldFailNotify() {
    if (chaos.notify === 'always') return 'Mail provider responded 429 Too Many Requests';
    if (chaos.notify === 'once') {
      chaos.notify = null;
      return 'Mail provider responded 429 Too Many Requests';
    }
    return null;
  }

  async function notify(row) {
    const failure = shouldFailNotify();
    if (failure) throw new Error(failure);
    const record = {
      to: 'ops@example.com',
      subject: `[${row.priority}] ${row.service_category} request [${row.request_id}]`,
      body: [
        `${row.customer_name} <${row.email}> ${row.phone}`.trim(),
        `Service: ${row.service_category}`,
        `Preferred date: ${row.preferred_date || 'any'}`,
        `Priority: ${row.priority}`,
        '',
        row.description,
      ].join('\n'),
      request_id: row.request_id,
      sent_at: new Date().toISOString(),
    };
    fs.appendFileSync(files.outbox, `${JSON.stringify(record)}\n`);
  }

  function deadLetter(entry) {
    fs.appendFileSync(files.dlq, `${JSON.stringify(entry)}\n`);
  }

  // --- the workflow ------------------------------------------------------
  async function handleWebhook(payload) {
    const v = validate(payload || {});
    const { errors, warnings } = v;
    const evaluated = evaluatePriority({
      priority: v.priority_raw,
      description: v.description,
      service_category: v.service_category,
      preferred_date: v.preferred_date,
    });
    warnings.push(...evaluated.warnings);
    if (errors.length > 0) {
      // Nothing is written. The agent can fix the payload and resubmit with the
      // same request_id; no row, no notification, no dead letter.
      return { status: 422, body: { ok: false, stage: 'validation', errors, warnings } };
    }

    const requestId = asText(payload.request_id) || contentFingerprint(payload);

    return mutex(async () => {
      const existing = state.requests[requestId];
      const updatedAt = existing ? Date.parse(existing.updated_at) : 0;
      const isStale = existing && Date.now() - updatedAt > STALE_IN_FLIGHT_MS;

      if (existing && existing.status === 'done') {
        return {
          status: 200,
          body: {
            ok: true,
            duplicate: true,
            request_id: requestId,
            row: existing.row,
            notified: true,
            note: 'Already recorded. No new row, no second notification.',
          },
        };
      }

      if (existing && existing.status === 'row_written_notify_failed') {
        // The row landed but the customer-facing notification did not.
        // Retry the notification only — never re-append the row.
        try {
          await notify(existing.row);
          existing.status = 'done';
          existing.notified = true;
          existing.updated_at = new Date().toISOString();
          saveState();
          return {
            status: 200,
            body: {
              ok: true,
              duplicate: true,
              request_id: requestId,
              row: existing.row,
              notified: true,
              note: 'Row already existed; notification retried and sent.',
            },
          };
        } catch (err) {
          return {
            status: 200,
            body: {
              ok: true,
              duplicate: true,
              request_id: requestId,
              row: existing.row,
              notified: false,
              warning: `Notification still failing: ${err.message}. Row is safe; retry later.`,
            },
          };
        }
      }

      if (existing && existing.status === 'in_flight' && !isStale) {
        return {
          status: 409,
          body: {
            ok: false,
            stage: 'in_flight',
            request_id: requestId,
            note: 'This request_id is being processed right now. Retry with the same id.',
          },
        };
      }

      // Take the lock before touching any external system.
      state.requests[requestId] = {
        status: 'in_flight',
        updated_at: new Date().toISOString(),
      };
      saveState();

      const row = {
        request_id: requestId,
        customer_name: v.customer_name,
        email: v.email,
        phone: v.phone,
        service_category: v.service_category,
        description: v.description,
        preferred_date: v.preferred_date,
        priority: evaluated.priority,
        status: 'new',
        submitted_at: v.submitted_at,
        // Travel to the notification so ops can see the decision;
        // neither is a spreadsheet column.
        priority_reason: evaluated.reason,
        priority_raw: v.priority_raw,
      };

      let appendResult;
      try {
        appendResult = await appendRowWithRetry(row);
      } catch (err) {
        // Receiving system is down. Record it, release the lock, tell the caller.
        // No notification is sent because there is nothing to notify about.
        deadLetter({
          request_id: requestId,
          stage: 'spreadsheet_append',
          error: err.message,
          attempts: err.attempts || RECEIVING_MAX_ATTEMPTS,
          at: new Date().toISOString(),
          payload: row,
        });
        delete state.requests[requestId];
        saveState();
        return {
          status: 502,
          body: {
            ok: false,
            stage: 'receiving_system',
            request_id: requestId,
            attempts: err.attempts || RECEIVING_MAX_ATTEMPTS,
            dead_letter: true,
            note: 'Not saved. Queued in the dead-letter file; retry with the same request_id.',
          },
        };
      }

      state.requests[requestId] = {
        status: 'row_written_notify_failed',
        row,
        notified: false,
        updated_at: new Date().toISOString(),
      };
      saveState();

      try {
        await notify(row);
      } catch (err) {
        return {
          status: 200,
          body: {
            ok: true,
            stage: 'notify',
            request_id: requestId,
            row,
            notified: false,
            warning: `Row saved but notification failed: ${err.message}`,
          },
        };
      }

      state.requests[requestId].status = 'done';
      state.requests[requestId].notified = true;
      state.requests[requestId].updated_at = new Date().toISOString();
      saveState();

      return {
        status: 200,
        body: {
          ok: true,
          duplicate: false,
          request_id: requestId,
          row,
          notified: true,
          append_attempts: appendResult.attempts,
          warnings,
        },
      };
    });
  }

  /**
   * Recovery sweep. Two things can be outstanding after a bad minute:
   *   - rows that landed but whose notification never went out
   *   - payloads that never reached the spreadsheet at all (dead letter)
   *
   * Both are replayed through the normal path, so the request_id guard still
   * applies and a replay can never create a second row or a second notification.
   */
  async function replay() {
    let notificationsSent = 0;
    let notificationsStillFailing = 0;

    await mutex(async () => {
      for (const rec of Object.values(state.requests)) {
        if (rec.status !== 'row_written_notify_failed' || !rec.row) continue;
        try {
          await notify(rec.row);
          rec.status = 'done';
          rec.notified = true;
          rec.updated_at = new Date().toISOString();
          notificationsSent += 1;
        } catch {
          rec.updated_at = new Date().toISOString();
          notificationsStillFailing += 1;
        }
      }
      if (notificationsSent) saveState();
    });

    const pending = readJsonl(files.dlq);
    if (pending.length > 0) {
      // Re-failures append themselves back, so truncate first rather than rewrite.
      fs.writeFileSync(files.dlq, '');
      for (const entry of pending) {
        if (!entry.payload) {
          deadLetter(entry); // unparseable record: keep it for a human
          continue;
        }
        await handleWebhook(entry.payload);
      }
    }

    const stillFailing = readJsonl(files.dlq);
    return {
      ok: stillFailing.length === 0 && notificationsStillFailing === 0,
      dead_letter_entries: pending.length,
      recovered: pending.length - stillFailing.length,
      still_failing: stillFailing.length,
      notifications_sent: notificationsSent,
      notifications_still_failing: notificationsStillFailing,
    };
  }

  function readJsonl(file) {
    if (!fs.existsSync(file)) return [];
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  }

  function readRows() {
    return fs
      .readFileSync(files.rows, 'utf8')
      .split('\n')
      .slice(1)
      .filter(Boolean)
      .map((line) => {
        const cells = [];
        let cur = '';
        let quoted = false;
        for (let i = 0; i < line.length; i += 1) {
          const ch = line[i];
          if (quoted) {
            if (ch === '"' && line[i + 1] === '"') {
              cur += '"';
              i += 1;
            } else if (ch === '"') quoted = false;
            else cur += ch;
          } else if (ch === '"') quoted = true;
          else if (ch === ',') {
            cells.push(cur);
            cur = '';
          } else cur += ch;
        }
        cells.push(cur);
        return Object.fromEntries(CSV_COLUMNS.map((c, i) => [c, cells[i] ?? '']));
      });
  }

  // --- http --------------------------------------------------------------
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');

    const send = (status, body) => {
      const text = JSON.stringify(body, null, 2);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(text);
    };

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/form')) {
      // Same origin as the webhook, so the demo form needs no CORS headers.
      try {
        const html = fs.readFileSync(path.join(__dirname, 'form.html'));
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(html);
      } catch (err) {
        return send(500, { ok: false, error: `form.html: ${err.message}` });
      }
    }

    if (req.method === 'GET' && url.pathname === '/health') {
      return send(200, { ok: true });
    }

    if (req.method === 'GET' && url.pathname === '/config') {
      const target = remoteWebhook();
      return send(200, {
        mode: target ? 'n8n' : 'local',
        endpoint: target ? '/api/intake' : '/webhook/agentplace-intake',
        target: target || null,
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/intake') {
      // Browser -> this server -> n8n. Same-origin for the page, and the
      // webhook URL stays out of client code.
      const target = remoteWebhook();
      if (!target) {
        return send(500, { ok: false, stage: 'config', error: 'REMOTE_WEBHOOK_URL is not set' });
      }
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
        if (raw.length > 1_000_000) req.destroy();
      });
      req.on('end', async () => {
        const started = Date.now();
        try {
          const upstream = await fetch(target, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: raw,
            signal: AbortSignal.timeout(20_000),
          });
          const text = await upstream.text();
          let parsed;
          try {
            parsed = JSON.parse(text);
          } catch {
            parsed = { ok: upstream.ok, raw: text.slice(0, 4000) };
          }
          if (Array.isArray(parsed)) parsed = parsed.length ? parsed[0].json ?? parsed[0] : { ok: upstream.ok };
          return send(upstream.status, {
            ok: upstream.ok,
            via: 'n8n-webhook',
            target,
            upstream_status: upstream.status,
            elapsed_ms: Date.now() - started,
            response: parsed,
          });
        } catch (err) {
          const timeout = err.name === 'TimeoutError' || err.name === 'AbortError';
          return send(504, {
            ok: false,
            stage: timeout ? 'upstream_timeout' : 'upstream_unreachable',
            target,
            error: err.message,
            elapsed_ms: Date.now() - started,
          });
        }
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/_inspect') {
      // Test/demo only. Real deployments read the spreadsheet.
      return send(200, {
        rows: readRows(),
        notifications: readJsonl(files.outbox),
        dead_letter: readJsonl(files.dlq),
      });
    }

    if (req.method === 'POST' && url.pathname === '/_replay') {
      // Recovery sweep endpoint. Same chaos headers so a replay can be tested
      // while the downstream system is still broken.
      chaos.receiving = req.headers['x-test-receiving-error'] || null;
      chaos.notify = req.headers['x-test-notify-error'] || null;
      try {
        return send(200, await replay());
      } catch (err) {
        return send(500, { ok: false, stage: 'replay', error: err.message });
      }
    }

    if (req.method !== 'POST' || url.pathname !== '/webhook/agentplace-intake') {
      return send(404, { ok: false, error: 'not found' });
    }

    // Test hooks — they mimic a flaky receiving system / mail provider.
    chaos.receiving = req.headers['x-test-receiving-error'] || null;
    chaos.notify = req.headers['x-test-notify-error'] || null;

    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) req.destroy();
    });
    req.on('end', async () => {
      let payload = {};
      try {
        payload = raw ? JSON.parse(raw) : {};
      } catch {
        return send(400, { ok: false, stage: 'parse', errors: ['body is not valid JSON'] });
      }
      try {
        const { status, body } = await handleWebhook(payload);
        send(status, body);
      } catch (err) {
        send(500, { ok: false, stage: 'unexpected', error: err.message });
      }
    });
  });

  return {
    server,
    handleWebhook,
    replay,
    inspect: () => ({
      rows: readRows(),
      notifications: readJsonl(files.outbox),
      deadLetter: readJsonl(files.dlq),
    }),
    listen: (port = 0) =>
      new Promise((resolve) => {
        server.listen(port, '127.0.0.1', () => resolve(server.address().port));
      }),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

module.exports = { createService, contentFingerprint, evaluatePriority, PRIORITIES };

if (require.main === module) {
  loadEnvFile(path.join(__dirname, '..', '.env'));
  const port = Number(process.env.PORT || 5678);
  const service = createService({ dataDir: process.env.DATA_DIR });
  service.listen(port).then((p) => {
    console.log(`form:           http://127.0.0.1:${p}/`);
    const target = remoteWebhook();
    if (target) {
      console.log(`posting to:     ${target} (proxied via /api/intake)`);
    } else {
      console.log(`intake webhook listening on http://127.0.0.1:${p}/webhook/agentplace-intake`);
      console.log(`inspect state:  http://127.0.0.1:${p}/_inspect`);
    }
  });
}
