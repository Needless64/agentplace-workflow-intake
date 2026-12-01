'use strict';

/**
 * Failure-case tests for the intake workflow.
 * Run: node automation/test.js
 *
 * Each scenario boots a clean service with its own data directory, so the
 * numbers printed are the real contents of the spreadsheet / outbox / DLQ.
 *
 * Spreadsheet columns under test:
 *   request_id, customer_name, email, phone, service_category,
 *   description, preferred_date, priority, status, submitted_at
 */

const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { createService } = require('./server');

let failures = 0;
const report = [];

function check(name, scenario, expected, actual) {
  const pass = JSON.stringify(expected) === JSON.stringify(actual);
  if (!pass) failures += 1;
  report.push({ name, scenario, expected: JSON.stringify(expected), actual: JSON.stringify(actual), pass });
  console.log(
    `${pass ? 'PASS' : 'FAIL'}  ${scenario.padEnd(48)} expected ${JSON.stringify(
      expected,
    )}  actual ${JSON.stringify(actual)}`,
  );
}

async function boot() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentplace-'));
  const svc = createService({ dataDir });
  const port = await svc.listen(0);
  const base = `http://127.0.0.1:${port}`;

  const post = async (payload, headers = {}) => {
    const res = await fetch(`${base}/webhook/agentplace-intake`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(payload),
    });
    return { status: res.status, body: await res.json() };
  };

  const replay = async (headers = {}) => {
    const res = await fetch(`${base}/_replay`, { method: 'POST', headers });
    return { status: res.status, body: await res.json() };
  };

  return { svc, post, replay, inspect: svc.inspect, stop: svc.close };
}

const sample = {
  request_id: 'req-8f2a41',
  customer_name: 'Dana Whitfield',
  email: 'dana@northgate.test',
  phone: '+91 98765 43210',
  service_category: 'Build my AI agent',
  description: 'Dental clinic, needs booking, reminders and WhatsApp.',
  preferred_date: '2027-03-14',
  priority: 'high',
  status: 'new',
  submitted_at: '2026-03-02T09:15:00.000Z',
};

const withId = (n) => ({ ...sample, request_id: `req-batch-${n}` });

