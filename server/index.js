// Lead Assist Setup Manager — local web app.
// Start with `npm start`, then open http://localhost:4100

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { ROOT, getConfig, saveConfig, publicConfig, clearSecret } from "./config.js";
import * as store from "./store.js";
import * as openapi from "./openapi.js";
import { callApi, testConnection } from "./leadassist.js";
import { openJiraItems } from "./jira.js";
import { openJiraTasks, addUserForTask, sendTestLogin, draftQuestions, addQuestionsForTask } from "./tasks.js";
import { clientsFromFile } from "./clientlist.js";
import { runSetup, previewStep, isRunning, notifyN8n } from "./runner.js";
import { receive as receiveWebhook } from "./webhook.js";
import { variablesUsed } from "./template.js";
import { setupFromFile } from "./sheet.js";
import { receiveForm, readDraft, createDraft, saveDraft, MAX_FORM_BYTES, FORM_KEY } from "./formsubmit.js";
import * as auth from "./auth.js";
import { maskSecrets, revealPasswords } from "./secrets.js";
import { FORM_FIELDS, questionsFromFile } from "./profile.js";

const ON_RENDER = Boolean(process.env.RENDER);
const PORT = Number(process.env.PORT || 4100);
// On a host like Render the app must listen on every interface; on your own
// computer only on localhost.
const HOST = process.env.HOST || (ON_RENDER ? "0.0.0.0" : "127.0.0.1");
// Behind a proxy (Render), the visitor's address and https come in headers.
const TRUST_PROXY = process.env.TRUST_PROXY === "1" || ON_RENDER;
// The address people use to reach the app (Render sets RENDER_EXTERNAL_URL).
const PUBLIC_URL = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`).replace(/\/+$/, "");
// Sign-in: with no users yet, the dashboard and its /api routes answer only
// on localhost (even if the port is exposed through a tunnel for n8n). Once
// there is a user, everyone signs in, from anywhere. See auth.js.
const PUBLIC_DIR = path.join(ROOT, "public");
const FORM_FILE = path.join(ROOT, "form", "leadassist-setup-form.html");
const MAX_BODY = 10 * 1024 * 1024;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ---------- helpers ----------

function send(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(body);
}

async function readJson(req, max = MAX_BODY) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw new HttpError(413, "Request body is too large.");
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "Request body is not valid JSON.");
  }
}

function isLocalHost(req) {
  const host = (req.headers.host || "").replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  return ["localhost", "127.0.0.1", "::1"].includes(host);
}

function clientIp(req) {
  if (TRUST_PROXY) {
    const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
    if (forwarded) return forwarded;
  }
  return req.socket.remoteAddress || "";
}

const isHttps = (req) => Boolean(req.socket.encrypted) || (TRUST_PROXY && String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim() === "https");

// Without users, this computer is the only "user" (and an admin).
const LOCAL_USER = { id: "local", name: "This computer", email: "", role: "admin", local: true };

function requireAdmin(user) {
  if (user?.role !== "admin") throw new HttpError(403, "Only admins can do that.");
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function serveStatic(req, res, pathname) {
  const file = pathname === "/" ? "index.html" : pathname.slice(1);
  const resolved = path.resolve(PUBLIC_DIR, file);
  if (!resolved.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403).end();
    return;
  }
  fs.readFile(resolved, (err, data) => {
    if (err) {
      // Single-page app: unknown paths get the app shell.
      if (!path.extname(file)) return serveStatic(req, res, "/");
      res.writeHead(404).end("Not found");
      return;
    }
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(resolved)] || "application/octet-stream",
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "same-origin",
    });
    res.end(data);
  });
}

function setupView(setup) {
  const used = new Set();
  for (const step of setup.steps) {
    variablesUsed(step.path, used);
    variablesUsed(step.query, used);
    variablesUsed(step.body, used);
  }
  const { formTokenHash, ...rest } = setup;
  const form = setup.formId ? store.getForm(setup.formId) : null;
  return {
    ...rest,
    formPath: form ? `/form/${form.key}` : null,
    missingOpen: store.openMissing(setup),
    running: isRunning(setup.id),
    variablesNeeded: [...used].filter((v) => setup.variables?.[v] === undefined || setup.variables[v] === ""),
  };
}

function operationsView() {
  return openapi.listOperations().map((op) => ({ ...op, path: openapi.relativePath(op) }));
}

// ---------- routes ----------

const routes = [];
const route = (method, pattern, handler) => {
  const keys = [];
  const regex = new RegExp(
    "^" + pattern.replace(/:([a-zA-Z]+)/g, (_, k) => (keys.push(k), "([^/]+)")) + "$"
  );
  routes.push({ method, regex, keys, handler });
};

// Signed-in user and user management
route("GET", "/api/me", ({ user }) => ({ user: auth.userView(user), authEnabled: auth.authEnabled() }));

route("PUT", "/api/me", ({ user, body }) => {
  if (user.local) throw new HttpError(400, "Add a user first (Users page), then sign in to change your own details.");
  if (body.password) {
    if (!auth.verifyPassword(body.currentPassword || "", store.getUser(user.id)?.passwordHash)) throw new HttpError(400, "Your current password is wrong.");
  }
  const updated = auth.changeUser(user.id, { name: body.name, password: body.password || undefined }, user);
  if (body.password) store.logActivity(`${updated.name} changed their password.`);
  return { user: auth.userView(updated) };
});

route("GET", "/api/users", ({ user }) => {
  requireAdmin(user);
  return store.listUsers().map(auth.userView);
});

route("POST", "/api/users", ({ user, body }) => {
  requireAdmin(user);
  // The first user is always an admin: it's who signs in from then on.
  const first = !auth.authEnabled();
  const created = auth.addUser({ ...body, role: first ? "admin" : body.role });
  store.logActivity(`${user.name} added user ${created.email} (${created.role}).${first ? " Sign-in is now required." : ""}`);
  return { user: auth.userView(created), authEnabled: true, first };
});

route("PUT", "/api/users/:id", ({ user, params, body }) => {
  requireAdmin(user);
  const updated = auth.changeUser(params.id, { name: body.name, email: body.email, role: body.role, password: body.password || undefined }, user);
  store.logActivity(`${user.name} updated user ${updated.email}${body.password ? " (new password)" : ""}.`);
  return auth.userView(updated);
});

route("DELETE", "/api/users/:id", ({ user, params }) => {
  requireAdmin(user);
  const removed = auth.removeUser(params.id, user);
  store.logActivity(`${user.name} removed user ${removed.email}.`);
  return { ok: true };
});

// Client setup forms: every form link and its saved answers.
function formSummary(form) {
  const a = form.answers || {};
  const setup = form.setupId ? store.getSetup(form.setupId) : null;
  return {
    id: form.id,
    path: `/form/${form.key}`,
    ticket: form.ticket || "",
    type: a.form_type === "lite" ? "lite" : "full",
    company: a.company_name || "",
    contact: a.contact_name || "",
    email: a.contact_email || "",
    status: form.status,
    submittedAt: form.submittedAt,
    createdAt: form.createdAt,
    updatedAt: form.updatedAt,
    updatedBy: form.updatedBy || "",
    setupId: setup?.id || null,
    setupTitle: setup?.title || "",
    setupStatus: setup?.status || "",
  };
}

route("GET", "/api/jira/items", async () => {
  try {
    return await openJiraItems();
  } catch (err) {
    throw new HttpError(502, err.message);
  }
});

// Client list: everyone can pick from it; admins change it.
// Profile questions (admin): the list, mapping to form fields, and import.
route("GET", "/api/profile-questions", ({ user }) => {
  requireAdmin(user);
  return { questions: store.listProfileQuestions(), fields: FORM_FIELDS };
});

route("PUT", "/api/profile-questions/:id", ({ params, body, user }) => {
  requireAdmin(user);
  let r;
  try {
    r = store.mapProfileQuestion(params.id, body?.field);
  } catch (err) {
    throw new HttpError(400, err.message);
  }
  if (!r) throw new HttpError(404, "Question not found.");
  return r;
});

route("POST", "/api/profile-questions/import", ({ body, user }) => {
  requireAdmin(user);
  let rows;
  try {
    rows = questionsFromFile(body || {});
  } catch (err) {
    throw new HttpError(400, err.message);
  }
  if (body.preview) {
    const valid = rows.filter((r) => /^\d+$/.test(r.id) && r.name);
    return { rows: rows.length, valid: valid.length, subtopics: new Set(valid.map((r) => r.subtopic)).size, sample: valid.slice(0, 5) };
  }
  const counts = store.importProfileQuestions(rows, { replace: body.mode === "replace" });
  store.logActivity(`${user?.name || "Someone"} imported profile questions${body.filename ? ` (${body.filename})` : ""}: ${counts.added} added, ${counts.updated} updated${counts.removed ? `, ${counts.removed} removed` : ""}.`);
  return counts;
});

route("GET", "/api/clients", () => store.listClients());
route("GET", "/api/clients/known", () => store.knownClients());

route("POST", "/api/clients", ({ body, user }) => {
  requireAdmin(user);
  try {
    const client = store.saveClient(body || {});
    store.logActivity(`${user?.name || "Someone"} added client ${client.name} (${client.client_id}) to the client list.`);
    return client;
  } catch (err) {
    throw new HttpError(400, err.message);
  }
});

route("PUT", "/api/clients/:id", ({ params, body, user }) => {
  requireAdmin(user);
  let client;
  try {
    client = store.saveClient(body || {}, params.id);
  } catch (err) {
    throw new HttpError(400, err.message);
  }
  if (!client) throw new HttpError(404, "Client not found.");
  store.logActivity(`${user?.name || "Someone"} changed client ${client.name} (${client.client_id}) in the client list.`);
  return client;
});

route("DELETE", "/api/clients/:id", ({ params, user }) => {
  requireAdmin(user);
  if (!store.deleteClient(params.id)) throw new HttpError(404, "Client not found.");
  return { ok: true };
});

route("POST", "/api/clients/import", ({ body, user }) => {
  requireAdmin(user);
  let rows;
  try {
    rows = clientsFromFile(body || {});
  } catch (err) {
    throw new HttpError(400, err.message);
  }
  if (body.preview) {
    const valid = rows.filter((r) => r.name && /^\d+$/.test(r.client_id));
    return { rows: rows.length, valid: valid.length, withoutIdentity: valid.filter((r) => !/^\d+$/.test(r.identity_client_id)).length, sample: valid.slice(0, 5) };
  }
  const counts = store.importClients(rows, { replace: body.mode === "replace" });
  store.logActivity(`${user?.name || "Someone"} imported the client list${body.filename ? ` (${body.filename})` : ""}: ${counts.added} added, ${counts.updated} updated${counts.removed ? `, ${counts.removed} removed` : ""}.`);
  return counts;
});

route("GET", "/api/jira/tasks", async () => {
  try {
    return await openJiraTasks();
  } catch (err) {
    throw new HttpError(502, err.message);
  }
});

route("POST", "/api/jira/tasks/test-login", ({ body, user }) => {
  requireAdmin(user);
  return sendTestLogin({ url: String(body?.url || "").trim(), method: body?.method, ticket: String(body?.ticket || "").trim() });
});

const taskKey = (raw) => {
  const key = String(raw || "").toUpperCase();
  if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(key)) throw new HttpError(400, "The Jira issue key should look like PO-687.");
  return key;
};

route("POST", "/api/jira/tasks/:key/questions/draft", async ({ params, body }) => {
  taskKey(params.key);
  try {
    return await draftQuestions(String(body?.description || ""), { useClaude: Boolean(body?.useClaude) });
  } catch (err) {
    throw new HttpError(502, err.message);
  }
});

route("POST", "/api/jira/tasks/:key/questions", async ({ params, body, user }) => {
  const key = taskKey(params.key);
  try {
    return await addQuestionsForTask(key, body || {}, user?.name || "");
  } catch (err) {
    if (err.status) throw new HttpError(err.status, err.message);
    throw err;
  }
});

route("POST", "/api/jira/tasks/:key/add-user", async ({ params, body, user }) => {
  const key = String(params.key || "").toUpperCase();
  if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(key)) throw new HttpError(400, "The Jira issue key should look like PO-687.");
  try {
    return await addUserForTask(key, body || {}, user?.name || "");
  } catch (err) {
    if (err.status) throw new HttpError(err.status, err.message);
    throw err;
  }
});

route("GET", "/api/forms", () => store.listForms().map(formSummary));

route("GET", "/api/forms/:id", ({ params }) => {
  const form = store.getForm(params.id);
  if (!form) throw new HttpError(404, "Form not found.");
  return { ...formSummary(form), answers: form.answers || {} };
});

// A new form link for a client, optionally pre-filled and tied to a ticket.
route("POST", "/api/forms", ({ body, user }) => {
  const ticket = String(body.ticket || "").trim().toUpperCase();
  if (ticket && !/^[A-Z][A-Z0-9_]*-\d+$/.test(ticket)) throw new HttpError(400, "The Jira issue key should look like PO-687.");
  const answers = {};
  if (body.type === "lite") answers.form_type = "lite";
  for (const key of ["company_name", "contact_name", "contact_email"]) if (String(body[key] || "").trim()) answers[key] = String(body[key]).trim();
  const form = store.createForm({ ticket, answers, updatedBy: user.name });
  store.logActivity(`${user.name} created a client form link${answers.company_name ? ` for ${answers.company_name}` : ""}${ticket ? ` (${ticket})` : ""}.`);
  return formSummary(form);
});

route("DELETE", "/api/forms/:id", ({ params, user }) => {
  const form = store.getForm(params.id);
  if (!form) throw new HttpError(404, "Form not found.");
  store.deleteForm(form.id);
  store.logActivity(`${user.name} deleted the client form${form.answers?.company_name ? ` for ${form.answers.company_name}` : ""}. Its link no longer works.`);
  return { ok: true };
});

// Backup: setups, templates and activity (no users, no secrets).
route("GET", "/api/backup", ({ user }) => {
  requireAdmin(user);
  return store.exportData();
});

route("POST", "/api/backup/restore", ({ user, body }) => {
  requireAdmin(user);
  try {
    const counts = store.importData(body.data);
    store.logActivity(`${user.name} restored a backup: ${counts.setups} setups, ${counts.templates} templates.`);
    return counts;
  } catch (err) {
    throw new HttpError(400, err.message);
  }
});

// Status / settings
route("GET", "/api/status", () => {
  const setups = store.listSetups();
  const counts = {};
  for (const s of setups) counts[s.status] = (counts[s.status] || 0) + 1;
  return {
    settings: publicConfig(),
    spec: openapi.specInfo(),
    counts,
    total: setups.length,
    webhookPath: "/webhooks/n8n",
    port: PORT,
    publicUrl: PUBLIC_URL,
  };
});

route("GET", "/api/settings", () => publicConfig());

route("PUT", "/api/settings", async ({ body, user }) => {
  requireAdmin(user);
  if (body.apiBaseUrl) {
    try {
      new URL(body.apiBaseUrl);
    } catch {
      throw new HttpError(400, "API base URL is not a valid URL.");
    }
  }
  if (body.usersApiBaseUrl) {
    try {
      new URL(body.usersApiBaseUrl);
    } catch {
      throw new HttpError(400, "Users API base URL is not a valid URL.");
    }
  }
  if (body.jiraItemsUrl) {
    try {
      new URL(body.jiraItemsUrl);
    } catch {
      throw new HttpError(400, "Jira Lead Assist Setup webhook URL is not a valid URL.");
    }
  }
  for (const [k, label] of [["jiraTasksUrl", "Jira tasks webhook URL"], ["jiraTasksCallbackUrl", "Jira tasks result webhook URL"]]) {
    if (!body[k]) continue;
    try {
      new URL(body[k]);
    } catch {
      throw new HttpError(400, `${label} is not a valid URL.`);
    }
  }
  if (body.n8nCallbackUrl) {
    try {
      new URL(body.n8nCallbackUrl);
    } catch {
      throw new HttpError(400, "n8n callback URL is not a valid URL.");
    }
  }
  if ("n8nCallbackMethod" in body && !["GET", "POST"].includes(body.n8nCallbackMethod)) {
    throw new HttpError(400, "The n8n callback method must be GET or POST.");
  }
  if (typeof body.specUrls === "string") {
    body.specUrls = body.specUrls.split(/\s+/).filter(Boolean);
  }
  saveConfig(body);
  store.logActivity("Settings saved.");
  return publicConfig();
});

route("DELETE", "/api/settings/secret/:key", ({ params, user }) => {
  requireAdmin(user);
  clearSecret(params.key);
  return publicConfig();
});

route("POST", "/api/settings/test", () => testConnection());

// API spec
route("GET", "/api/spec", () => ({ info: openapi.specInfo(), operations: operationsView() }));

route("POST", "/api/spec/download", async ({ body }) => {
  try {
    const info = await openapi.downloadSpec(body.url);
    store.logActivity(`API spec downloaded (${info.operationCount} operations).`);
    return info;
  } catch (err) {
    throw new HttpError(502, err.message);
  }
});

route("POST", "/api/spec/upload", ({ body }) => {
  try {
    const info = openapi.saveSpec(body);
    store.logActivity(`API spec uploaded (${info.operationCount} operations).`);
    return info;
  } catch (err) {
    throw new HttpError(400, err.message);
  }
});

// One-off API call from the explorer
route("POST", "/api/call", async ({ body }) => {
  if (!body.path) throw new HttpError(400, "Path is required.");
  try {
    // The real password goes out (***** with an email = the email + 123$);
    // the answer shown on the page has it masked.
    return maskSecrets(await callApi({ ...body, body: revealPasswords(body.body) }));
  } catch (err) {
    throw new HttpError(400, err.message);
  }
});

// Setups
route("GET", "/api/setups", () => store.listSetups().map(setupView));

route("POST", "/api/setups", ({ body }) => {
  let steps = body.steps || [];
  let variables = body.variables || {};
  if (body.templateId) {
    const tpl = store.getTemplate(body.templateId);
    if (!tpl) throw new HttpError(404, "Template not found.");
    steps = [...steps, ...store.stepsFromTemplate(tpl)];
    variables = { ...tpl.variables, ...variables };
  }
  const setup = store.createSetup({
    title: body.title || "New setup",
    jira: body.jira || {},
    variables,
    steps,
    notes: body.notes || "",
  });
  store.addHistory(setup.id, "Created in the app.");
  store.logActivity(`New setup: ${setup.title}`, { setupId: setup.id });
  return setupView(store.getSetup(setup.id));
});

route("GET", "/api/setups/:id", ({ params }) => {
  const setup = store.getSetup(params.id);
  if (!setup) throw new HttpError(404, "Setup not found.");
  return setupView(setup);
});

route("PUT", "/api/setups/:id", ({ params, body }) => {
  if (isRunning(params.id)) throw new HttpError(409, "Wait for the run to finish before editing.");
  const setup = store.updateSetup(params.id, body);
  if (!setup) throw new HttpError(404, "Setup not found.");
  if (body.status) store.addHistory(params.id, `Marked ${body.status}.`);
  return setupView(store.getSetup(params.id));
});

route("DELETE", "/api/setups/:id", ({ params }) => {
  if (isRunning(params.id)) throw new HttpError(409, "Wait for the run to finish before deleting.");
  const setup = store.getSetup(params.id);
  if (!store.deleteSetup(params.id)) throw new HttpError(404, "Setup not found.");
  store.logActivity(`Deleted setup: ${setup.title}`);
  return { deleted: true };
});

route("POST", "/api/setups/:id/steps", ({ params, body }) => {
  const setup = store.getSetup(params.id);
  if (!setup) throw new HttpError(404, "Setup not found.");
  const steps = [...setup.steps, ...[].concat(body.steps || body).map(store.normalizeStep)];
  store.updateSetup(params.id, { steps });
  store.addHistory(params.id, `Added ${steps.length - setup.steps.length} step(s).`);
  return setupView(store.getSetup(params.id));
});

route("POST", "/api/setups/:id/apply-template", ({ params, body }) => {
  const setup = store.getSetup(params.id);
  if (!setup) throw new HttpError(404, "Setup not found.");
  const tpl = store.getTemplate(body.templateId);
  if (!tpl) throw new HttpError(404, "Template not found.");
  store.updateSetup(params.id, {
    steps: [...setup.steps, ...store.stepsFromTemplate(tpl)],
    variables: { ...tpl.variables, ...setup.variables },
  });
  store.addHistory(params.id, `Added template "${tpl.name}".`);
  return setupView(store.getSetup(params.id));
});

route("POST", "/api/setups/:id/preview", ({ params }) => {
  const setup = store.getSetup(params.id);
  if (!setup) throw new HttpError(404, "Setup not found.");
  return setup.steps.map((step) => {
    try {
      if (step.needsReview && !step.disabled) {
        return { id: step.id, error: "Needs review: fill in this step's body and save it before running.", request: maskSecrets(previewStep(setup, step)) };
      }
      return { id: step.id, request: maskSecrets(previewStep(setup, step)) };
    } catch (err) {
      return { id: step.id, error: err.message };
    }
  });
});

route("POST", "/api/setups/:id/run", async ({ params, body }) => {
  try {
    return setupView(await runSetup(params.id, body));
  } catch (err) {
    throw new HttpError(409, err.message);
  }
});

route("POST", "/api/setups/:id/reset", ({ params, body }) => {
  const setup = store.getSetup(params.id);
  if (!setup) throw new HttpError(404, "Setup not found.");
  if (isRunning(params.id)) throw new HttpError(409, "Wait for the run to finish.");
  const ids = body.stepIds;
  const steps = setup.steps.map((s) =>
    !ids || ids.includes(s.id) ? { ...s, state: "pending", result: null, error: "", request: null, ranAt: null } : s
  );
  store.updateSetup(params.id, { steps }); // the status follows the steps
  store.addHistory(params.id, ids ? `Reset ${ids.length} step(s) to pending.` : "Reset all steps to pending.");
  return setupView(store.getSetup(params.id));
});

route("POST", "/api/setups/:id/notify", async ({ params }) => {
  const setup = store.getSetup(params.id);
  if (!setup) throw new HttpError(404, "Setup not found.");
  if (!setup.callbackUrl && !getConfig().n8nCallbackUrl) {
    throw new HttpError(400, "No n8n callback URL is set (Settings → n8n).");
  }
  await notifyN8n(setup, `Status: ${setup.status}.`);
  return setupView(store.getSetup(params.id));
});

route("POST", "/api/setups/:id/save-template", ({ params, body }) => {
  const setup = store.getSetup(params.id);
  if (!setup) throw new HttpError(404, "Setup not found.");
  const variables = Object.fromEntries(Object.keys(setup.variables || {}).map((k) => [k, ""]));
  const tpl = store.saveTemplate({
    name: body.name || `${setup.title} (template)`,
    description: body.description || `Saved from setup "${setup.title}".`,
    variables,
    steps: setup.steps,
  });
  store.logActivity(`Saved template: ${tpl.name}`);
  return tpl;
});

// Setup sheet import: the Word form (.docx) or the online form's CSV. The
// browser sends the file as base64.
function readSheet(body) {
  if (!body.data) throw new HttpError(400, "No file was sent.");
  if (body.filename && !/\.(docx|csv)$/i.test(body.filename)) {
    throw new HttpError(400, "Upload the setup sheet as a Word .docx file or the setup form's .csv file.");
  }
  try {
    return setupFromFile(Buffer.from(body.data, "base64"), body.filename || "");
  } catch (err) {
    throw new HttpError(400, `Couldn't read that setup sheet: ${err.message}`);
  }
}

