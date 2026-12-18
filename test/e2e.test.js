// End to end: a fake Lead Assist API and a fake n8n callback, the real app
// server in between. n8n posts a ticket → the setup runs → n8n hears back.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "la-e2e-"));
const received = []; // requests the fake Lead Assist API saw
const callbacks = []; // results the fake n8n received
let fakeApi;
let app;
let base;

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

async function readBody(req) {
  let text = "";
  for await (const chunk of req) text += chunk;
  return text ? JSON.parse(text) : null;
}

// Comments on the fake Jira task (PO-700); a test adds the app's login.
const jiraComments = [{ id: "1", author: { displayName: "Riley Example" }, created: "2026-12-16T11:00:00.000-0500", body: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Approved." }] }] } }];

before(async () => {
  let nextId = 100;
  fakeApi = http.createServer(async (req, res) => {
    const body = await readBody(req);
    if (req.url.startsWith("/jira-items")) {
      const status = { name: "To Do", statusCategory: { key: "new" } };
      const epic = { key: "PO-10", self: "https://example.atlassian.test/rest/api/2/issue/1", fields: { summary: "Lead Assist Setup Tasks Acme 2027-01-05", issuetype: { name: "Epic", hierarchyLevel: 1 }, status, components: [{ name: "Acme" }], customfield_11178: "2027-01-05", customfield_11177: { value: "Basic" }, customfield_11301: { value: "New Client: CIA Quick Start" }, customfield_10399: "NCONB12" } };
      const task = { key: "PO-11", self: "https://example.atlassian.test/rest/api/2/issue/2", fields: { summary: "Create New Client in LeadAssist platform - Acme", issuetype: { name: "Task", hierarchyLevel: 0 }, status: { name: "In Progress", statusCategory: { key: "indeterminate" } }, assignee: { displayName: "Sam Example" }, duedate: "2027-01-02", parent: { key: "PO-10", fields: { summary: "Lead Assist Setup Tasks Acme 2027-01-05" } } } };
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify([task, epic]));
      return;
    }
    if (req.url.startsWith("/jira-tasks")) {
      const description = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Please add a user." }] }, { type: "paragraph", content: [{ type: "text", text: "Name: Dana Smith" }, { type: "hardBreak" }, { type: "text", text: "Email: Dana.Smith@acme.test" }, { type: "hardBreak" }, { type: "text", text: "Client: Acme Trucking" }] }] };
      const issue = { key: "PO-700", self: "https://example.atlassian.test/rest/api/3/issue/700", fields: { summary: "Add new user for Acme Trucking", issuetype: { name: "Task" }, status: { name: "To Do", statusCategory: { key: "new" } }, description, created: "2026-12-16T10:00:00.000-0500", comment: { comments: jiraComments } } };
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify([{ json: issue }]));
      return;
    }
    if (req.url.startsWith("/n8n-callback")) {
      callbacks.push({ method: req.method, url: req.url, body });
      res.writeHead(200).end("{}");
      return;
    }
    received.push({ method: req.method, url: req.url, token: req.headers["x-conversion-identity-token"], authorization: req.headers.authorization, body });
    // The fake Users API (admin): Authorization: Bearer, no Lead Assist header.
    if (req.url.startsWith("/admin/")) {
      if (req.headers.authorization !== "Bearer users-token" || req.headers["x-conversion-identity-token"]) {
        res.writeHead(401, { "Content-Type": "application/json" }).end(JSON.stringify({ message: "Unauthenticated." }));
        return;
      }
      res.writeHead(201, { "Content-Type": "application/json" }).end(JSON.stringify({ data: { id: nextId++, ...(body || {}) } }));
      return;
    }
    // Like the real site for an address that isn't part of the API.
    if (req.url.includes("/not-api")) {
      res.writeHead(302, { Location: "/dashboard" }).end();
      return;
    }
    if (req.url.startsWith("/dashboard")) {
      res.writeHead(401, { "Content-Type": "application/json" }).end(JSON.stringify({ message: "Unauthenticated." }));
      return;
    }
    if (req.headers["x-conversion-identity-token"] !== "test-token") {
      res.writeHead(401, { "Content-Type": "application/json" }).end(JSON.stringify({ message: "Unauthenticated." }));
      return;
    }
    if (req.method === "POST" && body?.email === "bad") {
      res.writeHead(422, { "Content-Type": "application/json" }).end(JSON.stringify({ message: "The given data was invalid.", errors: { email: ["The email must be a valid email address."] } }));
      return;
    }
    res.writeHead(req.method === "POST" ? 201 : 200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ data: { id: nextId++, ...(body || {}) } }));
  });
  const apiPort = await listen(fakeApi);

  fs.writeFileSync(
    path.join(tmp, "config.json"),
    JSON.stringify({
      apiBaseUrl: `http://127.0.0.1:${apiPort}/api/v1`,
      identityToken: "test-token",
      usersApiBaseUrl: `http://127.0.0.1:${apiPort}/admin/api/v1`,
      usersToken: "users-token",
      webhookSecret: "s3cret",
      n8nCallbackUrl: `http://127.0.0.1:${apiPort}/n8n-callback`,
    })
  );
  process.env.LEADASSIST_CONFIG = path.join(tmp, "config.json");
  process.env.LEADASSIST_DATA_DIR = path.join(tmp, "data");
  process.env.LEADASSIST_SPEC = path.join(tmp, "openapi.json");
  process.env.PORT = "0";
  process.env.HOST = "127.0.0.1";

  app = (await import("../server/index.js")).default;
  if (!app.listening) await new Promise((r) => app.once("listening", r));
  base = `http://127.0.0.1:${app.address().port}`;
});

