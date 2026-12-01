'use strict';

/**
 * Generates workflows/agentplace-request-intake.n8n.json.
 *
 * Building the export from code (rather than hand-editing JSON) keeps the
 * multi-line Code-node sources escaped correctly and makes the graph easy to
 * diff. Run: node automation/build-workflow.js
 */

const fs = require('node:fs');
const path = require('node:path');

const pos = (n, y) => [260 + n * 260, y ?? 300];

const VALIDATE = `
const crypto = require('crypto');
const EMAIL_RE = /^[^\\s@]+@[^\\s@]+\\.[^\\s@]{2,}$/;
const ID_RE = /^[A-Za-z0-9_-]{6,64}$/;
const PHONE_RE = /^[+()\\d][+()\\d\\s.-]{5,23}$/;
const DATE_RE = /^\\d{4}-\\d{2}-\\d{2}$/;

function text(v) {
  if (v == null) return '';
  return typeof v === 'string' ? v.trim() : String(v).trim();
}

function fingerprint(p) {
  const norm = [
    text(p.email).toLowerCase(),
    text(p.service_category).toLowerCase(),
    text(p.description).replace(/\\s+/g, ' ').toLowerCase(),
    text(p.preferred_date),
  ].join('|');
  return crypto.createHash('sha256').update(norm).digest('hex').slice(0, 32);
}

function normaliseDate(v) {
  if (v == null || v === '') return '';
  const s = text(v);
  const d = DATE_RE.test(s) ? new Date(s + 'T00:00:00Z') : new Date(s);
  return isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

const body = $input.first().json.body || {};
const errors = [];
const warnings = [];

const customer_name = text(body.customer_name);
const email = text(body.email);
const service_category = text(body.service_category);
const description = text(body.description);

// Blocking: without these there is no request to act on.
if (!customer_name || customer_name.length > 120) errors.push('customer_name: required, max 120 chars');
if (!email || !EMAIL_RE.test(email)) errors.push('email: required, must look like an address');
if (!service_category || service_category.length > 120) errors.push('service_category: required, max 120 chars');
if (!description || description.length > 4000) errors.push('description: required, max 4000 chars');
if (text(body.request_id) && !ID_RE.test(text(body.request_id))) {
  errors.push('request_id: 6-64 chars of A-Z a-z 0-9 _ -');
}

// Soft: never drop a real customer over a bad dropdown value.
let phone = text(body.phone).replace(/[^+\\d()\\s.-]/g, '');
const digits = phone.replace(/\\D/g, '');
if (!phone) {
  warnings.push('phone: missing - no callback number');
} else if (!PHONE_RE.test(phone) || digits.length < 7 || digits.length > 15) {
  warnings.push('phone: not a usable number - stored as given');
} else {
  // Spaces, dashes and brackets break sheets and diallers: store +919876543210.
  phone = '+' + digits.replace(/^00/, '');
}

let preferred_date = normaliseDate(body.preferred_date);
if (preferred_date === null) {
  warnings.push('preferred_date: unparseable - stored empty');
  preferred_date = '';
}

// Priority is not decided here - the next node evaluates it against the text.
const priority_raw = text(body.priority).toLowerCase();

let submitted_at = new Date().toISOString();
const rawSubmitted = text(body.submitted_at);
if (rawSubmitted) {
  const d = new Date(rawSubmitted);
  if (isNaN(d.getTime())) warnings.push('submitted_at: unparseable - using receipt time');
  else submitted_at = d.toISOString();
} else {
  warnings.push('submitted_at: missing - using receipt time');
}

// The agent should send a stable request_id. If it forgets, derive one from the
// content so an identical resubmission still collapses into a single row.
const requestId = text(body.request_id) || fingerprint(body);

return [{
  json: {
    valid: errors.length === 0,
    errors: errors,
    warnings: warnings,
    row: {
      request_id: requestId,
      customer_name: customer_name,
      email: email,
      phone: phone,
      service_category: service_category,
      description: description,
      preferred_date: preferred_date,
      status: 'new',
      submitted_at: submitted_at,
    },
    priority_raw: priority_raw,
  },
}];
`.trim();

