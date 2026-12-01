# Agentplace — Workflow Automation Specialist test task

Connecting an Agentplace agent to a spreadsheet, a notification, and a failure
path that doesn't lose requests.

**Result: no request is lost or duplicated** in the workflow under test. Every
delivery is keyed on `request_id`; a repeat is a 200 no-op that echoes the
original row, and a spreadsheet outage is retried three times and then
dead-lettered with the full payload so it can be replayed. The hosted n8n
instance still answers with an older flow, so that guarantee starts when the
export is imported — see [Limitations](#limitations).

```
agent (Luna) -> webhook -> validate -> evaluate priority -> dedupe guard -> spreadsheet -> notify -> 200
                                                                  |               |            |
                                                         duplicate: 200    3 fails: DLQ   failed: row kept,
                                                         no row, no notify  + 502, no row  notify retried later
```

---

## What's in the box

| Path | What it is |
| --- | --- |
| `workflows/agentplace-request-intake.n8n.json` | The automation, importable into n8n (17 nodes). |
| `agent/system-prompt.md` | The Luna prompt + the JSON contract the webhook expects. |
| `automation/server.js` | The same graph in plain Node, so the failure cases can be executed here. |
| `automation/test.js` | 22 scenarios / 37 checks: success, repeat, concurrency, outage, stacked failures, replay, bad payload, priority evaluation. |
| `automation/validate-workflow.js` | Structural checks on the n8n export. |
| `pages/` | The Cloudflare Pages deployment: static form plus `/api/intake` and `/config` Functions. |
| `automation/build-pages.js` | Copies `form.html` into `pages/public/index.html` for deployment. |
| `automation/mcp-client.js` | Optional: talks to the n8n MCP endpoint over OAuth. Not needed to run anything here. |
| `docs/RESULTS.md` | Test results, actual output, and the full limitations table. |
| Live agent | https://zaww5semx5vs.run.agentplace.io — the Agentplace build of the Luna intake agent. |

There is a **plain-Node twin** of the n8n workflow because proving "no duplicates"
needs the failure cases to actually run. The n8n export needs a host, a Google
account and a Gmail account; that twin needs nothing but Node 18+.

---

## The Agentplace side

**Live agent:** https://zaww5semx5vs.run.agentplace.io

Luna is the intake agent. It asks for name, phone, email, service category, a
description of the business, a preferred start date and a priority — one question
at a time — reads the email back, then calls `submit_request` once. Every
conversational request gets one `request_id`, reused on retries, which is the
detail that makes dedupe work.

The agent and the deployed form are two entry points into the same pipeline.
Both POST the same ten-column JSON to the same webhook and both get the same
verdict. The form exists so the automation can be exercised without the agent,
and so the failure cases are reproducible.

`agent/system-prompt.md` is the persona plus the exact JSON contract; the
`submit_request` tool's URL is configured in Agentplace and is not in this repo.

---

## Run the automation in 2 minutes

```bash
node automation/server.js
# form:           http://127.0.0.1:5678/
# intake webhook listening on http://127.0.0.1:5678/webhook/agentplace-intake
```

The form at `/` posts all ten columns to the webhook and prints the verdict, the
evaluated priority, warnings and the raw JSON. The phone field takes a country code
from a picker (India `+91` by default) and stores one compact `phone` value with no
spaces (`+919876543210`), so the sheet still has exactly ten columns and diallers
never see `+91 98765 43210`. Two checkboxes make the receiving spreadsheet
or the notification service fail on demand; **Resend same request_id** is the
duplicate test and **Run replay sweep** recovers dead-lettered work.

Send a request:

```bash
curl -s -X POST http://127.0.0.1:5678/webhook/agentplace-intake \
  -H 'content-type: application/json' \
  -d '{"request_id":"8c1e55a4-2f30-4d37-9a12-7b0f6e1d4a55","customer_name":"Priya Raman","email":"priya.raman@example.com","phone":"+91 98765 43210","service_category":"Build my AI agent","description":"Dental clinic in Pune, needs booking and reminders.","preferred_date":"2027-03-14","priority":"high","status":"new","submitted_at":"2026-03-02T09:15:00.000Z"}'
```

Send it again — `duplicate: true`, and the spreadsheet still has one row.

Reproduce a receiving-system failure (test hook, not a production feature):

```bash
curl -s -X POST http://127.0.0.1:5678/webhook/agentplace-intake \
  -H 'content-type: application/json' -H 'x-test-receiving-error: always' \
  -d '{"request_id":"b0d9c7e2-51aa-4d0f-8c33-6e2f1a9b7c40","customer_name":"Marco Reyes","email":"marco@northgate.test","phone":"+91 90000 11111","service_category":"Website to agent migration","description":"Agent is down, our site needs the migration this week.","preferred_date":"2027-03-20","priority":"urgent","status":"new","submitted_at":"2026-03-02T09:20:00.000Z"}'
# 502 after 3 attempts, one dead-letter entry, zero rows, zero notifications
```

Inspect what was written: `curl -s http://127.0.0.1:5678/_inspect`

Recover everything that was queued while a system was down:

```bash
curl -s -X POST http://127.0.0.1:5678/_replay
# {"dead_letter_entries":1,"recovered":1,"still_failing":0,...}
```

The replay goes through the normal dedupe path, so running it twice never
creates a second row. It also retries any row whose notification failed.

Run the whole suite: `node automation/test.js`

---

## Deployed form (Cloudflare Pages)

**Live:** https://agentplace-intake.pages.dev

The page is static. `/api/intake` is a Pages Function that forwards the JSON body
to the n8n webhook in `REMOTE_WEBHOOK_URL`, so the browser is same-origin, the
webhook path never appears in page source, and there is no CORS. A second Function,
`/config`, tells the form it is in production mode; the failure toggles and the
replay/inspect buttons are hidden there because those exist only in the local demo.

Redeploy after editing `automation/form.html`:

```bash
node automation/build-pages.js
cd pages && wrangler pages deploy public --project-name agentplace-intake --branch main
```

The repo ships `REMOTE_WEBHOOK_URL = "REPLACE_WITH_N8N_WEBHOOK_URL"` on purpose. Set the
real value as an encrypted secret on the Pages project before deploying — a webhook
URL in a repo is a write endpoint for anyone who can read it.

Local preview of exactly what is uploaded:

```bash
cd pages && wrangler pages dev public --port 8788
```

`pages/wrangler.toml` owns the project name and the runtime var. `pages/public/index.html`
is generated — edit `automation/form.html`, never the generated copy.

---

## Setup guide — the n8n workflow

For a builder setting this up for a customer. ~10 minutes.

**1. Spreadsheet.** Create a sheet with this header row, tab named `requests`:

```
request_id | customer_name | email | phone | service_category | description | preferred_date | priority | status | submitted_at
```

`request_id` is the dedupe key. Don't reorder or edit that column afterwards.
The header is a contract: renaming a column silently writes into the wrong field.

**2. Import.** n8n → Workflows → Import from File →
`workflows/agentplace-request-intake.n8n.json`.

**3. Credentials.** Open **Append to spreadsheet** → select your Google Sheets
credential → paste the spreadsheet ID over `REPLACE_WITH_SPREADSHEET_ID`.
Open **Notify ops** → select a Gmail credential → change `ops@example.com`.
*(No credentials are embedded in the export — that's deliberate.)*

**4. Activate**, and copy the production webhook URL
(`https://<host>/webhook/agentplace-intake`).

**5. Point the agent at it.** Build the agent in Agentplace with the prompt in
`agent/system-prompt.md`, and register `submit_request` with that URL. Make sure
the agent sends a **new UUID per request and reuses it on retries** — that single
detail is what prevents duplicates.

**6. Verify before handing over.** Run these three by hand and check the sheet
after each:

| Check | Do | Expect |
| --- | --- | --- |
| success | one POST | 1 row with all 10 columns, 1 email |
| repeat | POST the identical body | 200 `duplicate: true`, still 1 row, still 1 email |
| receiving error | revoke the Sheets credential, POST | 502, 0 rows, 1 dead-letter entry, then restore and replay → 1 row |

**7. Schedule the replay.** Point a cron trigger at `POST /_replay` (or wrap the
same sweep in a second n8n workflow). Without it, a dead-lettered request waits
for a human — recovery is automatic only in the sense that it is safe to repeat.

### Design decisions, and why

- **Dedupe before write, not after.** The guard runs on `request_id` before the
  spreadsheet is touched, and the lock is taken before the first external call,
  so a slow Sheets response can't let a second copy through.
- **Two tiers of validation.** Missing name, email, category or description is a
  `422` and nothing is written. A bad phone number, an unparseable preferred
  date or an unknown priority is coerced and returned in `warnings`, because
  losing a real customer over a bad dropdown is the worse outcome.
- **Priority is evaluated, not trusted.** Low < medium < high < urgent. The
  dropdown is one input; the wording of the description and the requested date
  are the other. A customer who picks "low" and then writes "agent is down" is
  scored `urgent`, with the reason carried alongside the row. An explicit choice
  is never downgraded.
- **Row first, notification second.** If the email fails, the data is already
  safe. The row is flagged `row_written_notify_failed` and a retry re-sends only
  the notification.
- **Notify only after the row lands.** A 502 sends no notification, because
  telling ops about a request that doesn't exist is worse than silence.
- **Fail loudly.** The webhook returns 502, not 200, when nothing was saved — so
  the agent can tell the customer to try again instead of claiming success.
- **Dead letter with the original `request_id`.** Replay is safe by construction.

Known gaps — the concurrency and retry holes in the Sheets variant — are listed
in `docs/RESULTS.md` under Limitations, with the Postgres fix that closes them.

---

## Limitations

This is a working submission, not a finished product. The full table (impact and
fix per item) is in `docs/RESULTS.md`. The ones that matter most:

- **The live n8n instance is not running this export yet.** It currently
  answers with an older flow: the same `request_id` twice returns
  `duplicate: false` and sends a second email. Dedupe starts working when
  `workflows/agentplace-request-intake.n8n.json` is imported and activated.
- **The webhook is public and unauthenticated.** The Pages proxy keeps the path
  out of page source, but anyone who learns the URL can POST. There is no API
  key, rate limit or origin check.
- **The chain is synchronous.** Browser → Pages Function (20 s abort) → n8n
  (~100 s timeout) → Sheets + Gmail. A slow Sheets call can return 504 to the
  customer while the row still lands.
- **No queue at the edge.** If the Function or tab dies after forwarding, nothing
  retries automatically. At-least-once delivery relies on the caller reusing
  `request_id`.
- **Failure hooks are local only.** `x-test-receiving-error` and
  `x-test-notify-error` are dropped by the proxy, so outages cannot be triggered
  from the deployed form.
- **Config is split.** The repo ships a placeholder for `REMOTE_WEBHOOK_URL`; the
  real value lives on the Pages project. Deploying the repo as-is returns 500
  `config` from `/api/intake` until the variable is set.
- **No edge observability.** 5xx at Pages is not logged or alerted, and dead
  letters are invisible to the customer and to the ops inbox.
- **State is per-instance.** The Node twin's lock is a file; the n8n export uses
  its own execution data. Two concurrent workers need a shared store — the
  Postgres variant in `docs/RESULTS.md` is the fix.
- **Sheets append is not transactional.** A timeout can write the row and still
  report failure; the dead letter keeps the full payload and replay is
  idempotent on `request_id`, so the result is one row, never zero.
- **PII is plaintext.** Name, email, phone and free text land unencrypted in a
  sheet and an email. Gmail quota and token revocation fail silently.
- **Priority is keyword rules, not language understanding**, and the live probe
  verified the Gmail side only — no sheet row was confirmed from the hosted
  instance.

---

## Not included

The Agentplace account, the Google Sheets and Gmail credentials, and the imported
n8n workflow itself. The agent is live at the URL above, but its `submit_request`
tool has to be pointed at the imported webhook once that workflow exists.
