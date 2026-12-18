// Jira tasks: tickets that aren't a client setup (e.g. "add a user"), from
// an n8n webhook (Settings → "Jira tasks webhook URL", or JIRA_TASKS_URL).
//
// Add user: creates the user on the Users API (or gets the existing one with
// that email), gives them application 7, attaches them to the client in Lead
// Assist, then sends the login to n8n so it can go on the Jira ticket.

import { getConfig } from "./config.js";
import * as store from "./store.js";
import { callApi } from "./leadassist.js";
import { issuesFrom } from "./jira.js";
import { adfToText } from "./webhook.js";
import { APPLICATION_ID, APPLICATION_USERS_PATH } from "./store.js";
import { PASSWORD_MASK, maskSecrets, maskText } from "./secrets.js";
import { parseQuestions, draftWithClaude, claudeConfigured, checkQuestionBody, QUESTION_KEYS } from "./questions.js";

const TIMEOUT_MS = 30_000;

// Jira task users sign in with their email; the password is the email
// followed by 123!. It goes only to the Users API and to Jira (through n8n):
// everything the app keeps or shows has ***** instead.
export const TASK_PASSWORD_SUFFIX = "123!";
export const taskPassword = (email) => `${String(email).trim()}${TASK_PASSWORD_SUFFIX}`;

const EMAIL = /[A-Z0-9._%+'-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;

function browseUrl(issue) {
  try {
    return `${new URL(issue.self).origin}/browse/${issue.key}`;
  } catch {
    const base = getConfig().jiraBrowseUrl;
    return base ? `${base.replace(/\/?$/, "/")}${issue.key}` : "";
  }
}

const textOf = (v) => (v == null ? "" : typeof v === "object" ? v.value ?? v.name ?? v.displayName ?? v.emailAddress ?? adfToText(v) : String(v));

// "Name: Jane Doe", "Email - jane@x.com" lines in the description or fields.
function labelled(text, labels) {
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.match(/^\s*[*•-]?\s*([A-Za-z ]{2,30}?)\s*[:\-–—]\s*(.+?)\s*$/);
    if (m && labels.test(m[1].trim())) return m[2].replace(/^\*+|\*+$/g, "").trim();
  }
  return "";
}

// Best guess at the user and client a task is about. Shown in the Add user
// box for you to check, never sent without it.
export function guessUser(issue) {
  const f = issue.fields || {};
  const custom = Object.entries(f)
    .filter(([k, v]) => k.startsWith("customfield_") && v != null && v !== "")
    .map(([, v]) => textOf(v))
    .filter((t) => typeof t === "string" && t.length < 500);
  const description = adfToText(f.description).trim();
  const text = [f.summary || "", description, ...custom].join("\n");
  const email = (labelled(text, /e-?mail/i).match(EMAIL) || text.match(EMAIL) || [""])[0].toLowerCase();
  let name = labelled(text, /^(full |user'?s? |new user'?s? )?name$/i);
  if (!name) name = [labelled(text, /^first ?name$/i), labelled(text, /^last ?name$/i)].filter(Boolean).join(" ");
  if (EMAIL.test(name)) name = "";
  const client = labelled(text, /^(client|company|account|customer|carrier)( name)?$/i) || f.components?.[0]?.name || "";
  return { name, email, client };
}

// What a ticket asks for: "questions" (add lead email questions) or "user"
// (add a user, the default). Both actions are offered on every ticket.
export function taskKind(issue) {
  const f = issue.fields || {};
  const text = `${f.summary || ""}\n${adfToText(f.description)}`;
  if (/\bquestions?\b/i.test(f.summary || "") || parseQuestions(adfToText(f.description)).length) return "questions";
  if (/\b(logins?|users?|access|accounts?)\b/i.test(text)) return "user";
  // Neither: the card offers both actions.
  return "other";
}

