// Turns what n8n posts into a setup. Accepts either a tidy payload that you
// build in n8n, or the raw Jira issue the Jira trigger node gives you (or
// both). See README → "Connecting n8n" for the payload format.

import * as store from "./store.js";
import { setupFromFile } from "./sheet.js";

// Jira Cloud descriptions arrive as Atlassian Document Format (a JSON tree).
export function adfToText(node) {
  if (node == null) return "";
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(adfToText).join("");
  if (node.type === "text") return node.text || "";
  if (node.type === "hardBreak") return "\n";
  const inner = adfToText(node.content || []);
  return ["paragraph", "heading", "listItem", "codeBlock", "blockquote"].includes(node.type) ? `${inner}\n` : inner;
}

function jiraFromIssue(issue) {
  if (!issue || typeof issue !== "object") return {};
  const f = issue.fields || {};
  let url = "";
  if (issue.self && issue.key) {
    try {
      url = `${new URL(issue.self).origin}/browse/${issue.key}`;
    } catch {
      url = "";
    }
  }
  const custom = Object.fromEntries(
    Object.entries(f)
      .filter(([k, v]) => k.startsWith("customfield_") && v != null && v !== "")
      .map(([k, v]) => [k, typeof v === "object" ? v.value ?? v.name ?? v.displayName ?? adfToText(v) : v])
  );
  return {
    key: issue.key || "",
    url,
    summary: f.summary || "",
    description: adfToText(f.description).trim(),
    reporter: f.reporter?.displayName || f.reporter?.emailAddress || "",
    status: f.status?.name || "",
    issueType: f.issuetype?.name || "",
    fields: custom,
  };
}

export function normalizePayload(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("Expected a JSON object.");
  }
  const jira = { ...jiraFromIssue(body.issue), ...(body.jira || {}) };
  if (jira.description && typeof jira.description === "object") {
    jira.description = adfToText(jira.description).trim();
  }

  // Steps: explicit ones, then any named templates' steps.
  let steps = Array.isArray(body.steps) ? body.steps.map(store.normalizeStep) : [];
  const templateNames = [].concat(body.templates || [], body.template || []).filter(Boolean);
  let variables = {};
  const missingTemplates = [];
  for (const name of templateNames) {
    const tpl = store.getTemplate(name);
    if (!tpl) {
      missingTemplates.push(name);
      continue;
    }
    variables = { ...tpl.variables, ...variables };
    steps = steps.concat(store.stepsFromTemplate(tpl));
  }
  // A setup sheet (.docx or the online form's .csv, base64) attached to the ticket: its steps come
  // first, and anything n8n sends explicitly wins over the sheet's values.
  let fromSheet = null;
  const sheetInput = body.setup_sheet || body.setupSheet;
  if (sheetInput) {
    const { data, filename } = typeof sheetInput === "string" ? { data: sheetInput, filename: "" } : sheetInput;
    try {
      fromSheet = setupFromFile(Buffer.from(String(data || ""), "base64"), filename || "");
    } catch (err) {
      throw new Error(`Couldn't read the setup sheet: ${err.message}`);
    }
    steps = [...fromSheet.steps, ...steps];
    variables = { ...fromSheet.variables, ...variables };
  }
  variables = { ...variables, ...(body.variables || {}) };

  return {
    sheet: fromSheet?.sheet || null,
    missing: fromSheet?.missing || [],
    title:
      body.title ||
      [jira.key, fromSheet?.sheet.companyName || jira.summary].filter(Boolean).join(" — ") ||
      "Setup from n8n",
    jira,
    variables,
    steps,
    notes: body.notes || "",
    callbackUrl: body.callback_url || body.callbackUrl || "",
    autoRun: body.auto_run ?? body.autoRun,
    missingTemplates,
  };
}

// Create the setup, or update the one already open for the same Jira ticket
// (n8n often fires more than once for one ticket).
export function receive(body) {
  const data = normalizePayload(body);
  const existing = store.findSetupByJiraKey(data.jira.key);
  const notes = data.missingTemplates.length
    ? `Unknown template(s) in the n8n payload: ${data.missingTemplates.join(", ")}.`
    : "";

  if (existing && !["completed", "running", "cancelled"].includes(existing.status)) {
    const nothingRanYet = existing.steps.every((s) => s.state === "pending");
    const patch = {
      jira: { ...existing.jira, ...data.jira },
      variables: { ...existing.variables, ...data.variables },
    };
    if (data.steps.length && nothingRanYet) patch.steps = data.steps;
    if (data.sheet) Object.assign(patch, { sheet: data.sheet, missing: data.missing });
    store.updateSetup(existing.id, patch);
    store.addHistory(existing.id, `Updated by n8n.${notes ? " " + notes : ""}`);
    store.logActivity(`n8n updated ${existing.title}`, { setupId: existing.id });
    return { setup: store.getSetup(existing.id), created: false, autoRun: data.autoRun };
  }

  const setup = store.createSetup({
    title: data.title,
    source: "n8n",
    jira: data.jira,
    variables: data.variables,
    steps: data.steps,
    notes: [data.notes, notes].filter(Boolean).join("\n"),
    callbackUrl: data.callbackUrl,
    sheet: data.sheet,
    missing: data.missing,
  });
  store.addHistory(setup.id, `Received from n8n.${notes ? " " + notes : ""}`);
  store.logActivity(`New setup from n8n: ${setup.title}`, { setupId: setup.id });
  return { setup: store.getSetup(setup.id), created: true, autoRun: data.autoRun };
}
