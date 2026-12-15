// Answers sent from the client setup form (POST /form/submit). The form is
// public, so this only ever creates or updates a setup: nothing is sent to
// Lead Assist until someone runs the setup from the dashboard.

import crypto from "node:crypto";
import * as store from "./store.js";
import { sheetFromCsv, buildSetupFromSheet } from "./sheet.js";

export const MAX_FORM_BYTES = 256 * 1024;
const WINDOW_MS = 60 * 60 * 1000;
const PER_ADDRESS = 60; // submissions per address per hour (a tunnel shows one address for everyone)
const OVERALL = 200; // submissions per hour from everyone
const ISSUE_KEY = /^[A-Z][A-Z0-9_]*-\d+$/;

const recent = []; // [{ at, address }]

export class FormError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function checkRate(address) {
  const now = Date.now();
  while (recent.length && now - recent[0].at > WINDOW_MS) recent.shift();
  if (recent.length >= OVERALL || recent.filter((r) => r.address === address).length >= PER_ADDRESS) {
    throw new FormError(429, "Too many submissions. Please wait a while and try again.");
  }
  recent.push({ at: now, address });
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

  const existing = editableSetup(body.setupId, body.editToken);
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
      return { setupId: existing.id, editToken: body.editToken, updated: true };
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
  return { setupId: setup.id, editToken, updated: false };
}