export function simplifyTask(issue) {
  const f = issue.fields || {};
  return {
    key: issue.key,
    url: browseUrl(issue),
    summary: f.summary || "",
    type: f.issuetype?.name || "",
    status: f.status?.name || "",
    statusCategory: f.status?.statusCategory?.key || "",
    assignee: f.assignee?.displayName || "",
    reporter: f.reporter?.displayName || "",
    created: f.created || "",
    dueDate: f.duedate || "",
    description: adfToText(f.description).trim(),
    guess: guessUser(issue),
    kind: taskKind(issue),
    comments: jiraComments(issue),
  };
}

// The ticket's comments, if n8n sends them: fields.comment.comments (Jira's
// search with the comment field), or comments / fields.comments as a list.
function jiraComments(issue) {
  const f = issue.fields || {};
  const list = f.comment?.comments || (Array.isArray(f.comment) ? f.comment : null) || f.comments || issue.comments || [];
  if (!Array.isArray(list)) return [];
  return list
    .map((c) => ({
      id: String(c.id ?? ""),
      author: c.author?.displayName || c.updateAuthor?.displayName || (typeof c.author === "string" ? c.author : "") || "",
      created: c.created || c.updated || "",
      body: maskText(adfToText(c.body ?? c.text ?? "").trim()),
    }))
    .filter((c) => c.body);
}

// Comments to show on a task: the ticket's own, plus the logins this app
// sent that the ticket doesn't show yet. Oldest first.
const squash = (t) => String(t).replace(/\s+/g, " ").trim().toLowerCase();
function mergeComments(comments, sent = []) {
  const out = comments.map((c) => ({ ...c, source: "jira", fromApp: false }));
  // Each login sent is matched to one Jira comment with the same text;
  // those still unmatched haven't shown up in Jira (yet).
  for (const x of sent) {
    const match = out.find((c) => !c.fromApp && squash(c.body).includes(squash(x.text)));
    if (match) match.fromApp = true;
    else out.push({ id: "", author: x.by || "This app", created: x.at, body: x.text, source: "app", fromApp: true });
  }
  return out.sort((a, b) => new Date(a.created || 0) - new Date(b.created || 0));
}

