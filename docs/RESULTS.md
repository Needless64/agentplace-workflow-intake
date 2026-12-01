# Test results — Agentplace intake workflow

Everything below was produced by running the files in this folder on Node 22.
Nothing here is aspirational: every "actual" value is copied from a real run.

Reproduce:

```bash
node automation/test.js              # 22 scenarios, 37 checks
node automation/validate-workflow.js # 7 structural checks on the n8n export
```

The spreadsheet the workflow writes to has these columns:

```
request_id | customer_name | email | phone | service_category | description | preferred_date | priority | status | submitted_at
```

---

## The three required tests

### 1. Successful transfer

The agent submits once. One row, one notification, no dead letter.

```
HTTP 200
{
  "ok": true,
  "duplicate": false,
  "request_id": "8c1e55a4-2f30-4d37-9a12-7b0f6e1d4a55",
  "row": {
    "request_id": "8c1e55a4-2f30-4d37-9a12-7b0f6e1d4a55",
    "customer_name": "Priya Raman",
    "email": "priya.raman@example.com",
    "phone": "+919876543210",
    "service_category": "Build my AI agent",
    "description": "Dental clinic in Pune, needs booking and reminders.",
    "preferred_date": "2026-03-14",
    "priority": "high",
    "status": "new",
    "submitted_at": "2026-03-02T09:15:00.000Z"
  },
  "notified": true,
  "append_attempts": 1,
  "warnings": []
}
```

| | result |
| --- | --- |
| spreadsheet rows | 1 |
| notifications | 1 |
| dead-letter entries | 0 |
| `append_attempts` | 1 |
| row keyed on | `request_id` from the agent |
| `submitted_at` | the customer's timestamp, not the time the webhook ran |

`status` is written by the workflow and is never taken from the caller.

### 2. Repeated submission

Same `request_id` again. **200 with `duplicate: true`**, no new row, no second
notification, and the original row is echoed back so the agent can still answer
the customer without pretending it was a new request.

```
first  -> 200 {"duplicate": false, "notified": true}
repeat -> 200 {"duplicate": true,  "notified": true,
               "note": "Already recorded. No new row, no second notification."}
```

Also covered:

- a repeat with **no** `request_id` (deduped on a SHA-256 of
  `email|service_category|description|preferred_date`);
- **five simultaneous deliveries** of the same request — exactly one row, one
  notification, four deduped, zero 5xx.

```
PASS  4. 5x concurrent, same request_id    expected [1,1,0]  actual [1,1,0]
PASS  4b. one winner, four deduped         expected [1,4]    actual [1,4]
```

### 3. Error in the receiving system

The spreadsheet rejects every attempt. The workflow retries 3 times with
backoff plus jitter, then stops. **No row, no notification** (there is nothing to
notify about), and one dead-letter entry carrying the full original payload and
the same `request_id`:

```
HTTP 502
{
  "ok": false,
  "stage": "receiving_system",
  "request_id": "b0d9c7e2-51aa-4d0f-8c33-6e2f1a9b7c40",
  "attempts": 3,
  "dead_letter": true,
  "note": "Not saved. Queued in the dead-letter file; retry with the same request_id."
}
```

The dead-letter record:

```json
{"request_id":"b0d9c7e2-51aa-4d0f-8c33-6e2f1a9b7c40","stage":"spreadsheet_append",
 "error":"Spreadsheet API responded 503 Service Unavailable","attempts":3,
 "at":"2026-12-01T19:22:27.894Z","payload":{ "...full original request..." }}
```

When the system comes back, the sweep recovers it:

```
POST /_replay -> 200 {"dead_letter_entries":1,"recovered":1,"still_failing":0}
rows: 2   notifications: 2   dead letter: 0

POST /_replay -> 200 {"dead_letter_entries":0,"recovered":0,"still_failing":0}
rows: 2   notifications: 2          <- second sweep is a no-op, no duplicate
```

If the spreadsheet fails only once, the retry wins inside the same request
(`append_attempts: 2`, one row, one notification).

---

## Failures that come in bunches

A single failing request is the easy case. These are the combinations that
actually lose data if the design is wrong.

