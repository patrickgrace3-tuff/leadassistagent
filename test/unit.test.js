import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Keep tests away from your real settings and data.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "la-unit-"));
process.env.LEADASSIST_CONFIG = path.join(tmp, "config.json");
process.env.LEADASSIST_DATA_DIR = path.join(tmp, "data");
process.env.LEADASSIST_SPEC = path.join(tmp, "openapi.json");

const { fill, fillString, variablesUsed } = await import("../server/template.js");
const { parseSpec, relativePath } = await import("../server/openapi.js");
const { normalizePayload, adfToText } = await import("../server/webhook.js");
const store = await import("../server/store.js");
const { buildUrl } = await import("../server/leadassist.js");
const { saveConfig } = await import("../server/config.js");

const fixture = JSON.parse(fs.readFileSync(new URL("./fixtures/sample-spec.json", import.meta.url), "utf8"));

test("placeholders keep their type when they are the whole value", () => {
  const ctx = { variables: { client_id: 42, name: "Acme" } };
  assert.deepEqual(fill({ id: "{{client_id}}", label: "Client {{name}}" }, ctx), { id: 42, label: "Client Acme" });
});

test("path placeholders are URL-encoded", () => {
  assert.equal(fillString("/clients/{{c}}/statuses", { variables: { c: "a b" } }, { encode: true }), "/clients/a%20b/statuses");
});

test("earlier step results can be referenced", () => {
  const ctx = { variables: {}, steps: [{ id: "s1", label: "Create client", state: "succeeded", result: { data: { id: 7 } } }] };
  assert.equal(fillString("{{steps.1.result.data.id}}", ctx), 7);
  assert.equal(fillString("{{steps.s1.result.data.id}}", ctx), 7);
});

test("missing variables and unfinished steps are errors, never sent literally", () => {
  assert.throws(() => fillString("{{client_id}}", { variables: {} }), /not set/);
  assert.throws(() => fillString("{{client_id}}", { variables: { client_id: "" } }), /empty/);
  const ctx = { steps: [{ id: "s1", label: "x", state: "failed" }] };
  assert.throws(() => fillString("{{steps.1.result.data.id}}", ctx), /not succeeded/);
});

test("variablesUsed lists plain variables only", () => {
  const used = variablesUsed({ a: "{{client_id}}", b: ["{{steps.1.result.id}}", "{{jira.key}} {{region}}"] });
  assert.deepEqual([...used].sort(), ["client_id", "region"]);
});

test("parseSpec resolves $refs, allOf and shared path parameters", () => {
  const { operations, info } = parseSpec(fixture);
  assert.equal(info.operationCount, 4);
  assert.equal(info.authHeader, "X-Conversion-Identity-Token");
  assert.equal(info.serverPath, "/api/v1");
  assert.deepEqual(info.tags.map((t) => t.name), ["Clients", "Users"]);

  const createUser = operations.find((o) => o.operationId === "createUser");
  assert.equal(createUser.fullPath, "/api/v1/users");
  assert.equal(createUser.body.required, true);
  assert.deepEqual(createUser.body.template.business_hours, { from: 8, to: 17 });
  assert.equal(createUser.body.template.role, "admin");
  const fieldNames = createUser.body.fields.map((f) => f.name);
  assert.ok(fieldNames.includes("business_hours.from"));
  assert.equal(createUser.body.fields.find((f) => f.name === "email").required, true);

  const status = operations.find((o) => o.specPath === "/clients/{client}/statuses");
  assert.equal(status.parameters[0].name, "client");
  assert.equal(status.parameters[0].required, true);
  assert.equal(status.body.template.active, true);
  assert.deepEqual(status.body.fields.filter((f) => f.required).map((f) => f.name), ["name"]);
});

test("relativePath strips the API base path", () => {
  const { operations } = parseSpec(fixture);
  assert.equal(relativePath(operations.find((o) => o.operationId === "createUser")), "/users");
});

test("parseSpec handles Swagger 2.0 body and basePath", () => {
  const { operations } = parseSpec({
    swagger: "2.0",
    basePath: "/api/v1",
    paths: {
      "/users": {
        post: {
          tags: ["Users"],
          parameters: [{ in: "body", name: "body", required: true, schema: { type: "object", properties: { email: { type: "string" } } } }],
        },
      },
    },
  });
  assert.equal(operations[0].fullPath, "/api/v1/users");
  assert.deepEqual(operations[0].body.template, { email: "" });
});

test("Jira descriptions in Atlassian Document Format become text", () => {
  const adf = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Line one" }] }, { type: "paragraph", content: [{ type: "text", text: "Line two" }] }] };
  assert.equal(adfToText(adf).trim(), "Line one\nLine two");
});