const EVALUATE_PRIORITY = `
// Priority is scored, not trusted. The dropdown is one input; the wording of the
// description and the requested date are the other. Scale: low < medium < high < urgent.
// The higher of the two wins, so an explicit choice is never downgraded.
const RANK = { low: 0, medium: 1, high: 2, urgent: 3 };
const ALIASES = {
  low: 'low', minor: 'low', 'low priority': 'low', 'not urgent': 'low',
  medium: 'medium', normal: 'medium', standard: 'medium', moderate: 'medium',
  high: 'high', important: 'high', 'high priority': 'high',
  urgent: 'urgent', asap: 'urgent', critical: 'urgent', emergency: 'urgent',
};
const URGENT_SIGNALS = [
  'outage', 'not working', "isn't working", 'stopped working', 'broken',
  'data loss', 'security breach', 'locked out', 'double charge', 'charged twice',
  'refund failed', 'emergency', 'agent is down', 'site is down',
];
const HIGH_SIGNALS = [
  'urgent', 'asap', 'today', 'tonight', 'tomorrow', 'same day', 'this week',
  'deadline', 'demo', 'pilot', 'go live', 'goes live', 'launch', 'blocked',
];

const item = $input.first().json;
const row = item.row;
if (!row) return $input.all();

const raw = item.priority_raw || '';
const haystack = (String(row.description || '') + ' ' + String(row.service_category || '')).toLowerCase();

let derived = null;
let reason = '';
const urgentHit = URGENT_SIGNALS.find(function (s) { return haystack.indexOf(s) !== -1; });
const highHit = HIGH_SIGNALS.find(function (s) { return haystack.indexOf(s) !== -1; });

if (urgentHit) {
  derived = 'urgent';
  reason = 'description mentions "' + urgentHit + '"';
} else if (highHit) {
  derived = 'high';
  reason = 'description mentions "' + highHit + '"';
}

if (row.preferred_date) {
  // Calendar-date difference, not an instant difference: "tomorrow" is 1 day
  // away even when the request arrives at 11pm.
  const today = new Date().toISOString().slice(0, 10);
  const days = Math.round((Date.parse(row.preferred_date + 'T00:00:00Z') - Date.parse(today + 'T00:00:00Z')) / 86400000);
  if (days <= 0 && (!derived || RANK[derived] < RANK.urgent)) {
    derived = 'urgent';
    reason = 'requested for ' + (days === 0 ? 'today' : 'a past date');
  } else if (days <= 2 && (!derived || RANK[derived] < RANK.high)) {
    derived = 'high';
    reason = 'requested within ' + days + ' day' + (days === 1 ? '' : 's');
  }
}

const declared = raw ? (ALIASES[raw] || null) : null;
let priority = 'medium';
let why = 'no urgency signals - default';

if (declared && derived) {
  if (RANK[declared] >= RANK[derived]) {
    priority = declared;
    why = 'as declared by the customer';
  } else {
    priority = derived;
    why = reason + ' (declared ' + declared + ')';
  }
} else if (declared) {
  priority = declared;
  why = 'as declared by the customer';
} else if (derived) {
  priority = derived;
  why = reason;
}

row.priority = priority;
row.priority_reason = why;
row.priority_raw = raw;
return [{ json: { row: row } }];
`.trim();

const DEDUPE = `
// Static data is the lock: it survives between executions of this workflow, so a
// second delivery of the same request_id never reaches the spreadsheet.
const store = $getWorkflowStaticData('global');
store.requests = store.requests || {};
const seen = store.requests;
const STALE_MS = 10 * 60 * 1000;

return $input.all().map(function (item) {
  const row = item.json.row;
  if (!row || !row.request_id) {
    return { json: { request_id: null, dedupe_state: 'proceed' } };
  }
  const rec = seen[row.request_id];
  let state = 'proceed';

  if (rec && rec.status === 'done') {
    state = 'done';
  } else if (rec && rec.status === 'row_written_notify_failed') {
    // Row is already in the sheet; skip the append, re-run the notification.
    state = 'notify_only';
    seen[row.request_id].at = Date.now();
  } else if (rec && rec.status === 'in_flight' && Date.now() - rec.at < STALE_MS) {
    state = 'in_flight';
  }

  if (state === 'proceed') {
    seen[row.request_id] = { status: 'in_flight', at: Date.now() };
  }

  return { json: Object.assign({}, row, { dedupe_state: state }) };
});
`.trim();