| Situation | What happens | Result |
| --- | --- | --- |
| Spreadsheet **and** mail provider both down | Append is attempted first; it fails; nothing is notified because nothing was saved | `502`, 0 rows, 0 notifications, 1 dead letter |
| A batch of 4 submissions, spreadsheet down for all | Each request fails independently and is dead-lettered on its own `request_id` | 0 rows, 0 notifications, **4** dead-letter entries |
| Mixed batch of 6, three with blocking errors | Validation rejects only the bad three; good ones continue | 3 saved, 3 × `422`, 3 rows |
| Bad `phone` / `priority` / `preferred_date` | Coerced to a safe value, request still saved, caller gets `warnings` | `200`, 1 row, 0 dead letters, 3 warnings |
| Row saved, notification keeps failing | Row is never rolled back; state is `row_written_notify_failed` | `200 notified:false` — response is honest |
| That same request replayed while mail is still down | Notification retried, fails again, stays pending | `notifications_still_failing: 1` |
| …then replayed after mail recovers | Notification sent **exactly once**, no second row | 1 row, 1 notification, 0 dead letters |
| Replay while the spreadsheet is still down | Entry is re-queued, not dropped | `recovered: 0`, dead letter still 1 |
| Five concurrent copies while the system is healthy | Mutex serialises them; second sees `done` | 1 row, 4 × duplicate |

### Why the two-tier validation exists

`customer_name`, `email`, `service_category` and `description` are blocking —
without them there is no request to act on, so the caller gets `422` and nothing
is written.

`phone`, `preferred_date`, `priority` and `submitted_at` are **not** blocking.
A form that sends `"IMMEDIATELY!!"` or omits a phone number must not cost the
business a customer, so the value is coerced (a bad date becomes empty) and the
problem is returned in `warnings`. Dropping a real lead over a bad dropdown is a
worse failure than the bad field. A usable number is rewritten to country code plus
digits (`+919876543210`), so the spaces, dashes and brackets people type never reach
the spreadsheet or a dialler.

---

## Priority evaluation

A dedicated node scores every request on `low < medium < high < urgent`. Two
inputs are evaluated independently and the **higher** one wins:

1. what the customer declared, with aliases mapped (`normal` → `medium`,
   `asap` → `urgent`, `minor` → `low`);
2. what the text and the requested date imply — `outage`, `not working`,
   `broken`, `data loss`, `locked out` and friends force `urgent`; `today`,
   `deadline`, `demo`, `launch`, `blocked` force `high`; a date within 2 days
   forces `high`, and today or a past date forces `urgent`.

An explicit choice is **never downgraded** — arguing a customer out of their own
urgency is not this workflow's job. The decision and its reason travel with the
row, and into the notification:

```
declared low  + "Agent is down and no bookings are coming through."
  -> urgent   (description mentions "agent is down" (declared low))

declared ""   + requested tomorrow
  -> high     (requested within 1 day)

declared urgent + "No rush at all, whenever suits you."
  -> urgent   (as declared by the customer)
```

`priority_raw` and `priority_reason` are carried alongside the row so ops can
see both what was asked for and why they got what they got. Neither is a
spreadsheet column.

---

## Full matrix

```
PASS  1. successful transfer                        [200,false,1,1,0]
PASS  1b. request_id is the row key                 "req-8f2a41"
PASS  1c. original submitted_at preserved           "2026-03-02T09:15:00.000Z"
PASS  1d. row is the full 10-column shape           10
PASS  2. repeated submission (same request_id)      [200,true,1,1]
PASS  3. repeat with no request_id (content key)    [200,true,1,1]
PASS  4. 5x concurrent, same request_id             [1,1,0]
PASS  4b. one winner, four deduped                  [1,4]
PASS  5. spreadsheet down (3 retries)               [502,0,0,1]
PASS  5b. dead letter records 3 attempts            3
PASS  5c. dead letter keeps the payload for replay  "req-8f2a41"
PASS  6. spreadsheet fails once -> retried          [200,2,1,1]
PASS  7. retry after outage succeeds                [502,200,1,1]
PASS  8. invalid payload rejected                   [422,2,0]
PASS  9. notify fails -> row kept, flagged          [200,false,1,0]
PASS  9b. retry re-sends notify only                [true,1,1]
PASS  10. malformed JSON rejected                   [400,0]
PASS  11. bad soft fields still save the row        [200,1,0,3]
PASS  11b. unreadable priority falls back to medium ["medium",""]
PASS  12. spreadsheet + mail both down              [502,0,0,1]
PASS  13. 4 failed submissions all dead-lettered    [0,0,4]
PASS  14. mixed batch: 3 saved, 3 rejected          [3,3,3]
PASS  15. replay recovers the dead letter           [502,1,1,0]
PASS  15b. replay also sends the notification       [1,1]
PASS  15c. second replay is a no-op (no duplicate)  [0,1,1]
PASS  16. notify down -> replay retries quietly     [200,false,1]
PASS  16b. replay while still broken keeps pending  1
PASS  16c. replay after recovery sends exactly once [1,1,0]
PASS  17. replay during outage keeps the entry      [0,1,0]
PASS  18. declared low + agent down -> urgent       ["low","urgent"]
PASS  18b. the escalation is explained              true
PASS  19. declared urgent is never downgraded       "urgent"
PASS  20. requested tomorrow escalates to high      "high"
PASS  21. "asap" maps onto urgent                   "urgent"
PASS  21b. every result is on the four-step scale   true
PASS  22. no signals -> medium by default           ["medium","no urgency signals - default"]

37/37 checks passed
```