test("webhook payload: raw Jira issue + template + variables", () => {
  store.seedDefaults();
  const data = normalizePayload({
    issue: {
      key: "OPS-9",
      self: "https://acme.atlassian.net/rest/api/3/issue/1001",
      fields: { summary: "Set up Acme", reporter: { displayName: "Dana" }, customfield_100: { value: "Gold" } },
    },
    template: "Standard client statuses",
    variables: { client_id: 298 },
  });
  assert.equal(data.jira.key, "OPS-9");
  assert.equal(data.jira.url, "https://acme.atlassian.net/browse/OPS-9");
  assert.equal(data.jira.fields.customfield_100, "Gold");
  assert.equal(data.title, "OPS-9 — Set up Acme");
  assert.equal(data.variables.client_id, 298);
  assert.equal(data.steps.length, 1); // all statuses in one call
  assert.equal(data.steps[0].body.statuses.length, 4);
  assert.deepEqual(data.missingTemplates, []);
});

test("unknown templates are reported, not fatal", () => {
  const data = normalizePayload({ template: "Nope" });
  assert.deepEqual(data.missingTemplates, ["Nope"]);
});

test("built-in templates are added to an app that was already seeded", () => {
  // This app has already seeded the statuses template; onboarding is new.
  const names = store.listTemplates().map((t) => t.name);
  assert.ok(names.includes("Standard client statuses"));
  assert.ok(names.includes("Client onboarding"));
  // Deleting a built-in keeps it deleted.
  const onboarding = store.getTemplate("Client onboarding");
  store.deleteTemplate(onboarding.id);
  store.seedDefaults();
  assert.equal(store.getTemplate("Client onboarding"), null);
});

test("an older Client onboarding copy is upgraded, and the retired user template removed", () => {
  const onboarding = store.saveTemplate({ name: "Client onboarding", variables: { client_id: "" }, steps: [{ label: "Old", method: "GET", path: "/x" }] });
  store.saveTemplate({ name: "Add a client user", steps: [{ label: "User", method: "POST", path: "/users" }] });
  const db = JSON.parse(fs.readFileSync(path.join(process.env.LEADASSIST_DATA_DIR, "db.json"), "utf8"));
  db.seededKeys = ["standard-statuses", "client-onboarding", "client-user"];
  db.seededVersions = { "client-onboarding": 1, "client-user": 1 };
  fs.writeFileSync(path.join(process.env.LEADASSIST_DATA_DIR, "db.json"), JSON.stringify(db));
  store.reload();
  store.seedDefaults();
  const upgraded = store.getTemplate("Client onboarding");
  assert.equal(upgraded.id, onboarding.id);
  assert.equal(upgraded.steps.length, 14);
  assert.deepEqual(Object.keys(upgraded.variables), ["client_id", "identity_client_id", "twilio_number", "company_name", "event_email", "from_email", "tenstreet_company_id", "leadflex_url", "message_package", "user_name", "user_email"]);
  assert.equal(store.getTemplate("Add a client user"), null);

  // Applying it points the attach step at the new id of the create step.
  const steps = store.stepsFromTemplate(upgraded);
  const [create, application, attach] = steps.slice(-3);
  assert.notEqual(create.id, "step_onboarding_user");
  assert.equal(attach.body.user_id, `{{steps.${create.id}.result.data.data.id}}`);
  assert.deepEqual(application.body, { user_id: `{{steps.${create.id}.result.data.data.id}}`, application_id: 7 });
  assert.equal(application.api, "users");
});

test("a version 2 Client onboarding keeps its edits and moves users to the Identity server ID", () => {
  const tpl = store.getTemplate("Client onboarding");
  // Make it look like version 2, with an edit the user made.
  const v2 = tpl.steps.map((st) =>
    st.path === "/users" ? { ...st, body: { ...st.body, client_id: "{{client_id}}" } }
    : st.path === "/clients/{{client_id}}/users" ? { ...st, path: "/clients/{{identity_client_id}}/users" }
    : st.label === "Create scheduled messages" ? { ...st, body: { campaigns: [] }, needsReview: false }
    : st
  );
  const { identity_client_id, ...vars } = tpl.variables;
  store.saveTemplate({ ...tpl, steps: v2, variables: vars });
  const dbFile = path.join(process.env.LEADASSIST_DATA_DIR, "db.json");
  const db = JSON.parse(fs.readFileSync(dbFile, "utf8"));
  db.seededVersions["client-onboarding"] = 2;
  const verify = db.templates.find((t) => t.name === "Client onboarding").steps.find((st) => st.path === "/clients/verify");
  delete verify.query.conversion_identity_id;
  verify.needsReview = true;
  fs.writeFileSync(dbFile, JSON.stringify(db));
  store.reload();
  store.seedDefaults();

  const after = store.getTemplate("Client onboarding");
  const step = (label) => after.steps.find((st) => st.label === label);
  assert.deepEqual(step("Create scheduled messages").body, { campaigns: [] }); // edit kept
  assert.equal(step("Create user").body.client_id, "{{identity_client_id}}");
  assert.equal(step("Attach user to the client").path, "/clients/{{client_id}}/users"); // the Lead Assist client ID
  assert.deepEqual(Object.keys(after.variables).slice(0, 2), ["client_id", "identity_client_id"]);
  assert.deepEqual(step("Verify the client exists").query, { conversion_identity_id: "{{identity_client_id}}" });
  assert.equal(step("Verify the client exists").needsReview, false);
});

