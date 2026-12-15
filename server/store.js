// Tiny JSON-file database. Everything the app tracks (setups, templates,
// activity) lives in data/db.json, which is gitignored. Writes go to a temp
// file first and are renamed into place, so a crash can't leave half a file.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { ROOT } from "./config.js";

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
  return db;
}

function persist() {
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
  setup.steps = (setup.steps || []).map(normalizeStep);
  data.setups.push(setup);
  persist();
  return setup;
}

export function updateSetup(id, patch) {
  const data = load();
  const setup = data.setups.find((s) => s.id === id);
  if (!setup) return null;
  const allowed = ["title", "status", "jira", "variables", "steps", "notes", "callbackUrl"];
  for (const key of allowed) {
    if (key in patch) setup[key] = patch[key];
  }
  if ("steps" in patch) setup.steps = setup.steps.map(normalizeStep);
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
    path: step.path || "",
    query: step.query || {},
    body: step.body === undefined ? null : step.body,
    // Skip this step when running the setup.
    disabled: Boolean(step.disabled),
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
    const { id, label, operationId, method, path: p, query, body, disabled } = normalizeStep(s);
    return { id, label, operationId, method, path: p, query, body, disabled };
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
export function stepsFromTemplate(template) {
  return template.steps.map((s) => normalizeStep({ ...s, id: undefined }));
}

// Seed a starter template the first time the app runs, built from the two
// endpoints the team already uses.
export function seedDefaults() {
  const data = load();
  if (data.templates.length || data.seeded) return;
  data.seeded = true;
  data.templates.push({
    id: newId("tpl"),
    name: "Standard client statuses",
    description:
      "Creates the usual lead statuses for a client. Set the client_id variable on the setup.",
    variables: { client_id: "" },
    steps: [
      ["New", 1, false, false],
      ["Reapply", 2, false, true],
      ["Qualified", 3, false, true],
      ["Not Qualified", 4, true, false],
    ].map(([name, priority, notQualified, scheduled]) =>
      normalizeStep({
        label: `Status: ${name}`,
        method: "POST",
        path: "/clients/{{client_id}}/statuses",
        body: {
          name,
          priority,
          active: true,
          not_qualified: notQualified,
          allow_scheduled_calls: scheduled,
        },
      })
    ).map(({ state, result, error, request, ranAt, ...def }) => def),
    createdAt: now(),
    updatedAt: now(),
  });
  persist();
}
