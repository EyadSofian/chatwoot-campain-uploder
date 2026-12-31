# Chatwoot Campaign Uploader

Dashboard app for Chatwoot self-hosted that can:

- Import or update contacts from CSV.
- Add contact custom attributes.
- Create labels and add contacts without removing existing labels.
- Sync WhatsApp inboxes from Chatwoot.
- Sync WhatsApp templates through Chatwoot.
- Send WhatsApp template campaigns through Chatwoot API in safe test mode, so the campaign message appears in the conversation.
- Send campaigns unassigned, then route the first customer reply to a fixed Team or to a Team selected by ordered Label/Custom Attribute rules.
- Run contact uploads and WhatsApp sends as server-side background jobs, with uploads separated from send queues.
- Search saved campaign jobs by label/campaign name, operator, status, or template name.
- Schedule a WhatsApp send job to start automatically at a later time.

## Railway

Use these settings:

```bash
Build Command: npm install
Start Command: npm start
```

Required environment variable:

```bash
CHATWOOT_URL=https://chat.engosoft.com
CHATWOOT_API_TOKEN=your_administrator_access_token
ALLOWED_EMAILS=first@example.com,second@example.com
```

The token must belong to a Chatwoot user with the **Administrator** role on the account
you upload to. Chatwoot lets any member list labels, but only administrators create them,
so an agent token fails every upload with
`401 {"error":"You are not authorized to do this action"}` before a single contact is
processed.