after(() => {
  app?.close();
  fakeApi?.close();
});

async function call(method, url, body, headers = {}) {
  const res = await fetch(base + url, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
}

test("webhook rejects a wrong secret", async () => {
  const r = await call("POST", "/webhooks/n8n", { jira: { key: "X-1" } }, { "X-Webhook-Secret": "nope" });
  assert.equal(r.status, 401);
});

test("n8n ticket → setup → run → results chained and reported back", async () => {
  const hook = await call(
    "POST",
    "/webhooks/n8n",
    {
      jira: { key: "OPS-42", summary: "Acme Trucking" },
      variables: { company: "Acme Trucking" },
      steps: [
        { label: "Create client", method: "POST", path: "/clients", body: { name: "{{company}}" } },
        { label: "Status New", method: "POST", path: "/clients/{{steps.1.result.data.data.id}}/statuses", body: { name: "New", priority: 1 } },
      ],
      template: "Standard client statuses",
    },
    { "X-Webhook-Secret": "s3cret" }
  );
  assert.equal(hook.status, 201);
  const id = hook.data.setupId;

  // The template needs client_id, which n8n didn't send.
  let setup = (await call("GET", `/api/setups/${id}`)).data;
  assert.deepEqual(setup.variablesNeeded, ["client_id"]);
  assert.equal(setup.steps.length, 3); // 2 sent + the template's one statuses call

  // A second delivery for the same ticket updates rather than duplicates.
  const again = await call("POST", "/webhooks/n8n", { jira: { key: "OPS-42" }, variables: { client_id: 555 } }, { "X-Webhook-Secret": "s3cret" });
  assert.equal(again.status, 200);
  assert.equal(again.data.setupId, id);

  setup = (await call("POST", `/api/setups/${id}/run`, {})).data;
  assert.equal(setup.status, "completed", JSON.stringify(setup.steps.map((s) => [s.label, s.error])));
  assert.equal(received[0].url, "/api/v1/clients");
  assert.equal(received[0].token, "test-token");
  assert.deepEqual(received[0].body, { name: "Acme Trucking" });
  assert.equal(received[1].url, "/api/v1/clients/100/statuses"); // id from step 1
  assert.equal(received[2].url, "/api/v1/clients/555/statuses"); // template variable
  assert.deepEqual(received[2].body.statuses.map((s) => s.name), ["New", "Reapply", "Qualified", "Not Qualified"]); // one call
  assert.equal(received.length, 3);

  // Running again sends nothing: every step already succeeded.
  await call("POST", `/api/setups/${id}/run`, {}).catch(() => {});
  assert.equal(received.length, 3);

  // When the last step completes, n8n gets a ping with the issue key.
  assert.equal(callbacks.length, 1);
  assert.equal(callbacks[0].method, "GET");
  const ping = new URL(callbacks[0].url, "http://x");
  assert.equal(ping.pathname, "/n8n-callback");
  assert.equal(ping.searchParams.get("ticket"), "OPS-42");
  assert.equal(ping.searchParams.get("status"), "completed");
  // A readable summary of what was set up, for the Jira ticket.
  const summary = ping.searchParams.get("summary");
  assert.match(summary, /^Lead Assist setup completed\./);
  assert.match(summary, /Lead Assist client ID: 555/);
  assert.match(summary, /- Created 4 client statuses: New, Reapply, Qualified, Not Qualified/);
});

test("a failing step stops the run and the error is readable", async () => {
  const created = await call("POST", "/api/setups", {
    title: "Bad user",
    steps: [
      { label: "Bad user", method: "POST", path: "/users", body: { email: "bad" } },
      { label: "Never runs", method: "POST", path: "/users", body: { email: "ok@x.com" } },
    ],
  });
  const before = received.length;
  const setup = (await call("POST", `/api/setups/${created.data.id}/run`, {})).data;
  assert.equal(setup.status, "failed");
  assert.match(setup.steps[0].error, /422.*email must be a valid email/);
  assert.equal(setup.steps[1].state, "pending");
  assert.equal(received.length, before + 1);
});

test("spec upload feeds the explorer with base-relative paths", async () => {
  const spec = JSON.parse(fs.readFileSync(new URL("./fixtures/sample-spec.json", import.meta.url), "utf8"));
  const up = await call("POST", "/api/spec/upload", spec);
  assert.equal(up.status, 200);
  const { data } = await call("GET", "/api/spec");
  assert.equal(data.operations.length, 4);
  // Base URL here is http://127.0.0.1:port/api/v1, so /api/v1 is stripped.
  assert.ok(data.operations.some((o) => o.path === "/clients/{client}/statuses"));
});

test("explorer calls go through with the token", async () => {
  const r = await call("POST", "/api/call", { method: "GET", path: "/users", query: { page: 2 } });
  assert.equal(r.data.ok, true);
  assert.equal(received.at(-1).url, "/api/v1/users?page=2");
});

test("with no users, the dashboard API refuses non-localhost Host headers (tunnels)", async () => {
  const status = await new Promise((resolve, reject) => {
    const req = http.request(base + "/api/status", { headers: { Host: "abc.ngrok.app" } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on("error", reject);
    req.end();
  });
  assert.equal(status, 401);
});

test("settings never expose secrets", async () => {
  const { data } = await call("GET", "/api/settings");
  assert.equal(data.identityToken, "");
  assert.equal(data.identityTokenSet, true);
  assert.equal(data.webhookSecret, "");
});

test("Client onboarding template: 14 steps, unreviewed ones are never sent", async () => {
  const templates = (await call("GET", "/api/templates")).data;
  const tpl = templates.find((t) => t.name === "Client onboarding");
  assert.ok(tpl, "template is seeded");
  assert.equal(tpl.steps.length, 14);
  assert.equal(tpl.steps.filter((s) => s.needsReview).length, 5); // 2 message steps, 2 question steps, ingestion hook
  assert.ok(!tpl.steps.some((s) => /twilio/.test(s.path)));

  const created = (await call("POST", "/api/setups", { title: "Onboard", templateId: tpl.id, variables: { client_id: 77, identity_client_id: 5150, twilio_number: "+16155505456", company_name: "Acme", event_email: "leads@acme.test", from_email: "noreply@acme.test", tenstreet_company_id: 12345, leadflex_url: "https://acme.leadflex.test", message_package: 25000, user_name: "Jane Doe", user_email: "jane@example.test" } })).data;
  const before = received.length;
  const run = (await call("POST", `/api/setups/${created.id}/run`, {})).data;
  assert.equal(run.status, "failed");
  assert.equal(run.steps[0].state, "succeeded"); // verify is ready
  assert.equal(run.steps[1].state, "succeeded"); // settings is ready
  assert.equal(run.steps[2].state, "succeeded"); // email is ready
  assert.equal(run.steps[3].state, "succeeded"); // phone is ready
  assert.deepEqual(received[before + 3].body, { number: "+16155505456" });
  const settings = received[before + 1].body;
  assert.equal(settings.account_name, "Acme");
  assert.equal(settings.event_email, "leads@acme.test");
  assert.equal(settings.tenstreet.id, "12345"); // sent as text
  assert.equal(settings.agent.leadflex_endpoint, "https://acme.leadflex.test");
  assert.equal(settings.scheduled_messages.message_package, 25000);
  assert.match(settings.voice.call_greeting, /from Acme\./);
  for (const gone of ["recruitee", "facebook", "jobs", "salesforce"]) assert.ok(!(gone in settings));

  // Review = save the step (needsReview false); skip the rest except statuses.
  const steps = run.steps.map((s) => (s.needsReview ? { ...s, disabled: true } : s));
  await call("PUT", `/api/setups/${created.id}`, { steps });
  await call("POST", `/api/setups/${created.id}/reset`, {});
  const done = (await call("POST", `/api/setups/${created.id}/run`, {})).data;
  assert.equal(done.status, "completed", JSON.stringify(done.steps.map((s) => s.error).filter(Boolean)));
  const sent = received.slice(before).map((r) => `${r.method} ${r.url}`);
  // First run: everything ready up to the message steps, which need review.
  // Second run (after reset, with those skipped): the same, plus the users.
  const accountSteps = [
"GET /api/v1/clients/verify?conversion_identity_id=5150",
      "PUT /api/v1/clients/77/settings",
      "POST /api/v1/clients/77/email",
      "POST /api/v1/clients/77/phone",
      "POST /api/v1/clients/77/statuses",
      "POST /api/v1/clients/77/jobs/load",
  ];
  assert.deepEqual(sent, [...accountSteps, ...accountSteps, "POST /admin/api/v1/users", "POST /admin/api/application_users", "POST /api/v1/clients/77/users"]);
  // The application and attach steps use the id the create step got back.
  const [createUser, application, attach] = received.slice(-3);
  // Create user goes to the Users API with a Bearer token.
  assert.deepEqual(createUser.body, { name: "Jane Doe", email: "jane@example.test", password: "jane@example.test123$", client_id: 5150 });
  assert.equal(createUser.authorization, "Bearer users-token");
  assert.equal(createUser.token, undefined);
  assert.equal(attach.authorization, undefined);
  const userId = done.steps.at(-3).result.data.data.id;
  assert.deepEqual(attach.body, { user_id: userId });
  // Every user gets application 7, on the Users API's /api/application_users.
  assert.deepEqual(application.body, { user_id: userId, application_id: 7 });
  assert.equal(application.authorization, "Bearer users-token");
  // The real password went out, but the app keeps and shows *****.
  const user = done.steps.at(-3);
  assert.equal(user.body.password, "*****");
  assert.equal(user.request.body.password, "*****");
  assert.doesNotMatch(JSON.stringify(done), /jane@example\.test123/);
  assert.doesNotMatch(fs.readFileSync(path.join(process.env.LEADASSIST_DATA_DIR, "db.json"), "utf8"), /jane@example\.test123/);
});

test("the setup form is served publicly, even through a tunnel", async () => {
  const status = await new Promise((resolve, reject) => {
    const req = http.request(base + "/form?company_name=Acme", { headers: { Host: "abc.ngrok.app" } }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve([res.statusCode, body.includes("Lead Assist Client Setup Form")]));
    });
    req.on("error", reject);
    req.end();
  });
  assert.deepEqual(status, [200, true]);
});

test("a setup form CSV imports through the API", async () => {
  const csv = "section,item,field,value\ncompany,,company_name,CSV Co\nsystem,,ats,Tenstreet\nstatus,1,name,New\n";
  const r = await call("POST", "/api/sheet/import", { filename: "x.csv", data: Buffer.from(csv).toString("base64") });
  assert.equal(r.status, 200);
  assert.equal(r.data.title, "CSV Co — onboarding");
  assert.ok(r.data.steps.some((s) => s.label === "Create client statuses" && !s.needsReview && s.body.statuses[0].name === "New"));
});

test("token is cleaned and never sent as Authorization", async () => {
  // Pasted with a Bearer prefix and a line break, and a header set to Authorization.
  await call("PUT", "/api/settings", { identityToken: "Bearer test-token\n", authHeader: "Authorization" });
  const before = received.length;
  const r = await call("POST", "/api/settings/test", {});
  assert.equal(r.data.ok, true, r.data.message);
  assert.equal(r.data.sent.header, "X-Conversion-Identity-Token");
  assert.equal(received[before].token, "test-token");
  const settings = (await call("GET", "/api/settings")).data;
  assert.equal(settings.authHeader, "X-Conversion-Identity-Token");
});

test("a rejected token gets a 401 explanation", async () => {
  await call("PUT", "/api/settings", { identityToken: "wrong-token" });
  const r = await call("POST", "/api/settings/test", {});
  assert.equal(r.data.ok, false);
  assert.equal(r.data.status, 401);
  assert.match(r.data.message, /rejected the token \(401\).*X-Conversion-Identity-Token/);
  await call("PUT", "/api/settings", { identityToken: "test-token" });
});

test("a redirect is reported, not followed", async () => {
  await call("PUT", "/api/settings", { testPath: "/not-api/users" });
  const before = received.length;
  const r = await call("POST", "/api/settings/test", {});
  assert.equal(r.data.ok, false);
  assert.equal(r.data.status, 302);
  assert.match(r.data.location, /\/dashboard$/);
  assert.match(r.data.message, /redirect to .*\/dashboard.*base URL or the test path is wrong/);
  assert.equal(received.length, before + 1, "the redirect must not be followed");
  await call("PUT", "/api/settings", { testPath: "/users" });
});

test("incomplete campaigns are caught before anything is sent", async () => {
  const campaign = (title, message, extra = {}) => ({ message_platform: "sms", time_unit: "hours", units: 168, title, message, send_to_previously_completed_applicants: false, filters: [], lead_sources: ["All"], ...extra });
  const setup = (await call("POST", "/api/setups", {
    title: "Campaigns",
    variables: { client_id: 77 },
    steps: [{
      label: "Create auto-triggered messages",
      method: "POST",
      path: "/clients/{{client_id}}/auto-triggered-messages",
      body: { campaigns: [campaign("New — 7 days", "Still there?"), campaign("New — 30 days", ""), campaign("Email", "Hi", { message_platform: "email" })] },
    }],
  })).data;
  const before = received.length;
  const run = (await call("POST", `/api/setups/${setup.id}/run`, {})).data;
  assert.equal(run.status, "failed");
  assert.equal(received.length, before, "nothing was sent");
  assert.match(run.steps[0].error, /2 campaigns are incomplete — campaign 2 \(“New — 30 days”\): no message; campaign 3 \(“Email”\): no subject/);
});

test("choosing a package writes it into the Update client settings body", async () => {
  const tpl = (await call("GET", "/api/templates")).data.find((t) => t.name === "Client onboarding");
  const setup = (await call("POST", "/api/setups", { title: "Package", templateId: tpl.id })).data;
  const settingsOf = (s) => s.steps.find((st) => st.label === "Update client settings").body.scheduled_messages.message_package;
  assert.equal(settingsOf(setup), 25000); // the standard package
  const pro = (await call("PUT", `/api/setups/${setup.id}`, { variables: { ...setup.variables, package: "Pro", message_package: 25000 } })).data;
  assert.equal(settingsOf(pro), 25000);
  const basic = (await call("PUT", `/api/setups/${setup.id}`, { variables: { ...pro.variables, package: "Basic", message_package: 10000 } })).data;
  assert.equal(settingsOf(basic), 10000);
});

test("changing the package after settings ran sends settings again", async () => {
  const settings = { label: "Update client settings", method: "PUT", path: "/clients/{{client_id}}/settings", body: { scheduled_messages: { enable_campaigns: false, message_package: 5000, rescheduled_messages_in_days: 30 } } };
  const setup = (await call("POST", "/api/setups", { title: "Ran already", variables: { client_id: 77 }, steps: [settings] })).data;
  const ran = (await call("POST", `/api/setups/${setup.id}/run`, {})).data;
  assert.equal(ran.status, "completed");
  const after = (await call("PUT", `/api/setups/${setup.id}`, { variables: { client_id: 77, package: "Pro", message_package: 25000 } })).data;
  const step = after.steps[0];
  assert.equal(step.body.scheduled_messages.message_package, 25000);
  assert.equal(step.state, "pending");
  assert.equal(after.status, "pending");
  assert.match(after.history[0].message, /sent again on the next run/);
  const before = received.length;
  const rerun = (await call("POST", `/api/setups/${setup.id}/run`, {})).data;
  assert.equal(rerun.status, "completed");
  assert.equal(received[before].body.scheduled_messages.message_package, 25000);
});

test("the issue key saves on the setup and goes to n8n as ?ticket= (GET or POST)", async () => {
  const setup = (await call("POST", "/api/setups", { title: "Ticket", steps: [{ label: "Hi", method: "GET", path: "/users" }] })).data;
  await call("PUT", `/api/setups/${setup.id}`, { jira: { key: "PO-687" } });
  assert.equal((await call("GET", `/api/setups/${setup.id}`)).data.jira.key, "PO-687");

  const count = callbacks.length;
  const failing = (await call("POST", "/api/setups", { title: "Fails", jira: { key: "PO-1" }, steps: [{ label: "Bad", method: "POST", path: "/users", body: { email: "bad" } }] })).data;
  await call("POST", `/api/setups/${failing.id}/run`, {});
  assert.equal(callbacks.length, count, "no ping when the setup fails");

  await call("PUT", "/api/settings", { n8nCallbackMethod: "POST" });
  const done = (await call("POST", `/api/setups/${setup.id}/run`, {})).data;
  assert.equal(done.status, "completed");
  const ping = callbacks.at(-1);
  assert.equal(ping.method, "POST");
  assert.equal(ping.url, "/n8n-callback?ticket=PO-687"); // POST: the details are in the body
  assert.equal(ping.body.ticket, "PO-687");
  assert.match(ping.body.summary, /^Lead Assist setup completed/);
  assert.match(ping.body.result, /Setup completed/);
  assert.equal(ping.body.event, "setup.completed");
  assert.match(done.history[0].message, /Sent POST to n8n for PO-687: HTTP 200/);
  await call("PUT", "/api/settings", { n8nCallbackMethod: "GET" });
});

// POST to the public form endpoint as a client would, through a tunnel.
function submitForm(payload, contentType = "application/json") {
  return new Promise((resolve, reject) => {
    const data = typeof payload === "string" ? payload : JSON.stringify(payload);
    const req = http.request(base + "/form/submit", { method: "POST", headers: { Host: "abc.ngrok.app", "Content-Type": contentType } }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode, data: body ? JSON.parse(body) : null }));
    });
    req.on("error", reject);
    req.end(data);
  });
}