test("setups made before the Identity server ID are fixed once at startup", () => {
  const setup = store.createSetup({
    title: "Old setup",
    variables: { client_id: 335, identity_client_id: 739 },
    steps: [
      { label: "Verify the client exists", method: "GET", path: "/clients/verify", body: null, needsReview: true, state: "failed", error: "HTTP 422" },
      { label: "Create user", method: "POST", path: "/users", body: { name: "A", email: "a@x.test", client_id: "{{client_id}}" } },
      { label: "Attach", method: "POST", path: "/clients/{{identity_client_id}}/users", body: { user_id: 1 }, state: "failed", error: "HTTP 404" },
      { label: "Statuses", method: "POST", path: "/clients/{{client_id}}/statuses", body: {} },
    ],
  });
  const dbFile = path.join(process.env.LEADASSIST_DATA_DIR, "db.json");
  const db = JSON.parse(fs.readFileSync(dbFile, "utf8"));
  db.migrations = [];
  fs.writeFileSync(dbFile, JSON.stringify(db));
  store.reload();
  store.seedDefaults();

  const [verify, user, application, attach, statuses] = store.getSetup(setup.id).steps;
  assert.deepEqual(verify.query, { conversion_identity_id: "{{identity_client_id}}" });
  assert.equal(verify.needsReview, false);
  assert.equal(verify.state, "pending");
  assert.equal(verify.error, null);
  assert.equal(user.body.client_id, "{{identity_client_id}}");
  assert.deepEqual(application.body, { user_id: `{{steps.${user.id}.result.data.data.id}}`, application_id: 7 }); // added after Create user
  assert.equal(application.path, "/api/application_users");
  assert.equal(attach.path, "/clients/{{client_id}}/users"); // attach uses the Lead Assist client ID
  assert.equal(attach.state, "pending"); // the 404 can run again
  assert.equal(statuses.path, "/clients/{{client_id}}/statuses");
});

test("|text sends a number as text", () => {
  assert.deepEqual(fill({ id: "{{n|text}}", n: "{{n}}" }, { variables: { n: 12345 } }), { id: "12345", n: 12345 });
  assert.deepEqual([...variablesUsed({ id: "{{n|text}}" })], ["n"]);
});

test("an empty Update client settings step in an old setup gets the settings body", () => {
  const setup = store.createSetup({
    title: "Old settings",
    variables: { client_id: 335 },
    steps: [
      { label: "Update client settings", method: "PUT", path: "/clients/{{client_id}}/settings", body: {}, needsReview: true },
      { label: "Edited settings", method: "PUT", path: "/clients/{{client_id}}/settings", body: { account_name: "Mine" } },
    ],
  });
  const dbFile = path.join(process.env.LEADASSIST_DATA_DIR, "db.json");
  const db = JSON.parse(fs.readFileSync(dbFile, "utf8"));
  db.migrations = ["identity-steps"];
  fs.writeFileSync(dbFile, JSON.stringify(db));
  store.reload();
  store.seedDefaults();
  const after = store.getSetup(setup.id);
  assert.equal(after.steps[0].body.account_name, "{{company_name}}");
  assert.equal(after.steps[0].needsReview, false);
  assert.deepEqual(after.steps[1].body, { account_name: "Mine" }); // edits kept
  assert.equal(after.variables.event_email, "");
  assert.equal(after.variables.client_id, 335);
});

test("needs-review email and jobs/load steps in an old setup become ready", () => {
  const setup = store.createSetup({
    title: "Old email",
    variables: { client_id: 335 },
    steps: [
      { label: "Create client email address", method: "POST", path: "/clients/{{client_id}}/email", body: {}, needsReview: true, state: "failed", error: "needs review" },
      { label: "Load jobs for the client", method: "POST", path: "/clients/{{client_id}}/jobs/load", body: {}, needsReview: true },
    ],
  });
  const dbFile = path.join(process.env.LEADASSIST_DATA_DIR, "db.json");
  const db = JSON.parse(fs.readFileSync(dbFile, "utf8"));
  db.migrations = ["identity-steps", "settings-body"];
  fs.writeFileSync(dbFile, JSON.stringify(db));
  store.reload();
  store.seedDefaults();
  const [email, jobs] = store.getSetup(setup.id).steps;
  assert.equal(jobs.needsReview, false);
  assert.equal(email.needsReview, false);
  assert.equal(email.state, "pending");
  assert.equal(email.path, "/clients/{{client_id}}/email");
});