The browser never holds this token: the UI has no token field, and `/api/v1/*` requests
are proxied through the server, which strips any client-supplied credential and injects
`CHATWOOT_API_TOKEN` itself. Access is therefore limited to the users in `ALLOWED_EMAILS`
(see [Access control](#access-control)).

Optional:

```bash
PORT=3000
CAMPAIGN_MARKER_TTL_SECONDS=2592000
CAMPAIGN_PENDING_MARKER_TTL_SECONDS=3600
WEBHOOK_SECRET=choose-a-random-secret
```

Railway usually provides `PORT` automatically, so only add `PORT` if you need to force a local value.

`CAMPAIGN_MARKER_TTL_SECONDS` defaults to 30 days. Use the same value in
Chatwoot Actions. Before any template is sent, the uploader verifies a
`pending` campaign marker on the conversation. This prevents Department and
Reopen automation from taking over a fast customer reply. Successful sends are
marked `sent`; failed sends expire their marker immediately. A `pending` marker
expires after one hour by default, so an interrupted job cannot block normal
routing for the full campaign window.

`WEBHOOK_SECRET` is optional but recommended. If it is set, add the same value
to the Chatwoot webhook URL as `?token=...`.

## Access control

Only users whose email is in `ALLOWED_EMAILS` (comma-separated) can load the app
or call its API. If the variable is missing, nobody can.

Set `CAMPAIGN_LOGIN_CODE_HASHES` in Railway to enable personal-code sign-in in the
Chatwoot tab. The value is a JSON object mapping each allowlisted email, lowercased,
to the hex output of `hashLoginCode(email, code)` in `server/accessControl.js`.
Generate each code with `randomBytes(12)` and hex-encode it. Keep plaintext codes
out of source control and share each user’s code privately. Replace a hash and
redeploy to rotate that code. Changes to configured code hashes invalidate existing
app sessions. In this mode, sign-in uses the email and code.

- The public page is only a sign-in shell. The app itself and every `/api` route need a
  12-hour session, except the reply webhook (`WEBHOOK_SECRET`) and
  `/api/reporting/broadcast` (its own credential).
- Without personal codes configured, the server verifies identity with Chatwoot, either from the user's existing Chatwoot
  session or from their Chatwoot email and password. It does not trust the dashboard-app
  `currentAgent` context, which a browser can forge.
- Removing an email and redeploying revokes its access immediately. Rotating
  `CHATWOOT_API_TOKEN` signs everyone out.

Chatwoot has no per-user visibility for Dashboard Apps. To hide the tab from everyone
else and sign allowed users in automatically, fill in the two constants in
`chatwoot/dashboard-script.html` and paste the file into the `DASHBOARD_SCRIPTS`
installation config (Super Admin). That script is only a convenience: access is enforced
by the server, with or without it.

## Reply-Based Agent or Team Assignment

Use this when you want the broadcast to stay unassigned until the customer
replies.

1. In the assignment panel, enable automatic assignment.
2. Choose either `Target ثابت عند رد العميل` or `شروط Label / Custom Attribute عند الرد`.
3. For a fixed route, choose `Agent` or `Team`, sync that target type, and select the target.
4. For conditional routing, sync Agents and/or Teams, then choose the target type and target separately on every rule.
5. The first matching rule wins; put the optional fallback last.
6. Send the campaign as a background job.

When the customer replies, Chatwoot sends a webhook to the app. The app checks
the campaign marker on the conversation and assigns the stored target. An Agent
target goes directly to that inbox member. A Team target keeps Chatwoot's own
Auto Assign, availability, and capacity policy.

Example rules:

- `Label = revit_august` → `Agent: Ahmed`
- `course_type = BIM` → `Team: BIM Sales`
- `Fallback` → `Team: General Sales`

The Label and Custom Attribute used by the router are the same values configured
in the campaign form. The route is resolved when the campaign row is prepared,
then stored on the conversation. This makes the first-reply webhook deterministic
even if the CSV or dashboard rules change later. The campaign Label is also added
to the conversation while preserving existing conversation labels.

Before sending, the app clears any existing Team/Agent assignment on the target
conversation. If sending fails, the previous assignment is restored. A successful
campaign stays unassigned until the first public incoming message arrives.
Campaign marker updates and first-reply handling share a per-conversation lock,
so the implementation stays compatible with older Chatwoot installations while
protecting very fast replies from being reactivated by a late send update.

## Scheduled Campaigns

Enable `جدولة الكامبين` above the send button, pick a date and time (browser
local time), then press the button. The browser sends an absolute UTC instant,
so the server's timezone never shifts the send time.

- Scheduling is for real sends only: disable `Dry Run` and enable send
  confirmation first. `Test Mode` still limits the job to two rows.
- The template, body-variable mapping, custom attribute column and reply-routing
  targets are verified when you schedule, and a failing schedule is rejected
  with no job saved. They are checked again when the job starts.
- The job waits with status `scheduled`. A server-side tick (every 15 seconds)
  moves it into the normal per-Inbox send queue when it is due.
- `إلغاء` cancels a scheduled job (`cancelled`). `تشغيل الآن` sends a scheduled,
  missed or cancelled job immediately.
- If the server was down at the scheduled time and comes back more than
  `SCHEDULED_JOB_MAX_LATE_MINUTES` (default 60) late, the job is marked `missed`
  and is **not** sent automatically, so customers never get a campaign at an
  unplanned hour.
- Scheduled jobs live in `data/jobs` (or `JOBS_DIR`). On Railway, mount a
  persistent volume there. Without one, a redeploy erases every job that has not
  run yet.

Optional:

```bash
SCHEDULED_JOB_MAX_LATE_MINUTES=60
SCHEDULER_TICK_MS=15000
```

API: `POST /api/jobs/send` accepts `scheduledAt` as an ISO timestamp with a
timezone. It must be between 1 minute and 60 days from now.

## Template parameter preflight

Before a send job starts, the server reads the approved template from the
selected WhatsApp Inbox and compares its BODY placeholders with `Body Variables
Mapping`. The job stops before contacting customers when the template is
missing, unapproved, or the parameter count does not match.

Multiline parameter values may contain `=` characters. Only mapping headers such
as `1=value`, `2=value`, or `customer_name=value` start a new parameter. CSV
uploads are decoded as UTF-8 first and fall back to Windows-1256 for Arabic files.

Add this webhook in Chatwoot:

```text
Settings → Integrations → Webhooks → Add new webhook
URL: https://YOUR-APP-DOMAIN/api/webhooks/chatwoot
Event: message_created
```

If `WEBHOOK_SECRET` is set:

```text
URL: https://YOUR-APP-DOMAIN/api/webhooks/chatwoot?token=YOUR_SECRET
```

## CMRP webinar, 20 October 2026

The CMRP invite uses the approved `cmrp_webinar_invite_20261020` template in account 2, WhatsApp inbox 25. Its label must be `cmrp_webinar_2026_10_20_invite`. The `message_created` webhook already connected to this app recognizes `نعم` and `لا` only on invited conversations in that inbox. A first `نعم` sends the Zoom link and passcode as a normal reply and records opt-in on the persistent `JOBS_DIR` volume. `لا` records opt-out. Duplicate replies do not repeat the link.

For both reminders, turn on **CMRP 20 أكتوبر — ابعت التذكير فقط للي ردوا «نعم»** before scheduling. This sets `optInWorkflowId=cmrp_2026_10_20`, which checks opt-in at the time each row is processed. It skips contacts who have not confirmed, without creating a conversation or sending a message. Schedule the approved `cmrp_webinar_day_reminder_20261020` for 19 October 2026 at 19:00 Africa/Cairo and `cmrp_webinar_two_hour_reminder_20261020` for 20 October 2026 at 17:00 Africa/Cairo. Keep the checkbox off for the initial invite.

For first-reply assignment, use the CSV `cmrp_agent` custom attribute and three `on_reply_rules` mapping `rana`, `mohamed`, and `shimaa` to the three selected Agents. All three must first be members of inbox 25. Leave automatic assignment off for reminder jobs so the first-reply route and any completed assignment stay intact.

## Safe Sending Flow

With `CAMPAIGN_SEND_LIMITS_ENABLED=true`, Campaign Uploader allows up to 150
messages per campaign and 300 attempts per signed-in email per day, including
retries. The daily allowance resets at midnight in `Africa/Cairo`. Dry runs and
skipped recipients use no allowance. Scheduled campaigns draw from the daily
allowance when they send. Persist `JOBS_DIR` on a shared volume to retain quota
usage across restarts.

1. Open the app.
2. Enter your Account ID (the API token comes from the server environment).
3. Click `Sync Inboxes`.
4. Choose the WhatsApp inbox.
5. Click `Sync Templates من Meta` if the template list is stale.
6. Choose the template.
7. Upload the CSV.
8. Keep `Dry Run` and `Test Mode` enabled first.
9. Review logs.
10. For a real test, disable `Dry Run`, keep `Test Mode`, and enable confirmation.
11. After two successful test numbers, disable `Test Mode` for the full campaign.

## Attribute-Safety Dry Run (no customer contact)

Before any real send, prove that campaign markers cannot erase other
integrations' conversation data — without messaging anyone:

```bash
CHATWOOT_BASE_URL=… CHATWOOT_API_TOKEN=… CHATWOOT_ACCOUNT_ID=… \
node scripts/attribute-safety-dryrun.js --limit 200 --inboxes 24,25,27
```

It reads real conversations and labels (GET only), simulates the pending, sent
and failed marker writes with the production merge code, and fails if any
attribution, `odoo_*`, bot (`bp_*`, `majed_*`), `api_campaign_*` attribute or
label would be dropped or changed. Output contains conversation IDs and key
family counts only. Use `--ids 156866,70257` to check specific conversations.

A real WhatsApp delivery is only needed to prove provider delivery itself, not
attribute safety.

## CSV Format

Minimum:

```csv
name,phone_number,test13
Eyad Sofian,+201007725744,Ahmed_ibrahim
Eyad Mohamed,+201210280648,Ahmed_ibrahim
```

For template variables, add columns and map them in the app:

```csv
name,phone_number,test13,course_name
Eyad Sofian,+201007725744,Ahmed_ibrahim,Revit
```

Mapping example:

```text
1=name
2=course_name
```

Do not open and resave phone CSV files in Excel unless the phone column is formatted as text. Excel can convert numbers to scientific notation.
