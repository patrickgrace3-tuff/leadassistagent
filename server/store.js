// Tiny JSON-file database. Everything the app tracks (setups, templates,
// activity) lives in data/db.json, which is gitignored. Writes go to a temp
// file first and are renamed into place, so a crash can't leave half a file.

import fs from "node:fs";
import path from "node:path";
import { EXAMPLE_CAMPAIGNS, CAMPAIGN_NOTES, scheduledMessageStep, autoTriggeredStep } from "./campaigns.js";
import crypto from "node:crypto";
import { ROOT } from "./config.js";
import { FORM_FIELD_KEYS, isSecretQuestion } from "./profile.js";
import { PASSWORD_MASK, USER_PASSWORD_SUFFIX, maskInPlace } from "./secrets.js";

export { USER_PASSWORD_SUFFIX };
// Stored data that can hold a password (always kept as *****).
const MASKED_KEYS = ["setups", "templates", "userTasks"];

const DATA_DIR = process.env.LEADASSIST_DATA_DIR || path.join(ROOT, "data");
const DB_FILE = path.join(DATA_DIR, "db.json");
const MAX_ACTIVITY = 500;

let db;

function load() {
  if (db) return db;
  try {
    db = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    db = {};
  }
  db.setups ||= [];
  db.templates ||= [];
  db.activity ||= [];
  db.users ||= [];
  db.sessions ||= [];
  db.forms ||= [];
  db.userTasks ||= {};
  db.clients ||= [];
  db.profileQuestions ||= [];
  // Data saved by an older version may still hold a password: mask it.
  if (MASKED_KEYS.map((k) => maskInPlace(db[k])).some(Boolean)) persist();
  return db;
}

// Forget the in-memory copy so the next read comes from disk (used by tests).
export function reload() {
  db = undefined;
}

function persist() {
  for (const k of MASKED_KEYS) maskInPlace(db[k]);
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${DB_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB_FILE);
}

export const newId = (prefix) => `${prefix}_${crypto.randomBytes(6).toString("hex")}`;
const now = () => new Date().toISOString();

// ---------- activity ----------

export function logActivity(message, extra = {}) {
  const data = load();
  data.activity.unshift({ id: newId("act"), at: now(), message, ...extra });
  data.activity.length = Math.min(data.activity.length, MAX_ACTIVITY);
  persist();
}

export function listActivity(limit = 100) {
  return load().activity.slice(0, limit);
}

// ---------- users and sessions ----------
// Users sign in to the dashboard. Passwords are stored only as scrypt hashes
// (see auth.js), and sessions only as SHA-256 hashes of their cookie value.

export const listUsers = () => load().users;
export const getUser = (id) => load().users.find((u) => u.id === id) || null;
export const findUserByEmail = (email) => load().users.find((u) => u.email === String(email || "").trim().toLowerCase()) || null;

export function createUser(fields) {
  const data = load();
  const user = { id: newId("user"), createdAt: now(), lastLoginAt: null, ...fields };
  data.users.push(user);
  persist();
  return user;
}

export function updateUser(id, patch) {
  const user = getUser(id);
  if (!user) return null;
  Object.assign(user, patch, { updatedAt: now() });
  persist();
  return user;
}

export function deleteUser(id) {
  const data = load();
  const before = data.users.length;
  data.users = data.users.filter((u) => u.id !== id);
  data.sessions = data.sessions.filter((s) => s.userId !== id);
  persist();
  return data.users.length < before;
}

export function addSession(session) {
  const data = load();
  const at = Date.now();
  data.sessions = data.sessions.filter((s) => s.expiresAt > at);
  data.sessions.push(session);
  persist();
}

export function findSession(hash) {
  const session = load().sessions.find((s) => s.hash === hash);
  return session && session.expiresAt > Date.now() ? session : null;
}

export function deleteSession(hash) {
  const data = load();
  data.sessions = data.sessions.filter((s) => s.hash !== hash);
  persist();
}

// Signs a user out everywhere (except, optionally, the session in use).
export function deleteUserSessions(userId, keepHash) {
  const data = load();
  data.sessions = data.sessions.filter((s) => s.userId !== userId || s.hash === keepHash);
  persist();
}

// ---------- backup ----------
// Setups, templates and activity, to move the app to another computer or
// server. Users and sign-ins are not included.
const BACKUP_KEYS = ["setups", "templates", "forms", "clients", "profileQuestions", "activity", "seededKeys", "seededVersions", "migrations", "seeded"];

export function exportData() {
  const data = load();
  return { app: "leadassist-setup-manager", exportedAt: now(), ...Object.fromEntries(BACKUP_KEYS.filter((k) => k in data).map((k) => [k, data[k]])) };
}

export function importData(backup) {
  if (!backup || typeof backup !== "object" || !Array.isArray(backup.setups) || !Array.isArray(backup.templates)) {
    throw new Error("That file isn't a Setup Manager backup (it should be db.json, or a file from Download backup).");
  }
  const data = load();
  for (const k of BACKUP_KEYS) {
    if (k in backup) data[k] = backup[k];
    // An older backup without a client list keeps the current one.
    else if (!["setups", "templates", "clients", "profileQuestions"].includes(k)) delete data[k];
  }
  data.activity ||= [];
  data.forms ||= [];
  persist();
  seedDefaults(); // brings an older backup up to date
  return { setups: data.setups.length, templates: data.templates.length };
}

// ---------- client setup forms ----------
// One record per form link: the answers as the form collects them, saved as
// people type. `key` is the secret in the link (/form/<key>); anyone with the
// link can see and change the answers. `rev` goes up on every save, so two
// people editing at once don't silently overwrite each other.

export const listForms = () => [...load().forms].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
export const getForm = (id) => load().forms.find((f) => f.id === id) || null;
export const getFormByKey = (key) => (key ? load().forms.find((f) => f.key === key) || null : null);
export const formCount = () => load().forms.length;

export function createForm(fields) {
  const data = load();
  const at = now();
  const form = {
    id: newId("form"),
    key: crypto.randomBytes(18).toString("base64url"),
    ticket: "",
    answers: {},
    status: "draft", // draft | submitted
    setupId: null,
    submittedAt: null,
    rev: 1,
    createdAt: at,
    updatedAt: at,
    updatedBy: "",
    ...fields,
  };
  data.forms.push(form);
  persist();
  return form;
}

export function updateForm(id, patch) {
  const form = getForm(id);
  if (!form) return null;
  Object.assign(form, patch, { rev: (form.rev || 1) + 1, updatedAt: now() });
  persist();
  return form;
}

export function deleteForm(id) {
  const data = load();
  const before = data.forms.length;
  data.forms = data.forms.filter((f) => f.id !== id);
  persist();
  return data.forms.length < before;
}

// ---------- Jira tasks ----------

// What was done for each Jira task (by issue key), e.g. the user it added.
export function getUserTask(key) {
  return load().userTasks[key] || null;
}

export function saveUserTask(key, record) {
  const data = load();
  data.userTasks[key] = { ...(data.userTasks[key] || {}), ...record, key, updatedAt: now() };
  persist();
  return data.userTasks[key];
}

// ---------- client list ----------
// Each client's Lead Assist ID and Conversion Identity ID, kept in the app's
// data (never in git), imported from the client list spreadsheet or edited
// on the Client List page.

const idText = (v) => {
  const t = String(v ?? "").trim();
  return /^\d+$/.test(t) ? String(Number(t)) : "";
};

export function listClients() {
  return [...load().clients].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
}

function cleanClient(fields) {
  const name = String(fields.name ?? "").trim();
  const clientId = idText(fields.client_id);
  if (!name) throw new Error("A client needs a name.");
  if (!clientId) throw new Error("A client needs its Lead Assist ID (a number).");
  const raw = String(fields.identity_client_id ?? "").trim();
  if (raw && !idText(raw) && !/^[—–-]+$/.test(raw)) throw new Error("The Conversion Identity ID should be a number (or blank).");
  return { name, client_id: clientId, identity_client_id: idText(raw) };
}