test("message steps in old setups get campaigns, from the setup sheet when there is one", () => {
  const sheet = {
    messages: [{ name: "Welcome SMS", channel: "sms", timing: "Immediate", delayHours: 0, statuses: ["New"], approval: "approved", subject: "", text: "Hi [lead_first_name], apply: [FULL APPLICATION LINK]" }],
    statuses: [{ name: "New", continueMessages: "no" }],
  };
  const fromSheet = store.createSetup({
    title: "Sheet setup",
    variables: { client_id: 335 },
    steps: [
      { label: "Scheduled message: Welcome SMS", method: "POST", path: "/clients/{{client_id}}/scheduled-messages", body: {}, needsReview: true, state: "failed", error: "needs review" },
      { label: "Create auto-triggered messages", method: "POST", path: "/clients/{{client_id}}/auto-triggered-messages", body: {}, needsReview: true },
    ],
  });
  store.updateSetup(fromSheet.id, { sheet });
  const plain = store.createSetup({
    title: "Template setup",
    steps: [{ label: "Create scheduled messages", method: "POST", path: "/clients/{{client_id}}/scheduled-messages", body: {}, needsReview: true }],
  });
  const dbFile = path.join(process.env.LEADASSIST_DATA_DIR, "db.json");
  const db = JSON.parse(fs.readFileSync(dbFile, "utf8"));
  db.migrations = ["identity-steps", "settings-body", "email-ready", "jobs-load-ready"];
  fs.writeFileSync(dbFile, JSON.stringify(db));
  store.reload();
  store.seedDefaults();

  const [welcome, auto] = store.getSetup(fromSheet.id).steps;
  assert.equal(welcome.needsReview, false);
  assert.equal(welcome.state, "pending");
  assert.equal(welcome.body.campaigns[0].message, "Hi [lead_first_name], apply: [application_link]");
  assert.equal(auto.needsReview, true);
  assert.equal(auto.body.campaigns.length, 2); // no status keeps messaging: examples
  const [example] = store.getSetup(plain.id).steps;
  assert.equal(example.needsReview, true);
  assert.deepEqual(example.body.campaigns.map((c) => c.message_platform), ["email", "sms"]);
});

test("the Twilio number step is removed from old setups unless it already ran", () => {
  const twilio = { label: "Create a Twilio phone number", method: "POST", path: "/clients/{{client_id}}/twilio-client-numbers", body: {} };
  const pending = store.createSetup({ title: "Twilio pending", steps: [{ label: "Phone", method: "POST", path: "/clients/{{client_id}}/phone" }, twilio] });
  const done = store.createSetup({ title: "Twilio done", steps: [{ ...twilio, state: "succeeded" }] });
  const dbFile = path.join(process.env.LEADASSIST_DATA_DIR, "db.json");
  const db = JSON.parse(fs.readFileSync(dbFile, "utf8"));
  db.migrations = db.migrations.filter((k) => k !== "remove-twilio-step");
  fs.writeFileSync(dbFile, JSON.stringify(db));
  store.reload();
  store.seedDefaults();
  assert.deepEqual(store.getSetup(pending.id).steps.map((s) => s.label), ["Phone"]);
  assert.equal(store.getSetup(done.id).steps.length, 1);
});

test("old sheet setups use the contact email for event_email", () => {
  const setup = store.createSetup({
    title: "Old event email",
    variables: { event_email: "" },
    missing: ["LeadFlex URL", "Email for lead event notifications (the event_email variable, used in client settings)"],
    steps: [],
  });
  store.updateSetup(setup.id, { sheet: { contactEmail: "pat@client.test" } });
  const dbFile = path.join(process.env.LEADASSIST_DATA_DIR, "db.json");
  const db = JSON.parse(fs.readFileSync(dbFile, "utf8"));
  db.migrations = db.migrations.filter((k) => k !== "event-email-contact");
  fs.writeFileSync(dbFile, JSON.stringify(db));
  store.reload();
  store.seedDefaults();
  const after = store.getSetup(setup.id);
  assert.equal(after.variables.event_email, "pat@client.test");
  assert.deepEqual(after.missing, ["LeadFlex URL"]);
});

test("separate message steps in old setups are merged into one call", () => {
  const campaign = (title) => ({ message_platform: "sms", time_unit: "hours", units: 24, title, message: "Hi", send_to_previously_completed_applicants: false, filters: [], lead_sources: ["All"] });
  const step = (name, extra = {}) => ({ label: `Scheduled message: ${name}`, method: "POST", path: "/clients/{{client_id}}/scheduled-messages", body: { campaigns: [campaign(name)] }, ...extra });
  const setup = store.createSetup({
    title: "Old messages",
    steps: [
      { label: "Settings", method: "PUT", path: "/clients/{{client_id}}/settings", body: {} },
      step("Welcome"),
      step("Sent already", { state: "succeeded" }),
      step("24-hour", { needsReview: true }),
      step("Skipped", { disabled: true }),
      { label: "Jobs", method: "POST", path: "/clients/{{client_id}}/jobs/load", body: {} },
    ],
  });
  const dbFile = path.join(process.env.LEADASSIST_DATA_DIR, "db.json");
  const db = JSON.parse(fs.readFileSync(dbFile, "utf8"));
  db.migrations = db.migrations.filter((k) => k !== "merge-message-steps");
  fs.writeFileSync(dbFile, JSON.stringify(db));
  store.reload();
  store.seedDefaults();
  const steps = store.getSetup(setup.id).steps;
  assert.deepEqual(steps.map((s) => s.label), ["Settings", "Create scheduled messages", "Scheduled message: Sent already", "Scheduled message: Skipped", "Jobs"]);
  const combined = steps[1];
  assert.deepEqual(combined.body.campaigns.map((c) => c.title), ["Welcome", "24-hour"]);
  assert.equal(combined.needsReview, true);
});

