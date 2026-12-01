# Agentplace — Workflow Automation Specialist test task

Connecting an Agentplace agent to a spreadsheet, a notification, and a failure
path that doesn't lose requests.

**Result: no request is lost or duplicated.** Every delivery is keyed on
`request_id`; a repeat is a 200 no-op that echoes the original row, and a
spreadsheet outage is retried three times and then dead-lettered with the full
payload so it can be replayed.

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
| `docs/RESULTS.md` | Test results, actual output, and the limitations I found. |

There is a **plain-Node twin** of the n8n workflow because proving "no duplicates"
needs the failure cases to actually run. The n8n export needs a host, a Google
account and a Gmail account; that twin needs nothing but Node 18+.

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

## Not included

Signing up for Agentplace and building the Luna agent needs an account, so the
agent itself is the prompt + contract, not a live link.