route("POST", "/api/sheet/preview", ({ body }) => readSheet(body));

route("POST", "/api/sheet/import", ({ body }) => {
  const built = readSheet(body);
  const setup = store.createSetup({
    title: body.title || built.title,
    jira: body.jira || {},
    variables: built.variables,
    steps: built.steps,
    missing: built.missing,
    sheet: built.sheet,
  });
  store.addHistory(setup.id, `Created from setup sheet ${built.sheet.filename || ""}.`.replace(" .", "."));
  store.logActivity(`New setup from setup sheet: ${setup.title}`, { setupId: setup.id });
  return setupView(store.getSetup(setup.id));
});

// Templates
route("GET", "/api/templates", () => store.listTemplates());
route("POST", "/api/templates", ({ body }) => store.saveTemplate({ ...body, id: undefined }));
route("PUT", "/api/templates/:id", ({ params, body }) => {
  if (!store.getTemplate(params.id)) throw new HttpError(404, "Template not found.");
  return store.saveTemplate({ ...body, id: params.id });
});
route("DELETE", "/api/templates/:id", ({ params }) => {
  if (!store.deleteTemplate(params.id)) throw new HttpError(404, "Template not found.");
  return { deleted: true };
});

// Activity
route("GET", "/api/activity", () => store.listActivity(200));

