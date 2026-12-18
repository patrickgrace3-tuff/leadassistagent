# Lead Assist Setup Manager

A web app to manage Lead Assist account setups. Run it on your own machine,
or on a server such as Render ([Deploy on Render](#deploy-on-render)).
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

## Sign-in and users

With no users, the dashboard opens without a password, but only on this
computer (`localhost`). That's how it has always worked locally.

When you add a user, sign-in is turned on. After that, everyone signs in, on
this computer too, and the dashboard works from any address (for example on
Render). There are two ways to add the first user:

- **Users → Add the first user** on this computer. It's always an admin.
- Set the **`ADMIN_EMAIL`** and **`ADMIN_PASSWORD`** environment variables
  (as on Render). At startup, if no user has that email, it's created as an
  admin. That's also the way back in if every admin forgets their password:
  set `ADMIN_EMAIL` to a new address and restart.

Roles:

- **Admin.** Everything, plus **Users** (add, edit, reset passwords, remove),
  **Settings**, and **Backup**.
- **Member.** Setups, templates, the API explorer and activity. Can see
  Settings but not change them.

Everyone can change their name and password under **My account** (at the
bottom of the sidebar). Changing a password signs that person out everywhere
else. Passwords need at least 10 characters and are stored only as scrypt
hashes. Sessions last 14 days, in an HttpOnly cookie. After 10 wrong
passwords from one address, or for one email, sign-in is blocked for 15
minutes.

The client setup form (`/form`), the n8n webhook (`/webhooks/n8n`) and
`/healthz` never need a sign-in.

## Backup (moving to another computer or server)

**Settings → Backup** (admins):

- **Download backup** saves setups, templates, client forms and activity in one file.
- **Restore from file** replaces them with the ones in a backup. You can also
  pick the `data\db.json` file from another copy of the app, for example the
  one on your PC when you move to Render.

Users, the token and other settings aren't included in either direction.

## Deploy on Render

The repository has a `render.yaml` Blueprint, so Render fills in most
settings.

1. On [render.com](https://render.com), sign in with GitHub and choose
   **New → Blueprint**. Pick the `leadassistagent` repository. Render reads
   `render.yaml` and sets up:
   - a web service on the `claude/sweet-shannon-m2qex1` branch;
   - `npm install` and `npm start`;
   - a 1 GB disk at `/var/data` for setups, users, settings and the API spec.
     A disk needs a paid plan (Starter). Without it, everything is lost on
     each deploy or restart.
2. Render asks for the secret values:
   - **`ADMIN_EMAIL`** and **`ADMIN_PASSWORD`**: your sign-in. Use a strong
     password.
   - **`LEADASSIST_TOKEN`**: your Lead Assist token. Optional: you can leave it
     blank and paste the token in Settings instead (it's then saved on the
     disk).
3. Press **Apply** and wait for the deploy. Open the address Render shows
   (like `https://leadassist-setup-manager.onrender.com`) and sign in.
4. **Settings:** load the API spec, set the webhook secret and the completion
   webhook URL, as in [Start it](#start-it).
5. **Settings → Backup → Restore from file:** pick `data\db.json` from your PC
   to bring your setups and templates across.
6. **Users:** add everyone else.
7. **n8n:** point the HTTP Request node at
   `https://<your Render address>/webhooks/n8n`. Share links for the client
   form now use the Render address too, and no tunnel is needed.

Every push to the branch deploys again. Your data stays on the disk.

### Environment variables

| Variable | What it does |
| --- | --- |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | Creates this admin at startup if no user has that email. Optional `ADMIN_NAME`. |
| `LEADASSIST_TOKEN` | The Lead Assist token. Wins over Settings, which then can't change it. |
| `USERS_API_TOKEN` | Token for the Users API (`admin.conversionext.com`), sent as `Authorization: Bearer`. Optional: without it, the Lead Assist token is sent. |
| `JIRA_ITEMS_URL` | The n8n webhook that returns the open Jira items, for the **Jira Lead Assist Setup** page. Optional: Settings → n8n has the same field. |
| `ANTHROPIC_API_KEY` | Optional: lets Jira Tasks → Add questions draft with Claude. Only ever set here, on the server. |
| `JIRA_TASKS_URL` | The n8n webhook that returns the Jira tasks that aren't a setup, for the **Jira Tasks** page. Optional: Settings → n8n has the same field. |
| `LEADASSIST_WEBHOOK_SECRET` | The n8n webhook secret, the same way. |
| `LEADASSIST_DATA_DIR` | Where `db.json` is kept (default `data/`). |
| `LEADASSIST_CONFIG` | The settings file (default `config.local.json`). |
| `LEADASSIST_SPEC` | The API spec file (default `spec/openapi.json`). |
| `PORT`, `HOST` | Where the server listens. On Render, `HOST` defaults to `0.0.0.0`. |
| `PUBLIC_URL` | The app's address, for links. Render sets `RENDER_EXTERNAL_URL`, which is used automatically. |
| `TRUST_PROXY` | `1` to read the visitor's address and https from proxy headers. On by default on Render. |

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
    (`POST /users` on the **Users API**, `admin.conversionext.com`, with
    `user_name`, `user_email`, a password, and the client's Identity server ID
    as `client_id`), gives the user application 7
    (`POST /api/application_users` on the Users API, with `user_id` and
    `application_id: 7`) and attaches that user to the client
    (`POST /clients/{client_id}/users`, with the Lead Assist client ID and the new user's id). Only the statuses' and users' bodies are known, so the other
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

### Jira Lead Assist Setup

The **Jira Lead Assist Setup** page (formerly Jira items) lists the open Lead Assist setup tickets. The app
calls an n8n webhook (GET) that answers with the Jira issues as JSON (an
array of issues, as Jira's search returns them; in n8n, end with **Respond to
Webhook** and all incoming items). Put that webhook's URL in **Settings → n8n
→ Jira Lead Assist Setup webhook URL** (or `JIRA_ITEMS_URL` on Render). It's kept like
a secret: the browser never sees it.

Items are grouped by epic, with the client (the Jira component), launch date,
package, request type and ONB ticket, and each task's status, assignee and
due date. Each group has **Start setup** (a new setup linked to the epic's
key, from the Lite messaging template for "Quick Start" requests and Client
onboarding otherwise) and **Share client form** (a form link for that
ticket). Once there's a setup or form for the epic or one of its tasks, the
buttons open it instead.


### Client List

The **Client List** page (admins) holds each client's **Lead Assist ID** and
**Conversion Identity ID**. **Import file** takes the client list spreadsheet
(.xlsx or .csv with "Lead Assist ID", "Name" and "Conversion Identity ID"
columns; "—" or blank means no Identity ID yet), shows what it found, then
adds new clients and updates changed ones, or replaces the whole list.
Clients are matched by Lead Assist ID. **Add client** and **Edit** change one
at a time.

The list is kept in the app's data (`data/db.json`, and in backups), never in
GitHub. Wherever you choose a client, a search box over the list fills in both
IDs: **New setup**, a setup's **Client account**, and **Jira Tasks → Add
user** (which also picks the client the ticket names, ignoring punctuation
and "Inc").

### Profile Questions

**Profile Questions** (admins only) lists the Conversion Identity server's
profile questions, imported from a spreadsheet with `ID`, `Subtopic`,
`QuestionType` and `Short Name` columns (Import file; questions are matched by
ID, and importing again keeps the mappings). Next to each question, pick the
setup form field it fills in (company name, website, EIN, contact, ATS,
application link, …). Each field is filled by one question; picking it for
another question moves it. Password questions can't be mapped. The list is
kept in the app's data (and backups), never in GitHub.

The answers themselves will come from an Identity server endpoint that returns
a client's answers by Conversion Identity ID. It isn't available yet, so for
now the mapping is saved and nothing is filled in.

### Jira Tasks

The **Jira Tasks** page lists Jira tickets that aren't a client setup, from a
second n8n webhook (GET, the same JSON as above): **Settings → n8n → Jira
tasks webhook URL**, or `JIRA_TASKS_URL` on Render. Kept like a secret.

Each card shows only the action its ticket asks for: **Add questions** when
the summary mentions questions or the description lists them (`*Question 1:*
…`), otherwise **Add user** when it's about a user, login, access or account.
A ticket that matches neither shows both.

The first task it handles is **Add user**. Each ticket shows its summary,
status, people, dates and description, and the name, email and client the app
found in it (lines like `Name: …`, `Email: …`, `Client: …`, or the first email
anywhere). **Add user** opens a box with those filled in, plus the client's
Lead Assist and Identity server IDs (picked from your setups, or typed). It
then:

1. creates the user on the Users API (`POST /users`): the email is the user
   name and the password is the email followed by `123!` (the Users API
   returns the existing user if the email is taken, and doesn't change that
   user's password);
2. gives them application 7 (`POST /api/application_users`);
3. attaches them to the client in Lead Assist (`POST /clients/{client_id}/users`);
4. sends the login to n8n so it can go on the ticket: `?ticket=<key>`, with
   `summary` set to

   ```
   User Name - <email>
   Password - <email>123!
   ```

   (and, for POST, `username`, `password`, `user_id`, `client_id` in the
   JSON body). Only the Users API and n8n get the real password: on the
   page and in the app's data it reads `Password - *****`. It goes to **Jira tasks result webhook URL**, or the completion
   webhook URL when that's empty, with the same GET/POST setting.

Each card shows the ticket's comments, oldest first, when the webhook sends
them: Jira's `fields.comment.comments` (ask for the `comment` field in the
n8n Jira node or search), or a `comments` list on the issue. Logins sent from
this app are marked **From this app**; one sent that Jira doesn't show yet is
listed as **Sent from this app · not in Jira yet**.

**Add questions** turns a ticket's screening questions into lead email
questions (`POST /clients/{client_id}/questions`). It reads tickets written as

```
*Question 1:* Do you own your own truck?
* Yes — Allow applicant to proceed.
* No — Display Question 2.
```

into one body per question, `{ key, rank, question_regex }`:

- `key` is the lead field the answer is saved to, picked from Lead Assist's
  list (accidents, Application link, CDL, City, City and State, Custom Field
  1–10, Driver Type, DUI, Email, First Name, Last Name, Min Age, Most
  Important, Numeric Experience, Opt-in (I Agree), Phone, Preferred Platform,
  Rating, Recruiter Email, Reference, Source, State, Text Experience, When
  Looking to Change, Worklist ID, Zip) and sent in snake_case
  (`custom_field_9`, `driver_type`). A question clearly about a standard
  field (DUI, CDL, accidents, age, experience…) gets that field; any other
  gets the next free Custom Field. Check it's free on that client.
- `rank` is the ticket's order.
- `question_regex` is the question with `?` and other regex characters
  escaped.

The ticket's rules ("Display Question 2") are shown for reference only. Each
question's key, rank and regex can be changed before **Add questions** sends
them, then a summary goes to the ticket through n8n (`event:
"questions.created"`, with `summary` and the `questions`). Lead Assist returns
an existing question with the same key instead of adding it twice, so it's
safe to run again.

For tickets written another way, **Draft with Claude** asks the Claude API
(Claude Opus 5.5, structured JSON output) to draft the same bodies, with a
note on anything to check. It's shown only when `ANTHROPIC_API_KEY` is set on
the server (Render → Environment); the key is never stored by the app or sent
to the browser. After pulling this version on your own computer, run
`npm install` once (it adds the Anthropic SDK).

To build the n8n side, use **Settings → n8n → Test the Jira tasks result
webhook → Send test**: it sends a made-up login (`test.user@example.com`,
with `"test": true`) to the URL in the box, with the Request method chosen,
without saving or creating anything. For an n8n `webhook-test` URL, press
**Listen for test event** in n8n first. Give it a real ticket key to try the
Jira comment node.

It stops at the first step that fails; **Retry** (or **Add user again**)
skips the user calls that already worked, and always sends the login to Jira
again. What was done is kept per ticket and shown on its card.

### The client setup form (shareable link)

Instead of the Word sheet, clients can fill in an online version: the
**LeadAssist Client Setup Form**. It has the same sections (company and
contact, plus the EIN and privacy policy and terms and conditions pages, system and application details, lead types, the scheduled message
plan with your four default messages, ATS statuses, auto-trigger messages
for the statuses that keep messaging, and recruiters), checks the required
fields, and works on phones.

**Lite form.** `/form/lite` (or **Form: Lite** under Share setup form /
New form link) is the **CIA Lite LeadAssist Automated Messaging** form. It
asks only for the company name, the full application link and the recruiting
main phone number, and shows three SMS messages (Welcome, immediate; 7 hours;
24 hours) with those filled in as the client types. Submitting makes the
standard Lite setup: **Verify the client exists**, **Update client
settings**, **Create client email address**, **Create client phone number**,
**Assign an ingestion hook** (`{ "ingestion_hook_id": 1 }`, the same for
every client for now), then **Create scheduled messages** with the three messages in one call, each
filtered on the `New` status (change the filters in the step's body if the
client's status is named differently). Lite client settings leave out the
event email, from address, Tenstreet and LeadFlex URL, so those variables
aren't needed; fill in the IDs and the Twilio number under Variables. The same steps are the built-in **Lite messaging**
template.
Lite forms are marked **Lite** on the Client forms page.

**Answers are saved in the app as people type.** Every form has its own
link, `/form/<code>`, and its answers are stored in the app's database. Anyone
with the link (the client, a colleague of theirs, or you) can open it on any
device, see the saved answers and keep editing. If two people change the same
form at once, the second to save is told and chooses whose answers to keep,
so nothing is overwritten without anyone noticing.

When they press **Submit**, the answers come to this app as a setup, marked
**from client form** and built exactly like an imported setup sheet.
Submitting never runs anything: you review and run the setup as usual. The
form stays saved at its link. If the client changes an answer and submits
again before any of the setup's steps has run, the same setup is updated
(IDs and other values your team already filled in are kept); after that, new
answers make a new setup.

**Client forms** (in the sidebar) lists every form: company, contact, Jira
key, Draft or Submitted, the setup it became, and when it was last changed
and by whom. **Open** shows the form itself, where you can read and edit the
answers. **Copy** copies its link. **Delete** removes the answers and ends the
link (a setup already made from it stays). A setup made from a form has an
**Open client form** link next to its title.

To send a client a form, press **New form link** (on Client forms), or
**Share setup form** on the Dashboard or Setups page. You can add the Jira
**issue key** (the setup is linked to that ticket, so the completion ping to
n8n carries `?ticket=`), and pre-fill the company. The client enters the contact details in the form.

- **The plain `/form` link works too.** It starts a new form; the first
  answer saves it and the address changes to the form's own link. The same
  browser going back to `/form` returns to its form. **Start over** begins a
  new, empty form and leaves the old one saved.
- **Links made on your own computer only work there.** Use the app on its
  server (e.g. Render) or through a tunnel, and make the links there.
- **Clients must use the link.** A copy of the form file saved or hosted
  anywhere else keeps answers only in that browser and can't submit. If
  sending fails, the form offers to download the answers as a CSV, which you
  can bring in with **Import setup sheet**.
- **Limits.** Saves and submits take JSON only, up to 256 KB. Per hour: 60
  submissions and 30 new forms from one address. The form page asks browsers
  not to pass its address on to other sites.
- Forms are included in **Backup**.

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
  - **Two APIs.** Create user steps go to the ConversionIA **Users API**
    (`https://admin.conversionext.com/api/v1`, token in
    `Authorization: Bearer`); every other step goes to Lead Assist. Each step
    has an API choice next to its method, and Settings has a **Users API**
    panel for the base URL and token.
  - **Users' passwords** are the user's email followed by `123$` (for
    `pat@acme.com`, `pat@acme.com123$`). The app never stores or shows a
    password: the step's body, its request and answer, the API Explorer and
    Jira Tasks all show `*****`. Only the request that goes out carries the
    real password, worked out from the email in that body when it's sent
    (a `*****` password next to an email becomes the email + `123$`; this
    works in the API Explorer too). A password typed into a step is replaced
    by `*****` when it's saved, so a custom password can't be kept.
  - **Recruiters → users.** Each recruiter who needs access gets three steps:
    `POST /users` on the Users API (name, email, a password, and the Identity
    server ID as `client_id`),
    which creates the user or returns the existing one with that email, then
    `POST /api/application_users` on the Users API with `{"user_id": <that id>,
    "application_id": 7}` (every user gets application 7 for now; a path
    starting `/api/` is taken from the host's root, not `/api/v1`), then
    `POST /clients/{client_id}/users` (the Lead Assist client ID) with the `user_id` from that answer, so
    an existing user is attached too. Create and attach are safe to run again. Recruiters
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
added as `?ticket=PO-687`. **More actions → Send to n8n** on a setup sends
the same thing at any time.

Every call includes a **summary**: plain text saying what was set up, ready
to add to the ticket as a comment. For example:

```
Lead Assist setup completed for Acme Trucking.

Account
- Lead Assist client ID: 336
- Identity server client ID: 740
- Connected Twilio number: +17242133307
- Messaging package: 25,000 messages

Done
- Verified the client exists
- Updated client settings (messaging package: 25,000 messages)
- Created the client email address
- Connected the phone number +17242133307
- Created 4 client statuses: New, Reapply, Qualified, Not Qualified
- Loaded the client's jobs
- Created 4 scheduled messages: Welcome email, Welcome SMS, 24-hour SMS, 48-hour SMS
- Created user Jane Doe (jane@acme.test)

Skipped
- Create a lead email question
```

It's built from what each step actually sent. When there are any, it also
lists steps that failed (with the error), haven't run yet, or were skipped.

Set **Settings → Request** to match the Webhook node's HTTP Method:

- **GET** (the default): everything goes in the address:
  `…?ticket=PO-687&status=completed&summary=…`. In n8n, use
  `{{ $json.query.ticket }}` and `{{ $json.query.summary }}`. (Without an issue
  key on the setup, `ticket` is left out.)
- **POST**: `?ticket=` in the address, and the full result as JSON. Use
  `{{ $json.body.summary }}`:

```json
{
  "event": "setup.completed",
  "ticket": "PO-687",
  "setupId": "setup_…",
  "title": "PO-687 — New account: Acme Trucking",
  "status": "completed",
  "result": "Setup completed (5 steps).",
  "summary": "Lead Assist setup completed for Acme Trucking.\n\nAccount\n- …",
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

Cloud n8n can't reach `localhost` on your machine. The simplest fix is to
[deploy on Render](#deploy-on-render). Otherwise, run n8n yourself on the same
machine or network, or expose this app through a tunnel such as Cloudflare
Tunnel or ngrok, and use the tunnel's URL in the HTTP Request node. With no
users, only `/webhooks/n8n` and the form work through a tunnel: the dashboard
answers only on `localhost`. With users, the dashboard works through the
tunnel after sign-in. Always set a webhook secret before you open a tunnel.

## Safety notes

- Your token is only ever sent to the Lead Assist API, in the
  `X-Conversion-Identity-Token` header. If the spec names a different header,
  the app uses that one. The browser never sees the token: every request goes
  through the local server.
- By default the server listens on `127.0.0.1` only. `HOST=0.0.0.0` makes it
  reachable from your network. With no users, the dashboard still refuses
  requests that aren't addressed to localhost; with users, it needs a
  sign-in. (`ALLOW_REMOTE_UI` is no longer used.)
- Secrets (`ADMIN_PASSWORD`, `LEADASSIST_TOKEN`) go in the server's
  environment settings, never in `render.yaml` or GitHub.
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
  config.js      settings (config.local.json, or environment variables)
  auth.js        sign-in, users and sessions
  store.js       setups, templates, client forms, activity, users (data/db.json)
  openapi.js     reads the Lead Assist spec into operations
  leadassist.js  calls to the Lead Assist API
  report.js      the plain-text summary sent to n8n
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
