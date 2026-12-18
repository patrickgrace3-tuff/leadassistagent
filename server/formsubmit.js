// The client setup form's server side. The form is public, so this only
// ever saves answers and creates or updates a setup: nothing is sent to Lead
// Assist until someone runs the setup from the dashboard.
//
// - Drafts: every form link has a record (store.createForm) that the page
//   saves to as people type, so anyone with the link can come back to it.
// - Submit (POST /form/submit): turns the answers into a setup.

import crypto from "node:crypto";
import * as store from "./store.js";
import { sheetFromCsv, buildSetupFromSheet } from "./sheet.js";

export const MAX_FORM_BYTES = 256 * 1024;
const WINDOW_MS = 60 * 60 * 1000;
const ISSUE_KEY = /^[A-Z][A-Z0-9_]*-\d+$/;
export const FORM_KEY = /^[A-Za-z0-9_-]{20,64}$/;
const MAX_FORMS = 5000;

export class FormError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Per hour: so many from one address (a tunnel shows one address for
// everyone) and so many from everyone.
function limiter(perAddress, overall, message) {
  const recent = []; // [{ at, address }]
  return (address) => {
    const now = Date.now();
    while (recent.length && now - recent[0].at > WINDOW_MS) recent.shift();
    if (recent.length >= overall || recent.filter((r) => r.address === address).length >= perAddress) {
      throw new FormError(429, message);
    }
    recent.push({ at: now, address });
  };
}
const checkRate = limiter(60, 200, "Too many submissions. Please wait a while and try again.");
const checkCreate = limiter(30, 300, "Too many new forms from here. Please wait a while and try again.");
const checkSave = limiter(1200, 10000, "Too many saves. Please wait a few minutes; your answers are kept in this browser meanwhile.");

const cleanTicket = (value) => {
  const ticket = String(value || "").trim().toUpperCase();
  return ISSUE_KEY.test(ticket) ? ticket : "";
};

function cleanAnswers(answers) {
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) throw new FormError(400, "The form didn't send any answers.");
  return answers;
}

// What the form page gets back: the answers and where they stand.
export function formView(form) {
  const setup = form.setupId ? store.getSetup(form.setupId) : null;
  return {
    answers: form.answers || {},
    ticket: form.ticket || "",
    status: form.status,
    submittedAt: form.submittedAt,
    updatedAt: form.updatedAt,
    rev: form.rev,
    // Once the team has started the setup, a new submit makes a new setup.
    setupStarted: Boolean(setup?.steps.some((s) => s.state !== "pending")),
  };
}

export function readDraft(key) {
  const form = FORM_KEY.test(String(key || "")) ? store.getFormByKey(key) : null;
  if (!form) throw new FormError(404, "This form link wasn't found. It may have been deleted.");
  return formView(form);
}

export function createDraft(body, address = "", by = "client") {
  checkCreate(address);
  if (store.formCount() >= MAX_FORMS) throw new FormError(503, "The form can't take new answers right now. Please contact your Lead Assist onboarding contact.");
  const form = store.createForm({ answers: cleanAnswers(body?.answers ?? {}), ticket: cleanTicket(body?.ticket), updatedBy: by });
  return { key: form.key, ...formView(form) };
}

// Saves answers. `rev` is the version the page last loaded or saved; if
// someone else saved since, the save is refused (409) so nothing is lost.
export function saveDraft(key, body, address = "", by = "client") {
  checkSave(address);
  const form = FORM_KEY.test(String(key || "")) ? store.getFormByKey(key) : null;
  if (!form) throw new FormError(404, "This form link wasn't found. It may have been deleted.");
  const answers = cleanAnswers(body?.answers);
  if (body?.rev != null && Number(body.rev) !== form.rev && !body.force) {
    const err = new FormError(409, "Someone else changed these answers since you opened the form.");
    err.current = formView(form);
    throw err;
  }
  store.updateForm(form.id, { answers, updatedBy: by });
  return formView(form);
}