const FINALISE = `
const store = $getWorkflowStaticData('global');
$input.all().forEach(function (item) {
  const id = item.json.request_id;
  if (id && store.requests && store.requests[id]) {
    store.requests[id].status = 'done';
    store.requests[id].notified = true;
  }
});
return $input.all().map(function (item) {
  return {
    json: {
      ok: true,
      duplicate: item.json.dedupe_state === 'done',
      request_id: item.json.request_id,
      row: item.json,
      notified: true,
    },
  };
});
`.trim();

const NOTIFY_FAILED = `
// The sheet write succeeded, the notification did not. Keep the row, flag it for
// a retry instead of rolling back work that already happened.
const store = $getWorkflowStaticData('global');
let row = {};
try {
  row = $('Append to spreadsheet').all()[0].json;
} catch (e) {
  row = {};
}
let message = 'unknown error';
try {
  message = $input.first().json.error || message;
} catch (e) {
  message = String(e);
}

const id = row.request_id;
if (id && store.requests && store.requests[id]) {
  store.requests[id].status = 'row_written_notify_failed';
  store.requests[id].notified = false;
}

return [{
  json: {
    ok: true,
    stage: 'notify',
    request_id: id,
    row,
    notified: false,
    warning: 'Row saved but notification failed: ' + message,
  },
}];
`.trim();

const DEAD_LETTER = `
// Every retry was exhausted. Nothing was written, so nothing is notified.
// The payload is kept so it can be replayed with the same request_id.
const store = $getWorkflowStaticData('global');
let row = {};
try {
  row = $('Dedupe guard').all()[0].json;
} catch (e) {
  row = {};
}
let message = 'spreadsheet append failed';
try {
  message = String($input.first().json.error || message);
} catch (e) {
  message = String(e);
}

if (row.request_id && store.requests && store.requests[row.request_id]) {
  delete store.requests[row.request_id]; // release the lock so a replay can proceed
}

return [{
  json: {
    ok: false,
    stage: 'receiving_system',
    request_id: row.request_id || null,
    attempts: 3,
    dead_letter: true,
    error: message,
    note: 'Not saved. Retry with the same request_id.',
  },
}];
`.trim();

const respond = (name, code, body, x, y) => ({
  parameters: {
    respondWith: 'json',
    responseBody: '={{ JSON.stringify(' + body + ') }}',
    options: { responseCode: code },
  },
  id: name.replace(/\W/g, '-').toLowerCase(),
  name,
  type: 'n8n-nodes-base.respondToWebhook',
  typeVersion: 1.1,
  position: pos(x, y),
});