(async () => {
  // 1 — successful transfer -------------------------------------------------
  {
    const app = await boot();
    const res = await app.post(sample);
    const s = app.inspect();
    check('success', '1. successful transfer', [200, false, 1, 1, 0], [
      res.status,
      res.body.duplicate,
      s.rows.length,
      s.notifications.length,
      s.deadLetter.length,
    ]);
    check('success', '1b. request_id is the row key', sample.request_id, s.rows[0].request_id);
    check('success', '1c. original submitted_at preserved', sample.submitted_at, s.rows[0].submitted_at);
    check('success', '1d. row is the full 10-column shape', 10, Object.keys(s.rows[0]).length);
    check('success', '1e. spaced phone stored compact', '+919876543210', s.rows[0].phone);
    await app.stop();
  }

  // 2 — repeated submission, same request_id -------------------------------
  {
    const app = await boot();
    await app.post(sample);
    const res = await app.post(sample);
    const s = app.inspect();
    check('repeat', '2. repeated submission (same request_id)', [200, true, 1, 1], [
      res.status,
      res.body.duplicate,
      s.rows.length,
      s.notifications.length,
    ]);
    await app.stop();
  }

  // 3 — agent forgets the request_id, resends identical content ------------
  {
    const app = await boot();
    const { request_id, ...noId } = sample;
    await app.post(noId);
    const res = await app.post(noId);
    const s = app.inspect();
    check('repeat', '3. repeat with no request_id (content key)', [200, true, 1, 1], [
      res.status,
      res.body.duplicate,
      s.rows.length,
      s.notifications.length,
    ]);
    await app.stop();
  }

  // 4 — five simultaneous deliveries of the same request -------------------
  {
    const app = await boot();
    const burst = await Promise.all(Array.from({ length: 5 }, () => app.post(sample)));
    const s = app.inspect();
    check('race', '4. 5x concurrent, same request_id', [1, 1, 0], [
      s.rows.length,
      s.notifications.length,
      burst.filter((r) => r.status >= 500).length,
    ]);
    check('race', '4b. one winner, four deduped', [1, 4], [
      burst.filter((r) => r.body.duplicate === false).length,
      burst.filter((r) => r.body.duplicate === true).length,
    ]);
    await app.stop();
  }

  // 5 — receiving system down for every attempt ---------------------------
  {
    const app = await boot();
    const res = await app.post(sample, { 'x-test-receiving-error': 'always' });
    const s = app.inspect();
    check('error', '5. spreadsheet down (3 retries)', [502, 0, 0, 1], [
      res.status,
      s.rows.length,
      s.notifications.length,
      s.deadLetter.length,
    ]);
    check('error', '5b. dead letter records 3 attempts', 3, s.deadLetter[0].attempts);
    check('error', '5c. dead letter keeps the payload for replay', sample.request_id, s.deadLetter[0].payload.request_id);
    await app.stop();
  }

  // 6 — receiving system fails once, retry succeeds ------------------------
  {
    const app = await boot();
    const res = await app.post(sample, { 'x-test-receiving-error': 'once' });
    const s = app.inspect();
    check('error', '6. spreadsheet fails once -> retried', [200, 2, 1, 1], [
      res.status,
      res.body.append_attempts,
      s.rows.length,
      s.notifications.length,
    ]);
    await app.stop();
  }

  // 7 — recovery after the receiving system comes back --------------------
  {
    const app = await boot();
    const failed = await app.post(sample, { 'x-test-receiving-error': 'always' });
    const retried = await app.post(sample); // same request_id, system healthy again
    const s = app.inspect();
    check('error', '7. retry after outage succeeds', [502, 200, 1, 1], [
      failed.status,
      retried.status,
      s.rows.length,
      s.notifications.length,
    ]);
    await app.stop();
  }

  // 8 — blocking validation errors ---------------------------------------
  {
    const app = await boot();
    const { description, ...noDescription } = sample;
    const res = await app.post({ ...noDescription, email: 'not-an-email' });
    check('validation', '8. invalid payload rejected', [422, 2, 0], [
      res.status,
      res.body.errors.length,
      app.inspect().rows.length,
    ]);
    await app.stop();
  }

  // 9 — notification fails, row must survive and not duplicate ------------
  {
    const app = await boot();
    const first = await app.post(sample, { 'x-test-notify-error': 'once' });
    const afterFail = app.inspect();
    const retry = await app.post(sample);
    const afterRetry = app.inspect();
    check('notify', '9. notify fails -> row kept, flagged', [200, false, 1, 0], [
      first.status,
      first.body.notified,
      afterFail.rows.length,
      afterFail.notifications.length,
    ]);
    check('notify', '9b. retry re-sends notify only', [true, 1, 1], [
      retry.body.notified,
      afterRetry.rows.length,
      afterRetry.notifications.length,
    ]);
    await app.stop();
  }

  // 10 — non-JSON body ---------------------------------------------------
  {
    const app = await boot();
    const port = app.svc.server.address().port;
    const res = await fetch(`http://127.0.0.1:${port}/webhook/agentplace-intake`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{oops',
    });
    check('validation', '10. malformed JSON rejected', [400, 0], [res.status, app.inspect().rows.length]);
    await app.stop();
  }

  // 11 — soft field failures must not lose the request -------------------
  {
    const app = await boot();
    const res = await app.post({
      ...sample,
      phone: '',
      preferred_date: 'next tuesday',
      priority: 'IMMEDIATELY!!',
    });
    const s = app.inspect();
    check('partial', '11. bad soft fields still save the row', [200, 1, 0, 3], [
      res.status,
      s.rows.length,
      s.deadLetter.length,
      res.body.warnings.length,
    ]);
    check('partial', '11b. unreadable priority falls back to medium', ['medium', ''], [
      s.rows[0].priority,
      s.rows[0].preferred_date,
    ]);
    await app.stop();
  }

  // 12 — two systems down at the same time -------------------------------
  {
    const app = await boot();
    const res = await app.post(sample, {
      'x-test-receiving-error': 'always',
      'x-test-notify-error': 'always',
    });
    const s = app.inspect();
    check('stacked', '12. spreadsheet + mail both down', [502, 0, 0, 1], [
      res.status,
      s.rows.length,
      s.notifications.length,
      s.deadLetter.length,
    ]);
    await app.stop();
  }

  // 13 — every submission in a batch fails -------------------------------
  {
    const app = await boot();
    await Promise.all([0, 1, 2, 3].map((n) => app.post(withId(n), { 'x-test-receiving-error': 'always' })));
    const s = app.inspect();
    check('batch', '13. 4 failed submissions all dead-lettered', [0, 0, 4], [
      s.rows.length,
      s.notifications.length,
      s.deadLetter.length,
    ]);
    await app.stop();
  }

  // 14 — mixed batch: good requests must not ride on the bad ones --------
  {
    const app = await boot();
    const results = await Promise.all([
      app.post(withId(0)),
      app.post({ ...withId(1), email: 'nope' }),
      app.post(withId(2)),
      app.post({ ...withId(3), customer_name: '' }),
      app.post(withId(4)),
      app.post({ ...withId(5), description: '' }),
    ]);
    const s = app.inspect();
    check('batch', '14. mixed batch: 3 saved, 3 rejected', [3, 3, 3], [
      results.filter((r) => r.status === 200).length,
      results.filter((r) => r.status === 422).length,
      s.rows.length,
    ]);
    await app.stop();
  }

  // 15 — replay the dead letter after the outage ------------------------
  {
    const app = await boot();
    const failed = await app.post(sample, { 'x-test-receiving-error': 'always' });
    const first = await app.replay();
    const afterFirst = app.inspect();
    const second = await app.replay();
    const afterSecond = app.inspect();
    check('replay', '15. replay recovers the dead letter', [502, 1, 1, 0], [
      failed.status,
      first.body.recovered,
      afterFirst.rows.length,
      afterFirst.deadLetter.length,
    ]);
    check('replay', '15b. replay also sends the notification', [1, 1], [
      afterFirst.notifications.length,
      afterFirst.rows.length,
    ]);
    check('replay', '15c. second replay is a no-op (no duplicate)', [0, 1, 1], [
      second.body.recovered,
      afterSecond.rows.length,
      afterSecond.notifications.length,
    ]);
    await app.stop();
  }

  // 16 — stacked: row saved, notification keeps failing, then recovers ---
  {
    const app = await boot();
    const first = await app.post(sample, { 'x-test-notify-error': 'always' });
    const stillBroken = await app.replay({ 'x-test-notify-error': 'always' });
    const recovered = await app.replay();
    const s = app.inspect();
    check('stacked', '16. notify down -> replay retries quietly', [200, false, 1], [
      first.status,
      first.body.notified,
      s.rows.length,
    ]);
    check('stacked', '16b. replay while still broken keeps it pending', 1, stillBroken.body.notifications_still_failing);
    check('stacked', '16c. replay after recovery sends exactly once', [1, 1, 0], [
      recovered.body.notifications_sent,
      s.notifications.length,
      s.deadLetter.length,
    ]);
    await app.stop();
  }

  // 17 — replay while the receiving system is still down ----------------
  {
    const app = await boot();
    await app.post(sample, { 'x-test-receiving-error': 'always' });
    const stuck = await app.replay({ 'x-test-receiving-error': 'always' });
    const s = app.inspect();
    check('replay', '17. replay during outage keeps the entry', [0, 1, 0], [
      stuck.body.recovered,
      s.deadLetter.length,
      s.rows.length,
    ]);
    await app.stop();
  }

  // 18-21 — priority evaluation ------------------------------------------
  {
    const app = await boot();
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);

    // The dropdown said low; the text says emergency.
    const escalated = await app.post({
      ...withId(0),
      priority: 'low',
      description: 'Agent is down and no bookings are coming through.',
    });
    // The customer chose urgent; the text is calm. Do not argue.
    const kept = await app.post({
      ...withId(1),
      priority: 'urgent',
      description: 'No rush at all, whenever suits you.',
    });
    // Nothing said, but the date is tomorrow.
    const dated = await app.post({
      ...withId(2),
      priority: 'low',
      description: 'Standard setup please.',
      preferred_date: tomorrow,
    });
    // Alias: the form sends "asap" instead of "urgent".
    const aliased = await app.post({
      ...withId(3),
      priority: 'asap',
      description: 'Booking emails and reminders.',
      preferred_date: '2027-01-20',
    });

    check('priority', '18. declared low + agent down -> urgent', ['low', 'urgent'], [
      escalated.body.row.priority_raw,
      escalated.body.row.priority,
    ]);
    check('priority', '18b. the escalation is explained', true, /agent is down/.test(escalated.body.row.priority_reason));
    check('priority', '19. declared urgent is never downgraded', 'urgent', kept.body.row.priority);
    check('priority', '20. requested tomorrow escalates to high', 'high', dated.body.row.priority);
    check('priority', '21. "asap" maps onto urgent', 'urgent', aliased.body.row.priority);
    check('priority', '21b. every result is on the four-step scale', true, [
      escalated, kept, dated, aliased,
    ].every((r) => ['low', 'medium', 'high', 'urgent'].includes(r.body.row.priority)));
    await app.stop();
  }

  // 22 — no signals at all ----------------------------------------------
  {
    const app = await boot();
    const res = await app.post({
      ...withId(9),
      priority: '',
      description: 'Booking emails, nothing special.',
      preferred_date: '2027-01-20',
    });
    check('priority', '22. no signals -> medium by default', ['medium', 'no urgency signals - default'], [
      res.body.row.priority,
      res.body.row.priority_reason,
    ]);
    await app.stop();
  }

  const csv = path.join(__dirname, 'data', 'test-results.csv');
  fs.mkdirSync(path.dirname(csv), { recursive: true });
  fs.writeFileSync(
    csv,
    'case,scenario,expected,actual,status\n' +
      report
        .map((r) =>
          [r.name, r.scenario, r.expected, r.actual, r.pass ? 'PASS' : 'FAIL']
            .map((v) => `"${String(v).replace(/"/g, '""')}"`)
            .join(','),
        )
        .join('\n') +
      '\n',
  );

  console.log(`\n${report.length - failures}/${report.length} checks passed — csv: ${csv}`);
  process.exit(failures === 0 ? 0 : 1);
})();