test("separate status steps in old setups and templates are merged into one call", () => {
  const status = (name, priority, extra = {}) => ({
    label: `Create client status: ${name}`, method: "POST", path: "/clients/{{client_id}}/statuses",
    body: { name, priority, active: true, not_qualified: false, allow_scheduled_calls: false }, needsReview: false, ...extra,
  });
  const setup = store.createSetup({
    title: "Old statuses",
    steps: [
      { label: "Settings", method: "PUT", path: "/clients/{{client_id}}/settings", body: {} },
      status("Done already", 1, { state: "succeeded" }),
      status("New", 2),
      status("Hired", 3, { needsReview: true }),
      status("Skipped", 4, { disabled: true }),
      { label: "Jobs", method: "POST", path: "/clients/{{client_id}}/jobs/load", body: {} },
    ],
  });
  const tpl = store.getTemplate("Standard client statuses");
  store.saveTemplate({ ...tpl, steps: [status("Lead", 1), status("Driver", 2, { body: { name: "Driver", priority: 2, active: true, not_qualified: false, allow_scheduled_calls: true } })] });
  const dbFile = path.join(process.env.LEADASSIST_DATA_DIR, "db.json");
  const db = JSON.parse(fs.readFileSync(dbFile, "utf8"));
  db.migrations = db.migrations.filter((k) => k !== "merge-status-steps");
  db.seededVersions["standard-statuses"] = 1;
  fs.writeFileSync(dbFile, JSON.stringify(db));
  store.reload();
  store.seedDefaults();

  const steps = store.getSetup(setup.id).steps;
  assert.deepEqual(steps.map((s) => s.label), ["Settings", "Create client status: Done already", "Create client statuses", "Create client status: Skipped", "Jobs"]);
  assert.deepEqual(steps[2].body.statuses.map((s) => s.name), ["New", "Hired"]);
  assert.equal(steps[2].needsReview, true);
  // The template keeps its edits, now in one step.
  const upgraded = store.getTemplate("Standard client statuses");
  assert.equal(upgraded.steps.length, 1);
  assert.deepEqual(upgraded.steps[0].body.statuses.map((s) => [s.name, s.allow_scheduled_calls]), [["Lead", false], ["Driver", true]]);
});

test("a setup's status follows its steps once a failed step is fixed, skipped or removed", () => {
  const step = (label, extra = {}) => ({ label, method: "POST", path: `/clients/{{client_id}}/${label}`, body: {}, needsReview: false, ...extra });
  const setup = store.createSetup({ title: "Status", steps: [step("a", { state: "succeeded" }), step("b", { state: "failed", error: "422" }), step("c")] });
  store.updateSetup(setup.id, { status: "failed" });
  const [a, b, c] = store.getSetup(setup.id).steps;

  // Renaming doesn't change it; skipping the failed step does.
  store.updateSetup(setup.id, { title: "Status 2" });
  assert.equal(store.getSetup(setup.id).status, "failed");
  store.updateSetup(setup.id, { steps: [a, { ...b, disabled: true }, c] });
  assert.equal(store.getSetup(setup.id).status, "pending");

  // Un-skipped and still failed: failed again. Editing its request clears it.
  store.updateSetup(setup.id, { steps: [a, b, c] });
  assert.equal(store.getSetup(setup.id).status, "failed");
  store.updateSetup(setup.id, { steps: [a, { ...b, body: { fixed: true } }, c] });
  const fixed = store.getSetup(setup.id);
  assert.equal(fixed.status, "pending");
  assert.equal(fixed.steps[1].state, "pending");
  assert.equal(fixed.steps[1].error, "");

  // Every remaining step succeeded: completed. A manual status sticks.
  store.updateSetup(setup.id, { steps: [a] });
  assert.equal(store.getSetup(setup.id).status, "completed");
  store.updateSetup(setup.id, { status: "cancelled" });
  store.updateSetup(setup.id, { steps: [a, step("d")] });
  assert.equal(store.getSetup(setup.id).status, "cancelled");
});

test("missing items go away once filled in, reviewed or run, and can be ticked off", () => {
  const setup = store.createSetup({
    title: "Missing",
    variables: { leadflex_url: "" },
    missing: ["LeadFlex URL", "Approval of these messages: Welcome SMS", "Not qualified / allow scheduled calls (sent as No) for: New", "Something else"],
    steps: [
      { label: "Messages", method: "POST", path: "/clients/{{client_id}}/scheduled-messages", body: { campaigns: [] }, needsReview: true },
      { label: "Statuses", method: "POST", path: "/clients/{{client_id}}/statuses", body: { statuses: [] }, needsReview: false },
    ],
  });
  assert.equal(store.openMissing(store.getSetup(setup.id)).length, 4);
  const s = store.getSetup(setup.id);
  store.updateSetup(setup.id, {
    variables: { leadflex_url: "https://x.leadflex.test" },
    steps: [{ ...s.steps[0], needsReview: false }, { ...s.steps[1], state: "succeeded" }],
  });
  assert.deepEqual(store.openMissing(store.getSetup(setup.id)), ["Something else"]);
});