export function saveClient(fields, id) {
  const data = load();
  const clean = cleanClient(fields);
  const clash = data.clients.find((c) => c.client_id === clean.client_id && c.id !== id);
  if (clash) throw new Error(`Lead Assist ID ${clean.client_id} is already ${clash.name}.`);
  let client = id && data.clients.find((c) => c.id === id);
  if (id && !client) return null;
  if (client) Object.assign(client, clean, { updatedAt: now() });
  else data.clients.push((client = { id: newId("client"), ...clean, createdAt: now(), updatedAt: now() }));
  persist();
  return client;
}

export function deleteClient(id) {
  const data = load();
  const before = data.clients.length;
  data.clients = data.clients.filter((c) => c.id !== id);
  persist();
  return data.clients.length < before;
}

// Adds or updates clients by Lead Assist ID. With replace, clients not in
// the list are removed. Returns counts.
export function importClients(rows, { replace = false } = {}) {
  const data = load();
  const seen = new Set();
  const counts = { added: 0, updated: 0, unchanged: 0, removed: 0, skipped: 0 };
  for (const row of rows) {
    let clean;
    try {
      clean = cleanClient(row);
    } catch {
      counts.skipped++;
      continue;
    }
    seen.add(clean.client_id);
    const existing = data.clients.find((c) => c.client_id === clean.client_id);
    if (!existing) {
      data.clients.push({ id: newId("client"), ...clean, createdAt: now(), updatedAt: now() });
      counts.added++;
    } else if (existing.name !== clean.name || existing.identity_client_id !== clean.identity_client_id) {
      Object.assign(existing, clean, { updatedAt: now() });
      counts.updated++;
    } else counts.unchanged++;
  }
  if (replace) {
    const before = data.clients.length;
    data.clients = data.clients.filter((c) => seen.has(c.client_id));
    counts.removed = before - data.clients.length;
  }
  persist();
  return { ...counts, total: data.clients.length };
}

// ---------- profile questions ----------
// The Conversion Identity server's profile questions, and which setup form
// field each one fills in (field: "" = none). Kept in the app's data.

const byQuestionId = (a, b) => Number(a.id) - Number(b.id) || a.id.localeCompare(b.id);
export const listProfileQuestions = () => [...load().profileQuestions].sort(byQuestionId);

// Adds or updates questions by ID; mappings are kept. With replace,
// questions not in the file are removed.
export function importProfileQuestions(rows, { replace = false } = {}) {
  const data = load();
  const seen = new Set();
  const counts = { added: 0, updated: 0, unchanged: 0, removed: 0, skipped: 0 };
  for (const row of rows) {
    const id = /^\d+$/.test(row.id) ? String(Number(row.id)) : "";
    if (!id || !row.name) {
      counts.skipped++;
      continue;
    }
    seen.add(id);
    const clean = { subtopic: row.subtopic || "", type: row.type || "", name: row.name };
    const existing = data.profileQuestions.find((q) => q.id === id);
    if (!existing) {
      data.profileQuestions.push({ id, ...clean, field: "", updatedAt: now() });
      counts.added++;
    } else if (Object.keys(clean).some((k) => existing[k] !== clean[k])) {
      Object.assign(existing, clean, { updatedAt: now() });
      if (isSecretQuestion(existing)) existing.field = "";
      counts.updated++;
    } else counts.unchanged++;
  }
  if (replace) {
    const before = data.profileQuestions.length;
    data.profileQuestions = data.profileQuestions.filter((q) => seen.has(q.id));
    counts.removed = before - data.profileQuestions.length;
  }
  persist();
  return { ...counts, total: data.profileQuestions.length };
}

// Map a question to a form field ("" to unmap). A field is filled by one
// question: mapping it here unmaps the question that had it. Returns the
// question, and the one it was taken from.
export function mapProfileQuestion(id, field) {
  const data = load();
  const q = data.profileQuestions.find((x) => x.id === String(id));
  if (!q) return null;
  field = String(field || "");
  if (field && !FORM_FIELD_KEYS.has(field)) throw new Error("That isn't a setup form field.");
  if (field && isSecretQuestion(q)) throw new Error("Password questions can't fill in the form: the app never keeps passwords.");
  const previous = field ? data.profileQuestions.find((x) => x.field === field && x.id !== q.id) || null : null;
  if (previous) Object.assign(previous, { field: "", updatedAt: now() });
  Object.assign(q, { field, updatedAt: now() });
  persist();
  return { question: q, unmapped: previous };
}