const hash = (token) => crypto.createHash("sha256").update(String(token)).digest("hex");
const sameHash = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

// A setup the form may still replace: made by the same form, with the token
// it was given, and nothing run yet.
function editableSetup(setupId, editToken) {
  if (!setupId || !editToken) return null;
  const setup = store.getSetup(String(setupId));
  if (!setup?.formTokenHash || !sameHash(setup.formTokenHash, hash(editToken))) return null;
  return setup;
}

export function receiveForm(body, address = "") {
  checkRate(address);
  let form = FORM_KEY.test(String(body?.key || "")) ? store.getFormByKey(body.key) : null;
  if (typeof body?.csv !== "string" || !body.csv.trim()) throw new FormError(400, "The form didn't send any answers.");

  let built;
  try {
    const sheet = sheetFromCsv(body.csv);
    built = { ...buildSetupFromSheet(sheet), sheet: { ...sheet, filename: "Client setup form" } };
  } catch (err) {
    throw new FormError(400, `Those answers couldn't be read: ${err.message}`);
  }
  const ticket = String(body.ticket || "").trim().toUpperCase();
  const jira = ISSUE_KEY.test(ticket) ? { key: ticket } : {};
  const company = built.sheet.companyName || "New client";

  const linked = form?.setupId ? store.getSetup(form.setupId) : null;
  const existing = linked || editableSetup(body.setupId, body.editToken);
  // Keep the form record in step with what was sent (and make one if the
  // page had none, e.g. it couldn't save earlier).
  const answers = body.answers && typeof body.answers === "object" && !Array.isArray(body.answers) ? body.answers : null;
  const recordSubmit = (setupId) => {
    const patch = { status: "submitted", submittedAt: new Date().toISOString(), setupId, updatedBy: "client" };
    if (answers) patch.answers = answers;
    if (jira.key) patch.ticket = jira.key;
    if (form) form = store.updateForm(form.id, patch);
    else form = store.createForm({ ...patch, answers: answers || {}, ticket: jira.key || "" });
    return { key: form.key, rev: form.rev };
  };
  if (existing) {
    const started = existing.steps.some((s) => s.state !== "pending");
    if (!started) {
      // Keep what the team has already filled in (IDs, event email…) where
      // the form leaves a value blank.
      const variables = { ...built.variables };
      for (const [k, v] of Object.entries(existing.variables || {})) {
        if ((variables[k] === "" || variables[k] == null) && v !== "" && v != null) variables[k] = v;
      }
      store.updateSetup(existing.id, {
        title: existing.jira?.key ? existing.title : built.title,
        jira: jira.key ? { ...existing.jira, ...jira } : existing.jira,
        variables,
        steps: built.steps,
        missing: built.missing,
        sheet: built.sheet,
      });
      store.addHistory(existing.id, "The client sent updated answers through the setup form.");
      store.logActivity(`Updated answers from the setup form: ${company}`, { setupId: existing.id });
      if (!existing.formId && form) store.updateSetup(existing.id, { formId: form.id });
      return { setupId: existing.id, editToken: body.editToken, updated: true, ...recordSubmit(existing.id) };
    }
  }

  const editToken = crypto.randomBytes(24).toString("hex");
  const setup = store.createSetup({
    title: jira.key ? `${jira.key} — ${built.title}` : built.title,
    source: "form",
    jira,
    variables: built.variables,
    steps: built.steps,
    missing: built.missing,
    sheet: built.sheet,
    formTokenHash: hash(editToken),
  });
  store.addHistory(
    setup.id,
    existing ? "Created from updated setup form answers (the earlier setup had already started)." : "Sent by the client through the setup form."
  );
  store.logActivity(`New setup from the client setup form: ${company}`, { setupId: setup.id });
  const saved = recordSubmit(setup.id);
  store.updateSetup(setup.id, { formId: form.id });
  return { setupId: setup.id, editToken, updated: false, ...saved };
}