test("the n8n summary says what was set up, in words", async () => {
  const { setupReport } = await import("../server/report.js");
  const ok = (extra) => ({ state: "succeeded", ...extra });
  const text = setupReport({
    status: "completed",
    variables: { company_name: "Acme Trucking", client_id: 336, identity_client_id: 740, twilio_number: "+17242133307", message_package: 25000 },
    steps: [
      ok({ label: "Verify", method: "GET", path: "/clients/verify" }),
      ok({ label: "Settings", method: "PUT", path: "/clients/{{client_id}}/settings", request: { path: "/clients/336/settings", body: { scheduled_messages: { message_package: 25000 } } } }),
      ok({ label: "Phone", method: "POST", path: "/clients/{{client_id}}/phone", request: { path: "/clients/336/phone", body: { number: "+17242133307" } } }),
      ok({ label: "Statuses", method: "POST", path: "/clients/{{client_id}}/statuses", request: { path: "/clients/336/statuses", body: { statuses: [{ name: "New" }, { name: "Hired" }] } } }),
      ok({ label: "Messages", method: "POST", path: "/clients/{{client_id}}/scheduled-messages", request: { path: "/clients/336/scheduled-messages", body: { campaigns: [{ title: "Welcome SMS" }, { title: "24-hour SMS" }] } } }),
      ok({ label: "Create user", method: "POST", path: "/users", request: { path: "/users", body: { name: "Jane Doe", email: "jane@acme.test" } }, result: { data: { data: { id: 9 } } } }),
      ok({ label: "Attach", method: "POST", path: "/clients/{{identity_client_id}}/users", request: { path: "/clients/740/users", body: { user_id: 9 } } }),
      { label: "Create a lead email question", method: "POST", path: "/clients/{{client_id}}/questions", disabled: true, state: "skipped" },
    ],
  });
  assert.equal(
    text,
    [
      "Lead Assist setup completed for Acme Trucking.",
      "",
      "Account",
      "- Lead Assist client ID: 336",
      "- Identity server client ID: 740",
      "- Connected Twilio number: +17242133307",
      "- Messaging package: 25,000 messages",
      "",
      "Done",
      "- Verified the client exists",
      "- Updated client settings (messaging package: 25,000 messages)",
      "- Connected the phone number +17242133307",
      "- Created 2 client statuses: New, Hired",
      "- Created 2 scheduled messages: Welcome SMS, 24-hour SMS",
      "- Created user Jane Doe (jane@acme.test)",
      "",
      "Skipped",
      "- Create a lead email question",
    ].join("\n")
  );
});

test("a failed Create user step in an old setup moves to the Users API with a password, and can run again", () => {
  const setup = store.createSetup({
    title: "Old user",
    steps: [
      { label: "Create user: Mike", method: "POST", path: "/users", body: { name: "Mike", email: "mike@acme.test", client_id: "{{identity_client_id}}" }, needsReview: false, state: "failed", error: "HTTP 422" },
      { label: "Done already", method: "POST", path: "/users", body: { name: "Al", email: "al@acme.test", client_id: 1 }, needsReview: false, state: "succeeded" },
    ],
  });
  store.updateSetup(setup.id, { status: "failed" });
  const dbFile = path.join(process.env.LEADASSIST_DATA_DIR, "db.json");
  const db = JSON.parse(fs.readFileSync(dbFile, "utf8"));
  db.migrations = db.migrations.filter((k) => k !== "user-password" && k !== "users-api");
  fs.writeFileSync(dbFile, JSON.stringify(db));
  store.reload();
  store.seedDefaults();
  const after = store.getSetup(setup.id);
  assert.deepEqual(after.steps[0].body, { name: "Mike", email: "mike@acme.test", client_id: "{{identity_client_id}}", password: "*****" });
  assert.equal(after.steps[0].api, "users");
  assert.equal(after.steps[1].api, "", "a create that already succeeded stays where it ran");
  assert.equal(after.steps[0].state, "pending");
  assert.equal(after.status, "pending");
  assert.ok(!("password" in after.steps[1].body), "steps that already ran are left alone");
  // The template copy is upgraded too.
  const user = store.getTemplate("Client onboarding").steps.find((s) => s.path === "/users");
  assert.equal(user.body.password, "*****");
  assert.ok(!("conversion_identity_id" in user.body));
  assert.equal(user.api, "users");
});

test("the Lite messaging template has the standard Lite steps", () => {
  store.seedDefaults();
  const lite = store.getTemplate("Lite messaging");
  assert.deepEqual(lite.steps.map((s) => s.label), ["Verify the client exists", "Update client settings", "Create client email address", "Create client phone number", "Assign an ingestion hook", "Create scheduled messages"]);
  assert.ok(lite.steps.every((s) => !s.needsReview));
  assert.ok(!("ingestion_hook_id" in lite.variables));
  assert.deepEqual(lite.steps[4].body, { ingestion_hook_id: 1 });
  assert.deepEqual(lite.steps[5].body.campaigns.map((c) => c.units), [0, 7, 24]);
  assert.ok(!JSON.stringify(lite.steps[1].body).match(/event_email|email_from|tenstreet|leadflex/));
  assert.ok(!("event_email" in lite.variables));
});