// Clients the app knows the IDs of, for picking a client: the client list,
// then clients only found in setups (newest setup first). One entry per Lead
// Assist client ID.
export function knownClients() {
  const out = new Map();
  for (const c of load().clients) out.set(c.client_id, { name: c.name, client_id: c.client_id, identity_client_id: c.identity_client_id });
  for (const setup of listSetups()) {
    const v = setup.variables || {};
    const clientId = String(v.client_id ?? "").trim();
    if (!clientId || out.has(clientId)) continue;
    const name = String(v.company_name || "").trim() || setup.title.replace(/\s+—\s+.*$/, "");
    out.set(clientId, { name, client_id: clientId, identity_client_id: String(v.identity_client_id ?? "").trim() });
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

// ---------- setups ----------

export function listSetups() {
  return [...load().setups].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function getSetup(id) {
  return load().setups.find((s) => s.id === id) || null;
}

export function findSetupByJiraKey(key) {
  if (!key) return null;
  return load().setups.find((s) => s.jira?.key === key) || null;
}

export function createSetup(fields) {
  const data = load();
  const setup = {
    id: newId("setup"),
    title: "Untitled setup",
    status: "pending", // pending | running | completed | failed | cancelled
    source: "manual", // manual | n8n
    jira: {},
    variables: {},
    steps: [],
    notes: "",
    history: [],
    ...fields,
    createdAt: now(),
    updatedAt: now(),
  };
  setup.steps = (setup.steps || []).map(normalizeStep).map((step) => applyTwilioNumber(applyPackage(step, setup), setup));
  data.setups.push(setup);
  persist();
  return setup;
}

// Where a setup stands, from its steps: failed while a step that isn't
// skipped has failed, completed once every step that isn't skipped has
// succeeded, otherwise pending. Running and cancelled are left as they are.
export function stepStatus(setup) {
  if (["running", "cancelled"].includes(setup.status)) return setup.status;
  const active = (setup.steps || []).filter((s) => !s.disabled);
  if (active.some((s) => s.state === "failed")) return "failed";
  if (active.length && active.every((s) => s.state === "succeeded")) return "completed";
  return "pending";
}

const sameRequest = (a, b) => JSON.stringify([a.method, a.path, a.query, a.body]) === JSON.stringify([b.method, b.path, b.query, b.body]);

// A failed step that has since been changed is no longer failed: it waits
// to be run again.
function clearFixedFailures(before, steps) {
  const old = new Map((before || []).map((s) => [s.id, s]));
  return steps.map((step) => {
    const prev = old.get(step.id);
    if (step.state !== "failed" || !prev || sameRequest(prev, step)) return step;
    return { ...step, state: "pending", error: "", result: null, request: null, ranAt: null };
  });
}

// The "Missing from the setup sheet" list, minus what has since been dealt
// with: a variable filled in, or the steps it affects reviewed or run.
// Anything else stays until someone ticks it off on the setup page.
const MISSING_VARIABLES = {
  "Company name": "company_name",
  "Onboarding contact email": "contact_email",
  "EIN number": "ein",
  "Privacy policy page": "privacy_policy_url",
  "Terms and conditions page": "terms_url",
  "Applicant tracking system": "ats",
  "Tenstreet company ID": "tenstreet_company_id",
  "Full application link": "full_application_url",
  "LeadFlex URL": "leadflex_url",
  "Preferred local area code": "area_code",
  "Email address messages should send from": "from_email",
};
const MISSING_STEPS = [
  // [label starts with, step path ends with, done when]
  ["Approval of these auto-trigger messages", "/auto-triggered-messages", "reviewed"],
  ["Whether to keep messaging leads in", "/auto-triggered-messages", "reviewed"],
  ["Approval of these messages", "/scheduled-messages", "reviewed"],
  ["Edits were requested for", "/scheduled-messages", "reviewed"],
  ["Email for recruiters", "/users", "reviewed"],
  ["ATS statuses", "/statuses", "reviewed"],
  ["Not qualified / allow scheduled calls", "/statuses", "ran"],
];
const hasValue = (v) => v !== undefined && v !== null && String(v).trim() !== "";

function missingResolved(setup, item) {
  const variable = MISSING_VARIABLES[item];
  if (variable) return hasValue(setup.variables?.[variable]);
  if (/^Lead types to nurture/.test(item)) return hasValue(setup.variables?.lead_types);
  const rule = MISSING_STEPS.find(([prefix]) => item.startsWith(prefix));
  if (!rule) return false;
  const steps = (setup.steps || []).filter((st) => st.path.endsWith(rule[1]));
  if (!steps.length) return false;
  return steps.every((st) => st.disabled || st.state === "succeeded" || (rule[2] === "reviewed" && !st.needsReview));
}

export const openMissing = (setup) => (setup.missing || []).filter((item) => !missingResolved(setup, item));

export function updateSetup(id, patch) {
  const data = load();
  const setup = data.setups.find((s) => s.id === id);
  if (!setup) return null;
  const before = setup.steps;
  const allowed = ["title", "status", "jira", "variables", "steps", "notes", "callbackUrl", "missing", "sheet", "formId"];
  for (const key of allowed) {
    if (key in patch) setup[key] = patch[key];
  }
  if ("steps" in patch) setup.steps = clearFixedFailures(before, setup.steps.map(normalizeStep));

  // Choosing a package writes its size into the client settings body.
  if ("variables" in patch) {
    syncPackage(setup);
    syncTwilioNumber(setup);
  }
  // The status follows the steps (fixing, skipping or removing a failed
  // step clears "failed"), unless this change sets it on purpose.
  if (!("status" in patch) && ("steps" in patch || "variables" in patch)) setup.status = stepStatus(setup);
  setup.updatedAt = now();
  persist();
  return setup;
}

// Record something that happened to a setup (shown on its page).
export function addHistory(id, message) {
  const setup = getSetup(id);
  if (!setup) return;
  setup.history.unshift({ at: now(), message });
  setup.updatedAt = now();
  persist();
}

// Save in-place changes made to a setup object returned by getSetup().
export function touchSetup(setup) {
  setup.updatedAt = now();
  persist();
}

export function deleteSetup(id) {
  const data = load();
  const before = data.setups.length;
  data.setups = data.setups.filter((s) => s.id !== id);
  persist();
  return data.setups.length !== before;
}

// A step is one API call: { id, label, method, path, body, query, state }.
export function normalizeStep(step) {
  return {
    id: step.id || newId("step"),
    label: step.label || `${(step.method || "GET").toUpperCase()} ${step.path || ""}`.trim(),
    operationId: step.operationId || "",
    method: (step.method || "GET").toUpperCase(),
    // "users" = the ConversionIA admin Users API; "" = Lead Assist.
    api: step.api === "users" ? "users" : "",
    path: step.path || "",
    query: step.query || {},
    body: step.body === undefined ? null : step.body,
    // Skip this step when running the setup.
    disabled: Boolean(step.disabled),
    // Its body hasn't been filled in yet: the runner won't send it until
    // someone edits and saves the step.
    needsReview: Boolean(step.needsReview),
    // Reference text shown with the step (e.g. details from a setup sheet).
    notes: step.notes || "",
    // Filled in by the runner.
    state: step.state || "pending", // pending | running | succeeded | failed | skipped
    result: step.result === undefined ? null : step.result,
    error: step.error || "",
    request: step.request || null,
    ranAt: step.ranAt || null,
  };
}

// ---------- templates ----------

export function listTemplates() {
  return [...load().templates].sort((a, b) => a.name.localeCompare(b.name));
}

export function getTemplate(idOrName) {
  return (
    load().templates.find((t) => t.id === idOrName) ||
    load().templates.find((t) => t.name.toLowerCase() === String(idOrName).toLowerCase()) ||
    null
  );
}

export function saveTemplate(fields) {
  const data = load();
  const steps = (fields.steps || []).map((s) => {
    // Templates keep only the definition of each step, not run results.
    const { id, label, operationId, method, api, path: p, query, body, disabled, needsReview, notes } = normalizeStep(s);
    return { id, label, operationId, method, ...(api ? { api } : {}), path: p, query, body, disabled, needsReview, notes };
  });
  let template = fields.id && data.templates.find((t) => t.id === fields.id);
  if (template) {
    Object.assign(template, {
      name: fields.name ?? template.name,
      description: fields.description ?? template.description,
      variables: fields.variables ?? template.variables,
      steps,
      updatedAt: now(),
    });
  } else {
    template = {
      id: newId("tpl"),
      name: fields.name || "New template",
      description: fields.description || "",
      variables: fields.variables || {},
      steps,
      createdAt: now(),
      updatedAt: now(),
    };
    data.templates.push(template);
  }
  persist();
  return template;
}

export function deleteTemplate(id) {
  const data = load();
  const before = data.templates.length;
  data.templates = data.templates.filter((t) => t.id !== id);
  persist();
  return data.templates.length !== before;
}

// Fresh, un-run copies of a template's steps for a new setup.
// Step ids are new, and {{steps.<old id>.…}} references inside the template
// are pointed at the new ids, so steps can use each other's results.
export function stepsFromTemplate(template) {
  const ids = new Map(template.steps.map((s) => [s.id, newId("step")]));
  return template.steps.map((s) => {
    let step = { ...s, id: ids.get(s.id) };
    if (s.id && ids.size) {
      let json = JSON.stringify(step);
      for (const [from, to] of ids) if (from) json = json.split(`{{steps.${from}.`).join(`{{steps.${to}.`);
      step = JSON.parse(json);
    }
    return normalizeStep(step);
  });
}

// Built-in templates. Each is added once (tracked by key), so a template
// shipped in an update appears in an existing app too, and one you delete
// stays deleted.
const statusBody = (name, priority, notQualified, scheduled) => ({
  name,
  priority,
  active: true,
  not_qualified: notQualified,
  allow_scheduled_calls: scheduled,
});
const STANDARD_STATUSES = [
  ["New", 1, false, false],
  ["Reapply", 2, false, true],
  ["Qualified", 3, false, true],
  ["Not Qualified", 4, true, false],
];

// Create user steps: see patchUserStep.
// Attaching a user: POST /clients/{client}/users, where {client} is the Lead
// Assist client ID (the Identity server ID gives a 404), with the user_id
// from Create user's answer.
export const ATTACH_PATH = "/clients/{{client_id}}/users";
export const ATTACH_NOTES =
  "Attaches the user to the client: the user_id comes from Create user's answer (data.id), and the client is the Lead Assist client ID. Does nothing if already attached.";
export const USER_NOTES =
  "Sent to the Users API (admin.conversionext.com), not Lead Assist. client_id is the client's Identity server ID, which also " +
  "attaches the user to that client there. The password is never stored or shown (it reads *****): when the step runs, it is sent " +
  "as the user's email followed by 123$. Creates the user, or returns the existing one if the email is taken.";

// Giving a user an application: POST /api/application_users on the Users API
// (from the host root, not /api/v1), with the user's ID from Create user's
// answer. Every user gets application 7 for now.
export const APPLICATION_USERS_PATH = "/api/application_users";
export const APPLICATION_ID = 7;
export const APPLICATION_NOTES =
  "Sent to the Users API (admin.conversionext.com/api/application_users). Gives the user application 7; the user_id comes from Create user's answer (data.id).";
export function applicationStep(createStepId, extra = {}) {
  return {
    label: "Give user application 7",
    method: "POST",
    api: "users",
    path: APPLICATION_USERS_PATH,
    body: { user_id: `{{steps.${createStepId}.result.data.data.id}}`, application_id: APPLICATION_ID },
    needsReview: false,
    notes: APPLICATION_NOTES,
    ...extra,
  };
}
const isCreateUserStep = (st) => st.method === "POST" && st.path === "/users" && st.api === "users";
const isApplicationStep = (st) => st.method === "POST" && st.path === APPLICATION_USERS_PATH;

// Adds an application step after each Create user step that has none.
// Returns the same array when nothing was missing.
export function withApplicationSteps(steps) {
  const given = new Set(steps.filter(isApplicationStep).map((st) => JSON.stringify(st.body?.user_id || "")));
  let added = false;
  const out = [];
  for (const st of steps) {
    out.push(st);
    if (!isCreateUserStep(st) || !st.id) continue;
    if (given.has(JSON.stringify(`{{steps.${st.id}.result.data.data.id}}`))) continue;
    out.push(normalizeStep(applicationStep(st.id, { needsReview: st.needsReview, disabled: st.disabled })));
    added = true;
  }
  return added ? out : steps;
}

// All of a client's statuses go in one call, as { "statuses": [ ... ] }.
export const STATUS_PATH = "/clients/{{client_id}}/statuses";
export const STATUSES_LABEL = "Create client statuses";
export function statusesStep(statuses, extra = {}) {
  return { label: STATUSES_LABEL, method: "POST", path: STATUS_PATH, body: { statuses }, needsReview: false, ...extra };
}
const STANDARD_STATUS_BODIES = () => STANDARD_STATUSES.map(([name, ...rest]) => statusBody(name, ...rest));

// A step that creates a single status (the old one-call-per-status kind).
const isSingleStatusStep = (st) =>
  st.method === "POST" && st.path === STATUS_PATH && st.body && typeof st.body === "object" && !Array.isArray(st.body.statuses) && "name" in st.body;

// Steps made when each status had its own call: those that haven't run (and
// aren't skipped) become one "Create client statuses" step, where the first
// one was. Returns the new list and how many were merged.
export function mergeStatusSteps(steps) {
  const group = steps.filter((st) => isSingleStatusStep(st) && st.state !== "succeeded" && !st.disabled);
  if (group.length < 2) return { steps, merged: 0 };
  const first = group[0];
  const notes = group.filter((st) => st.notes || st.needsReview)
    .map((st) => `${st.body.name}${st.needsReview ? " — needs review" : ""}${st.notes ? `\n${st.notes.replace(/^/gm, "   ")}` : ""}`);
  const combined = {
    ...first,
    label: STATUSES_LABEL,
    body: { statuses: group.map((st) => st.body) },
    needsReview: group.some((st) => st.needsReview),
    notes: [`${group.length} statuses, created together in one call.`, ...notes].join("\n"),
    state: "pending",
    error: "",
    result: null,
    request: null,
    ranAt: null,
  };
  for (const k of ["state", "error", "result", "request", "ranAt"]) if (!(k in first)) delete combined[k];
  const inGroup = new Set(group);
  return { steps: steps.flatMap((st) => (st === first ? [combined] : inGroup.has(st) ? [] : [st])), merged: group.length };
}

// Messaging packages: how many messages a client's plan includes.
export const MESSAGE_PACKAGES = { Basic: 10000, Pro: 25000 };
// Every client gets this package unless a setup chooses otherwise.
export const DEFAULT_PACKAGE = "Pro";
export function packageSize(name) {
  const key = Object.keys(MESSAGE_PACKAGES).find((k) => k.toLowerCase() === String(name || "").trim().toLowerCase());
  return key ? MESSAGE_PACKAGES[key] : null;
}

// Body for PUT /clients/{client}/settings. Client details come from the
// setup's variables; the rest are the usual defaults, to change per client.
export const CLIENT_SETTINGS_BODY = {
  event_email: "{{event_email}}",
  account_name: "{{company_name}}",
  email_from: "{{from_email}}",
  assignment_type: "NO",
  lead_first: true,
  tenstreet: {
    id: "{{tenstreet_company_id|text}}",
    id_secondary: "",
    insert_enabled: true,
    update_enabled: true,
    recruiter_assignment: "assignAvailableRecruiter",
  },
  scheduled_messages: {
    enable_campaigns: false,
    message_package: "{{message_package}}",
    rescheduled_messages_in_days: 30,
  },
  voice: {
    voice_calls: true,
    voice_package: 10000,
    auto_connect: false,
    call_greeting: "This is a scheduled call from {{company_name}}. Please press 1 to be connected to your recruiter.",
    calendar_invite_subject: "Your call with [company_name]",
    calendar_invite_body: "Hi [lead_first_name], [recruiter_name] will call you on [call_date] at [call_time].",
    calendar_cancel_message: "Hi [lead_first_name], your call on [call_date] was cancelled. We'll reach out to reschedule.",
    call_forward_attempts: 3,
    voice_call_phone: "",
    scheduled_call_interval: 30,
  },
  agent: {
    auto_trigger_start_time: "08:00",
    auto_trigger_end_time: "17:00",
    notify_recruiter_on_scheduled_call: true,
    leadflex_endpoint: "{{leadflex_url}}",
  },
};
export const CLIENT_SETTINGS_NOTES =
  "Client details come from variables: event_email (where lead event emails go; the setup form's contact email), company_name, from_email, " +
  "tenstreet_company_id, leadflex_url and message_package (Basic = 10000, Pro = 25000; set it under Client IDs). The rest are the usual defaults: change them here for this client. " +
  "voice_call_phone and tenstreet.id_secondary are left blank.";
// The settings variables, in the order the Variables panel shows them.
export const CLIENT_SETTINGS_VARIABLES = { company_name: "", event_email: "", from_email: "", tenstreet_company_id: "", leadflex_url: "", message_package: 25000 };

// Steps that need only the Lead Assist client ID in their path.
const CLIENT_ID_ONLY = {
  "/clients/{{client_id}}/email": "Sets up the client's email using its Lead Assist client ID (client_id); nothing else is sent.",
  "/clients/{{client_id}}/jobs/load": "Loads the client's jobs using its Lead Assist client ID (client_id); nothing else is sent.",
};
const EMAIL_NOTES = CLIENT_ID_ONLY["/clients/{{client_id}}/email"];

// Create client phone number: the Twilio number connected for the client,
// set as "Connected Twilio Number" on the setup page.
export const PHONE_BODY = { number: "{{twilio_number|text}}" };
export const PHONE_NOTES = "Sends the Connected Twilio Number (twilio_number, e.g. +16155505456) from the Client account panel.";

// The Client Onboarding endpoints from the Lead Assist API docs, in the
// docs' order. Only the statuses body is known; every other body must come
// from the API spec, so those steps start as "needs review".
const ONBOARDING = [
  {
    label: "Verify the client exists",
    method: "GET",
    path: "/clients/verify",
    query: { conversion_identity_id: "{{identity_client_id}}" },
    body: null,
    needsReview: false,
    notes: "Looks the client up by its Identity server ID.",
  },
  {
    label: "Update client settings",
    method: "PUT",
    path: "/clients/{{client_id}}/settings",
    body: CLIENT_SETTINGS_BODY,
    needsReview: false,
    notes: CLIENT_SETTINGS_NOTES,
  },
  { label: "Create client email address", method: "POST", path: "/clients/{{client_id}}/email", needsReview: false, notes: EMAIL_NOTES },
  { label: "Create client phone number", method: "POST", path: "/clients/{{client_id}}/phone", body: PHONE_BODY, needsReview: false, notes: PHONE_NOTES },
  statusesStep(STANDARD_STATUS_BODIES(), {
    notes: "Creates every status in one call. Edit the list to match the client's ATS: name, priority, not_qualified and allow_scheduled_calls for each.",
  }),
  { label: "Load jobs for the client", method: "POST", path: "/clients/{{client_id}}/jobs/load", needsReview: false, notes: CLIENT_ID_ONLY["/clients/{{client_id}}/jobs/load"] },
  {
    label: "Create scheduled messages",
    method: "POST",
    path: "/clients/{{client_id}}/scheduled-messages",
    body: { campaigns: EXAMPLE_CAMPAIGNS },
    notes: `The body holds example campaigns (one email, one SMS): replace them with the client's messages, then save.\n${CAMPAIGN_NOTES}`,
  },
  {
    label: "Create auto-triggered messages",
    method: "POST",
    path: "/clients/{{client_id}}/auto-triggered-messages",
    body: { campaigns: EXAMPLE_CAMPAIGNS },
    notes: `The body holds example campaigns (one email, one SMS): replace them with the client's messages, then save.\n${CAMPAIGN_NOTES}`,
  },
  { label: "Create a Lead ChatGPT question", method: "POST", path: "/clients/{{client_id}}/chatgpt-questions" },
  { label: "Create a lead email question", method: "POST", path: "/clients/{{client_id}}/questions" },
  { label: "Assign an ingestion hook", method: "POST", path: "/clients/{{client_id}}/ingestion-hooks" },
  // Users: POST /users creates the user (or returns the one with that email),
  // then the attach call puts that user on this client. Both are safe to repeat.
  {
    id: "step_onboarding_user",
    label: "Create user",
    method: "POST",
    api: "users",
    path: "/users",
    body: { name: "{{user_name}}", email: "{{user_email}}", password: PASSWORD_MASK, client_id: "{{identity_client_id}}" },
    needsReview: false,
    notes: `${USER_NOTES} Add a pair of these steps for each extra user, or import a setup sheet to get one per recruiter.`,
  },
  applicationStep("step_onboarding_user", { id: "step_onboarding_application" }),
  {
    label: "Attach user to the client",
    method: "POST",
    path: ATTACH_PATH,
    body: { user_id: "{{steps.step_onboarding_user.result.data.data.id}}" },
    needsReview: false,
    notes: ATTACH_NOTES,
  },
].map((step) => ({ body: {}, needsReview: true, ...step }));

// Lite client settings: the standard body without the fields the Lite form
// doesn't collect (event email, from address, Tenstreet, LeadFlex URL).
export function liteSettingsBody() {
  const body = structuredClone(CLIENT_SETTINGS_BODY);
  delete body.event_email;
  delete body.email_from;
  delete body.tenstreet;
  delete body.agent.leadflex_endpoint;
  return body;
}
export const LITE_SETTINGS_NOTES =
  "Lite settings: company_name and message_package (Basic = 10000, Pro = 25000) come from variables; the rest are the usual defaults. " +
  "Event email, from address, Tenstreet and LeadFlex URL aren't sent: the Lite form doesn't collect them.";
export const LITE_SETTINGS_VARIABLES = { company_name: "", message_package: 25000 };

// The Lite setup (CIA Lite LeadAssist Automated Messaging): the client's
// account, then three SMS in their first 24 hours, to leads in New.
export const LITE_MESSAGES = [
  ["Welcome SMS", 0, "Hi [lead_first_name], thanks for your interest in {{company_name}}! We received your information. To keep your application moving, complete your full driver application here: {{full_application_url}}\nQuestions? Give our recruiting team a call at {{recruiting_phone_text}}."],
  ["7-hour SMS", 7, "Hi [lead_first_name], we're following up on your interest in driving with {{company_name}}. Your next step is to complete the full application so our team can review your information: {{full_application_url}}"],
  ["24-hour SMS", 24, "Hi [lead_first_name], still interested in opportunities with {{company_name}}? Complete your full driver application so we can keep the process moving: {{full_application_url}}. Questions? Call us at {{recruiting_phone_text}}"],
];
// Assign an ingestion hook (the ATS webhook) to the client.
export const INGESTION_HOOK_PATH = "/clients/{{client_id}}/ingestion-hooks";
// Every client uses ingestion hook 1 for now.
export const INGESTION_HOOK_ID = 1;
export const liteIngestionStep = () => ({
  label: "Assign an ingestion hook",
  method: "POST",
  path: INGESTION_HOOK_PATH,
  body: { ingestion_hook_id: INGESTION_HOOK_ID },
  needsReview: false,
  notes: `Assigns ingestion hook ${INGESTION_HOOK_ID} (the ATS webhook) to the client. If it's already assigned, Lead Assist returns the existing one.`,
});
const LITE_STEPS = [
  ONBOARDING[0],
  { ...ONBOARDING[1], body: liteSettingsBody(), notes: LITE_SETTINGS_NOTES },
  ...ONBOARDING.slice(2, 4),
  liteIngestionStep(),
  {
    label: "Create scheduled messages",
    method: "POST",
    path: "/clients/{{client_id}}/scheduled-messages",
    body: {
      campaigns: LITE_MESSAGES.map(([title, units, message]) => ({
        message_platform: "sms",
        time_unit: "hours",
        units,
        title,
        message,
        send_to_previously_completed_applicants: false,
        filters: [{ field: "client_status", operator: "equals", value: "New" }],
        lead_sources: ["All"],
      })),
    },
    needsReview: false,
    notes: "The three Lite SMS (immediate, 7 hours, 24 hours) to leads in the New status, in one call. company_name, full_application_url and recruiting_phone_text fill in when it runs; Lead Assist fills in [lead_first_name].",
  },
];

// The Lite scheduled messages step (placeholders filled when it runs).
export const liteMessagesStep = () => structuredClone(LITE_STEPS.find((s) => s.path.endsWith("/scheduled-messages")));
// A messages body still holding the template's example campaigns (or none).
const EXAMPLE_TITLES = EXAMPLE_CAMPAIGNS.map((c) => c.title);
export const isExampleMessages = (body) => {
  const campaigns = body?.campaigns;
  return !Array.isArray(campaigns) || !campaigns.length || campaigns.every((c) => EXAMPLE_TITLES.includes(c?.title));
};

const BUILTIN_TEMPLATES = [
  {
    key: "standard-statuses",
    version: 2,
    name: "Standard client statuses",
    description: "Creates the usual lead statuses for a client. Set the client_id variable on the setup.",
    variables: { client_id: "" },
    steps: [statusesStep(STANDARD_STATUS_BODIES())],
  },
  {
    key: "client-onboarding",
    version: 17,
    name: "Client onboarding",
    description:
      "Every Client Onboarding endpoint, in the order the API docs list them, then the client's user. Steps marked " +
      "'needs review' still need their body: open each one, use 'Fill body from spec', edit, and save. Skip any step " +
      "a client doesn't need. Set client_id (Lead Assist), identity_client_id (Identity server, used for verify " +
      "and users), the client settings variables, user_name and user_email.",
    variables: { client_id: "", identity_client_id: "", twilio_number: "", ...CLIENT_SETTINGS_VARIABLES, user_name: "", user_email: "" },
    steps: ONBOARDING,
  },
  {
    key: "lite-messaging",
    version: 4,
    name: "Lite messaging",
    description:
      "The standard Lite setup (CIA Lite LeadAssist Automated Messaging): verify the client, update its settings, create its " +
      "email address and phone number, assign its ingestion hook, then the three SMS for new leads (immediate, 7 hours, 24 hours). " +
      "Set client_id, identity_client_id, twilio_number, company_name, full_application_url and recruiting_phone_text.",
    variables: { client_id: "", identity_client_id: "", twilio_number: "", ...LITE_SETTINGS_VARIABLES, full_application_url: "", recruiting_phone_text: "" },
    steps: LITE_STEPS,
  },
];

// Steps made before the Identity server ID was needed: verify must send
// conversion_identity_id, and users are created and attached with that ID.
// Returns the step unchanged when it's already right.
export function patchIdentitySteps(step) {
  if (step.method === "GET" && step.path === "/clients/verify" && !step.query?.conversion_identity_id) {
    return {
      ...step,
      query: { ...(step.query || {}), conversion_identity_id: "{{identity_client_id}}" },
      needsReview: false,
      notes: "Looks the client up by its Identity server ID (identity_client_id).",
    };
  }
  if (step.path === "/users" && step.body?.client_id === "{{client_id}}") {
    return { ...step, body: { ...step.body, client_id: "{{identity_client_id}}" } };
  }
  return step;
}

// Attach steps made when they used the Identity server ID (Lead Assist
// answered 404: no client with that ID).
export function patchAttachStep(step) {
  if (step.method === "POST" && step.path === "/clients/{{identity_client_id}}/users") return { ...step, path: ATTACH_PATH, notes: ATTACH_NOTES };
  return step;
}

// Create user (POST /users) goes to the Users API (admin.conversionext.com)
// with { name, email, password, client_id }: the password is stored as
// ***** and sent as the user's email followed by 123$; client_id is the client's Identity server ID.
// Returns the step unchanged when it's already like that.
export function patchUserStep(step) {
  if (step.method !== "POST" || step.path !== "/users" || !step.body || typeof step.body !== "object" || Array.isArray(step.body)) return step;
  const body = { ...step.body };
  const email = String(body.email || "").trim();
  if (email) body.password = PASSWORD_MASK; // the real one is put in when the step runs
  if (body.client_id === "{{client_id}}") body.client_id = "{{identity_client_id}}";
  if (!body.client_id) body.client_id = body.conversion_identity_id || "{{identity_client_id}}";
  delete body.conversion_identity_id; // Lead Assist only
  if (step.api === "users" && JSON.stringify(body) === JSON.stringify(step.body)) return step;
  return { ...step, api: "users", body, notes: USER_NOTES };
}

// An "Update client settings" step that still has no body gets the standard one.
export function patchSettingsStep(step) {
  const empty = !step.body || (typeof step.body === "object" && !Object.keys(step.body).length);
  if (step.method === "PUT" && step.path === "/clients/{{client_id}}/settings" && empty) {
    const notes = step.notes ? `${step.notes}\n\n${CLIENT_SETTINGS_NOTES}` : CLIENT_SETTINGS_NOTES;
    return { ...step, body: structuredClone(CLIENT_SETTINGS_BODY), needsReview: false, notes };
  }
  return step;
}

// Steps that need only the Lead Assist client ID (CLIENT_ID_ONLY): one still
// waiting for review with no body is made ready.
export function patchClientIdOnlyStep(step) {
  const notes = step.method === "POST" && CLIENT_ID_ONLY[step.path];
  if (notes && step.needsReview) {
    const empty = !step.body || (typeof step.body === "object" && !Object.keys(step.body).length);
    if (empty) return { ...step, body: {}, needsReview: false, notes: step.notes ? `${notes}\n${step.notes}` : notes };
  }
  return step;
}

// Message steps with no body get campaigns: from the setup sheet when the
// setup was imported from one, otherwise example campaigns to replace (those
// stay "needs review").
const isEmptyBody = (body) => !body || (typeof body === "object" && !Object.keys(body).length);
export function patchCampaignStep(step, setup) {
  const scheduled = step.path === "/clients/{{client_id}}/scheduled-messages";
  const auto = step.path === "/clients/{{client_id}}/auto-triggered-messages";
  if (step.method !== "POST" || !(scheduled || auto) || !isEmptyBody(step.body)) return step;
  const sheet = setup?.sheet;
  if (scheduled && sheet) {
    const name = step.label.replace(/^Scheduled message:\s*/, "");
    const msg = sheet.messages?.find((m) => m.name === name);
    if (msg) return { ...step, ...scheduledMessageStep(msg) };
  }
  if (auto && sheet) return { ...step, ...autoTriggeredStep(sheet) };
  const notes = `The body holds example campaigns (one email, one SMS): replace them with the client's messages, then save.\n${CAMPAIGN_NOTES}`;
  return { ...step, body: { campaigns: structuredClone(EXAMPLE_CAMPAIGNS) }, needsReview: true, notes: step.notes ? `${step.notes}\n\n${notes}` : notes };
}

// The Twilio number endpoint does the same as Create client phone number, so
// that step was dropped.
const isTwilioStep = (step) => /\/twilio-client-numbers$/.test(step.path || "");

// The setup's messaging package (message_package, e.g. 25000), written into
// the "Update client settings" body so the step shows the number it sends.
// A settings step that already ran with another number goes back to
// pending, so the next run sends the new package to Lead Assist.
export function applyPackage(step, setup) {
  const size = setup?.variables?.message_package;
  const sm = step.body?.scheduled_messages;
  if (typeof size !== "number" || size <= 0) return step;
  if (step.method !== "PUT" || !/\/settings$/.test(step.path || "") || !sm || typeof sm !== "object") return step;
  if (sm.message_package === size) return step;
  const updated = { ...step, body: { ...step.body, scheduled_messages: { ...sm, message_package: size } } };
  if (step.state === "succeeded") Object.assign(updated, { state: "pending", result: null, error: "", request: null, ranAt: null });
  return updated;
}

// Apply the package to a setup's steps. Says what changed, for its history.
function syncPackage(setup) {
  let changed = false;
  let rerun = false;
  setup.steps = setup.steps.map((step) => {
    const next = applyPackage(step, setup);
    if (next !== step) {
      changed = true;
      if (step.state === "succeeded") rerun = true;
    }
    return next;
  });
  if (!changed) return false;
  const size = setup.variables.message_package;
  setup.history ||= [];
  setup.history.unshift({
    at: now(),
    message: rerun
      ? `Messaging package set to ${size}: Update client settings will be sent again on the next run.`
      : `Messaging package set to ${size} in Update client settings.`,
  });
  if (rerun && ["completed", "failed"].includes(setup.status)) setup.status = "pending";
  return true;
}

// The Connected Twilio Number (twilio_number), written into the "Create
// client phone number" body so the step shows the number it sends. A phone
// step that already ran with another number goes back to pending.
export function applyTwilioNumber(step, setup) {
  const number = setup?.variables?.twilio_number;
  if (typeof number !== "string" || !/^\+\d{8,15}$/.test(number)) return step;
  if (step.method !== "POST" || !/\/phone$/.test(step.path || "") || !step.body || typeof step.body !== "object" || !("number" in step.body)) return step;
  if (step.body.number === number) return step;
  const updated = { ...step, body: { ...step.body, number } };
  if (step.state === "succeeded") Object.assign(updated, { state: "pending", result: null, error: "", request: null, ranAt: null });
  return updated;
}

function syncTwilioNumber(setup) {
  let rerun = false;
  let changed = false;
  setup.steps = setup.steps.map((step) => {
    const next = applyTwilioNumber(step, setup);
    if (next !== step) {
      changed = true;
      if (step.state === "succeeded") rerun = true;
    }
    return next;
  });
  if (!changed) return false;
  const number = setup.variables.twilio_number;
  setup.history ||= [];
  setup.history.unshift({
    at: now(),
    message: rerun
      ? `Connected Twilio Number set to ${number}: Create client phone number will be sent again on the next run.`
      : `Connected Twilio Number set to ${number} in Create client phone number.`,
  });
  if (rerun && ["completed", "failed"].includes(setup.status)) setup.status = "pending";
  return true;
}

// Setups made when each message had its own step: steps that haven't run
// (and aren't skipped) are merged into one, so they go in one call.
function mergeMessageSteps(setup) {
  const kinds = [
    { prefix: "Scheduled message: ", label: "Create scheduled messages" },
    { prefix: "Auto-trigger message: ", label: "Create auto-triggered messages" },
  ];
  let merged = 0;
  for (const kind of kinds) {
    const group = setup.steps.filter((st) => st.label.startsWith(kind.prefix) && st.state !== "succeeded" && !st.disabled && Array.isArray(st.body?.campaigns));
    if (group.length < 2) continue;
    const first = group[0];
    const notes = group.map((st, i) => `${i + 1}. ${st.label.slice(kind.prefix.length)}${st.needsReview ? " — needs review" : ""}\n${(st.notes || "").replace(/^/gm, "   ")}`);
    const combined = {
      ...first,
      label: kind.label,
      body: { campaigns: group.flatMap((st) => st.body.campaigns) },
      needsReview: group.some((st) => st.needsReview),
      notes: `${group.length} messages, sent together in one call.\n\n${notes.join("\n")}`,
      state: "pending",
      error: "",
      result: null,
      request: null,
      ranAt: null,
    };
    const ids = new Set(group.map((st) => st.id));
    setup.steps = setup.steps.flatMap((st) => (st.id === first.id ? [combined] : ids.has(st.id) ? [] : [st]));
    merged += group.length;
  }
  if (merged) {
    setup.history ||= [];
    setup.history.unshift({ at: now(), message: `Combined ${merged} message steps so each kind is sent in one call.` });
  }
  return merged > 0;
}

// Settings steps made before packages used a fixed 5000.
export function patchPackageStep(step) {
  if (step.method === "PUT" && step.path === "/clients/{{client_id}}/settings" && step.body?.scheduled_messages?.message_package === 5000) {
    return { ...step, body: { ...step.body, scheduled_messages: { ...step.body.scheduled_messages, message_package: "{{message_package}}" } } };
  }
  return step;
}

// A phone step still waiting for its body gets the Twilio number.
export function patchPhoneStep(step) {
  if (step.method === "POST" && step.path === "/clients/{{client_id}}/phone" && step.needsReview && isEmptyBody(step.body)) {
    return { ...step, body: structuredClone(PHONE_BODY), needsReview: false, notes: step.notes ? `${PHONE_NOTES}\n${step.notes}` : PHONE_NOTES };
  }
  return step;
}

// Adds variables a setup or template is missing, without changing others.
function withVariables(variables, extra) {
  const out = { ...variables };
  for (const [k, v] of Object.entries(extra)) if (!(k in out)) out[k] = v;
  return out;
}

// Bring an app's copy of a built-in up to date. Small changes are patched in,
// so edits made to the copy (e.g. bodies filled in) are kept.
function upgradeTemplate(key, from, existing, fields) {
  // standard-statuses v2: all statuses in one call (edits kept).
  if (key === "standard-statuses") return saveTemplate({ ...existing, description: fields.description, steps: mergeStatusSteps(existing.steps).steps });
  if (key !== "client-onboarding") return saveTemplate({ ...fields, id: existing.id });
  if (from < 2) return saveTemplate({ ...fields, id: existing.id }); // users added
  // v3/v4: verify and users use the client's Identity server ID.
  // v5: client settings get their body.
  // v6/v7: email and jobs/load need only the client ID.
  // v8: message steps get campaigns.
  // v9: the Twilio number step is gone (Create client phone number does it).
  const steps = existing.steps
    .filter((st) => !isTwilioStep(st))
    .map(patchIdentitySteps)
    .map(patchSettingsStep)
    .map(patchPackageStep)
    .map(patchClientIdOnlyStep)
    .map(patchPhoneStep)
    .map((st) => patchCampaignStep(st));
  let variables = { ...existing.variables };
  if (!("identity_client_id" in variables)) {
    const entries = Object.entries(variables);
    const at = entries.findIndex(([k]) => k === "client_id") + 1;
    entries.splice(at, 0, ["identity_client_id", ""]);
    Object.keys(variables).forEach((k) => delete variables[k]);
    Object.assign(variables, Object.fromEntries(entries));
  }
  variables = withVariables(variables, CLIENT_SETTINGS_VARIABLES);
  // v11: every client gets 25,000 messages unless a setup says otherwise.
  if (variables.message_package === "" || variables.message_package == null) variables.message_package = 25000;
  // v12: the phone step sends the connected Twilio number.
  variables = withVariables(variables, { twilio_number: "" });
  // v13: all statuses in one call.
  // v14: Create user sends a password and conversion_identity_id.
  // v15: attach users by the Lead Assist client ID.
  // v17: users get application 7.
  return saveTemplate({ ...existing, description: fields.description, variables, steps: withApplicationSteps(mergeStatusSteps(steps).steps.map(patchUserStep).map(patchAttachStep)) });
}

// Fixes for setups made by an older version, applied once each to every
// step that hasn't already succeeded.
const SETUP_MIGRATIONS = [
  {
    key: "identity-steps",
    patch: patchIdentitySteps,
    variables: { identity_client_id: "" },
    message: "Updated steps to use the Identity server client ID (verify and users).",
  },
  {
    key: "settings-body",
    patch: patchSettingsStep,
    variables: CLIENT_SETTINGS_VARIABLES,
    message: "Filled in the Update client settings body.",
  },
  {
    key: "email-ready",
    patch: (step) => (step.path === "/clients/{{client_id}}/email" ? patchClientIdOnlyStep(step) : step),
    variables: {},
    message: "Create client email address is ready to run (it needs only the Lead Assist client ID).",
  },
  {
    key: "jobs-load-ready",
    patch: (step) => (step.path === "/clients/{{client_id}}/jobs/load" ? patchClientIdOnlyStep(step) : step),
    variables: {},
    message: "Load jobs for the client is ready to run (it needs only the Lead Assist client ID).",
  },
  {
    key: "campaign-bodies",
    patch: patchCampaignStep,
    variables: {},
    message: "Filled in the message steps' campaigns (approved setup sheet messages are ready to run).",
  },
  {
    key: "phone-body",
    patch: patchPhoneStep,
    variables: { twilio_number: "" },
    message: "Create client phone number now sends the Connected Twilio Number: fill it in under Client account.",
  },
  {
    key: "remove-twilio-step",
    remove: isTwilioStep,
    message: "Removed the Twilio phone number step: Create client phone number sets up the number.",
  },
  {
    key: "message-package",
    patch: patchPackageStep,
    variables: { message_package: "" },
    message: "Client settings now use the messaging package (Basic = 10000, Pro = 25000): choose it under Client IDs.",
  },
  {
    key: "package-into-body",
    patch: applyPackage,
    variables: {},
    message: "Wrote the messaging package into the Update client settings body.",
  },
  {
    key: "user-password",
    patch: patchUserStep,
    variables: {},
    message: "Create user steps now send a password (the user's email followed by 123$) and conversion_identity_id.",
  },
  {
    key: "users-api",
    patch: patchUserStep,
    variables: {},
    message: "Create user steps now go to the Users API (admin.conversionext.com) with name, email, password and client_id.",
  },
  {
    key: "attach-by-client-id",
    patch: patchAttachStep,
    variables: {},
    message: "Attach steps now use the Lead Assist client ID (the Identity server ID gave a 404).",
  },
  {
    key: "application-users",
    steps: withApplicationSteps,
    variables: {},
    message: "Added a step after each Create user that gives the user application 7.",
  },
];

function migrateSetups(data) {
  data.migrations ||= [];
  const pending = SETUP_MIGRATIONS.filter((m) => !data.migrations.includes(m.key));
  if (!pending.length) return false;
  for (const m of pending) {
    data.migrations.push(m.key);
    for (const setup of data.setups) {
      let touched = false;
      if (m.steps) {
        if (["completed", "cancelled"].includes(setup.status)) continue;
        const next = m.steps(setup.steps);
        if (next !== setup.steps) {
          setup.steps = next;
          setup.history ||= [];
          setup.history.unshift({ at: now(), message: m.message });
        }
        continue;
      }
      if (m.remove) {
        const keep = setup.steps.filter((step) => step.state === "succeeded" || !m.remove(step));
        if (keep.length !== setup.steps.length) {
          setup.steps = keep;
          setup.history ||= [];
          setup.history.unshift({ at: now(), message: m.message });
        }
        continue;
      }
      setup.steps = setup.steps.map((step) => {
        if (step.state === "succeeded") return step;
        const patched = m.patch(step, setup);
        if (patched === step) return step;
        touched = true;
        // A step that failed for this reason can simply run again.
        return { ...patched, state: patched.state === "failed" ? "pending" : patched.state, error: null };
      });
      if (touched) {
        if (setup.status === "failed") setup.status = stepStatus(setup);
        setup.variables = withVariables(setup.variables, m.variables);
        setup.history ||= [];
        setup.history.unshift({ at: now(), message: m.message });
      }
    }
  }
  return true;
}

// Built-ins that were shipped and then folded into another template.
const RETIRED_TEMPLATES = { "client-user": "Add a client user" };

export function seedDefaults() {
  const data = load();
  data.seededKeys ||= data.seeded ? ["standard-statuses"] : [];
  data.seededVersions ||= {};
  let changed = false;
  for (const builtin of BUILTIN_TEMPLATES) {
    const { key, version = 1, ...fields } = builtin;
    const existing = data.templates.find((t) => t.name.toLowerCase() === builtin.name.toLowerCase());
    if (!data.seededKeys.includes(key)) {
      data.seededKeys.push(key);
      data.seededVersions[key] = version;
      changed = true;
      if (!existing) saveTemplate(fields);
    } else if ((data.seededVersions[key] || 1) < version) {
      // A newer built-in: update the app's copy, unless it was deleted.
      const from = data.seededVersions[key] || 1;
      data.seededVersions[key] = version;
      changed = true;
      if (existing) upgradeTemplate(key, from, existing, fields);
    }
  }
  for (const [key, name] of Object.entries(RETIRED_TEMPLATES)) {
    if (!data.seededKeys.includes(key) || data.seededVersions[key] === 0) continue;
    data.seededVersions[key] = 0;
    changed = true;
    const old = data.templates.find((t) => t.name === name);
    if (old) data.templates = data.templates.filter((t) => t !== old);
  }
  if (migrateSetups(data)) changed = true;
  // Once: setups from a setup sheet use its contact email for lead event
  // emails, instead of listing event_email as missing.
  if (!data.migrations.includes("event-email-contact")) {
    data.migrations.push("event-email-contact");
    for (const setup of data.setups) {
      const contact = setup.sheet?.contactEmail;
      if (!contact) continue;
      const before = JSON.stringify([setup.variables, setup.missing]);
      if (setup.variables && (setup.variables.event_email === "" || setup.variables.event_email == null)) setup.variables.event_email = contact;
      if (Array.isArray(setup.missing)) setup.missing = setup.missing.filter((m) => !/event_email/.test(m));
      if (JSON.stringify([setup.variables, setup.missing]) !== before) {
        setup.history ||= [];
        setup.history.unshift({ at: now(), message: `Lead event emails go to the contact email from the setup sheet (${contact}).` });
      }
    }
    changed = true;
  }
  // Once: Lite setups don't use the event email, from address, Tenstreet
  // or LeadFlex URL (settings that haven't been sent yet drop them too).
  if (!data.migrations.includes("lite-settings")) {
    data.migrations.push("lite-settings");
    const LITE_ONLY_NOT = ["event_email", "from_email", "tenstreet_company_id", "leadflex_url"];
    for (const setup of data.setups) {
      if (setup.sheet?.formType !== "lite" && !/— Lite messaging$/.test(setup.title || "")) continue;
      for (const key of LITE_ONLY_NOT) if (setup.variables && !setup.variables[key]) delete setup.variables[key];
      setup.steps = setup.steps.map((step) =>
        step.method === "PUT" && step.path === "/clients/{{client_id}}/settings" && step.state !== "succeeded"
          ? { ...step, body: liteSettingsBody(), notes: LITE_SETTINGS_NOTES, state: step.state === "failed" ? "pending" : step.state, error: "" }
          : step
      );
      setup.history ||= [];
      setup.history.unshift({ at: now(), message: "Lite setup: event email, from address, Tenstreet and LeadFlex URL are no longer needed." });
      if (setup.status === "failed") setup.status = stepStatus(setup);
    }
    changed = true;
  }
  // Once: Lite setups whose scheduled messages step still holds the
  // template's examples get the three Lite SMS, filled from the client's
  // Lite form answers where there are any.
  if (!data.migrations.includes("lite-messages")) {
    data.migrations.push("lite-messages");
    for (const setup of data.setups) {
      const form = setup.formId ? (data.forms || []).find((f) => f.id === setup.formId) : null;
      const answers = form?.answers || {};
      if (setup.sheet?.formType !== "lite" && answers.form_type !== "lite" && !/— Lite messaging$/.test(setup.title || "")) continue;
      let touched = false;
      setup.steps = setup.steps.map((step) => {
        if (step.state === "succeeded" || step.method !== "POST" || step.path !== "/clients/{{client_id}}/scheduled-messages" || !isExampleMessages(step.body)) return step;
        touched = true;
        return { ...step, ...liteMessagesStep(), id: step.id, state: "pending", error: "", needsReview: false };
      });
      if (!touched) continue;
      setup.variables ||= {};
      const fillVar = (key, value) => { if (!setup.variables[key] && value) setup.variables[key] = value; else if (!(key in setup.variables)) setup.variables[key] = ""; };
      fillVar("company_name", answers.company_name || setup.sheet?.companyName);
      fillVar("full_application_url", answers.application_url || setup.sheet?.applicationUrl);
      fillVar("recruiting_phone_text", answers.recruiting_phone || setup.sheet?.recruitingPhone);
      setup.history ||= [];
      setup.history.unshift({ at: now(), message: "Create scheduled messages now holds the three Lite SMS (Welcome, 7-hour, 24-hour)." });
      if (setup.status === "failed") setup.status = stepStatus(setup);
    }
    changed = true;
  }
  // Once: Lite setups get the Assign an ingestion hook step, before their
  // scheduled messages.
  if (!data.migrations.includes("lite-ingestion-hook")) {
    data.migrations.push("lite-ingestion-hook");
    for (const setup of data.setups) {
      const form = setup.formId ? (data.forms || []).find((f) => f.id === setup.formId) : null;
      if (setup.sheet?.formType !== "lite" && form?.answers?.form_type !== "lite" && !/— Lite messaging$/.test(setup.title || "")) continue;
      if (setup.steps.some((s) => s.path === INGESTION_HOOK_PATH)) continue;
      const at = setup.steps.findIndex((s) => s.path.endsWith("/scheduled-messages"));
      setup.steps.splice(at < 0 ? setup.steps.length : at, 0, normalizeStep(liteIngestionStep()));
      setup.history ||= [];
      setup.history.unshift({ at: now(), message: "Added Assign an ingestion hook." });
      if (setup.status === "completed") setup.status = stepStatus(setup);
    }
    changed = true;
  }
  // Once: the ingestion hook is always 1, so it's no longer a variable.
  if (!data.migrations.includes("ingestion-hook-1")) {
    data.migrations.push("ingestion-hook-1");
    for (const setup of data.setups) {
      let touched = false;
      setup.steps = setup.steps.map((step) => {
        if (step.state === "succeeded" || step.body?.ingestion_hook_id !== "{{ingestion_hook_id}}") return step;
        touched = true;
        return { ...step, body: { ...step.body, ingestion_hook_id: INGESTION_HOOK_ID }, notes: liteIngestionStep().notes, state: step.state === "failed" ? "pending" : step.state, error: "" };
      });
      if (setup.variables && setup.variables.ingestion_hook_id === "") {
        delete setup.variables.ingestion_hook_id;
        touched = true;
      }
      if (touched && setup.status === "failed") setup.status = stepStatus(setup);
    }
    changed = true;
  }
  // Once: one step (one call) per kind of message.
  if (!data.migrations.includes("merge-message-steps")) {
    data.migrations.push("merge-message-steps");
    data.setups.forEach(mergeMessageSteps);
    changed = true;
  }
  // Once: setups left "failed" after their failed step was fixed or skipped.
  if (!data.migrations.includes("status-from-steps")) {
    data.migrations.push("status-from-steps");
    for (const setup of data.setups) if (setup.status === "failed") setup.status = stepStatus(setup);
    changed = true;
  }
  // Once: all of a setup's statuses in one call.
  if (!data.migrations.includes("merge-status-steps")) {
    data.migrations.push("merge-status-steps");
    for (const setup of data.setups) {
      const { steps, merged } = mergeStatusSteps(setup.steps || []);
      if (!merged) continue;
      setup.steps = steps;
      setup.history ||= [];
      setup.history.unshift({ at: now(), message: `Combined ${merged} status steps so the statuses are created in one call.` });
      if (["completed", "failed"].includes(setup.status)) setup.status = "pending";
    }
    changed = true;
  }
  // Once: setups with no package chosen get the standard 25,000.
  if (!data.migrations.includes("default-package")) {
    data.migrations.push("default-package");
    for (const setup of data.setups) {
      const vars = (setup.variables ||= {});
      const usesPackage = JSON.stringify(setup.steps).includes("{{message_package}}");
      if (vars.message_package === "" || (vars.message_package == null && usesPackage)) {
        vars.message_package = MESSAGE_PACKAGES[DEFAULT_PACKAGE];
        vars.package ||= DEFAULT_PACKAGE;
        syncPackage(setup);
      }
    }
    changed = true;
  }
  // Once: settings steps that already ran before the package was chosen.
  if (!data.migrations.includes("package-resend")) {
    data.migrations.push("package-resend");
    data.setups.forEach(syncPackage);
    changed = true;
  }
  if (changed) persist();
}