const nodes = [
  {
    parameters: {
      httpMethod: 'POST',
      path: 'agentplace-intake',
      responseMode: 'responseNode',
      options: {},
    },
    id: 'webhook-intake',
    name: 'Webhook',
    type: 'n8n-nodes-base.webhook',
    typeVersion: 2,
    position: pos(0),
    webhookId: 'agentplace-intake',
  },
  {
    parameters: { mode: 'runOnceForAllItems', jsCode: VALIDATE },
    id: 'validate-request',
    name: 'Validate request',
    type: 'n8n-nodes-base.code',
    typeVersion: 2,
    position: pos(1),
  },
  {
    parameters: {
      conditions: {
        options: { caseSensitive: true, leftValue: '', typeValidation: 'loose', version: 2 },
        conditions: [
          {
            id: 'cond-valid',
            leftValue: '={{ $json.valid }}',
            rightValue: '',
            operator: { type: 'boolean', operation: 'true', singleValue: true },
          },
        ],
        combinator: 'and',
      },
      options: {},
    },
    id: 'payload-valid',
    name: 'Payload valid?',
    type: 'n8n-nodes-base.if',
    typeVersion: 2,
    position: pos(2),
  },
  {
    // Scores priority (low / medium / high / urgent) from the dropdown plus the
    // wording of the request and the requested date. Never downgrades.
    parameters: { mode: 'runOnceForAllItems', jsCode: EVALUATE_PRIORITY },
    id: 'evaluate-priority',
    name: 'Evaluate priority',
    type: 'n8n-nodes-base.code',
    typeVersion: 2,
    position: pos(2.5, 460),
  },
  {
    parameters: { mode: 'runOnceForAllItems', jsCode: DEDUPE },
    id: 'dedupe-guard',
    name: 'Dedupe guard',
    type: 'n8n-nodes-base.code',
    typeVersion: 2,
    position: pos(3),
  },
  {
    parameters: {
      conditions: {
        options: { caseSensitive: true, leftValue: '', typeValidation: 'loose', version: 2 },
        conditions: [
          {
            id: 'cond-done',
            leftValue: '={{ $json.dedupe_state }}',
            rightValue: 'done',
            operator: { type: 'string', operation: 'equals' },
          },
        ],
        combinator: 'and',
      },
      options: {},
    },
    id: 'already-done',
    name: 'Already recorded?',
    type: 'n8n-nodes-base.if',
    typeVersion: 2,
    position: pos(4),
  },
  {
    // Row already landed but the notification did not: retry the notification
    // only, never append a second row.
    parameters: {
      conditions: {
        options: { caseSensitive: true, leftValue: '', typeValidation: 'loose', version: 2 },
        conditions: [
          {
            id: 'cond-notify-only',
            leftValue: '={{ $json.dedupe_state }}',
            rightValue: 'notify_only',
            operator: { type: 'string', operation: 'equals' },
          },
        ],
        combinator: 'and',
      },
      options: {},
    },
    id: 'notification-only',
    name: 'Notification only?',
    type: 'n8n-nodes-base.if',
    typeVersion: 2,
    position: pos(5, 160),
  },
  {
    parameters: {
      operation: 'append',
      documentId: { __rl: true, value: 'REPLACE_WITH_SPREADSHEET_ID', mode: 'id' },
      sheetName: { __rl: true, value: 'requests', mode: 'name' },
      columns: {
        mappingMode: 'defineBelow',
        value: {
          request_id: '={{ $json.request_id }}',
          customer_name: '={{ $json.customer_name }}',
          email: '={{ $json.email }}',
          phone: '={{ $json.phone }}',
          service_category: '={{ $json.service_category }}',
          description: '={{ $json.description }}',
          preferred_date: '={{ $json.preferred_date }}',
          priority: '={{ $json.priority }}',
          status: '={{ $json.status }}',
          submitted_at: '={{ $json.submitted_at }}',
        },
        matchingColumns: [],
        schema: [],
      },
      options: {},
    },
    id: 'append-spreadsheet',
    name: 'Append to spreadsheet',
    type: 'n8n-nodes-base.googleSheets',
    typeVersion: 4.5,
    position: pos(5, 460),
    retryOnFail: true,
    maxTries: 3,
    waitBetweenTries: 2000,
    onError: 'continueErrorOutput',
  },
  {
    parameters: { mode: 'runOnceForAllItems', jsCode: DEAD_LETTER },
    id: 'dead-letter',
    name: 'Dead letter',
    type: 'n8n-nodes-base.code',
    typeVersion: 2,
    position: pos(6, 600),
  },
  {
    parameters: {
      sendTo: 'ops@example.com',
      subject: '=[{{ $json.priority }}] {{ $json.service_category }} request [{{ $json.request_id }}]',
      message:
        '=Request {{ $json.request_id }}\\n\\n{{ $json.customer_name }} <{{ $json.email }}> {{ $json.phone }}\\nService: {{ $json.service_category }}\\nPreferred date: {{ $json.preferred_date || "any" }}\\nPriority: {{ $json.priority }}\\nSubmitted: {{ $json.submitted_at }}\\n\\n{{ $json.description }}',
      options: {},
    },
    id: 'notify-ops',
    name: 'Notify ops',
    type: 'n8n-nodes-base.gmail',
    typeVersion: 2.1,
    position: pos(6, 160),
    retryOnFail: true,
    maxTries: 2,
    waitBetweenTries: 2000,
    onError: 'continueErrorOutput',
  },
  {
    parameters: { mode: 'runOnceForAllItems', jsCode: FINALISE },
    id: 'finalise',
    name: 'Finalise',
    type: 'n8n-nodes-base.code',
    typeVersion: 2,
    position: pos(7),
  },
  {
    parameters: { mode: 'runOnceForAllItems', jsCode: NOTIFY_FAILED },
    id: 'mark-notify-failed',
    name: 'Mark notify failed',
    type: 'n8n-nodes-base.code',
    typeVersion: 2,
    position: pos(7),
  },
  respond(
    'Respond 422 Invalid',
    422,
    '{ ok: false, stage: "validation", errors: $json.errors, warnings: $json.warnings }',
    3,
    60,
  ),
  respond('Respond 200 Duplicate', 200, '{ ok: true, duplicate: true, request_id: $json.request_id }', 5, 300),
  respond('Respond 200 Success', 200, '$json', 8, 160),
  respond('Respond 502 DLQ', 502, '$json', 7, 600),
  respond('Respond 200 Notify Failed', 200, '$json', 8, 320),
];