test("the client form submits answers as a new setup, and can update it until it runs", async () => {
  const csv = (company) => `section,item,field,value\ncompany,,company_name,${company}\nsystem,,ats,Tenstreet\nstatus,1,name,New\nstatus,1,continue_messages,yes\n`;
  const first = await submitForm({ csv: csv("Form Co"), ticket: "po-687" });
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.ok(first.data.editToken);
  let setup = (await call("GET", `/api/setups/${first.data.setupId}`)).data;
  assert.equal(setup.source, "form");
  assert.equal(setup.jira.key, "PO-687");
  assert.match(setup.title, /^PO-687 — Form Co/);
  assert.ok(setup.steps.some((s) => s.label === "Create client statuses" && s.body.statuses[0].name === "New"));
  assert.ok(!("formTokenHash" in setup), "the token hash stays on the server");

  // The team fills in an ID; the client then corrects an answer.
  await call("PUT", `/api/setups/${setup.id}`, { variables: { ...setup.variables, client_id: 335 } });
  const again = await submitForm({ csv: csv("Form Co Inc"), setupId: setup.id, editToken: first.data.editToken });
  assert.equal(again.data.setupId, setup.id);
  assert.equal(again.data.updated, true);
  setup = (await call("GET", `/api/setups/${setup.id}`)).data;
  assert.equal(setup.variables.company_name, "Form Co Inc");
  assert.equal(setup.variables.client_id, 335, "IDs the team filled in are kept");

  // A wrong token can't touch it: that makes a new setup instead.
  const other = await submitForm({ csv: csv("Someone Else"), setupId: setup.id, editToken: "nope" });
  assert.notEqual(other.data.setupId, setup.id);
  assert.equal((await call("GET", `/api/setups/${setup.id}`)).data.variables.company_name, "Form Co Inc");

  // Once a step has run, new answers become a new setup.
  const steps = setup.steps.map((s, i) => (i === 0 ? { ...s, state: "succeeded" } : s));
  await call("PUT", `/api/setups/${setup.id}`, { steps });
  const late = await submitForm({ csv: csv("Form Co Late"), setupId: setup.id, editToken: first.data.editToken });
  assert.notEqual(late.data.setupId, setup.id);
  assert.equal(late.data.updated, false);
});