// ---------- n8n webhook ----------

async function handleWebhook(req, res) {
  const { webhookSecret, autoRun } = getConfig();
  if (webhookSecret && !safeEqual(req.headers["x-webhook-secret"] || "", webhookSecret)) {
    return send(res, 401, { error: "Missing or wrong X-Webhook-Secret header." });
  }
  const body = await readJson(req);
  let result;
  try {
    result = receiveWebhook(body);
  } catch (err) {
    return send(res, 400, { error: err.message });
  }
  const shouldRun = result.autoRun ?? autoRun;
  if (shouldRun && result.setup.steps.length && !isRunning(result.setup.id)) {
    // Answer n8n straight away; the run continues in the background and
    // its result goes to the n8n callback URL.
    runSetup(result.setup.id).catch((err) => store.addHistory(result.setup.id, `Auto-run failed: ${err.message}`));
  }
  send(res, result.created ? 201 : 200, {
    setupId: result.setup.id,
    created: result.created,
    status: result.setup.status,
    autoRun: Boolean(shouldRun),
    url: `${PUBLIC_URL}/setups/${result.setup.id}`,
  });
}

// ---------- server ----------

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const pathname = url.pathname;
  try {
    if (pathname === "/webhooks/n8n") {
      if (req.method !== "POST") return send(res, 405, { error: "Use POST." });
      return await handleWebhook(req, res);
    }

    // The client setup form is meant to be shared, so it's served to
    // anyone who can reach this server (e.g. through a tunnel), and its
    // answers come back to /form/submit as a new setup. Submitting only
    // creates (or, before anything has run, updates) a setup; it never runs.
    if (pathname === "/form/submit") {
      if (req.method !== "POST") return send(res, 405, { error: "Use POST." });
      // JSON only: other sites can't post here without a CORS preflight,
      // which this server never approves.
      if (!(req.headers["content-type"] || "").includes("application/json")) {
        return send(res, 415, { error: "Send JSON (Content-Type: application/json)." });
      }
      const body = await readJson(req, MAX_FORM_BYTES);
      try {
        return send(res, 200, receiveForm(body, clientIp(req)));
      } catch (err) {
        return send(res, err.status || 500, { error: err.status ? err.message : "Something went wrong saving your answers." });
      }
    }
    // Saved answers for a form link. Anyone with the link can read and
    // save them; the key in the link is the secret.
    if (pathname === "/form/data" || pathname.startsWith("/form/data/")) {
      const key = pathname.slice("/form/data/".length);
      const by = auth.sessionUser(req)?.name || "client";
      if (["POST", "PUT"].includes(req.method) && !(req.headers["content-type"] || "").includes("application/json")) {
        return send(res, 415, { error: "Send JSON (Content-Type: application/json)." });
      }
      try {
        if (pathname === "/form/data" && req.method === "POST") return send(res, 201, createDraft(await readJson(req, MAX_FORM_BYTES), clientIp(req), by));
        if (key && req.method === "GET") return send(res, 200, readDraft(key));
        if (key && req.method === "PUT") return send(res, 200, saveDraft(key, await readJson(req, MAX_FORM_BYTES), clientIp(req), by));
        return send(res, 405, { error: "Method not allowed." });
      } catch (err) {
        if (err instanceof HttpError) throw err;
        return send(res, err.status || 500, { error: err.status ? err.message : "Something went wrong saving your answers.", ...(err.current ? { current: err.current } : {}) });
      }
    }
    const formKeyPath = pathname.match(/^\/form\/([^/]+)\/?$/);
    if (pathname === "/form" || pathname === "/form/" || pathname === "/form/lite" || pathname === "/form/lite/" || (formKeyPath && FORM_KEY.test(formKeyPath[1]))) {
      if (req.method !== "GET") return send(res, 405, { error: "Use GET." });
      return fs.readFile(FORM_FILE, (err, data) => {
        if (err) return res.writeHead(404).end("Form not found");
        // The link holds the form's key: never pass it on, never index it.
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex" });
        res.end(data);
      });
    }

    if (pathname === "/healthz") return send(res, 200, { ok: true });

    // Requiring JSON means a web page in another tab can't post here
    // without a CORS preflight, which this server never approves.
    const isJson = (req.headers["content-type"] || "").includes("application/json");
    const mutating = ["POST", "PUT", "DELETE"].includes(req.method);

    // ---- sign-in ----
    if (pathname === "/login") {
      if (req.method !== "GET") return send(res, 405, { error: "Use GET." });
      return serveStatic(req, res, "/login.html");
    }
    if (["/app.css", "/favicon.svg", "/login.js"].includes(pathname)) return serveStatic(req, res, pathname);
    if (pathname === "/auth/state") {
      // For the sign-in page: is sign-in set up, and is this computer allowed in without it?
      return send(res, 200, { authEnabled: auth.authEnabled(), local: isLocalHost(req), signedIn: Boolean(auth.sessionUser(req)) });
    }
    if (pathname === "/auth/login") {
      if (req.method !== "POST") return send(res, 405, { error: "Use POST." });
      if (!isJson) return send(res, 415, { error: "Send JSON (Content-Type: application/json)." });
      const body = await readJson(req, 16 * 1024);
      try {
        const { token, user, maxAge } = auth.login(body, clientIp(req));
        res.setHeader("Set-Cookie", auth.sessionCookie(token, { maxAge, secure: isHttps(req) }));
        return send(res, 200, { user: auth.userView(user) });
      } catch (err) {
        return send(res, err.status || 500, { error: err.status ? err.message : "Sign-in failed." });
      }
    }
    if (pathname === "/auth/logout") {
      if (req.method !== "POST") return send(res, 405, { error: "Use POST." });
      if (!isJson) return send(res, 415, { error: "Send JSON (Content-Type: application/json)." });
      auth.logout(req);
      res.setHeader("Set-Cookie", auth.clearCookie(isHttps(req)));
      return send(res, 200, { ok: true });
    }

    let user;
    if (auth.authEnabled()) {
      user = auth.sessionUser(req);
    } else if (isLocalHost(req)) {
      user = LOCAL_USER;
    }
    if (!user) {
      if (pathname.startsWith("/api/")) {
        return send(res, 401, { error: auth.authEnabled() ? "Please sign in." : "No users are set up yet. Set ADMIN_EMAIL and ADMIN_PASSWORD, or add a user from this computer (localhost).", signIn: true });
      }
      if (req.method !== "GET") return send(res, 405, { error: "Method not allowed." });
      const next = pathname === "/" ? "" : `?next=${encodeURIComponent(pathname + url.search)}`;
      res.writeHead(302, { Location: `/login${next}`, "Cache-Control": "no-store" });
      return res.end();
    }

    if (pathname.startsWith("/api/")) {
      if (mutating && !isJson) {
        return send(res, 415, { error: "Send JSON (Content-Type: application/json)." });
      }
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const match = pathname.match(r.regex);
        if (!match) continue;
        const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(match[i + 1])]));
        const body = ["POST", "PUT", "DELETE"].includes(req.method) ? await readJson(req) : {};
        const data = await r.handler({ params, body, query: Object.fromEntries(url.searchParams), user, req });
        return send(res, 200, data);
      }
      return send(res, 404, { error: `No route for ${req.method} ${pathname}` });
    }

    if (req.method !== "GET") return send(res, 405, { error: "Method not allowed." });
    serveStatic(req, res, pathname);
  } catch (err) {
    const status = err.status || 500;
    if (status === 500) console.error(err);
    send(res, status, { error: err.message || "Something went wrong." });
  }
});