// The client a task names, among those the app has setups for.
// Names are compared without case, punctuation or words like "Inc", so
// "A. Duie Pyle" finds "A Duie Pyle".
const plainName = (s) =>
  String(s || "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\b(inc|llc|ltd|co|corp|corporation|company|the)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
export function matchClient(name, clients) {
  const n = plainName(name);
  if (!n) return null;
  const named = clients.map((c) => [c, plainName(c.name)]).filter(([, p]) => p);
  return (
    named.find(([, p]) => p === n)?.[0] ||
    named.find(([, p]) => (p.length >= 4 && n.includes(p)) || (n.length >= 4 && p.includes(n)))?.[0] ||
    null
  );
}

// A known client named anywhere in the text (e.g. the ticket's summary):
// the longest name found, so "Acme Trucking Co" wins over "Acme".
export function clientInText(text, clients) {
  const t = ` ${plainName(text)} `;
  let best = null;
  for (const c of clients) {
    const p = plainName(c.name);
    if (p.length >= 4 && t.includes(` ${p} `) && (!best || p.length > plainName(best.name).length)) best = c;
  }
  return best;
}

export async function openJiraTasks() {
  const url = getConfig().jiraTasksUrl;
  if (!url) return { configured: false, tasks: [], clients: store.knownClients(), claude: claudeConfigured() };
  let response;
  try {
    response = await fetch(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    const reason = err.name === "TimeoutError" ? `no answer after ${TIMEOUT_MS / 1000}s` : err.cause?.message || err.message;
    throw new Error(`Couldn't reach the Jira tasks webhook: ${reason}.`);
  }
  const text = await response.text();
  if (!response.ok) throw new Error(`The Jira tasks webhook answered ${response.status}${text ? `: ${text.slice(0, 200)}` : ""}.`);
  let payload;
  try {
    payload = text ? JSON.parse(text) : [];
  } catch {
    throw new Error("The Jira tasks webhook didn't answer with JSON. In n8n, end the workflow with Respond to Webhook (all incoming items, as JSON).");
  }
  const clients = store.knownClients();
  const tasks = issuesFrom(payload).map((issue) => {
    const task = simplifyTask(issue);
    const done = store.getUserTask(task.key);
    return { ...task, comments: mergeComments(task.comments, [...(done?.sent || []), ...(done?.questions?.sent || [])]), client: matchClient(task.guess.client, clients) || clientInText(task.summary, clients), userTask: done && publicRecord(done) };
  });
  return maskSecrets({ configured: true, fetchedAt: new Date().toISOString(), count: tasks.length, tasks, clients, claude: claudeConfigured() });
}

// The browser sees the record with the password masked.
const publicRecord = (r) => maskSecrets(r);

const STEP_LABELS = {
  create: "Create user (Users API)",
  application: `Give application ${APPLICATION_ID} (Users API)`,
  attach: "Attach to the client (Lead Assist)",
  jira: "Send the login to Jira (n8n)",
};

const userIdFrom = (data) => data?.data?.id ?? data?.id ?? null;

function failure(res) {
  if (res.error) return res.error;
  const d = res.data;
  const message = d && typeof d === "object" ? d.message || d.error || "" : typeof d === "string" ? d.slice(0, 200) : "";
  const errors = d && typeof d === "object" && d.errors ? Object.values(d.errors).flat().join(" ") : "";
  return `HTTP ${res.status}${message ? `: ${message}` : ""}${errors ? ` ${errors}` : ""}`;
}

// The login, as it goes on the ticket; shownLoginText is what the app keeps.
export const loginText = (email) => `User Name - ${email}\nPassword - ${taskPassword(email)}`;
export const shownLoginText = (email) => `User Name - ${email}\nPassword - ${PASSWORD_MASK}`;

async function sendToJira(key, record, override = {}) {
  const config = getConfig();
  const base = override.url || config.jiraTasksCallbackUrl || config.n8nCallbackUrl;
  if (!base) return { ok: false, error: "No webhook to send it to: set the Jira tasks result webhook URL (or the completion webhook URL) in Settings → n8n." };
  const method = (override.method || config.n8nCallbackMethod) === "POST" ? "POST" : "GET";
  const summary = record.summary || loginText(record.email);
  const url = new URL(base);
  url.searchParams.set("ticket", key);
  if (method === "GET") {
    url.searchParams.set("status", "completed");
    url.searchParams.set("summary", summary);
  }
  const payload = record.payload
    ? { ...(override.test ? { test: true } : {}), ticket: key, status: "completed", summary, ...record.payload }
    : {
        ...(override.test ? { test: true } : {}),
        event: "user.created",
        ticket: key,
        status: "completed",
        summary,
        username: record.email,
        password: taskPassword(record.email),
        name: record.name,
        client: record.clientName || "",
        client_id: record.clientId,
        user_id: record.userId,
        application_id: APPLICATION_ID,
      };
  try {
    const res = await fetch(url, {
      method,
      headers: method === "POST" ? { "Content-Type": "application/json" } : {},
      body: method === "POST" ? JSON.stringify(payload) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
    // What a test shows on the page: the password masked.
    const shownUrl = new URL(url);
    if (shownUrl.searchParams.has("summary")) shownUrl.searchParams.set("summary", maskText(summary));
    const sentTo = override.test ? { method, url: shownUrl.toString(), payload: method === "POST" ? maskSecrets(payload) : null } : {};
    if (res.ok) return { ok: true, status: res.status, ...sentTo };
    const text = override.test ? (await res.text().catch(() => "")).slice(0, 300) : "";
    const hint = res.status === 404 && /webhook-test/.test(base) ? " A webhook-test URL only answers right after you press Listen for test event (or Execute workflow) in n8n." : "";
    return { ok: false, status: res.status, error: `n8n answered HTTP ${res.status}.${hint}${text ? ` ${text}` : ""}`, ...sentTo };
  } catch (err) {
    return { ok: false, error: `Couldn't reach n8n: ${err.cause?.message || err.message}` };
  }
}

const running = new Set();

// Runs the Add user steps for a Jira task. Steps that already succeeded for
// the same user and client aren't sent again, so it's safe to retry.
export async function addUserForTask(key, input, by = "") {
  const name = String(input.name || "").trim();
  const email = String(input.email || "").trim().toLowerCase();
  const clientId = String(input.client_id ?? "").trim();
  const identityId = String(input.identity_client_id ?? "").trim();
  const problems = [];
  if (!name) problems.push("the user's name");
  if (!EMAIL.test(email) || email.match(EMAIL)[0] !== email) problems.push("a valid email");
  if (!/^\d+$/.test(clientId)) problems.push("the Lead Assist client ID (a number)");
  if (!/^\d+$/.test(identityId)) problems.push("the Identity server client ID (a number)");
  if (problems.length) {
    const err = new Error(`Fill in ${problems.join(", ")}.`);
    err.status = 400;
    throw err;
  }
  if (running.has(key)) {
    const err = new Error("This task is already running.");
    err.status = 409;
    throw err;
  }
  running.add(key);
  try {
    const previous = store.getUserTask(key);
    const same = previous && previous.email === email && previous.clientId === clientId && previous.identityId === identityId;
    const record = {
      name,
      email,
      clientId,
      identityId,
      clientName: String(input.client_name || "").trim(),
      userId: same ? previous.userId : null,
      steps: same ? previous.steps : {},
      sent: previous?.sent || [],
      by,
    };
    // Calls that already worked for this user aren't repeated; the login is
    // sent to Jira every time, so running it again re-posts the comment.
    const step = async (id, fn) => {
      if (record.steps[id]?.ok && id !== "jira") return true;
      const result = await fn();
      record.steps[id] = { label: STEP_LABELS[id], at: new Date().toISOString(), ...result };
      return result.ok;
    };
    const api = async (id, request, after) =>
      step(id, async () => {
        const res = await callApi(request);
        if (!res.ok) return { ok: false, status: res.status, error: maskText(failure(res)), response: maskSecrets(res.data ?? null) };
        after?.(res);
        return { ok: true, status: res.status, response: maskSecrets(res.data ?? null) };
      });

    const steps = [
      () =>
        api("create", { method: "POST", api: "users", path: "/users", body: { name, email, password: taskPassword(email), client_id: Number(identityId) } }, (res) => {
          record.userId = userIdFrom(res.data);
        }),
      async () => {
        if (record.userId != null) return true;
        record.steps.create = { ...record.steps.create, ok: false, error: "The Users API didn't send back the user's id." };
        return false;
      },
      () => api("application", { method: "POST", api: "users", path: APPLICATION_USERS_PATH, body: { user_id: record.userId, application_id: APPLICATION_ID } }),
      () => api("attach", { method: "POST", path: `/clients/${clientId}/users`, body: { user_id: record.userId } }),
      async () => {
        const sent = await step("jira", () => sendToJira(key, record));
        if (sent) record.sent = [...record.sent, { at: new Date().toISOString(), by, text: shownLoginText(record.email) }].slice(-20);
        return sent;
      },
    ];
    let ok = true;
    for (const run of steps) if (!(await run())) {
      ok = false;
      break;
    }

    record.status = ok ? "completed" : "failed";
    const saved = store.saveUserTask(key, record);
    const failed = Object.values(record.steps).find((s) => !s.ok);
    store.logActivity(
      ok ? `${key}: added user ${email} to client ${clientId} and sent the login to Jira.` : `${key}: adding user ${email} stopped at "${failed?.label}": ${failed?.error || "failed"}`,
      { level: ok ? "info" : "error" }
    );
    return publicRecord(saved);
  } finally {
    running.delete(key);
  }
}

// ---------- add questions ----------

// Drafts the question bodies from the ticket text: the built-in parser, or
// Claude when asked (and ANTHROPIC_API_KEY is set on the server).
export async function draftQuestions(description, { useClaude = false } = {}) {
  if (useClaude) return { source: "claude", questions: await draftWithClaude(description), keys: QUESTION_KEYS };
  return { source: "parser", questions: parseQuestions(description), claude: claudeConfigured(), keys: QUESTION_KEYS };
}

const questionsText = (record) =>
  [
    `Lead email questions added to ${record.clientName || "the client"} (Lead Assist client ${record.clientId}):`,
    ...record.items.map((q, i) => `${i + 1}. ${q.question || q.body.question_regex} → ${QUESTION_KEYS.find((k) => k.value === q.body.key)?.label || q.body.key} (key ${q.body.key}, rank ${q.body.rank})`),
  ].join("\n");

// Posts each question to POST /clients/{client}/questions (Lead Assist
// returns an existing question with the same key instead of a duplicate), then
// sends a summary to Jira through n8n.
export async function addQuestionsForTask(key, input, by = "") {
  const clientId = String(input.client_id ?? "").trim();
  if (!/^\d+$/.test(clientId)) {
    const err = new Error("Fill in the Lead Assist client ID (a number).");
    err.status = 400;
    throw err;
  }
  const list = Array.isArray(input.questions) ? input.questions : [];
  if (!list.length) {
    const err = new Error("There are no questions to add.");
    err.status = 400;
    throw err;
  }
  let items;
  try {
    items = list.map((q, i) => ({ question: String(q.question || ""), body: checkQuestionBody(q.body, i + 1) }));
  } catch (e) {
    const err = new Error(e.message);
    err.status = 400;
    throw err;
  }
  const lockKey = `${key}:questions`;
  if (running.has(lockKey)) {
    const err = new Error("These questions are already being added.");
    err.status = 409;
    throw err;
  }
  running.add(lockKey);
  try {
    const previous = store.getUserTask(key)?.questions;
    const record = { clientId, clientName: String(input.client_name || "").trim(), items, results: [], by, at: new Date().toISOString(), sent: previous?.sent || [] };
    let ok = true;
    for (const [i, item] of items.entries()) {
      const res = await callApi({ method: "POST", path: `/clients/${clientId}/questions`, body: item.body });
      record.results.push({ key: item.body.key, ok: res.ok, status: res.status, error: res.ok ? "" : failure(res), id: res.data?.data?.id ?? res.data?.id ?? null });
      if (!res.ok) {
        ok = false;
        // Note the rest as not sent, so the card shows where it stopped.
        for (const rest of items.slice(i + 1)) record.results.push({ key: rest.body.key, ok: false, status: null, error: "Not sent: an earlier question failed." });
        break;
      }
    }
    if (ok) {
      const summary = questionsText(record);
      const jira = await sendToJira(key, {
        summary,
        payload: { event: "questions.created", client: record.clientName, client_id: clientId, questions: items.map((q) => ({ question: q.question, ...q.body })) },
      });
      record.jira = { at: new Date().toISOString(), ...jira };
      if (jira.ok) record.sent = [...record.sent, { at: new Date().toISOString(), by, text: summary }].slice(-20);
      else ok = false;
    }
    record.status = ok ? "completed" : "failed";
    store.saveUserTask(key, { questions: record });
    const failed = record.results.find((r) => !r.ok) || (record.jira && !record.jira.ok ? { key: "Jira", error: record.jira.error } : null);
    store.logActivity(
      ok ? `${key}: added ${items.length} question${items.length === 1 ? "" : "s"} to client ${clientId} and sent the summary to Jira.` : `${key}: adding questions stopped at ${failed?.key}: ${failed?.error || "failed"}`,
      { level: ok ? "info" : "error" }
    );
    return record;
  } finally {
    running.delete(lockKey);
  }
}

// Sends a made-up login, so the n8n workflow (e.g. its Jira comment node)
// can be built from a real request. Nothing is created anywhere.
export async function sendTestLogin({ url, method, ticket } = {}) {
  if (url) {
    try {
      new URL(url);
    } catch {
      return { ok: false, error: "That webhook URL isn't a valid URL." };
    }
  }
  const key = /^[A-Z][A-Z0-9_]*-\d+$/.test(String(ticket || "").toUpperCase()) ? String(ticket).toUpperCase() : "PO-0000";
  const record = { name: "Test User", email: "test.user@example.com", clientName: "Test client", clientId: "0", userId: 0 };
  return sendToJira(key, record, { url, method, test: true });
}

export { STEP_LABELS };