test("form answers are saved online, and two editors can't silently overwrite each other", async () => {
  const created = await call("POST", "/form/data", { answers: { company_name: "Draft Co" }, ticket: "po-9" });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const { key } = created.data;
  assert.match(key, /^[A-Za-z0-9_-]{20,}$/);
  assert.equal(created.data.ticket, "PO-9");

  // Anyone with the link gets the answers back, on any device.
  const page = await fetch(`${base}/form/${key}`);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("referrer-policy"), "no-referrer");
  const loaded = (await call("GET", `/form/data/${key}`)).data;
  assert.deepEqual(loaded.answers, { company_name: "Draft Co" });
  assert.equal(loaded.status, "draft");

  // Two people open it; the first saves, the second's stale save is refused.
  const saved = await call("PUT", `/form/data/${key}`, { answers: { company_name: "Draft Co LLC" }, rev: loaded.rev });
  assert.equal(saved.status, 200);
  const stale = await call("PUT", `/form/data/${key}`, { answers: { company_name: "Old" }, rev: loaded.rev });
  assert.equal(stale.status, 409);
  assert.equal(stale.data.current.answers.company_name, "Draft Co LLC");
  assert.equal((await call("PUT", `/form/data/${key}`, { answers: { company_name: "Mine" }, rev: stale.data.current.rev })).status, 200);

  assert.equal((await call("GET", "/form/data/not-a-real-key-not-a-real")).status, 404);
  assert.equal((await call("PUT", `/form/data/${key}`, { rev: 1 })).status, 400);

  // The dashboard lists it.
  const listed = (await call("GET", "/api/forms")).data.find((f) => f.path === `/form/${key}`);
  assert.equal(listed.company, "Mine");
  assert.equal(listed.status, "draft");
  assert.equal(listed.ticket, "PO-9");
  assert.equal(listed.updatedBy, "client");
});