store.seedDefaults();
auth.ensureEnvAdmin();

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(
      `\nPort ${PORT} is already in use — the app is probably still running in another terminal.\n` +
        `Stop that one with Ctrl+C (or close its terminal), or start this one on another port:\n` +
        `  PowerShell:  $env:PORT=${PORT + 1}; npm start\n` +
        `  macOS/Linux: PORT=${PORT + 1} npm start\n`
    );
    process.exit(1);
  }
  throw err;
});

server.listen(PORT, HOST, () => {
  const shown = HOST === "0.0.0.0" || HOST === "::" ? "localhost" : HOST;
  console.log(`Lead Assist Setup Manager running at ${process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || `http://${shown}:${PORT}`}`);
  console.log(`n8n webhook: POST ${PUBLIC_URL}/webhooks/n8n`);
  if (!auth.authEnabled()) {
    console.log("No users yet: the dashboard opens only on this computer, without a password. Add a user (Users page) or set ADMIN_EMAIL and ADMIN_PASSWORD to require sign-in.");
  }
  if (process.env.ALLOW_REMOTE_UI) console.log("ALLOW_REMOTE_UI is no longer used: add users instead, and the dashboard works from anywhere after sign-in.");
  if (!getConfig().identityToken) console.log("No identity token yet: open Settings in the app to add it.");
  if (!openapi.specInfo().loaded) console.log("No API spec yet: open API Explorer in the app to download it.");
  if (!getConfig().webhookSecret) console.log("Tip: set a webhook secret in Settings before exposing the webhook.");
});

export default server;