test("an existing Lite setup drops the settings the Lite form doesn't collect", () => {
  const setup = store.createSetup({
    title: "Test 123 — Lite messaging",
    variables: { client_id: "", event_email: "", from_email: "", tenstreet_company_id: "", leadflex_url: "x" },
    steps: [{ label: "Update client settings", method: "PUT", path: "/clients/{{client_id}}/settings", body: { event_email: "{{event_email}}" }, needsReview: false }],
  });
  const dbFile = path.join(process.env.LEADASSIST_DATA_DIR, "db.json");
  const db = JSON.parse(fs.readFileSync(dbFile, "utf8"));
  db.migrations = db.migrations.filter((k) => k !== "lite-settings");
  fs.writeFileSync(dbFile, JSON.stringify(db));
  store.reload();
  store.seedDefaults();
  const after = store.getSetup(setup.id);
  assert.deepEqual(Object.keys(after.variables), ["client_id", "leadflex_url"]); // filled-in values stay
  assert.ok(!("event_email" in after.steps[0].body));
  assert.ok(!("tenstreet" in after.steps[0].body));
});

test("a Lite setup with the example campaigns gets the three Lite SMS from its form", () => {
  const form = store.createForm({ answers: { form_type: "lite", company_name: "Acme", application_url: "https://apply.acme.test", recruiting_phone: "(918) 555-0142" } });
  const created = store.createSetup({
    title: "Test 123 — Lite messaging",
    variables: { client_id: "" },
    steps: [{ label: "Create scheduled messages", method: "POST", path: "/clients/{{client_id}}/scheduled-messages", body: { campaigns: structuredClone(store.getTemplate("Client onboarding").steps.find((s) => s.path.endsWith("/scheduled-messages")).body.campaigns) }, needsReview: true }],
  });
  store.updateSetup(created.id, { formId: form.id });
  const dbFile = path.join(process.env.LEADASSIST_DATA_DIR, "db.json");
  const db = JSON.parse(fs.readFileSync(dbFile, "utf8"));
  db.migrations = db.migrations.filter((k) => k !== "lite-messages");
  fs.writeFileSync(dbFile, JSON.stringify(db));
  store.reload();
  store.seedDefaults();
  const after = store.getSetup(created.id);
  const step = after.steps[0];
  assert.equal(step.needsReview, false);
  assert.deepEqual(step.body.campaigns.map((c) => [c.title, c.message_platform, c.units]), [["Welcome SMS", "sms", 0], ["7-hour SMS", "sms", 7], ["24-hour SMS", "sms", 24]]);
  assert.equal(after.variables.company_name, "Acme");
  assert.equal(after.variables.full_application_url, "https://apply.acme.test");
  assert.equal(after.variables.recruiting_phone_text, "(918) 555-0142");
});

test("existing Lite setups get Assign an ingestion hook before their messages", () => {
  const created = store.createSetup({
    title: "Hook test — Lite messaging",
    steps: [
      { label: "Create client phone number", method: "POST", path: "/clients/{{client_id}}/phone", needsReview: false },
      { label: "Create scheduled messages", method: "POST", path: "/clients/{{client_id}}/scheduled-messages", body: { campaigns: [] }, needsReview: false },
    ],
  });
  const dbFile = path.join(process.env.LEADASSIST_DATA_DIR, "db.json");
  const db = JSON.parse(fs.readFileSync(dbFile, "utf8"));
  db.migrations = db.migrations.filter((k) => k !== "lite-ingestion-hook");
  fs.writeFileSync(dbFile, JSON.stringify(db));
  store.reload();
  store.seedDefaults();
  const after = store.getSetup(created.id);
  assert.deepEqual(after.steps.map((s) => s.label), ["Create client phone number", "Assign an ingestion hook", "Create scheduled messages"]);
  assert.deepEqual(after.steps[1].body, { ingestion_hook_id: 1 });
  assert.ok(!("ingestion_hook_id" in after.variables));
});

test("a Users API path starting with /api/ is taken from the host root", () => {
  saveConfig({ usersApiBaseUrl: "https://admin.example.test/api/v1" });
  assert.equal(buildUrl("/api/application_users", {}, "users").href, "https://admin.example.test/api/application_users");
  assert.equal(buildUrl("/users", {}, "users").href, "https://admin.example.test/api/v1/users");
});

test("Jira task clients match the client list without punctuation or Inc", async () => {
  const { matchClient } = await import("../server/tasks.js");
  const clients = [{ name: "A Duie Pyle", client_id: "1" }, { name: "Elite Coach Transportation INC", client_id: "2" }, { name: "OCY", client_id: "3" }];
  assert.equal(matchClient("A. Duie Pyle", clients)?.client_id, "1");
  assert.equal(matchClient("Elite Coach Transportation", clients)?.client_id, "2");
  assert.equal(matchClient("ocy", clients)?.client_id, "3");
  assert.equal(matchClient("Nobody Freight", clients), null);
  const { clientInText } = await import("../server/tasks.js");
  assert.equal(clientInText("Add screening questions - A. Duie Pyle", clients)?.client_id, "1");
  assert.equal(clientInText("ADP - LeadAssist Login", clients), null);
});