Tuple columns are `[http, duplicate, rows, notifications, ...]`; the column order
is stated per row above.

---

## What the files contain after the demo

Five POSTs: one success, one exact repeat, one into a dead spreadsheet, and two
priority cases. Result is four rows — the repeat wrote nothing — and four
notifications after the dead letter was replayed.

```csv
request_id,customer_name,email,phone,service_category,description,preferred_date,priority,status,submitted_at
8c1e55a4-2f30-4d37-9a12-7b0f6e1d4a55,Priya Raman,priya.raman@example.com,+919876543210,Build my AI agent,"Dental clinic in Pune, needs booking and reminders.",2027-03-14,high,new,2026-03-02T09:15:00.000Z
c4a7d1f0-2b59-4e83-9d61-5f3a8c02b7e1,Priya Nair,priya@northgate.test,+919000011111,Support & follow-ups,"Agent is down and no bookings are coming through.",2027-03-25,urgent,new,2026-03-02T10:00:00.000Z
d9e2b6c1-7f04-4a3e-b825-1c6d4e9f8a33,Tom Baker,tom@northgate.test,+919000033333,Bookings & payments,"Calendar and payment links, demo next week.",2027-03-16,high,new,2026-03-02T10:05:00.000Z
b0d9c7e2-51aa-4d0f-8c33-6e2f1a9b7c40,Marco Reyes,marco@northgate.test,+919000022222,Website to agent migration,"Agent is down, studio needs the migration urgently.",2027-03-20,urgent,new,2026-03-02T09:20:00.000Z
```

Note rows 2, 3 and 4: `urgent`, `high`, `urgent`. Only row 4 had anything close
to that declared (it said `low`); the other two declared `low` and nothing at
all. The escalation is the priority node's work, and row 4 is the dead-lettered
request writing correctly on its replay.

`notifications.jsonl` — one line per row, e.g.:

```json
{"to":"ops@example.com","subject":"[high] Build my AI agent request [8c1e55a4-2f30-4d37-9a12-7b0f6e1d4a55]","body":"Priya Raman <priya.raman@example.com> +91 98765 43210\nService: Build my AI agent\nPreferred date: 2027-03-14\nPriority: high\n\nDental clinic in Pune, needs booking and reminders.","request_id":"8c1e55a4-2f30-4d37-9a12-7b0f6e1d4a55","sent_at":"2026-12-01T19:41:20.576Z"}
```

`dead-letter.jsonl` — one entry for the request whose spreadsheet write failed,
then zero after `POST /_replay` recovered it.

---

## Limitations

Ranked by how much damage they could do. Nothing here is hidden to make the
result look cleaner.