test("submitting a saved form links it to its setup; resubmitting updates that setup", async () => {
  const csv = (company) => `section,item,field,value\ncompany,,company_name,${company}\nsystem,,ats,Tenstreet\nstatus,1,name,New\n`;
  const { key } = (await call("POST", "/form/data", { answers: { company_name: "Linked Co" } })).data;
  const first = await submitForm({ csv: csv("Linked Co"), answers: { company_name: "Linked Co" }, key, ticket: "PO-77" });
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(first.data.key, key);
  const form = (await call("GET", `/form/data/${key}`)).data;
  assert.equal(form.status, "submitted");
  assert.equal(form.ticket, "PO-77");
  assert.equal(form.rev, first.data.rev);
  const setup = (await call("GET", `/api/setups/${first.data.setupId}`)).data;
  assert.equal(setup.formPath, `/form/${key}`);
  // No token needed with the key: the same setup is updated.
  const again = await submitForm({ csv: csv("Linked Co Inc"), answers: { company_name: "Linked Co Inc" }, key });
  assert.equal(again.data.setupId, setup.id);
  assert.equal(again.data.updated, true);
  const listed = (await call("GET", "/api/forms")).data.find((f) => f.path === `/form/${key}`);
  assert.equal(listed.setupId, setup.id);
  assert.equal(listed.company, "Linked Co Inc");

  // A submit with no saved form still gets one, so it shows in the dashboard.
  const loose = await submitForm({ csv: csv("Loose Co"), answers: { company_name: "Loose Co" } });
  assert.ok(loose.data.key);
  assert.equal((await call("GET", `/form/data/${loose.data.key}`)).data.status, "submitted");
});

