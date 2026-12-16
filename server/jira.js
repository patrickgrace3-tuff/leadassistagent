// Open Jira items: the app calls an n8n webhook (Settings → "Open Jira items
// webhook URL", or JIRA_ITEMS_URL) that answers with Jira issues, and shows
// them grouped by epic, with the setups and client forms made for them.

import { getConfig } from "./config.js";
import * as store from "./store.js";

const TIMEOUT_MS = 30_000;

// Jira custom fields on the Lead Assist setup tickets.
const FIELDS = {
  launchDate: "customfield_11178",
  package: "customfield_11177",
  requestType: "customfield_11301",
  onboardingRef: "customfield_10399", // e.g. "NCONB579" for ONB-579
};

const optionValue = (v) => (v && typeof v === "object" ? v.value || v.name || "" : v || "");

// n8n can answer with the issues, { data | issues | items: [...] }, or its
// own items ([{ json: issue }]).
export function issuesFrom(payload) {
  let list = payload;
  if (list && !Array.isArray(list) && typeof list === "object") list = list.issues || list.data || list.items || [list];
  if (!Array.isArray(list)) return [];
  return list.map((x) => (x && x.json && !x.key ? x.json : x)).filter((x) => x && typeof x === "object" && x.key);
}

function browseUrl(issue) {
  try {
    return `${new URL(issue.self).origin}/browse/${issue.key}`;
  } catch {
    const base = getConfig().jiraBrowseUrl;
    return base ? `${base.replace(/\/?$/, "/")}${issue.key}` : "";
  }
}

// The ONB ticket the work came from: a linked ONB-… issue, or the reference
// field ("NCONB579" → "ONB-579").
function onboardingTicket(f) {
  for (const link of f.issuelinks || []) {
    const other = link.outwardIssue || link.inwardIssue;
    if (/^ONB-\d+$/.test(other?.key || "")) return { key: other.key, summary: other.fields?.summary || "" };
  }
  const m = String(f[FIELDS.onboardingRef] || "").match(/ONB-?(\d+)/i);
  return m ? { key: `ONB-${m[1]}`, summary: "" } : null;
}

export function simplifyIssue(issue) {
  const f = issue.fields || {};
  return {
    key: issue.key,
    url: browseUrl(issue),
    summary: f.summary || "",
    type: f.issuetype?.name || "",
    epic: Boolean(f.issuetype && (f.issuetype.hierarchyLevel === 1 || /epic/i.test(f.issuetype.name || ""))),
    status: f.status?.name || "",
    statusCategory: f.status?.statusCategory?.key || f.statusCategory?.key || "",
    assignee: f.assignee?.displayName || "",
    dueDate: f.duedate || "",
    launchDate: f[FIELDS.launchDate] || "",
    package: optionValue(f[FIELDS.package]),
    requestType: optionValue(f[FIELDS.requestType]),
    client: f.components?.[0]?.name || "",
    parent: f.parent ? { key: f.parent.key, summary: f.parent.fields?.summary || "" } : null,
    onboarding: onboardingTicket(f),
    updated: f.updated || "",
  };
}

// Items grouped by epic: each group is an epic (when the webhook sent it, or
// just its key and summary from a child) with its open child items.
export function groupByEpic(items) {
  const groups = new Map();
  const group = (key, summary) => {
    if (!groups.has(key)) groups.set(key, { key, summary, epic: null, items: [] });
    const g = groups.get(key);
    if (!g.summary && summary) g.summary = summary;
    return g;
  };
  for (const item of items) {
    if (item.epic) group(item.key, item.summary).epic = item;
    else if (item.parent) group(item.parent.key, item.parent.summary).items.push(item);
    else group(item.key, item.summary).items.push(item);
  }
  return [...groups.values()].map((g) => {
    const all = [g.epic, ...g.items].filter(Boolean);
    const first = (k) => all.map((x) => x[k]).find(Boolean) || "";
    const keys = all.map((x) => x.key).concat(g.key);
    const setup = keys.map((k) => store.findSetupByJiraKey(k)).find(Boolean);
    const form = store.listForms().find((f) => f.ticket && keys.includes(f.ticket));
    return {
      ...g,
      url: g.epic?.url || (all[0]?.url ? all[0].url.replace(/[^/]+$/, g.key) : ""),
      client: first("client"),
      launchDate: first("launchDate"),
      package: first("package"),
      requestType: first("requestType"),
      onboarding: all.map((x) => x.onboarding).find(Boolean) || null,
      setup: setup ? { id: setup.id, title: setup.title, status: setup.status } : null,
      form: form ? { id: form.id, path: `/form/${form.key}`, status: form.status } : null,
    };
  }).sort((a, b) => (a.launchDate || "9999").localeCompare(b.launchDate || "9999") || a.key.localeCompare(b.key));
}

export async function openJiraItems() {
  const url = getConfig().jiraItemsUrl;
  if (!url) return { configured: false, groups: [] };
  let response;
  try {
    response = await fetch(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    const reason = err.name === "TimeoutError" ? `no answer after ${TIMEOUT_MS / 1000}s` : err.cause?.message || err.message;
    throw new Error(`Couldn't reach the Jira items webhook: ${reason}.`);
  }
  const text = await response.text();
  if (!response.ok) throw new Error(`The Jira items webhook answered ${response.status}${text ? `: ${text.slice(0, 200)}` : ""}.`);
  let payload;
  try {
    payload = text ? JSON.parse(text) : [];
  } catch {
    throw new Error("The Jira items webhook didn't answer with JSON. In n8n, end the workflow with Respond to Webhook (all incoming items, as JSON).");
  }
  const items = issuesFrom(payload).map(simplifyIssue);
  return { configured: true, fetchedAt: new Date().toISOString(), count: items.length, groups: groupByEpic(items) };
}