| # | Limitation | What it costs | Fix |
| --- | --- | --- | --- |
| 1 | **The n8n export has not been imported into a live instance.** I built and structurally validated it (7 checks: node integrity, connection targets, branch counts, terminal paths, reachability, no embedded credentials), but there was no n8n host or Google/Gmail credentials in this environment. | Import-time issues (node version drift, Sheets column mapping quirks) are unproven. Every behavioural result above comes from the plain-Node twin, which implements the same graph. | Import it, run the three checks in README §7, re-export. |
| 2 | **Dedupe lives in memory, not in the spreadsheet.** The lock is a keyed object plus a mutex in one process. | Two instances of this workflow running in parallel (two n8n environments, or n8n + the twin pointed at the same sheet) can both write the same `request_id`. | Move the lock to a real store with a unique constraint: Postgres `INSERT ... ON CONFLICT DO NOTHING`, Redis `SET NX`, or a Data Table with a unique index. |
| 3 | **Google Sheets cannot enforce uniqueness.** There is no unique index on a sheet. Append is a blind insert. | Nothing at the destination stops a duplicate if the guard is bypassed. | Treat the sheet as a report, not the source of truth. Keep the id table in a database and mirror to the sheet. |
| 4 | **`retryOnFail` can double-append after a timeout.** n8n's node retry re-runs the append if the response is lost, and the append is not idempotent. | A rare duplicate row when Google accepts the write but the reply times out. | Check for the `request_id` before appending, or write through an endpoint you control that is idempotent. |
| 5 | **A crash between the append and the state save leaves a stale `in_flight` record.** | That `request_id` is answered `409` until `STALE_IN_FLIGHT_MS` (60s) expires, then it is retried. | Add a sweeper that clears stale `in_flight` entries on a schedule. |
| 6 | **The content fingerprint merges genuinely different requests.** No `request_id` + same person + same service + same wording + same preferred date = one row. | A real second request disappears. | Always send a UUID; the fingerprint only limits the damage when the agent forgets. |
| 7 | **Recovery is manual.** `/_replay` must be called — by a cron job or a person — after an outage. | Requests sit in the dead letter until someone sweeps. | Schedule the sweep every few minutes; alert if the dead-letter file is non-empty for more than N minutes. |
| 8 | **The webhook is synchronous.** The agent waits for the spreadsheet and the mail call. | n8n Cloud times out long executions (~100s); a slow Sheets API can fail the agent's tool call even though the row lands. | Respond immediately, queue the work, notify out of band. |
| 9 | **Priority evaluation is keyword rules, not language understanding.** It matches a fixed list of signals against the description and `service_category`, so "nobody is getting our booking emails" scores `medium` while "agent is down" scores `urgent`. It also cannot read tone. | Mis-ranked work: a real emergency queued behind routine requests. | Treat the score as a first pass an ops lead can override; add an LLM classification step with this scale as its vocabulary, or a keyword list tuned from real requests. |
| 10 | **Validation is shallow.** The email regex does not prove the mailbox exists; there is no spam/honeypot check and no rate limiting. | Junk rows, or a valid-looking address that bounces. | Email verification provider; per-IP rate limit; honeypot field on the form. |
| 11 | **No PII handling.** Name, email, phone and free text land in a sheet and in an email, unencrypted, with the organisation's default sharing. | A sheet link is a data breach; free text can contain anything the customer typed. | Restrict sheet access, retention policy, redaction, and a lawful basis for storing it. |
| 12 | **Dead-letter and state files grow without bound.** Nothing rotates them. | Slow startup and unbounded disk use over months. | Archive to object storage, prune by age. |
| 13 | **No notification retry beyond two attempts in the same request.** Gmail quota (500 recipients/day on consumer accounts) or a revoked token will fail repeatedly. | Rows exist with `notified: false` for as long as nobody sweeps. | The replay sweep covers it, but it must be scheduled (#7). |

### Limitations of the connection itself

These are about the link between the automation and Google, not the workflow
logic.

- **OAuth credentials expire and get revoked silently.** A password change, an
  admin policy, or a 7-day refresh-token expiry on an unverified app breaks the
  Sheets and Gmail nodes with no signal to the customer, who has already been
  told their request was received. Health-check the credential on a schedule.
- **Sheets quota is per user, per minute** (roughly 60 read + 60 write). A
  marketing spike or a burst of resubmissions can return `429`; the retry
  absorbs it, but a sustained burst will dead-letter.
- **The sheet header is a contract with no enforcement.** Renaming or reordering
  a column silently writes data into the wrong field. The mapping must be
  re-checked after any edit to the sheet.
- **`status` is only written once.** The row is appended with `status: new` and
  never updated, so the sheet cannot show that a notification failed. The truth
  lives in the workflow's state, which the ops team does not see.
- **Gmail is not an alerting system.** A mail that lands in spam, or an inbox
  nobody watches, is a lost request that looks delivered.
- **The n8n MCP endpoint (`https://<your-n8n-host>/mcp-server/http`) is
  OAuth-protected.** It answered `401 Unauthorized` without a bearer token and
  advertises dynamic client registration, so importing the workflow over MCP
  needs an interactive authorization grant that was not completed here. Nothing
  in this submission depends on it.

### Not verified at all

- Import of `workflows/agentplace-request-intake.n8n.json` into a running n8n.
- Any real call to Google Sheets or Gmail.
- Behaviour across multiple n8n worker processes.
- Load: all numbers come from single requests and batches of six, not thousands.

---

## What I would do with another hour

1. Move the idempotency record to Postgres with a unique constraint on
   `request_id`, and make the sheet a mirror.
2. Schedule the replay sweep as a second workflow, with an alert on a non-empty
   dead letter.
3. Respond to the webhook immediately and do the append asynchronously, so the
   agent never blocks on Google.