test("the dashboard makes pre-filled form links, and deleting one ends its link", async () => {
  const bad = await call("POST", "/api/forms", { ticket: "nope" });
  assert.equal(bad.status, 400);
  const made = (await call("POST", "/api/forms", { ticket: "po-12", company_name: "Prefill Co", contact_email: "pat@prefill.test" })).data;
  assert.match(made.path, /^\/form\/[A-Za-z0-9_-]{20,}$/);
  const key = made.path.split("/").pop();
  const view = (await call("GET", `/form/data/${key}`)).data;
  assert.deepEqual(view.answers, { company_name: "Prefill Co", contact_email: "pat@prefill.test" });
  assert.equal(view.ticket, "PO-12");
  assert.equal((await call("GET", `/api/forms/${made.id}`)).data.answers.company_name, "Prefill Co");
  assert.ok((await call("GET", "/api/backup")).data.forms.some((f) => f.id === made.id));
  await call("DELETE", `/api/forms/${made.id}`, {});
  assert.equal((await call("GET", `/form/data/${key}`)).status, 404);
});

test("the form endpoint only takes JSON and real answers", async () => {
  assert.equal((await submitForm("csv=x", "application/x-www-form-urlencoded")).status, 415);
  const bad = await submitForm({ csv: "not,a,form\n1,2,3\n" });
  assert.equal(bad.status, 400);
  assert.match(bad.data.error, /couldn't be read/);
  assert.equal((await submitForm({})).status, 400);
});

test("saving the Connected Twilio Number writes it into the phone step", async () => {
  const tpl = (await call("GET", "/api/templates")).data.find((t) => t.name === "Client onboarding");
  const setup = (await call("POST", "/api/setups", { title: "Phone", templateId: tpl.id })).data;
  const phoneOf = (s) => s.steps.find((st) => st.label === "Create client phone number").body;
  assert.deepEqual(phoneOf(setup), { number: "{{twilio_number|text}}" });
  const saved = (await call("PUT", `/api/setups/${setup.id}`, { variables: { ...setup.variables, twilio_number: "+16155505456" } })).data;
  assert.deepEqual(phoneOf(saved), { number: "+16155505456" });
  const changed = (await call("PUT", `/api/setups/${setup.id}`, { variables: { ...saved.variables, twilio_number: "+16155500000" } })).data;
  assert.deepEqual(phoneOf(changed), { number: "+16155500000" });
});

test("open Jira items come from the n8n webhook, grouped by epic", async () => {
  const none = (await call("GET", "/api/jira/items")).data;
  assert.equal(none.configured, false);
  const apiBase = (await call("GET", "/api/settings")).data.apiBaseUrl.replace(/\/api\/v1$/, "");
  await call("PUT", "/api/settings", { jiraItemsUrl: `${apiBase}/jira-items` });
  const settings = (await call("GET", "/api/settings")).data;
  assert.equal(settings.jiraItemsUrl, "", "the webhook URL never goes to the browser");
  assert.equal(settings.jiraItemsUrlSet, true);
  await call("POST", "/api/setups", { title: "Acme", jira: { key: "PO-10" } });
  const r = (await call("GET", "/api/jira/items")).data;
  assert.equal(r.count, 2);
  assert.equal(r.groups.length, 1);
  const g = r.groups[0];
  assert.equal(g.key, "PO-10");
  assert.equal(g.client, "Acme");
  assert.equal(g.launchDate, "2027-01-05");
  assert.equal(g.package, "Basic");
  assert.equal(g.onboarding.key, "ONB-12");
  assert.equal(g.url, "https://example.atlassian.test/browse/PO-10");
  assert.equal(g.setup.title, "Acme");
  assert.deepEqual(g.items.map((i) => [i.key, i.status, i.assignee]), [["PO-11", "In Progress", "Sam Example"]]);
});

test("Jira tasks: Add user creates the user, gives application 7, attaches them and sends the login to Jira", async () => {
  const none = (await call("GET", "/api/jira/tasks")).data;
  assert.equal(none.configured, false);
  const apiBase = (await call("GET", "/api/settings")).data.apiBaseUrl.replace(/\/api\/v1$/, "");
  await call("PUT", "/api/settings", { jiraTasksUrl: `${apiBase}/jira-tasks`, n8nCallbackMethod: "POST" });
  assert.equal((await call("GET", "/api/settings")).data.jiraTasksUrl, "", "the webhook URL never goes to the browser");
  await call("POST", "/api/setups", { title: "Acme Trucking — onboarding", variables: { client_id: 812, identity_client_id: 6160, company_name: "Acme Trucking" } });

  const r = (await call("GET", "/api/jira/tasks")).data;
  assert.equal(r.count, 1);
  const [task] = r.tasks;
  assert.equal(task.key, "PO-700");
  assert.equal(task.url, "https://example.atlassian.test/browse/PO-700");
  assert.deepEqual(task.guess, { name: "Dana Smith", email: "dana.smith@acme.test", client: "Acme Trucking" });
  assert.deepEqual(task.client, { name: "Acme Trucking", client_id: "812", identity_client_id: "6160" });

  const bad = await call("POST", "/api/jira/tasks/PO-700/add-user", { name: "Dana", email: "nope" });
  assert.equal(bad.status, 400);

  const before = received.length;
  const callbacksBefore = callbacks.length;
  const rec = (await call("POST", "/api/jira/tasks/PO-700/add-user", { name: "Dana Smith", email: "dana.smith@acme.test", client_id: "812", identity_client_id: "6160", client_name: "Acme Trucking" })).data;
  assert.equal(rec.status, "completed", JSON.stringify(rec.steps));
  const sent = received.slice(before);
  assert.deepEqual(sent.map((x) => `${x.method} ${x.url}`), ["POST /admin/api/v1/users", "POST /admin/api/application_users", "POST /api/v1/clients/812/users"]);
  assert.deepEqual(sent[0].body, { name: "Dana Smith", email: "dana.smith@acme.test", password: "dana.smith@acme.test123!", client_id: 6160 });
  const userId = rec.userId;
  assert.ok(userId);
  assert.deepEqual(sent[1].body, { user_id: userId, application_id: 7 });
  assert.deepEqual(sent[2].body, { user_id: userId });

  const [cb] = callbacks.slice(callbacksBefore);
  assert.equal(cb.method, "POST");
  assert.match(cb.url, /ticket=PO-700/);
  assert.equal(cb.body.summary, "User Name - dana.smith@acme.test\nPassword - dana.smith@acme.test123!");
  assert.equal(cb.body.username, "dana.smith@acme.test");
  assert.equal(cb.body.password, "dana.smith@acme.test123!");
  // Only the Users API and Jira get the password: the app shows *****.
  assert.doesNotMatch(JSON.stringify(rec), /123!/);
  assert.doesNotMatch(JSON.stringify((await call("GET", "/api/jira/tasks")).data), /123!/);

  // Comments: the ticket's own, plus the login the app sent (not in Jira yet).
  let shown = (await call("GET", "/api/jira/tasks")).data.tasks[0].comments;
  assert.deepEqual(shown.map((c) => [c.body, c.source, c.fromApp]), [
    ["Approved.", "jira", false],
    ["User Name - dana.smith@acme.test\nPassword - *****", "app", true],
  ]);
  assert.equal(shown[0].author, "Riley Example");
  // Once n8n has posted it, the Jira comment is marked as from this app.
  jiraComments.push({ id: "2", author: { displayName: "Automation" }, created: new Date().toISOString(), body: "User Name - dana.smith@acme.test\nPassword - dana.smith@acme.test123!" });
  shown = (await call("GET", "/api/jira/tasks")).data.tasks[0].comments;
  assert.deepEqual(shown.map((c) => [c.author, c.source, c.fromApp]), [["Riley Example", "jira", false], ["Automation", "jira", true]]);

  // The task now shows as done; running it again doesn't repeat the user
  // calls, but sends the login to Jira again.
  const again = (await call("GET", "/api/jira/tasks")).data.tasks[0];
  assert.equal(again.userTask.status, "completed");
  const n = received.length;
  const c = callbacks.length;
  await call("POST", "/api/jira/tasks/PO-700/add-user", { name: "Dana Smith", email: "dana.smith@acme.test", client_id: "812", identity_client_id: "6160" });
  assert.equal(received.length, n);
  assert.equal(callbacks.length, c + 1);
  assert.match(callbacks.at(-1).url, /ticket=PO-700/);
  await call("PUT", "/api/settings", { n8nCallbackMethod: "GET" });
});

test("Jira tasks: Send test posts a made-up login to the given webhook", async () => {
  const apiBase = (await call("GET", "/api/settings")).data.apiBaseUrl.replace(/\/api\/v1$/, "");
  const before = callbacks.length;
  const r = (await call("POST", "/api/jira/tasks/test-login", { url: `${apiBase}/n8n-callback/test`, method: "POST", ticket: "po-701" })).data;
  assert.equal(r.ok, true, r.error);
  const [cb] = callbacks.slice(before);
  assert.match(cb.url, /^\/n8n-callback\/test\?ticket=PO-701$/);
  assert.equal(cb.body.test, true);
  assert.equal(cb.body.summary, "User Name - test.user@example.com\nPassword - test.user@example.com123!");
  assert.equal(r.payload.password, "*****");
  assert.equal(r.payload.summary, "User Name - test.user@example.com\nPassword - *****");
  const get = (await call("POST", "/api/jira/tasks/test-login", { url: `${apiBase}/n8n-callback/test`, method: "GET" })).data;
  assert.equal(get.ok, true);
  assert.match(callbacks.at(-1).url, /ticket=PO-0000&status=completed&summary=User\+Name/);
});

test("client list: import from Excel, edit, and pick IDs from it", async () => {
  const data = fs.readFileSync(new URL("./fixtures/clients.xlsx", import.meta.url)).toString("base64");
  const preview = (await call("POST", "/api/clients/import", { filename: "clients.xlsx", data, preview: true })).data;
  assert.equal(preview.valid, 3);
  assert.equal(preview.rows, 4);
  assert.equal(preview.withoutIdentity, 1);
  const r = (await call("POST", "/api/clients/import", { filename: "clients.xlsx", data })).data;
  assert.deepEqual([r.added, r.updated, r.skipped, r.total], [3, 0, 1, 3]);
  const list = (await call("GET", "/api/clients")).data;
  assert.deepEqual(list.map((c) => [c.name, c.client_id, c.identity_client_id]), [["Demo Logistics", "10", "510"], ["Example Carriers & Co", "11", ""], ["Sample Freight", "12", "512"]]);

  // Importing again changes nothing; a CSV can update one.
  assert.equal((await call("POST", "/api/clients/import", { filename: "clients.xlsx", data })).data.unchanged, 3);
  const csv = Buffer.from("Name,Lead Assist ID,Conversion Identity ID\nExample Carriers & Co,11,611\n").toString("base64");
  assert.equal((await call("POST", "/api/clients/import", { filename: "c.csv", data: csv })).data.updated, 1);

  const added = (await call("POST", "/api/clients", { name: "Typed Client", client_id: "13", identity_client_id: "" })).data;
  assert.equal((await call("POST", "/api/clients", { name: "Dup", client_id: "13" })).status, 400);
  await call("PUT", `/api/clients/${added.id}`, { name: "Typed Client", client_id: "13", identity_client_id: "613" });
  const known = (await call("GET", "/api/clients/known")).data;
  assert.deepEqual(known.find((c) => c.client_id === "13"), { name: "Typed Client", client_id: "13", identity_client_id: "613" });
  assert.equal(known.find((c) => c.client_id === "11").identity_client_id, "611");

  // Replace keeps only the file's clients.
  const replaced = (await call("POST", "/api/clients/import", { filename: "clients.xlsx", data, mode: "replace" })).data;
  assert.equal(replaced.removed, 1);
  assert.equal(replaced.total, 3);
  assert.equal((await call("DELETE", `/api/clients/${added.id}`)).status, 404);
});

test("Jira tasks: Add questions posts each question, then the summary to Jira", async () => {
  const description = "*Question 1:* Do you own your own truck?\n\n* Yes — Allow applicant to proceed.\n* No — Display Question 2.\n\n*Question 2:* Are you interested in getting your own truck?\n\n* Yes — Allow applicant to proceed.\n* No — Display disqualification message and block submission.";
  const draft = (await call("POST", "/api/jira/tasks/PO-702/questions/draft", { description })).data;
  assert.equal(draft.source, "parser");
  assert.equal(draft.questions.length, 2);
  const noKey = await call("POST", "/api/jira/tasks/PO-702/questions/draft", { description, useClaude: true });
  assert.equal(noKey.status, 502);
  assert.match(noKey.data.error, /ANTHROPIC_API_KEY/);

  assert.equal((await call("POST", "/api/jira/tasks/PO-702/questions", { client_id: "812", questions: [{ body: { key: "bad key" } }] })).status, 400);
  assert.ok(draft.keys.some((k) => k.value === "custom_field_10" && k.label === "Custom Field 10"));

  const before = received.length;
  const c = callbacks.length;
  const rec = (await call("POST", "/api/jira/tasks/PO-702/questions", { client_id: "812", client_name: "Acme Trucking", questions: draft.questions })).data;
  assert.equal(rec.status, "completed", JSON.stringify(rec));
  const sent = received.slice(before);
  assert.deepEqual(sent.map((x) => `${x.method} ${x.url}`), ["POST /api/v1/clients/812/questions", "POST /api/v1/clients/812/questions"]);
  assert.deepEqual(sent[0].body, { key: "custom_field_1", rank: 1, question_regex: "Do you own your own truck\\?" });
  const [cb] = callbacks.slice(c);
  assert.match(cb.url, /ticket=PO-702/);
  assert.match(decodeURIComponent(cb.url.replace(/\+/g, " ")), /Lead email questions added to Acme Trucking \(Lead Assist client 812\):\n1\. Do you own your own truck\? → Custom Field 1 \(key custom_field_1, rank 1\)/);
});

test("profile questions: import, map to form fields, one question per field", async () => {
  const csv = "ID,Subtopic,QuestionType,Short Name\n12,Company Information,Text Box,Company Website\n11,Company Information,Text Box,Main Website URL\n10,Reputation Management,Password,Example Site Password\n,Other,Text Box,No ID\n";
  const data = Buffer.from(csv).toString("base64");
  const preview = (await call("POST", "/api/profile-questions/import", { filename: "q.csv", data, preview: true })).data;
  assert.deepEqual([preview.valid, preview.rows, preview.subtopics], [3, 4, 2]);
  const r = (await call("POST", "/api/profile-questions/import", { filename: "q.csv", data })).data;
  assert.deepEqual([r.added, r.skipped, r.total], [3, 1, 3]);

  let list = (await call("GET", "/api/profile-questions")).data;
  assert.deepEqual(list.questions.map((q) => q.id), ["10", "11", "12"]);
  assert.ok(list.fields.some((f) => f.key === "website"));
  assert.equal((await call("PUT", "/api/profile-questions/12", { field: "website" })).status, 200);
  // Mapping the field to another question takes it from the first.
  const moved = (await call("PUT", "/api/profile-questions/11", { field: "website" })).data;
  assert.equal(moved.unmapped.id, "12");
  assert.equal((await call("PUT", "/api/profile-questions/10", { field: "website" })).status, 400);
  assert.equal((await call("PUT", "/api/profile-questions/11", { field: "not_a_field" })).status, 400);
  assert.equal((await call("PUT", "/api/profile-questions/99", { field: "website" })).status, 404);

  // Importing again keeps the mapping.
  await call("POST", "/api/profile-questions/import", { filename: "q.csv", data });
  list = (await call("GET", "/api/profile-questions")).data;
  assert.deepEqual(list.questions.map((q) => [q.id, q.field]), [["10", ""], ["11", "website"], ["12", ""]]);
});
