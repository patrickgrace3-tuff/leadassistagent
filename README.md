# Lead Assist Setup Manager

A web app you run on your own machine to manage Lead Assist account setups.
A Jira ticket comes in, n8n sends its details here, you review the setup,
and the app runs it against the Lead Assist API. When it finishes, the result
goes back to n8n so it can update the ticket.

```
Jira ticket ──► n8n ──► POST /webhooks/n8n ──► Setup (review, edit, run)
                                                   │
                                   Lead Assist API ◄┘
                                                   │
Jira update ◄── n8n ◄── completion webhook ?ticket=PO-687 ┘
```

There's no build step and no dependencies to install, only Node.js 20 or newer.

## Start it

```bash
git clone https://github.com/patrickgrace3-tuff/leadassistagent.git
```

```bash
cd leadassistagent
```

```bash
npm start
```

Open **http://localhost:4100**. The dashboard shows a short checklist of what
to set up first:

1. **Settings → Identity token.** Paste your Lead Assist token. It's a Passport
   personal access token from the ConversionIA Identity Server: create a
   service account at
   [admin.conversionext.com](https://admin.conversionext.com/admin/resources/service-accounts),
   give it the super-admin role, then use **Create Personal Access Token**.
   Press **Test connection**.
2. **API Explorer → Download spec.** This fetches the OpenAPI document behind
   [leadassist.ai/api/documentation](https://leadassist.ai/api/documentation)
   and builds a form for every endpoint. If the download fails, open the
   documentation page, save its JSON spec file, and upload it instead.
3. **Settings → n8n.** Set a webhook secret and the completion webhook URL (see below).

Settings are saved in `config.local.json`, and setups in `data/`. Both stay on
your machine and are gitignored. The downloaded spec is saved in
`spec/openapi.json`, which you can commit so the rest of the team has it.

To use another port, run `PORT=5000 npm start`.

## What's in the app

- **Dashboard.** Setups waiting for you, counts by status and recent activity.
- **Setups.** One setup is one account to configure: an ordered list of
  Lead Assist API calls (*steps*), plus the Jira ticket it came from and any
  variables it needs. You can:
  - edit, reorder, skip or remove steps;
  - **preview** the exact requests before sending anything;
  - **run** the setup. Steps run in order and stop at the first failure.
    Running again picks up where it stopped and never repeats a step that
    already succeeded;
  - run a single step, mark one pending again, or reset them all;
  - see each step's request and the API's full response;
  - cancel a setup, mark it complete, or send its status to n8n by hand.
- **API Explorer.** Every operation in the Lead Assist spec, grouped by tag,
  with parameters, a JSON body pre-filled from the spec, and the field list
  (required fields, types, allowed values). You can **send** a request
  straight away, or **add it as a step** to a setup or template. You can also
  send a hand-written request to any path.
- **Templates.** Reusable step lists. n8n can name a template in its
  payload, and you can save any setup's steps as a new template. Two come
  built in:
  - **Client onboarding**: every endpoint in the API docs' Client Onboarding
    section, in the same order. It verifies the client (by its Identity server ID, `conversion_identity_id`); updates its settings
    (account name, event and from emails, Tenstreet, scheduled messages, voice
    and agent settings, filled from `company_name`, `event_email` (the form's contact email), `from_email`,
    `tenstreet_company_id`, `leadflex_url` and `message_package`, with the usual defaults for the rest);
    creates its email, phone and four standard statuses; loads jobs; creates
    scheduled and auto-triggered messages, ChatGPT and email questions; assigns
    an ingestion hook; then creates the client's user
    (`POST /users` with `user_name`, `user_email` and the client's Identity
    server ID) and attaches that user to the client
    (`POST /clients/{identity_client_id}/users`, using the new user's id). Only the statuses' and users' bodies are known, so the other
    11 steps are marked **needs review**: the app won't
    send them until you open each one, fill in its body, and press **Save
    step**. With the spec loaded, **Fill body from spec** inserts the fields
    Lead Assist expects and lists which ones are required. Fix the steps once
    in the template, and every new setup made from it is ready to run. Tick
    **Skip this step** for anything a client doesn't need.
  - **Standard client statuses**: New, Reapply, Qualified and Not Qualified,
    created in one call (`POST /clients/{client}/statuses` with
    `{ "statuses": [ ... ] }`).
- **Activity.** A log of everything that happened.

### The client setup form (shareable link)

Instead of the Word sheet, clients can fill in an online version: the
**LeadAssist Client Setup Form**. It has the same sections (company and
contact, system and application details, lead types, the scheduled message
plan with your four default messages, ATS statuses, auto-trigger messages
for the statuses that keep messaging, and recruiters), checks
the required fields, saves answers in the client's browser as they type,
and works on phones. When they press **Submit**, their answers come
straight to this app as a new setup, marked **from client form** and built
exactly like an imported setup sheet. Submitting never runs anything: you
review and run the setup as usual. If the client changes an answer and
submits again before any of its steps has run, the same setup is updated
(IDs and other values your team already filled in are kept); after that, new
answers make a new setup.

To share it, press **Share setup form** on the Dashboard or Setups page.
You can add the Jira **issue key** (the setup is linked to that ticket, so the
completion ping to n8n carries `?ticket=`), and pre-fill the company and
contact email. These just add `?ticket=…&company_name=…&contact_email=…` to
the link.

- **The app serves the form at `/form`, and answers come back to
  `/form/submit`.** That only works on your own computer unless you open the
  app through a tunnel. Through a tunnel the form and its submit address are
  reachable, but the dashboard still isn't.
- **Clients must use the link.** A copy of the form file saved or hosted
  anywhere else can't submit. If sending fails, the form offers to download
  the answers as a CSV, which you can bring in with **Import setup sheet**.
- **Limits.** The submit address takes JSON only, up to 256 KB, and at most
  60 submissions an hour from one address (200 overall).

### Importing a setup sheet

Press **Import setup sheet** (on the Dashboard or Setups page) and choose the
client's completed setup sheet: the CSV from the online form, or the Word
**LeadAssist Client Setup Form** (.docx). Before you create
the setup, the app shows what it read. From the sheet it builds:

- **Variables** for every value on the form: `company_name`,
  `company_website`, `hq_address`, `contact_name`, `contact_title`,
  `contact_email`, `contact_phone` (as +1…), `launch_date` (as YYYY-MM-DD),
  `ats`, `tenstreet_company_id`, `leadflex_url`, `full_application_url`,
  `area_code`, `from_email`, `lead_types`, plus empty `client_id` and
  `identity_client_id` for you to fill in.
- **Steps** for the Client Onboarding flow, which gets the client's account
  itself running, then the client's users.
  - **Recruiters → users.** Each recruiter who needs access gets two steps:
    `POST /users` (name, email, and the Identity server ID as `client_id`),
    which creates the user or returns the existing one with that email, then
    `POST /clients/{identity_client_id}/users` with the `user_id` from that answer, so
    an existing user is attached too. Both are safe to run again. Recruiters
    marked "No" for access are skipped; those with no answer, or no email,
    are marked needs review.
  - **ATS statuses → client statuses.** One step, **Create client statuses**,
    creates them all in one call with a `{ "statuses": [ ... ] }` body. Each
    status gets `name`, `priority` (its order on the form), `active` true, and
    `not_qualified` and `allow_scheduled_calls` from the form's **Not
    qualified?** and **Allow scheduled calls?** answers. A blank answer (the
    Word form has no such columns) is sent as false and listed as missing.
    The step is ready to run. The form's "EX." example rows are ignored. If
    the status table is empty, the app adds the statuses that the scheduled
    messages use (such as New and Attempted Contact), marked needs review.
    Setups made when each status had its own step have their unsent status
    steps merged into one.
  - **Scheduled messages.** One step, **Create scheduled messages**, sends
    every message in one call, with a `{ "campaigns": [...] }` body: `message_platform` (email or sms),
    `time_unit` "hours" and `units`, `title`, `subject` (email only),
    `message`, `send_to_previously_completed_applicants` false, a
    `client_status equals <status>` filter (one campaign per status) and
    `lead_sources` ["All"]. `[FULL APPLICATION LINK]` becomes Lead Assist's
    `[application_link]`; other merge tags are kept. A message is ready to
    run only when the client approved it, its type, timing and statuses are
    clear, and it uses only tags Lead Assist knows. If any message isn't, the
    step waits for review, and its notes list each message and why.
  - **Auto-trigger messages.** One step, **Create auto-triggered messages**,
    sends every message from the form's Auto-trigger messages section in one
    call, in the same campaign format and under the same rules. The form offers checkboxes for the
    statuses set to "Keep messaging: Yes" (pick one or more; each gets its
    own campaign). A status that isn't set to keep messaging is marked needs
    review. A sheet
    without any (such as the Word form) gets one step with a campaign at 7,
    30, 60 and 90 days for each status that keeps messaging, with the text
    left for you to write (needs review).
  - **Settings, email, phone and jobs** are ready to run (phone once the
    Connected Twilio Number is filled in; its notes hold the preferred area
    code). **Ingestion hook** is marked needs review, with the sheet's details
    for each in their notes. The ChatGPT and email question steps are
    skipped, because the form doesn't cover them.
- **Missing from the setup sheet**: a list on the setup of everything the form
  left blank or unapproved, such as the LeadFlex URL, area code, "send from"
  email, lead types, message approvals and statuses.

When you press **Fill body from spec** on a step, any field whose name matches
a variable is set to that variable. For example, a `website` field gets
`{{company_website}}`. The message says which fields it linked.

n8n can send the sheet too, for example when the client attaches it to the
Jira ticket. Download the attachment, turn it into base64 (**Extract from
File → Move File to Base64 String**), and add it to the webhook payload:

```json
{ "jira": { "key": "OPS-1234" }, "setup_sheet": { "filename": "setup.docx", "data": "<base64>" } }
```

Anything else in the payload (`variables`, `steps`, `template`) is added on
top of what the sheet gives.

### Variables and chaining

Every setup has two client IDs and a phone number, shown in its **Client
account** panel and in the **New setup** dialog:

- **Lead Assist client ID** (`client_id`): used by the `/clients/{client}/…`
  calls that set up the account.
- **Identity server client ID** (`identity_client_id`): the client's
  Conversion Identity server ID, used to create users and attach them to the
  client.
- **Connected Twilio Number** (`twilio_number`): the client's Twilio number,
  such as `+16155505456` (typed any way, saved in that form). **Create client
  phone number** sends it as `{ "number": "+16155505456" }`, and saving it
  writes it into that step's body.

n8n can send any of these in `variables`.

The same panel has the **Messaging package**. Every client gets Pro (25,000
messages), so new setups and imports start with it; choose Basic (10,000)
there to change one setup. It sets `message_package`, which client settings
sends as `scheduled_messages.message_package`.

A step's path, query or body can use placeholders, which are filled in when
the step runs:

| Placeholder | Value |
|---|---|
| `{{client_id}}` | the setup's variable `client_id` |
| `{{tenstreet_company_id\|text}}` | the variable as text, e.g. `12345` → `"12345"` |
| `{{jira.key}}`, `{{jira.summary}}` | fields of the setup's Jira ticket |
| `{{steps.1.result.data.data.id}}` | a field of step 1's response (`result.data` is the response body) |

This lets one step use the ID that an earlier step created. For example,
create the client in step 1, then create its statuses at
`/clients/{{steps.1.result.data.data.id}}/statuses`.

If a placeholder is just one value (such as `"{{client_id}}"`), it keeps its
type, so numbers are sent as numbers. If a variable is missing, the setup
won't run and the page says which variables to fill in. Placeholders are
never sent to the API as literal text.

## Connecting n8n

### 1. Jira → this app

In your n8n workflow, after the **Jira Trigger** (or whatever step picks up
the ticket), add an **HTTP Request** node:

- Method: `POST`
- URL: `http://<this machine>:4100/webhooks/n8n`
- Header: `X-Webhook-Secret: <the secret from Settings>`
- Body: JSON

Every field is optional:

```json
{
  "jira": { "key": "OPS-1234", "summary": "New account: Acme Trucking", "url": "https://yourco.atlassian.net/browse/OPS-1234" },
  "issue": { "...": "or pass the raw Jira issue from the trigger instead of jira" },
  "template": "Standard client statuses",
  "variables": { "client_id": 298, "identity_client_id": 5150 },
  "steps": [
    { "label": "Create admin user", "method": "POST", "path": "/users",
      "body": { "name": "Ann Lee", "email": "ann@acme.com", "role": "admin" } }
  ],
  "notes": "Anything for the reviewer",
  "callback_url": "https://your-n8n/webhook/... (overrides Settings for this setup)",
  "auto_run": false
}
```

- If you send the raw Jira **`issue`**, the app reads its key, link, summary,
  description (including Jira Cloud's rich-text format), reporter, status and
  custom fields. Map the custom fields to `variables` in n8n, or copy them over
  in the app.
- **`template`** can be one name or a list (`"templates": [...]`). Its steps
  run after any `steps` you send.
- **Duplicates.** If n8n sends the same Jira key again, the open setup for that
  ticket is updated rather than duplicated.
- **Auto-run.** With `auto_run: true`, or **Run setups as soon as n8n sends
  them** in Settings, the setup runs at once. Otherwise it waits on the
  dashboard for you to review it.

The app answers right away with
`{ "setupId", "created", "status", "autoRun", "url" }`.

### 2. This app → Jira

Each setup has a Jira **Issue key** (such as `PO-687`), in the Jira ticket
panel on the setup's page. n8n fills it in when it creates the setup, or you
can type it and press **Save**.

In n8n, create a second workflow that starts with a **Webhook** node, and
paste its URL (without `?ticket`) into **Settings → Completion webhook URL**.
When a setup's last step completes, the app calls that URL with the issue key
added:

```
https://your-n8n/webhook/…?ticket=PO-687
```

Set **Settings → Request** to match the Webhook node's HTTP Method:

- **GET** (the default): just that ping. In n8n, read the key from
  `{{ $json.query.ticket }}`.
- **POST**: the same URL, with the full result as JSON:

```json
{
  "event": "setup.completed",
  "ticket": "PO-687",
  "setupId": "setup_…",
  "title": "PO-687 — New account: Acme Trucking",
  "status": "completed",
  "summary": "Setup completed (5 steps).",
  "jira": { "key": "PO-687", "...": "..." },
  "variables": { "client_id": 298, "identity_client_id": 5150 },
  "steps": [{ "label": "...", "method": "POST", "path": "/users", "state": "succeeded", "status": 201, "error": null, "response": { } }]
}
```

Nothing is sent when a setup fails; fix it and run it again, and the ping goes
out once the last step completes. The setup's History shows each ping and
n8n's answer. n8n's `webhook-test` URLs only answer while the workflow is
listening for a test event, so use the production `webhook` URL day to day.

From there, use n8n's Jira node to comment on the ticket or move it to the
next status.

### If n8n runs in the cloud

Cloud n8n can't reach `localhost` on your machine. Either run n8n yourself on
the same machine or network, or expose this app through a tunnel such as
Cloudflare Tunnel or ngrok, and use the tunnel's URL in the HTTP Request node.
Through a tunnel, only `/webhooks/n8n` works. The dashboard and its API answer
only on `localhost`, so nobody can use them through the tunnel. Always set a
webhook secret before you open a tunnel.

## Safety notes

- Your token is only ever sent to the Lead Assist API, in the
  `X-Conversion-Identity-Token` header. If the spec names a different header,
  the app uses that one. The browser never sees the token: every request goes
  through the local server.
- By default the server listens on `127.0.0.1` only. `HOST=0.0.0.0` makes it
  reachable from your network. The dashboard still refuses requests that
  aren't addressed to localhost, unless you also set `ALLOW_REMOTE_UI=1`.
- **Send now** in the explorer asks before any request that changes data.
- Deleting a setup in the app removes nothing from Lead Assist.

## Development

```bash
npm test
```

The tests run the real server against a fake Lead Assist API and a fake n8n:
a ticket arrives, the steps run and chain IDs, a failure is reported, and the
result is sent back. `npm run dev` restarts the server whenever a file changes.

```
server/
  index.js       HTTP server, routes, n8n webhook
  config.js      settings (config.local.json)
  store.js       setups, templates, activity (data/db.json)
  openapi.js     reads the Lead Assist spec into operations
  leadassist.js  calls to the Lead Assist API
  runner.js      runs a setup's steps, reports to n8n
  template.js    {{placeholder}} filling
  webhook.js     turns n8n / Jira payloads into setups
  docx.js        reads text and tables from a Word file
  sheet.js       turns the Client Setup Form into a setup
public/          the web interface (plain HTML/CSS/JS)
form/            the client setup form (one self-contained HTML file)
spec/            openapi.json, once downloaded
test/            node:test unit and end-to-end tests
```