test("ticket screening questions are read into lead email question bodies", async () => {
  const { parseQuestions, checkQuestionBody, QUESTION_KEYS } = await import("../server/questions.js");
  assert.equal(QUESTION_KEYS.find((k) => k.label === "Custom Field 9").value, "custom_field_9");
  assert.equal(QUESTION_KEYS.find((k) => k.label === "Opt-in (I Agree)").value, "opt_in_i_agree");
  const ticket = [
    "*Question 1:* Do you own your own truck?",
    "",
    "* Yes — Allow applicant to proceed.",
    "* No — Display Question 2.",
    "",
    "*Question 2:* Are you interested in getting your own truck?",
    "",
    "* Yes — Allow applicant to proceed.",
    "* No — Display disqualification message and block submission.",
    "",
    "*Question 3:* Have you had a DUI in the last 5 years?",
    "* Yes - Disqualify",
  ].join("\n");
  const [q1, q2, q3] = parseQuestions(ticket);
  // Only key, rank and question_regex are sent.
  assert.deepEqual(q1.body, { key: "custom_field_1", rank: 1, question_regex: "Do you own your own truck\\?" });
  assert.equal(q1.question, "Do you own your own truck?");
  assert.deepEqual(q1.rules, ["Yes: Allow applicant to proceed.", "No: Display Question 2."]);
  assert.deepEqual(q2.body, { key: "custom_field_2", rank: 2, question_regex: "Are you interested in getting your own truck\\?" });
  assert.ok(new RegExp(q2.body.question_regex).test("Are you interested in getting your own truck?"));
  assert.equal(q3.body.key, "dui"); // a standard field when the question is clearly about it
  assert.deepEqual(parseQuestions("Please add a user for Acme."), []);
  // Extra fields are dropped; unknown keys are refused.
  assert.deepEqual(checkQuestionBody({ key: "custom_field_9", rank: "3", question_regex: "x", answers: ["1"], matches: ["a"] }, 1), { key: "custom_field_9", rank: 3, question_regex: "x" });
  assert.throws(() => checkQuestionBody({ key: "years_of_experience", rank: 1, question_regex: "x" }, 1), /key from the list/);
});

test("passwords: masked in what is kept, filled in only on the way out", async () => {
  const { maskSecrets, maskText, revealPasswords, maskInPlace, PASSWORD_MASK } = await import("../server/secrets.js");
  assert.deepEqual(maskSecrets({ a: { password: "x1", email: "e" }, list: [{ Password: "y" }] }), { a: { password: PASSWORD_MASK, email: "e" }, list: [{ Password: PASSWORD_MASK }] });
  assert.equal(maskText("User Name - a@b.co\nPassword - a@b.co123!"), "User Name - a@b.co\nPassword - *****");
  assert.equal(maskText('{"password":"abc","x":1}'), '{"password":"*****","x":1}');
  assert.equal(maskText("The password is the email"), "The password is the email");
  assert.deepEqual(revealPasswords({ email: " a@b.co ", password: PASSWORD_MASK }), { email: " a@b.co ", password: "a@b.co123$" });
  assert.deepEqual(revealPasswords({ email: "a@b.co", password: "typed" }), { email: "a@b.co", password: "typed" });
  const stored = { steps: [{ body: { password: "real" }, notes: "password: real" }] };
  assert.equal(maskInPlace(stored), true);
  assert.deepEqual(stored, { steps: [{ body: { password: PASSWORD_MASK }, notes: `password: ${PASSWORD_MASK}` }] });
  assert.equal(maskInPlace(stored), false);
});

test("Jira tasks: each ticket gets the one action it asks for", async () => {
  const { taskKind } = await import("../server/tasks.js");
  const issue = (summary, description = "") => ({ fields: { summary, description } });
  assert.equal(taskKind(issue("LeadAssist / VR: CPG Short Form Update", "*Question 1:* Do you own your own truck?\n* Yes — keep")), "questions");
  assert.equal(taskKind(issue("Add screening questions for Acme")), "questions");
  assert.equal(taskKind(issue("New user for Acme", "Name: Jo\nEmail: jo@acme.test")), "user");
  assert.equal(taskKind(issue("Need a login for Jo")), "user");
  assert.equal(taskKind(issue("Something else")), "other");
});

test("profile questions: answers fill the mapped form fields, never passwords", async () => {
  const { prefillFromAnswers, questionsFromRows } = await import("../server/profile.js");
  const rows = questionsFromRows([["ID", "Subtopic", "QuestionType", "Short Name"], ["5", "Company", "Text Box", "Website"], ["6", "Rep", "Password", "Site Password"]]);
  assert.deepEqual(rows[0], { id: "5", subtopic: "Company", type: "Text Box", name: "Website" });
  const questions = [{ ...rows[0], field: "website" }, { ...rows[1], field: "ein" }, { id: "7", name: "x", type: "", field: "" }];
  assert.deepEqual(prefillFromAnswers(questions, { 5: " www.acme.test ", 6: "secret", 7: "y" }), { website: "www.acme.test" });
  assert.deepEqual(prefillFromAnswers(questions, [{ question_id: 5, answer: ["a", "b"] }]), { website: "a, b" });
});