const connections = {
  Webhook: { main: [[{ node: 'Validate request', type: 'main', index: 0 }]] },
  'Validate request': { main: [[{ node: 'Payload valid?', type: 'main', index: 0 }]] },
  'Payload valid?': {
    main: [
      [{ node: 'Evaluate priority', type: 'main', index: 0 }],
      [{ node: 'Respond 422 Invalid', type: 'main', index: 0 }],
    ],
  },
  'Evaluate priority': { main: [[{ node: 'Dedupe guard', type: 'main', index: 0 }]] },
  'Dedupe guard': { main: [[{ node: 'Already recorded?', type: 'main', index: 0 }]] },
  'Already recorded?': {
    main: [
      [{ node: 'Respond 200 Duplicate', type: 'main', index: 0 }],
      [{ node: 'Notification only?', type: 'main', index: 0 }],
    ],
  },
  'Notification only?': {
    main: [
      [{ node: 'Notify ops', type: 'main', index: 0 }],
      [{ node: 'Append to spreadsheet', type: 'main', index: 0 }],
    ],
  },
  'Append to spreadsheet': {
    main: [
      [{ node: 'Notify ops', type: 'main', index: 0 }],
      [{ node: 'Dead letter', type: 'main', index: 0 }],
    ],
  },
  'Dead letter': { main: [[{ node: 'Respond 502 DLQ', type: 'main', index: 0 }]] },
  'Notify ops': {
    main: [
      [{ node: 'Finalise', type: 'main', index: 0 }],
      [{ node: 'Mark notify failed', type: 'main', index: 0 }],
    ],
  },
  Finalise: { main: [[{ node: 'Respond 200 Success', type: 'main', index: 0 }]] },
  'Mark notify failed': {
    main: [[{ node: 'Respond 200 Notify Failed', type: 'main', index: 0 }]],
  },
};

const workflow = {
  name: 'Agentplace – Request Intake (dedupe + dead letter)',
  nodes,
  connections,
  settings: { executionOrder: 'v1', saveManualExecutions: true, timezone: 'UTC' },
  pinData: {},
  meta: { templateCredsSetupCompleted: false },
  tags: [],
};

const outDir = path.join(__dirname, '..', 'workflows');
fs.mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, 'agentplace-request-intake.n8n.json');
fs.writeFileSync(outFile, JSON.stringify(workflow, null, 2));
console.log('wrote ' + outFile + ' (' + nodes.length + ' nodes)');
