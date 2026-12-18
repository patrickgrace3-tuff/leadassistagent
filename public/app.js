// Lead Assist Setup Manager — browser side. Plain JS, no build step.

// ---------- tiny DOM helper ----------
// h("div", { class: "x", onclick: fn }, "text", child) — text is always set as
// text, never parsed as HTML, so API data can't inject markup.
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value == null || value === false) continue;
    if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else if (key === "class") el.className = value;
    else if (key === "value") el.value = value;
    else if (key === "checked") el.checked = Boolean(value);
    else el.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children.flat(Infinity)) {
    if (child == null || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

const main = document.getElementById("main");
const modal = document.getElementById("modal");

// ---------- API ----------
async function api(method, path, body) {
  const response = await fetch(path, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401 && data.signIn) {
    // Signed out (or the session expired): back to the sign-in page.
    location.href = `/login?next=${encodeURIComponent(location.pathname + location.search)}`;
    throw new Error("Please sign in.");
  }
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
}

// ---------- who's signed in ----------
let me = null; // the signed-in user ({ role, local: true } when no users exist yet)
let authOn = false;
const isAdmin = () => me?.role === "admin";

async function loadMe() {
  const r = await api("GET", "/api/me");
  me = r.user;
  authOn = r.authEnabled;
  document.getElementById("nav-users").hidden = !isAdmin();
  document.getElementById("nav-clients").hidden = !isAdmin();
  document.getElementById("nav-profile").hidden = !isAdmin();
  const box = document.getElementById("sidebar-user");
  box.hidden = false;
  box.replaceChildren(
    ...(authOn
      ? [
          h("div", { class: "who", title: me.email }, me.name || me.email),
          h("div", {}, h("button", { class: "link", type: "button", onclick: () => navigate("/account") }, "My account"), h("button", { class: "link", type: "button", onclick: signOut }, "Sign out")),
        ]
      : [h("div", { class: "who" }, "No sign-in yet"), h("div", {}, "Open on this computer only. ", isAdmin() && h("a", { href: "/users" }, "Add a user"))])
  );
}

async function signOut() {
  await fetch("/auth/logout", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }).catch(() => {});
  location.href = "/login";
}

function toast(message, kind = "") {
  const el = h("div", { class: `toast ${kind}` }, message);
  document.getElementById("toasts").append(el);
  setTimeout(() => el.remove(), kind === "bad" ? 9000 : 4000);
}

// Run an async action with the button disabled; show errors as toasts.
async function busy(button, fn) {
  const label = button?.textContent;
  if (button) {
    button.disabled = true;
    button.textContent = "Working…";
  }
  try {
    return await fn();
  } catch (err) {
    toast(err.message, "bad");
  } finally {
    if (button && button.isConnected) {
      button.disabled = false;
      button.textContent = label;
    }
  }
}

const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString() : "");
const ago = (iso) => {
  if (!iso) return "";
  const s = Math.round((Date.now() - new Date(iso)) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString();
};
const badge = (status) => h("span", { class: `badge ${status}` }, status);
const methodTag = (m) => h("span", { class: `method ${m}` }, m);
const pretty = (v) => (typeof v === "string" ? v : JSON.stringify(v, null, 2));
// Passwords are never kept or shown: ***** stands in for them.
const PASSWORD_MASK = "*****";
const maskPasswords = (v) =>
  Array.isArray(v) ? v.map(maskPasswords)
  : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, /pass(word|wd)/i.test(k) && x != null && x !== "" && typeof x !== "object" ? PASSWORD_MASK : maskPasswords(x)]))
  : v;

function parseJsonField(text, what) {
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`${what} is not valid JSON: ${err.message}`);
  }
}

// ---------- modal ----------
function openModal(title, body, buttons) {
  modal.replaceChildren(
    h("div", { class: "modal-head" }, title),
    h("div", { class: "modal-body" }, body),
    h("div", { class: "modal-foot" }, h("button", { onclick: () => modal.close() }, "Cancel"), buttons)
  );
  modal.showModal();
  modal.querySelector("input, select, textarea")?.focus();
}

// ---------- router ----------
const routes = [
  [/^\/$/, viewDashboard, "dashboard"],
  [/^\/setups$/, viewSetups, "setups"],
  [/^\/setups\/([^/]+)$/, viewSetup, "setups"],
  [/^\/explorer$/, viewExplorer, "explorer"],
  [/^\/templates$/, viewTemplates, "templates"],
  [/^\/templates\/([^/]+)$/, viewTemplate, "templates"],
  [/^\/activity$/, viewActivity, "activity"],
  [/^\/settings$/, viewSettings, "settings"],
  [/^\/forms$/, viewForms, "forms"],
  [/^\/jira$/, viewJira, "jira"],
  [/^\/jira-tasks$/, viewJiraTasks, "jira-tasks"],
  [/^\/users$/, viewUsers, "users"],
  [/^\/clients$/, viewClients, "clients"],
  [/^\/profile-questions$/, viewProfileQuestions, "profile"],
  [/^\/account$/, viewAccount, ""],
];

function navigate(path) {
  history.pushState({}, "", path);
  render();
}

document.addEventListener("click", (event) => {
  const link = event.target.closest("a[href^='/']");
  if (!link || event.metaKey || event.ctrlKey || event.shiftKey || link.target || link.hasAttribute("download")) return;
  event.preventDefault();
  navigate(link.getAttribute("href"));
});
window.addEventListener("popstate", render);

let renderToken = 0;
async function render() {
  const token = ++renderToken;
  const path = location.pathname;
  const match = routes.find(([re]) => re.test(path)) || routes[0];
  const [re, view, nav] = match;
  document.querySelectorAll("#nav a").forEach((a) => a.classList.toggle("active", a.dataset.nav === nav));
  const params = path.match(re)?.slice(1) || [];
  try {
    const content = await view(...params);
    if (token !== renderToken) return;
    main.replaceChildren(content);
    main.focus({ preventScroll: true });
  } catch (err) {
    if (token !== renderToken) return;
    main.replaceChildren(h("div", { class: "callout bad" }, err.message));
  }
  refreshSidebar();
}

async function refreshSidebar() {
  try {
    const status = await api("GET", "/api/status");
    const pending = (status.counts.pending || 0) + (status.counts.failed || 0);
    document.getElementById("nav-pending").textContent = pending || "";
    const s = status.settings;
    document.getElementById("conn-status").replaceChildren(
      h("div", {}, h("span", { class: `dot ${s.identityTokenSet ? "ok" : "bad"}` }), s.identityTokenSet ? "Token set" : "No token"),
      h("div", {}, h("span", { class: `dot ${status.spec.loaded ? "ok" : "bad"}` }), status.spec.loaded ? `${status.spec.operationCount} API operations` : "No API spec"),
      h("div", {}, h("span", { class: `dot ${s.n8nCallbackUrl ? "ok" : ""}` }), s.n8nCallbackUrl ? "n8n callback set" : "No n8n callback")
    );
  } catch {
    // The sidebar is informational; ignore failures.
  }
}

// ---------- dashboard ----------
async function viewDashboard() {
  const [status, setups, activity] = await Promise.all([
    api("GET", "/api/status"),
    api("GET", "/api/setups"),
    api("GET", "/api/activity"),
  ]);
  const c = status.counts;
  const s = status.settings;

  const todo = [];
  if (!s.identityTokenSet) todo.push(["Add your Lead Assist identity token", "/settings"]);
  if (!status.spec.loaded) todo.push(["Load the Lead Assist API spec", "/explorer"]);
  if (!s.webhookSecretSet) todo.push(["Set a webhook secret for n8n", "/settings"]);
  if (!s.n8nCallbackUrl) todo.push(["Add an n8n callback URL so results reach Jira", "/settings"]);

  const needsAttention = setups.filter((x) => x.status === "pending" || x.status === "failed");

  return h(
    "div",
    {},
    h(
      "div",
      { class: "page-head" },
      h("div", {}, h("h1", {}, "Dashboard"), h("div", { class: "sub" }, "Agent setups coming in from Jira through n8n, and where each one stands.")),
      h("div", { class: "actions" }, h("button", { onclick: () => shareFormDialog() }, "Share setup form"), h("button", { onclick: () => importSheetDialog() }, "Import setup sheet"), h("button", { class: "primary", onclick: () => newSetupDialog() }, "New setup"))
    ),
    todo.length > 0 &&
      h(
        "div",
        { class: "callout warn" },
        h("strong", {}, "Finish setting up"),
        h("ul", { class: "checklist" }, todo.map(([text, href]) => h("li", {}, "○ ", h("a", { href }, text))))
      ),
    h(
      "div",
      { class: "tiles" },
      [
        ["Waiting to run", c.pending || 0],
        ["Running", c.running || 0],
        ["Completed", c.completed || 0],
        ["Failed", c.failed || 0],
      ].map(([label, value]) => h("div", { class: "tile" }, h("div", { class: "label" }, label), h("div", { class: "value" }, value)))
    ),
    h(
      "div",
      { class: "grid-side" },
      h("div", { class: "panel flush" }, h("div", { style: "padding:16px 18px 4px" }, h("h2", {}, "Needs attention")), setupTable(needsAttention, "Nothing waiting. New Jira tickets show up here when n8n sends them.")),
      h(
        "div",
        { class: "panel" },
        h("h2", {}, "Recent activity"),
        activity.length
          ? h("ul", { class: "history" }, activity.slice(0, 12).map((a) => h("li", {}, h("time", {}, ago(a.at)), a.setupId ? h("a", { href: `/setups/${a.setupId}` }, a.message) : a.message)))
          : h("div", { class: "muted" }, "No activity yet.")
      )
    )
  );
}

function setupTable(setups, emptyText) {
  if (!setups.length) return h("div", { class: "empty" }, emptyText);
  return h(
    "table",
    {},
    h("thead", {}, h("tr", {}, h("th", {}, "Setup"), h("th", {}, "Jira"), h("th", {}, "Steps"), h("th", {}, "Status"), h("th", {}, "Updated"))),
    h(
      "tbody",
      {},
      setups.map((s) => {
        const done = s.steps.filter((x) => x.state === "succeeded").length;
        const active = s.steps.filter((x) => !x.disabled).length;
        return h(
          "tr",
          { class: "clickable", onclick: () => navigate(`/setups/${s.id}`) },
          h("td", {}, h("div", {}, s.title), s.source === "n8n" && h("span", { class: "badge n8n" }, "from n8n"), s.source === "form" && h("span", { class: "badge n8n" }, "from client form")),
          h("td", { class: "mono" }, s.jira?.key || "—"),
          h("td", {}, `${done}/${active}`),
          h("td", {}, badge(s.running ? "running" : s.status)),
          h("td", { class: "muted" }, ago(s.updatedAt))
        );
      })
    )
  );
}

// ---------- setups list ----------
let setupFilter = "all";
async function viewSetups() {
  const setups = await api("GET", "/api/setups");
  const wrap = h("div", {});
  const search = h("input", { type: "search", placeholder: "Search title or Jira key", style: "max-width:280px" });
  const tableHolder = h("div", { class: "panel flush" });

  const draw = () => {
    const q = search.value.trim().toLowerCase();
    const shown = setups.filter(
      (s) =>
        (setupFilter === "all" || s.status === setupFilter) &&
        (!q || s.title.toLowerCase().includes(q) || (s.jira?.key || "").toLowerCase().includes(q))
    );
    tableHolder.replaceChildren(setupTable(shown, "No setups match."));
    tabs.querySelectorAll("button").forEach((b) => b.classList.toggle("active", b.dataset.f === setupFilter));
  };
  search.addEventListener("input", draw);

  const tabs = h(
    "div",
    { class: "tabs" },
    ["all", "pending", "running", "failed", "completed", "cancelled"].map((f) =>
      h("button", { "data-f": f, onclick: () => ((setupFilter = f), draw()) }, f === "all" ? `All (${setups.length})` : `${f[0].toUpperCase()}${f.slice(1)} (${setups.filter((s) => s.status === f).length})`)
    )
  );

  wrap.append(
    h("div", { class: "page-head" }, h("div", {}, h("h1", {}, "Setups"), h("div", { class: "sub" }, "Each setup is one account to configure: a list of Lead Assist API calls run in order.")), h("div", { class: "actions" }, search, h("button", { onclick: () => shareFormDialog() }, "Share setup form"), h("button", { onclick: () => importSheetDialog() }, "Import setup sheet"), h("button", { class: "primary", onclick: () => newSetupDialog() }, "New setup"))),
    tabs,
    tableHolder
  );
  draw();
  return wrap;
}

// ---------- setup sheet import ----------
function readFileBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] || "");
    reader.onerror = () => reject(new Error("Couldn't read that file."));
    reader.readAsDataURL(file);
  });
}

function importSheetDialog() {
  const file = h("input", { type: "file", accept: ".docx,.csv,text/csv,application/vnd.openxmlformats-officedocument.wordprocessingml.document" });
  const preview = h("div", {}, h("p", { class: "muted" }, "Choose the client's completed setup sheet: the CSV from the online setup form, or the Word form (.docx). Nothing is sent to Lead Assist until you run the setup."));
  const title = h("input", { type: "text" });
  const jiraKey = h("input", { type: "text", placeholder: "e.g. OPS-1234 (optional)" });
  const create = h("button", { class: "primary", disabled: true }, "Create setup");
  let payload = null;

  file.addEventListener("change", async () => {
    const f = file.files[0];
    if (!f) return;
    create.disabled = true;
    preview.replaceChildren(h("p", { class: "muted" }, "Reading…"));
    try {
      payload = { filename: f.name, data: await readFileBase64(f) };
      const result = await api("POST", "/api/sheet/preview", payload);
      title.value = result.title;
      preview.replaceChildren(sheetSummary(result));
      create.disabled = false;
    } catch (err) {
      payload = null;
      preview.replaceChildren(h("div", { class: "callout bad" }, err.message));
    }
  });
  create.addEventListener("click", () =>
    busy(create, async () => {
      const setup = await api("POST", "/api/sheet/import", {
        ...payload,
        title: title.value.trim() || undefined,
        jira: jiraKey.value.trim() ? { key: jiraKey.value.trim() } : undefined,
      });
      modal.close();
      toast("Setup created from the sheet.", "ok");
      navigate(`/setups/${setup.id}`);
    })
  );
  openModal(
    "Import setup sheet",
    [
      h("div", { class: "field" }, h("label", {}, "Setup sheet"), file),
      preview,
      h("div", { class: "field" }, h("label", {}, "Setup title"), title),
      h("div", { class: "field" }, h("label", {}, "Jira ticket"), jiraKey),
    ],
    create
  );
}

// What the app found in a sheet, before creating the setup.
function sheetSummary({ sheet, steps, missing }) {
  const count = (pred) => steps.filter(pred).length;
  const ready = count((s) => !s.disabled && !s.needsReview);
  const review = count((s) => !s.disabled && s.needsReview);
  const skipped = count((s) => s.disabled);
  const row = (label, value) => h("tr", {}, h("td", { class: "muted", style: "width:38%" }, label), h("td", {}, value || h("span", { class: "muted" }, "—")));
  return h(
    "div",
    { class: "field" },
    h(
      "table",
      { class: "fields-table" },
      h(
        "tbody",
        {},
        row("Company", sheet.companyName),
        row("Contact", [sheet.contactName, sheet.contactTitle].filter(Boolean).join(", ")),
        row("Contact email / phone", [sheet.contactEmail, sheet.contactPhone].filter(Boolean).join(" · ")),
        row("ATS", [sheet.ats, sheet.tenstreetCompanyId && `company ID ${sheet.tenstreetCompanyId}`].filter(Boolean).join(", ")),
        row("Application link", sheet.applicationUrl),
        row("Launch", sheet.launchDate),
        row("Recruiters (users set up later)", sheet.recruiters.map((r) => r.name).join(", ")),
        row("Scheduled messages", sheet.messages.map((m) => m.name).join(", ")),
        row("ATS statuses", sheet.statuses.map((x) => x.name).join(", "))
      )
    ),
    h("p", { style: "margin-top:10px" }, h("strong", {}, `${steps.length} steps: `), `${ready} ready to run, ${review} need review, ${skipped} skipped.`),
    missing.length > 0 && h("div", { class: "callout warn small-text" }, h("strong", {}, "Missing from the sheet"), h("ul", { style: "margin:6px 0 0;padding-left:18px" }, missing.map((m) => h("li", {}, m))))
  );
}

function sheetPanel(sheet) {
  const item = (label, value) => value && h("div", { style: "margin-bottom:6px" }, h("div", { class: "muted small-text" }, label), h("div", {}, value));
  return h(
    "div",
    { class: "panel" },
    h("h2", {}, "Setup sheet"),
    sheet.filename && h("p", { class: "muted small-text" }, sheet.filename),
    item("Company", sheet.companyName),
    item("Website", sheet.website),
    item("EIN", sheet.ein),
    item("Privacy policy", sheet.privacyPolicyUrl),
    item("Terms and conditions", sheet.termsUrl),
    item("Headquarters", sheet.address),
    item("Onboarding contact", [sheet.contactName, sheet.contactTitle].filter(Boolean).join(", ")),
    item("Contact email", sheet.contactEmail),
    item("Contact phone", sheet.contactPhone),
    item("Target launch", sheet.launchDate),
    item("ATS", [sheet.ats, sheet.tenstreetCompanyId && `company ID ${sheet.tenstreetCompanyId}`].filter(Boolean).join(", ")),
    item("Full application link", sheet.applicationUrl && h("a", { href: sheet.applicationUrl, target: "_blank", rel: "noopener" }, sheet.applicationUrl)),
    item("Recruiters", sheet.recruiters.length > 0 && h("div", {}, sheet.recruiters.map((r) => h("div", { class: "small-text" }, `${r.name} · ${r.email}${r.phone ? " · " + r.phone : ""}${r.access ? ` · access: ${r.access}` : ""}`))))
  );
}

// The client-facing setup form: a link to share, per client if you like.
function shareFormDialog(onCreated, prefill = {}) {
  const company = h("input", { type: "text", placeholder: "e.g. Trucks For You, Inc.", value: prefill.company || "" });
  const ticket = h("input", { type: "text", class: "mono", placeholder: "e.g. PO-687", style: "text-transform:uppercase", value: prefill.ticket || "" });
  const type = h("select", {}, h("option", { value: "full" }, "Full setup form"), h("option", { value: "lite", selected: prefill.type === "lite" }, "Lite: automated messaging only"));
  const result = h("div", {});
  const create = h("button", { class: "primary" }, "Create link");
  create.addEventListener("click", () =>
    busy(create, async () => {
      const form = await api("POST", "/api/forms", {
        ticket: ticket.value.trim().toUpperCase(),
        type: type.value,
        company_name: company.value.trim(),
      });
      const link = h("input", { type: "text", class: "mono", readonly: true, value: location.origin + form.path });
      result.replaceChildren(
        h("div", { class: "field" }, h("label", {}, "Link for the client"), h("div", { class: "inline" }, link, copyButton(link.value)), h("div", { class: "hint" }, "Anyone with this link can see and edit the answers, so send it only to the client. It's listed under Client forms.")),
        h("div", { class: "actions" }, h("a", { class: "btn", href: form.path, target: "_blank", rel: "noopener" }, "Open the form"))
      );
      create.hidden = true;
      onCreated?.();
    })
  );
  const local = ["localhost", "127.0.0.1"].includes(location.hostname);
  openModal(
    "Share the client setup form",
    [
      h("p", {}, "Each link is its own form. Answers are saved as the client types, so they (or you) can come back to them from any device. When they press Submit, the answers arrive as a setup (marked “from client form”). Nothing runs until you run it. If they change something and submit again before any step has run, the same setup is updated."),
      h("div", { class: "field" }, h("label", {}, "Form"), type, h("div", { class: "hint" }, "Lite asks only for the company name, application link and recruiting phone number, and shows the three SMS messages (immediate, 7 hours, 24 hours).")),
      h("div", { class: "field" }, h("label", {}, "Jira issue key (optional)"), ticket, h("div", { class: "hint" }, "The setup is linked to this ticket, so n8n gets ?ticket= when it completes.")),
      h("div", { class: "field" }, h("label", {}, "Pre-fill company (optional)"), company),
      local &&
        h(
          "div",
          { class: "callout warn small-text" },
          h("strong", {}, "Links made here only work on this computer. "),
          "To share them, use the app on its server (e.g. Render) or through a tunnel, and create the link there."
        ),
      result,
    ],
    create
  );
}

function copyButton(text) {
  const copy = h("button", { class: "small", type: "button" }, "Copy");
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(typeof text === "function" ? text() : text);
      toast("Link copied.", "ok");
    } catch {
      toast("Couldn't copy: select the link and press Ctrl+C.");
    }
  });
  return copy;
}

// "(615) 550-5456" → "+16155505456". Text that isn't a phone number is
// returned as typed, so the check below can point it out.
function toE164(raw) {
  const t = String(raw ?? "").trim();
  if (!t) return "";
  const digits = t.replace(/\D/g, "");
  if (t.startsWith("+")) return `+${digits}`;
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return t;
}

// ---------- client picker ----------
// A search box over the client list (and clients known from setups): pick a
// client and onPick gets { name, client_id, identity_client_id }.
let clientsCache = null;
const loadKnownClients = () => (clientsCache ||= api("GET", "/api/clients/known").catch(() => []));
const clientLabel = (c) => `${c.name} — Lead Assist ${c.client_id}${c.identity_client_id ? ` · Identity ${c.identity_client_id}` : ""}`;

function clientPicker(onPick, { placeholder = "Search the client list…", initial = "" } = {}) {
  const listId = `clients-${Math.random().toString(36).slice(2)}`;
  const input = h("input", { type: "search", list: listId, placeholder, value: initial, autocomplete: "off" });
  const list = h("datalist", { id: listId });
  const hint = h("div", { class: "hint" }, "Loading the client list…");
  let clients = [];
  loadKnownClients().then((all) => {
    clients = all;
    list.replaceChildren(...all.map((c) => h("option", { value: clientLabel(c) })));
    hint.textContent = all.length ? `${all.length} clients. Pick one to fill in its Lead Assist and Conversion Identity IDs.` : "No clients yet: an admin can import the client list (Client List page).";
  });
  const pick = () => {
    const v = input.value.trim();
    const c = clients.find((x) => clientLabel(x) === v) || clients.find((x) => x.name.toLowerCase() === v.toLowerCase());
    if (!c) return;
    input.value = clientLabel(c);
    onPick(c);
    if (!c.identity_client_id) toast(`${c.name} has no Conversion Identity ID in the client list.`, "bad");
  };
  input.addEventListener("change", pick);
  input.addEventListener("input", () => {
    if (clients.some((x) => clientLabel(x) === input.value)) pick();
  });
  return { input, field: h("div", { class: "field" }, h("label", {}, "Client"), input, list, hint) };
}

// The IDs and number every setup needs, shown as their own fields:
// [variable, label, hint, placeholder, parse].
const CLIENT_ID_FIELDS = [
  ["client_id", "Lead Assist client ID", "Used in the /clients/{client}/… calls that set up the account.", "e.g. 222"],
  ["identity_client_id", "Identity server client ID", "The client's Conversion Identity server ID. Used to create users and attach them to the client.", "e.g. 222"],
  ["twilio_number", "Connected Twilio Number", "Sent as the number in Create client phone number, e.g. +16155505456.", "e.g. +16155505456", toE164],
];
const parseField = (key, raw) => {
  const parse = CLIENT_ID_FIELDS.find(([k]) => k === key)?.[4];
  return parse ? parse(raw) : typedValue(raw);
};
const badPhone = (key, value) => key === "twilio_number" && value !== "" && !/^\+\d{8,15}$/.test(value);
const MESSAGE_PACKAGES = { Basic: 10000, Pro: 25000 };
const CLIENT_ID_KEYS = [...CLIENT_ID_FIELDS.map(([k]) => k), "package", "message_package"];

// "298" → 298, so IDs in JSON bodies have the right type.
function typedValue(raw) {
  const t = String(raw ?? "").trim();
  return /^-?\d+(\.\d+)?$/.test(t) && !/^0\d/.test(t) ? Number(t) : t === "true" ? true : t === "false" ? false : String(raw ?? "");
}

function clientIdsPanel(variables, needed, onSave) {
  const inputs = CLIENT_ID_FIELDS.map(([key, label, hint, placeholder]) => {
    const input = h("input", { type: "text", class: "mono", value: String(variables?.[key] ?? ""), placeholder });
    return { key, input, field: h("div", { class: `field ${needed.includes(key) ? "missing" : ""}` }, h("label", {}, label), input, h("div", { class: "hint" }, hint)) };
  });
  // Messaging package → message_package in client settings.
  const current = variables?.message_package;
  const known = Object.entries(MESSAGE_PACKAGES).find(([, size]) => size === current)?.[0];
  const pkg = h(
    "select",
    {},
    h("option", { value: "" }, "Choose…"),
    Object.entries(MESSAGE_PACKAGES).map(([name, size]) => h("option", { value: name, selected: name === known }, `${name}: ${size.toLocaleString()} messages`)),
    current && !known ? h("option", { value: "custom", selected: true }, `Custom: ${current}`) : null
  );
  const pkgField = h("div", { class: `field ${needed.includes("message_package") ? "missing" : ""}` }, h("label", {}, "Messaging package"), pkg, h("div", { class: "hint" }, "Sets message_package in client settings."));
  const save = h("button", { class: "primary small" }, "Save");
  save.addEventListener("click", () =>
    busy(save, async () => {
      const out = { ...variables };
      for (const { key, input } of inputs) {
        out[key] = parseField(key, input.value);
        input.classList.toggle("invalid", badPhone(key, out[key]));
        if (badPhone(key, out[key])) return toast("The Twilio number should look like +16155505456.", "bad");
      }
      if (pkg.value === "") out.message_package = "";
      else if (pkg.value !== "custom") {
        out.package = pkg.value;
        out.message_package = MESSAGE_PACKAGES[pkg.value];
      }
      await onSave(out);
    })
  );
  const picker = clientPicker((c) => {
    for (const { key, input } of inputs) {
      if (key === "client_id") input.value = c.client_id;
      if (key === "identity_client_id") input.value = c.identity_client_id;
    }
    toast("Filled in the IDs: press Save to keep them.");
  });
  return h("div", { class: "panel" }, h("h2", {}, "Client account"), picker.field, inputs.map((i) => i.field), pkgField, h("div", { class: "actions" }, save));
}

async function newSetupDialog(prefill = {}) {
  const templates = await api("GET", "/api/templates");
  const title = h("input", { type: "text", placeholder: "e.g. Acme Trucking — new account", value: prefill.title || "" });
  const jiraKey = h("input", { type: "text", placeholder: "e.g. OPS-1234 (optional)", value: prefill.jiraKey || "" });
  const template = h("select", {}, h("option", { value: "" }, "Start empty"), templates.map((t) => h("option", { value: t.id, selected: t.name === prefill.template }, t.name)));
  const ids = CLIENT_ID_FIELDS.map(([key, label, hint, placeholder]) => ({ key, label, hint, input: h("input", { type: "text", class: "mono", placeholder: `optional, ${placeholder}` }) }));
  const create = h("button", { class: "primary" }, "Create setup");
  create.addEventListener("click", () =>
    busy(create, async () => {
      const setup = await api("POST", "/api/setups", {
        title: title.value.trim() || jiraKey.value.trim() || "New setup",
        jira: jiraKey.value.trim() ? { key: jiraKey.value.trim().toUpperCase(), ...(prefill.jiraSummary ? { summary: prefill.jiraSummary } : {}) } : {},
        templateId: template.value || undefined,
        variables: Object.fromEntries(ids.filter((i) => i.input.value.trim()).map((i) => [i.key, parseField(i.key, i.input.value)])),
      });
      modal.close();
      navigate(`/setups/${setup.id}`);
    })
  );
  openModal(
    "New setup",
    [
      h("div", { class: "field" }, h("label", {}, "Title"), title),
      h("div", { class: "field" }, h("label", {}, "Jira ticket"), jiraKey),
      h("div", { class: "field" }, h("label", {}, "Start from template"), template, h("div", { class: "hint" }, "You can add more steps afterwards from the API Explorer.")),
      clientPicker((c) => {
        for (const i of ids) {
          if (i.key === "client_id") i.input.value = c.client_id;
          if (i.key === "identity_client_id") i.input.value = c.identity_client_id;
        }
        if (!title.value.trim()) title.value = `${c.name} — ${/lite/i.test(template.selectedOptions[0]?.textContent || "") ? "Lite messaging" : "onboarding"}`;
      }).field,
      ids.map((i) => h("div", { class: "field" }, h("label", {}, i.label), i.input, h("div", { class: "hint" }, i.hint))),
    ],
    create
  );
}

// ---------- setup detail ----------
async function viewSetup(id) {
  const [setup, templates, settings, spec] = await Promise.all([api("GET", `/api/setups/${id}`), api("GET", "/api/templates"), api("GET", "/api/settings"), loadSpec()]);
  const toReview = setup.steps.filter((s) => s.needsReview && !s.disabled);
  const reload = () => render();
  const failedIds = setup.steps.filter((s) => s.state === "failed").map((s) => s.id);
  const pendingCount = setup.steps.filter((s) => !s.disabled && s.state !== "succeeded").length;

  const runBtn = h("button", { class: "primary", disabled: setup.running || !pendingCount || setup.status === "cancelled" }, failedIds.length ? "Retry from failed step" : "Run setup");
  runBtn.addEventListener("click", () => {
    if (setup.variablesNeeded.length) {
      toast(`Fill in these variables first: ${setup.variablesNeeded.join(", ")}`, "bad");
      return;
    }
    busy(runBtn, async () => {
      const result = await api("POST", `/api/setups/${id}/run`, {});
      toast(result.status === "completed" ? "Setup completed." : result.status === "failed" ? "A step failed — see below." : "Run finished.", result.status === "failed" ? "bad" : "ok");
      reload();
    });
  });

  const previewBtn = h("button", {}, "Preview requests");
  previewBtn.addEventListener("click", () =>
    busy(previewBtn, async () => {
      const preview = await api("POST", `/api/setups/${id}/preview`, {});
      openModal(
        "What will be sent",
        preview.map((p, i) => {
          const step = setup.steps.find((s) => s.id === p.id);
          return h(
            "div",
            { class: "field" },
            h("h3", {}, `${i + 1}. ${step.label}`, step.disabled ? " (skipped)" : "", step.state === "succeeded" ? " (already done)" : ""),
            p.error ? h("div", { class: "callout bad small-text" }, p.error) : h("div", { class: "result-box" }, h("pre", {}, `${p.request.method} ${p.request.path}${Object.keys(p.request.query || {}).length ? "?" + new URLSearchParams(p.request.query) : ""}\n\n${p.request.body == null ? "(no body)" : pretty(p.request.body)}`))
          );
        }),
        null
      );
    })
  );

  const menu = h(
    "select",
    { style: "width:auto" },
    h("option", { value: "" }, "More actions…"),
    h("option", { value: "reset" }, "Reset all steps to pending"),
    h("option", { value: "complete" }, "Mark completed"),
    h("option", { value: setup.status === "cancelled" ? "reopen" : "cancel" }, setup.status === "cancelled" ? "Reopen" : "Cancel setup"),
    h("option", { value: "notify" }, "Send status to n8n now"),
    h("option", { value: "template" }, "Save steps as a template"),
    h("option", { value: "delete" }, "Delete setup")
  );
  menu.addEventListener("change", async () => {
    const action = menu.value;
    menu.value = "";
    try {
      if (action === "reset") {
        if (!confirm("Reset every step to pending? Steps that already ran will run again next time (Lead Assist ignores duplicates for users and statuses, but other endpoints may not).")) return;
        await api("POST", `/api/setups/${id}/reset`, {});
      } else if (action === "complete") await api("PUT", `/api/setups/${id}`, { status: "completed" });
      else if (action === "cancel") await api("PUT", `/api/setups/${id}`, { status: "cancelled" });
      else if (action === "reopen") await api("PUT", `/api/setups/${id}`, { status: "pending" });
      else if (action === "notify") {
        await api("POST", `/api/setups/${id}/notify`, {});
        toast("Sent to n8n.", "ok");
      } else if (action === "template") {
        const name = prompt("Template name", `${setup.title} template`);
        if (!name) return;
        await api("POST", `/api/setups/${id}/save-template`, { name });
        toast("Template saved.", "ok");
      } else if (action === "delete") {
        if (!confirm(`Delete "${setup.title}"? This only removes it from this app; nothing changes in Lead Assist.`)) return;
        await api("DELETE", `/api/setups/${id}`, {});
        navigate("/setups");
        return;
      } else return;
      reload();
    } catch (err) {
      toast(err.message, "bad");
    }
  });

  // Title (editable)
  const titleInput = h("input", { type: "text", value: setup.title, style: "font-size:20px;font-weight:650;border-color:transparent;padding:2px 6px;margin-left:-6px" });
  titleInput.addEventListener("change", async () => {
    await api("PUT", `/api/setups/${id}`, { title: titleInput.value.trim() || setup.title }).catch((e) => toast(e.message, "bad"));
  });

  const jira = setup.jira || {};
  const jiraUrl = jira.url || (jira.key && settings.jiraBrowseUrl ? settings.jiraBrowseUrl + jira.key : "");

  // Add steps
  const tplSelect = h("select", { style: "width:auto" }, h("option", { value: "" }, "Add steps from template…"), templates.map((t) => h("option", { value: t.id }, t.name)));
  tplSelect.addEventListener("change", async () => {
    if (!tplSelect.value) return;
    await api("POST", `/api/setups/${id}/apply-template`, { templateId: tplSelect.value }).catch((e) => toast(e.message, "bad"));
    reload();
  });

  const saveSteps = async (steps) => {
    await api("PUT", `/api/setups/${id}`, { steps });
    reload();
  };

  return h(
    "div",
    {},
    h(
      "div",
      { class: "page-head" },
      h(
        "div",
        { style: "flex:1;min-width:300px" },
        h("div", { class: "small-text" }, h("a", { href: "/setups" }, "← Setups")),
        titleInput,
        h("div", { class: "inline sub", style: "gap:10px" }, badge(setup.running ? "running" : setup.status), setup.source === "n8n" && h("span", { class: "badge n8n" }, "from n8n"), setup.source === "form" && h("span", { class: "badge n8n" }, "from client form"), setup.formPath && h("a", { class: "small-text", href: setup.formPath, target: "_blank", rel: "noopener" }, "Open client form ↗"), h("span", { class: "muted small-text" }, `Created ${fmtTime(setup.createdAt)}`))
      ),
      h("div", { class: "actions" }, menu, previewBtn, runBtn)
    ),
    setup.missingOpen?.length > 0 &&
      h(
        "div",
        { class: "callout warn" },
        h("strong", {}, "Missing from the setup sheet"),
        h(
          "ul",
          { class: "missing-list" },
          setup.missingOpen.map((m) =>
            h("li", {}, h("span", {}, m), h("button", { class: "link small-text", title: "Remove from this list", onclick: async () => {
              try {
                await api("PUT", `/api/setups/${id}`, { missing: (setup.missing || []).filter((x) => x !== m) });
                render();
              } catch (err) {
                toast(err.message, "bad");
              }
            } }, "Mark done"))
          )
        ),
        h("div", { class: "small-text", style: "margin-top:6px" }, "Get these from the client, then fill in the variables or steps they affect. Each one goes away once it's filled in, or its steps are reviewed or run.")
      ),
    toReview.length > 0 && reviewCallout(toReview.length, spec.info.loaded),
    setup.variablesNeeded.length > 0 && h("div", { class: "callout warn" }, h("strong", {}, "Missing variables: "), setup.variablesNeeded.join(", "), h("div", { class: "small-text" }, "Steps refer to these with {{name}}. Fill them in under Variables before running.")),
    h(
      "div",
      { class: "grid-side" },
      h(
        "div",
        {},
        h(
          "div",
          { class: "panel" },
          h("div", { class: "row-between", style: "margin-bottom:12px" }, h("h2", { style: "margin:0" }, `Steps (${setup.steps.length})`), h("div", { class: "actions" }, tplSelect, h("a", { class: "btn", href: `/explorer?addTo=${id}` }, "Add from API Explorer"), h("button", { onclick: () => saveSteps([...setup.steps, { label: "New step", method: "POST", path: "/", body: {} }]) }, "Blank step"))),
          setup.steps.length
            ? stepsEditor(setup.steps, { operations: spec.operations, variables: setup.variables, onSave: saveSteps, setupId: id, onRunOne: async (stepId) => {
                const result = await api("POST", `/api/setups/${id}/run`, { only: [stepId] });
                const step = result.steps.find((s) => s.id === stepId);
                toast(step.state === "succeeded" ? "Step succeeded." : step.error || "Step failed.", step.state === "succeeded" ? "ok" : "bad");
                reload();
              }, onReset: async (stepId) => {
                await api("POST", `/api/setups/${id}/reset`, { stepIds: [stepId] });
                reload();
              } })
            : h("div", { class: "empty" }, "No steps yet. Add them from a template or the API Explorer.")
        )
      ),
      h(
        "div",
        {},
        clientIdsPanel(setup.variables, setup.variablesNeeded, async (variables) => {
          await api("PUT", `/api/setups/${id}`, { variables });
          toast("Saved.", "ok");
          reload();
        }),
        setup.sheet && sheetPanel(setup.sheet),
        variablesPanel(setup.variables, setup.variablesNeeded, async (variables) => {
          await api("PUT", `/api/setups/${id}`, { variables });
          toast("Variables saved.", "ok");
          reload();
        }, CLIENT_ID_KEYS),
        jiraPanel(setup, jiraUrl, reload),
        h("div", { class: "panel" }, h("h2", {}, "History"), setup.history.length ? h("ul", { class: "history" }, setup.history.slice(0, 30).map((x) => h("li", {}, h("time", {}, fmtTime(x.at)), x.message))) : h("div", { class: "muted" }, "Nothing yet."))
      )
    )
  );
}

// The Jira issue key (e.g. PO-687). It is sent to n8n as ?ticket= when the
// setup completes.
function issueKeyField(setup, reload) {
  const input = h("input", { type: "text", class: "mono", value: setup.jira?.key || "", placeholder: "e.g. PO-687", style: "text-transform:uppercase" });
  const save = h("button", { class: "small" }, "Save");
  const submit = () =>
    busy(save, async () => {
      const key = input.value.trim().toUpperCase();
      if (key && !/^[A-Z][A-Z0-9_]*-\d+$/.test(key)) {
        input.classList.add("invalid");
        toast("An issue key looks like PO-687: project letters, a dash, then the number.", "bad");
        return;
      }
      input.classList.remove("invalid");
      await api("PUT", `/api/setups/${setup.id}`, { jira: { ...(setup.jira || {}), key } });
      toast(key ? `Issue key saved: ${key}.` : "Issue key removed.", "ok");
      reload();
    });
  save.addEventListener("click", submit);
  input.addEventListener("keydown", (e) => e.key === "Enter" && submit());
  return h(
    "div",
    { class: "field" },
    h("label", {}, "Issue key"),
    h("div", { class: "inline" }, input, save),
    h("div", { class: "hint" }, "Sent to n8n as ?ticket= when the setup's last step completes.")
  );
}

function jiraPanel(setup, jiraUrl, reload) {
  const jira = setup.jira || {};
  const fields = Object.entries(jira.fields || {});
  const notes = h("textarea", { style: "min-height:70px;font-family:inherit;font-size:13px", placeholder: "Notes for this setup" }, setup.notes || "");
  notes.addEventListener("change", () => api("PUT", `/api/setups/${setup.id}`, { notes: notes.value }).catch((e) => toast(e.message, "bad")));
  return h(
    "div",
    { class: "panel" },
    h("h2", {}, "Jira ticket"),
    issueKeyField(setup, reload),
    jira.key
      ? h("div", { class: "field small-text" }, jiraUrl ? h("a", { href: jiraUrl, target: "_blank", rel: "noopener" }, "Open in Jira") : null, jira.status && h("span", { class: "muted" }, ` · ${jira.status}`))
      : null,
    jira.summary && h("p", {}, h("strong", {}, jira.summary)),
    jira.reporter && h("p", { class: "muted small-text" }, `Reported by ${jira.reporter}`),
    jira.description && h("details", {}, h("summary", { class: "small-text" }, "Description"), h("pre", { class: "small-text", style: "font-family:inherit;margin-top:6px" }, jira.description)),
    fields.length > 0 && h("details", {}, h("summary", { class: "small-text" }, `Custom fields (${fields.length})`), h("table", { class: "fields-table" }, h("tbody", {}, fields.map(([k, v]) => h("tr", {}, h("td", { class: "mono" }, k), h("td", {}, pretty(v))))))),
    h("div", { class: "spacer" }),
    h("label", {}, "Notes"),
    notes
  );
}

function variablesPanel(variables, needed, onSave, hidden = []) {
  const rows = h("div", {});
  const addRow = (key = "", value = "") => {
    const k = h("input", { type: "text", value: key, placeholder: "name", class: "mono" });
    const v = h("input", { type: "text", value: typeof value === "object" ? JSON.stringify(value) : String(value ?? ""), placeholder: "value" });
    const row = h("div", { class: `kv-row ${needed.includes(key) ? "missing" : ""}` }, k, v, h("button", { class: "small danger", title: "Remove", onclick: () => row.remove() }, "✕"));
    rows.append(row);
  };
  const keys = new Set([...Object.keys(variables || {}), ...needed].filter((k) => !hidden.includes(k)));
  keys.forEach((k) => addRow(k, variables?.[k] ?? ""));
  if (!keys.size) addRow();

  const save = h("button", { class: "primary small" }, "Save variables");
  save.addEventListener("click", () =>
    busy(save, async () => {
      const out = Object.fromEntries(hidden.filter((k) => variables && k in variables).map((k) => [k, variables[k]]));
      for (const row of rows.children) {
        const [k, v] = row.querySelectorAll("input");
        const name = k.value.trim();
        if (!name) continue;
        // Numbers stay numbers so IDs in JSON bodies have the right type.
        out[name] = typedValue(v.value);
      }
      await onSave(out);
    })
  );
  return h(
    "div",
    { class: "panel" },
    h("h2", {}, "Variables"),
    h("p", { class: "muted small-text" }, "Use them in a step as {{name}}. A step can also use an earlier step's response, e.g. {{steps.1.result.data.id}}."),
    rows,
    h("div", { class: "actions" }, h("button", { class: "small", onclick: () => addRow() }, "Add variable"), save)
  );
}

// Editable list of steps. Used by setups (with run state) and templates.
function reviewCallout(count, specLoaded, isTemplate) {
  return h(
    "div",
    { class: "callout warn" },
    h("strong", {}, `${count} step${count === 1 ? "" : "s"} still need${count === 1 ? "s" : ""} a body. `),
    "Those steps won't be sent until you open each one, fill in its body, and press Save step. ",
    specLoaded
      ? "“Fill body from spec” inserts the fields Lead Assist expects."
      : h("span", {}, h("a", { href: "/explorer" }, "Load the API spec"), " first, and “Fill body from spec” will insert the fields Lead Assist expects."),
    isTemplate ? " Fixing them here fixes every new setup made from this template." : " Tick “Skip this step” on any the client doesn't need."
  );
}

// The spec operation a step calls, matching {{placeholders}} to {params}.
function matchOperation(step, operations) {
  const norm = (p) => (p || "").replace(/\{\{[^}]*\}\}/g, "*").replace(/\{[^}]*\}/g, "*").replace(/\/+$/, "") || "/";
  return (operations || []).find((op) => op.method === step.method && norm(op.path) === norm(step.path)) || null;
}

function stepsEditor(steps, { onSave, onRunOne, onReset, setupId, operations, variables }) {
  const list = h("div", {});
  const open = new Set(steps.filter((s) => s.state === "failed").map((s) => s.id));

  steps.forEach((step, index) => {
    const label = h("input", { type: "text", value: step.label });
    const method = h("select", { style: "width:110px" }, ["GET", "POST", "PUT", "PATCH", "DELETE"].map((m) => h("option", { value: m, selected: m === step.method }, m)));
    const path = h("input", { type: "text", value: step.path, class: "mono" });
    const apiSelect = h("select", { style: "width:200px", title: "Which API this step calls" }, [["", "Lead Assist"], ["users", "Users API (admin)"]].map(([v, t]) => h("option", { value: v, selected: (step.api || "") === v }, t)));
    const query = h("textarea", { style: "min-height:50px" }, Object.keys(step.query || {}).length ? pretty(step.query) : "");
    const body = h("textarea", {}, step.body == null ? "" : pretty(step.body));
    const disabled = h("input", { type: "checkbox", checked: step.disabled });

    const collect = () => ({
      ...step,
      label: label.value.trim() || `${method.value} ${path.value}`,
      method: method.value,
      api: apiSelect.value,
      path: path.value.trim(),
      query: parseJsonField(query.value, "Query") || {},
      body: parseJsonField(body.value, "Body"),
      disabled: disabled.checked,
      // Saving a step is the review: it can run from now on.
      needsReview: false,
    });
    const replaceAt = (i, value) => steps.map((s, j) => (j === i ? value : s));

    const save = h("button", { class: "primary small" }, "Save step");
    save.addEventListener("click", () => busy(save, () => onSave(replaceAt(index, collect()))));
    const move = (delta) => {
      const target = index + delta;
      if (target < 0 || target >= steps.length) return;
      const next = [...steps];
      [next[index], next[target]] = [next[target], next[index]];
      onSave(next).catch((e) => toast(e.message, "bad"));
    };
    const remove = () => {
      if (!confirm(`Remove step "${step.label}"?`)) return;
      onSave(steps.filter((_, j) => j !== index)).catch((e) => toast(e.message, "bad"));
    };
    const runOne = onRunOne && h("button", { class: "small" }, step.state === "succeeded" ? "Run again" : "Run this step");
    runOne?.addEventListener("click", () => busy(runOne, () => onRunOne(step.id)));

    const stateBadge = step.state && step.state !== "pending" ? badge(step.state) : null;
    const card = h(
      "div",
      { class: `step ${step.state || ""} ${step.disabled ? "disabled" : ""} ${open.has(step.id) ? "open" : ""}` },
      h(
        "div",
        { class: "step-head", onclick: (e) => !e.target.closest("button") && card.classList.toggle("open") },
        h("div", { class: "step-num" }, index + 1),
        methodTag(step.method),
        h("div", { class: "step-title" }, h("div", {}, step.label), h("div", { class: "path" }, step.api === "users" && h("span", { class: "api-tag" }, "Users API"), step.path)),
        step.disabled && h("span", { class: "badge" }, "skipped"),
        step.needsReview && !step.disabled && h("span", { class: "badge pending" }, "needs review"),
        stateBadge,
        h("button", { class: "small", title: "Move up", disabled: index === 0, onclick: () => move(-1) }, "↑"),
        h("button", { class: "small", title: "Move down", disabled: index === steps.length - 1, onclick: () => move(1) }, "↓")
      ),
      step.error && h("div", { class: "step-error" }, step.error),
      h(
        "div",
        { class: "step-body" },
        h("div", { class: "field" }, h("label", {}, "Label"), label),
        h("div", { class: "field" }, h("label", {}, "Request"), h("div", { class: "inline" }, apiSelect, method, path), h("div", { class: "hint" }, "Path is relative to that API's base URL (Settings). Placeholders like {{client_id}} are filled in when the step runs.")),
        h("div", { class: "field" }, h("label", {}, "Query parameters (JSON, optional)"), query),
        step.notes && h("div", { class: "field" }, h("label", {}, "Notes"), h("div", { class: "result-box", style: "white-space:pre-wrap;font-size:13px" }, step.notes)),
        specHelper(step, operations, { query, body }, variables),
        h("div", { class: "field" }, h("label", {}, "Body (JSON)"), body),
        h("label", { class: "checkbox field" }, disabled, "Skip this step when running"),
        step.result &&
          h(
            "div",
            { class: "field" },
            h("label", {}, `Last response — HTTP ${step.result.status} in ${step.result.durationMs} ms, ${fmtTime(step.ranAt)}`),
            step.request && h("div", { class: "hint", style: "margin-bottom:6px" }, h("span", { class: "mono" }, `${step.request.method} ${step.request.url || step.request.path}`)),
            h("div", { class: "result-box" }, h("pre", {}, step.result.data == null ? "(empty)" : pretty(step.result.data)))
          ),
        h(
          "div",
          { class: "row-between" },
          h("div", { class: "actions" }, save, runOne, onReset && step.state && step.state !== "pending" && h("button", { class: "small", onclick: () => onReset(step.id).catch((e) => toast(e.message, "bad")) }, "Mark pending")),
          h("button", { class: "small danger", onclick: remove }, "Remove step")
        )
      )
    );
    list.append(card);
  });
  return list;
}

// "Fill body from spec" for one step, plus the spec's field list.
// Put {{variable}} into spec fields whose names match a variable, e.g. a
// "website" field gets {{company_website}}. Ambiguous names are left alone.
function linkVariables(value, variables, linked) {
  const names = Object.keys(variables || {});
  const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const find = (key) => {
    const exact = names.filter((n) => norm(n) === norm(key));
    if (exact.length === 1) return exact[0];
    const suffix = names.filter((n) => norm(n).endsWith(norm(key)) && norm(key).length > 3);
    return suffix.length === 1 ? suffix[0] : null;
  };
  if (Array.isArray(value)) return value.map((v) => linkVariables(v, variables, linked));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => {
        if (v !== null && typeof v === "object") return [k, linkVariables(v, variables, linked)];
        const name = find(k);
        if (name && variables[name] !== "" && variables[name] != null) {
          linked.push(`${k} ← {{${name}}}`);
          return [k, `{{${name}}}`];
        }
        return [k, v];
      })
    );
  }
  return value;
}

function specHelper(step, operations, { query, body }, variables) {
  if (!operations?.length) return null;
  const op = matchOperation(step, operations);
  if (!op) return h("div", { class: "hint field" }, "This step's method and path don't match an operation in the loaded API spec.");
  const fill = h("button", { class: "small" }, "Fill body from spec");
  fill.addEventListener("click", () => {
    const current = (body.value || "").trim();
    if (current && current !== "{}" && current !== "null" && !confirm("Replace the current body with the spec's fields?")) return;
    const linked = [];
    if (op.body) body.value = pretty(linkVariables(op.body.template ?? {}, variables, linked));
    const queryParams = op.parameters.filter((p) => p.in === "query");
    if (queryParams.length && !query.value.trim()) {
      query.value = pretty(Object.fromEntries(queryParams.map((p) => [p.name, p.example ?? ""])));
    }
    toast(linked.length ? `Filled from the spec, using your variables for: ${linked.join(", ")}. Check the rest, then press Save step.` : "Filled from the spec. Edit the values, then press Save step.");
  });
  const fields = op.body?.fields || [];
  const queryParams = op.parameters.filter((p) => p.in === "query");
  return h(
    "div",
    { class: "field" },
    h("div", { class: "inline", style: "flex-wrap:wrap" }, fill, h("span", { class: "hint", style: "margin:0" }, `Matches “${op.summary || op.path}” in the API spec.`)),
    (fields.length > 0 || queryParams.length > 0) &&
      h(
        "details",
        { style: "margin-top:8px" },
        h("summary", { class: "small-text" }, `Fields Lead Assist expects (${fields.length + queryParams.length})`),
        h(
          "table",
          { class: "fields-table" },
          h("tbody", {}, [
            ...queryParams.map((p) => h("tr", {}, h("td", { class: "mono" }, `?${p.name}`, p.required && h("span", { class: "req" }, " *")), h("td", { class: "muted" }, p.type), h("td", { class: "small-text" }, p.description))),
            ...fields.map((f) => h("tr", {}, h("td", { class: "mono" }, f.name, f.required && h("span", { class: "req" }, " *")), h("td", { class: "muted" }, f.type), h("td", { class: "small-text" }, f.description, f.enum && h("div", { class: "muted" }, `One of: ${f.enum.join(", ")}`)))),
          ])
        )
      )
  );
}

// ---------- API explorer ----------
let specCache = null;
async function loadSpec(force) {
  if (!specCache || force) specCache = await api("GET", "/api/spec");
  return specCache;
}

async function viewExplorer() {
  const params = new URLSearchParams(location.search);
  const addTo = params.get("addTo");
  const [spec, setups, templates] = await Promise.all([loadSpec(true), api("GET", "/api/setups"), api("GET", "/api/templates")]);
  const wrap = h("div", {});
  const addToSetup = addTo && setups.find((s) => s.id === addTo);

  wrap.append(
    h(
      "div",
      { class: "page-head" },
      h(
        "div",
        {},
        h("h1", {}, "API Explorer"),
        h("div", { class: "sub" }, spec.info.loaded ? `${spec.info.title} ${spec.info.version ? "v" + spec.info.version : ""} — ${spec.operations.length} operations. Try any call, or add it to a setup.` : "Every Lead Assist API operation, as a form.")
      ),
      h("div", { class: "actions" }, spec.info.loaded && h("button", { onclick: () => specDialog() }, "Update spec"))
    )
  );
  if (addToSetup) {
    wrap.append(h("div", { class: "callout info" }, "Adding steps to ", h("a", { href: `/setups/${addToSetup.id}` }, addToSetup.title), ". Pick an operation, fill it in, then press “Add to setup”."));
  }

  if (!spec.info.loaded) {
    wrap.append(specLoader(() => render()));
    wrap.append(h("div", { class: "panel" }, h("h2", {}, "Manual request"), h("p", { class: "muted" }, "You can still send any request by hand while the spec isn't loaded."), operationForm(null, { setups, templates, addTo })));
    return wrap;
  }

  const search = h("input", { type: "search", placeholder: "Filter operations…" });
  const listBox = h("div", {});
  const formBox = h("div", { class: "panel" });
  let selected = null;

  const groups = {};
  for (const op of spec.operations) (groups[op.tag] ||= []).push(op);

  const select = (op) => {
    selected = op;
    listBox.querySelectorAll(".op-item").forEach((el) => el.classList.toggle("active", el.dataset.id === op?.id));
    formBox.replaceChildren(operationForm(op, { setups, templates, addTo }));
  };

  const drawList = () => {
    const q = search.value.trim().toLowerCase();
    listBox.replaceChildren(
      ...Object.entries(groups).map(([tag, ops]) => {
        const shown = ops.filter((op) => !q || `${op.method} ${op.path} ${op.summary} ${op.tag} ${op.operationId}`.toLowerCase().includes(q));
        if (!shown.length) return document.createTextNode("");
        return h(
          "div",
          { class: "op-group" },
          h("h3", {}, tag),
          shown.map((op) => h("div", { class: `op-item ${selected?.id === op.id ? "active" : ""}`, "data-id": op.id, onclick: () => select(op), title: op.summary }, methodTag(op.method), h("div", { class: "op-text" }, h("div", { class: "op-path" }, op.path), op.summary && h("div", { class: "op-sum" }, op.summary))))
        );
      })
    );
  };
  search.addEventListener("input", drawList);
  drawList();

  const manual = h("button", { class: "small", onclick: () => select(null) }, "Manual request");
  wrap.append(h("div", { class: "explorer" }, h("div", { class: "panel flush op-list" }, h("div", { style: "padding:10px", class: "inline" }, search, manual), listBox), formBox));
  const first = params.get("op") ? spec.operations.find((o) => o.id === params.get("op")) : null;
  select(first || spec.operations[0]);
  return wrap;
}

function specLoader(onLoaded) {
  const urlInput = h("input", { type: "url", placeholder: "Leave empty to try the usual leadassist.ai spec URLs" });
  const download = h("button", { class: "primary" }, "Download spec");
  download.addEventListener("click", () =>
    busy(download, async () => {
      const info = await api("POST", "/api/spec/download", { url: urlInput.value.trim() || undefined });
      toast(`Loaded ${info.operationCount} operations from ${info.downloadedFrom}.`, "ok");
      specCache = null;
      modal.open && modal.close();
      onLoaded();
    })
  );
  const file = h("input", { type: "file", accept: ".json,application/json" });
  file.addEventListener("change", async () => {
    const f = file.files[0];
    if (!f) return;
    try {
      const doc = JSON.parse(await f.text());
      const info = await api("POST", "/api/spec/upload", doc);
      toast(`Loaded ${info.operationCount} operations.`, "ok");
      specCache = null;
      modal.open && modal.close();
      onLoaded();
    } catch (err) {
      toast(err.message, "bad");
    }
  });
  return h(
    "div",
    { class: "panel" },
    h("h2", {}, "Load the Lead Assist API spec"),
    h("p", {}, "The explorer builds a form for every operation in the Lead Assist API documentation (", h("a", { href: "https://leadassist.ai/api/documentation", target: "_blank", rel: "noopener" }, "leadassist.ai/api/documentation"), "). Download it once; it's saved in spec/openapi.json."),
    h("div", { class: "field" }, h("label", {}, "Spec URL"), h("div", { class: "inline" }, urlInput, download)),
    h("div", { class: "field" }, h("label", {}, "…or upload the JSON file"), file, h("div", { class: "hint" }, "On the documentation page, open the JSON link under the title and save it (Ctrl/Cmd+S)."))
  );
}

function specDialog() {
  openModal("Update API spec", specLoader(() => render()), null);
}

// The form for one operation (or a blank manual request when op is null).
function operationForm(op, { setups, templates, addTo }) {
  const box = h("div", {});
  const inputs = {};
  const method = h("select", { style: "width:110px" }, ["GET", "POST", "PUT", "PATCH", "DELETE"].map((m) => h("option", { value: m, selected: op ? m === op.method : m === "GET" }, m)));
  const pathInput = h("input", { type: "text", class: "mono", value: op ? op.path : "/", placeholder: "/users" });
  if (op) method.disabled = true;

  const params = op?.parameters || [];
  const paramRows = params
    .filter((p) => p.in !== "header")
    .map((p) => {
      const input = p.enum
        ? h("select", {}, h("option", { value: "" }, ""), p.enum.map((v) => h("option", { value: v }, v)))
        : h("input", { type: "text", placeholder: p.example != null ? String(p.example) : p.type });
      inputs[`${p.in}:${p.name}`] = input;
      return h("tr", {}, h("td", { class: "mono" }, p.name, p.required && h("span", { class: "req" }, " *")), h("td", { class: "muted" }, p.in), h("td", { style: "width:45%" }, input), h("td", { class: "muted small-text" }, p.description));
    });

  const hasBody = op ? Boolean(op.body) : true;
  const bodyArea = h("textarea", { style: "min-height:220px" }, op?.body ? pretty(maskPasswords(op.body.template ?? {})) : "");

  const responseBox = h("div", {});

  const build = () => {
    let path = op ? op.path : pathInput.value.trim();
    const query = {};
    for (const p of params) {
      const el = inputs[`${p.in}:${p.name}`];
      if (!el) continue;
      const v = el.value.trim();
      if (p.in === "path") {
        if (!v && p.required) throw new Error(`Fill in the path parameter "${p.name}".`);
        // Keep {{placeholders}} as-is so they can be filled per setup.
        path = path.replace(`{${p.name}}`, v.includes("{{") ? v : encodeURIComponent(v));
      } else if (p.in === "query" && v) {
        query[p.name] = v;
      }
    }
    return {
      method: op ? op.method : method.value,
      path,
      query,
      body: hasBody && !["GET", "DELETE"].includes(op ? op.method : method.value) ? parseJsonField(bodyArea.value, "Body") : null,
      label: op ? op.summary || `${op.method} ${op.path}` : `${method.value} ${pathInput.value.trim()}`,
      operationId: op?.operationId || "",
    };
  };

  const sendBtn = h("button", { class: "primary" }, "Send now");
  sendBtn.addEventListener("click", () =>
    busy(sendBtn, async () => {
      const req = build();
      if (JSON.stringify(req).includes("{{")) throw new Error("This request still has {{placeholders}}. Those only work inside a setup — add it to a setup instead, or type real values.");
      if (req.method !== "GET" && !confirm(`Send ${req.method} ${req.path} to Lead Assist now? This changes live data.`)) return;
      const res = await api("POST", "/api/call", req);
      // A password typed here was sent; the page keeps ***** instead.
      if (req.body && /pass(word|wd)/i.test(bodyArea.value)) bodyArea.value = pretty(maskPasswords(req.body));
      responseBox.replaceChildren(
        h("h3", {}, "Response ", h("span", { class: `badge ${res.ok ? "succeeded" : "failed"}` }, res.status || "error"), h("span", { class: "muted small-text" }, ` ${res.durationMs} ms · ${res.url}`)),
        res.error && h("div", { class: "callout bad small-text" }, res.error),
        h("div", { class: "result-box" }, h("pre", {}, res.data == null ? "(empty)" : pretty(res.data)))
      );
    })
  );

  const target = h(
    "select",
    { style: "width:auto;max-width:260px" },
    h("optgroup", { label: "Setups" }, setups.filter((s) => s.status !== "completed").map((s) => h("option", { value: `setup:${s.id}`, selected: s.id === addTo }, s.title))),
    h("optgroup", { label: "Templates" }, templates.map((t) => h("option", { value: `tpl:${t.id}` }, t.name)))
  );
  const addBtn = h("button", {}, "Add to");
  addBtn.addEventListener("click", () =>
    busy(addBtn, async () => {
      if (!target.value) throw new Error("Create a setup or template first.");
      const step = build();
      const [kind, id] = target.value.split(":");
      if (kind === "setup") {
        await api("POST", `/api/setups/${id}/steps`, { steps: [step] });
        toast("Step added to the setup.", "ok");
        if (id === addTo) navigate(`/setups/${id}`);
      } else {
        const tpl = templates.find((t) => t.id === id);
        await api("PUT", `/api/templates/${id}`, { ...tpl, steps: [...tpl.steps, step] });
        tpl.steps.push(step);
        toast(`Step added to template "${tpl.name}".`, "ok");
      }
    })
  );

  box.append(
    op
      ? h("div", { class: "field" }, h("div", { class: "inline", style: "flex-wrap:wrap" }, methodTag(op.method), h("code", { style: "font-size:14px" }, op.path), op.deprecated && h("span", { class: "badge failed" }, "deprecated")), op.summary && h("h2", { style: "margin-top:10px" }, op.summary), op.description && h("p", { class: "muted", style: "white-space:pre-wrap" }, op.description))
      : h("div", { class: "field" }, h("label", {}, "Request"), h("div", { class: "inline" }, method, pathInput), h("div", { class: "hint" }, "Path relative to the API base URL in Settings.")),
    paramRows.length > 0 && h("div", { class: "field" }, h("label", {}, "Parameters"), h("table", { class: "fields-table" }, h("tbody", {}, paramRows)), h("div", { class: "hint" }, "In a setup you can type {{variable}} instead of a value.")),
    hasBody &&
      h(
        "div",
        { class: "field" },
        h("label", {}, "Body (JSON)", op?.body?.required && h("span", { class: "req" }, " *")),
        bodyArea,
        /pass(word|wd)/i.test(bodyArea.value) &&
          h("div", { class: "hint" }, `Passwords are never kept or shown: leave it as ${PASSWORD_MASK} and it's sent as the email followed by 123$. A password you type is sent once, then hidden.`),
        op?.body?.fields?.length > 0 &&
          h(
            "details",
            { style: "margin-top:8px" },
            h("summary", { class: "small-text" }, `Body fields (${op.body.fields.length})`),
            h("table", { class: "fields-table" }, h("thead", {}, h("tr", {}, h("th", {}, "Field"), h("th", {}, "Type"), h("th", {}, "Notes"))), h("tbody", {}, op.body.fields.map((f) => h("tr", {}, h("td", { class: "mono" }, f.name, f.required && h("span", { class: "req" }, " *")), h("td", { class: "muted" }, f.type), h("td", { class: "small-text" }, f.description, f.enum && h("div", { class: "muted" }, `One of: ${f.enum.join(", ")}`))))))
          )
      ),
    h("div", { class: "row-between" }, sendBtn, h("div", { class: "inline" }, addBtn, target)),
    h("div", { class: "spacer" }),
    responseBox
  );
  return box;
}

// ---------- templates ----------
async function viewTemplates() {
  const templates = await api("GET", "/api/templates");
  const create = h("button", { class: "primary" }, "New template");
  create.addEventListener("click", () =>
    busy(create, async () => {
      const name = prompt("Template name");
      if (!name) return;
      const tpl = await api("POST", "/api/templates", { name, steps: [], variables: {} });
      navigate(`/templates/${tpl.id}`);
    })
  );
  return h(
    "div",
    {},
    h("div", { class: "page-head" }, h("div", {}, h("h1", {}, "Templates"), h("div", { class: "sub" }, "Reusable step lists for common setups. n8n can name one in its payload (\"template\": \"…\").")), create),
    h(
      "div",
      { class: "panel flush" },
      templates.length
        ? h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, "Name"), h("th", {}, "Steps"), h("th", {}, "Variables"), h("th", {}, "Updated"))), h("tbody", {}, templates.map((t) => h("tr", { class: "clickable", onclick: () => navigate(`/templates/${t.id}`) }, h("td", {}, h("div", {}, t.name), h("div", { class: "muted small-text" }, t.description)), h("td", {}, t.steps.length), h("td", { class: "mono small-text" }, Object.keys(t.variables || {}).join(", ") || "—"), h("td", { class: "muted" }, ago(t.updatedAt))))))
        : h("div", { class: "empty" }, "No templates yet.")
    )
  );
}

async function viewTemplate(id) {
  const [templates, spec] = await Promise.all([api("GET", "/api/templates"), loadSpec()]);
  const tpl = templates.find((t) => t.id === id);
  if (!tpl) throw new Error("Template not found.");
  const name = h("input", { type: "text", value: tpl.name });
  const description = h("input", { type: "text", value: tpl.description || "" });
  const variables = h("input", { type: "text", class: "mono", value: Object.keys(tpl.variables || {}).join(", ") });

  const saveMeta = h("button", { class: "primary" }, "Save");
  saveMeta.addEventListener("click", () =>
    busy(saveMeta, async () => {
      const vars = Object.fromEntries(variables.value.split(",").map((v) => v.trim()).filter(Boolean).map((v) => [v, tpl.variables?.[v] ?? ""]));
      await api("PUT", `/api/templates/${id}`, { ...tpl, name: name.value.trim() || tpl.name, description: description.value, variables: vars });
      toast("Template saved.", "ok");
      render();
    })
  );
  const useBtn = h("button", {}, "New setup from this");
  useBtn.addEventListener("click", () =>
    busy(useBtn, async () => {
      const setup = await api("POST", "/api/setups", { title: `${tpl.name} — new`, templateId: id });
      navigate(`/setups/${setup.id}`);
    })
  );
  const del = h("button", { class: "danger" }, "Delete");
  del.addEventListener("click", () =>
    busy(del, async () => {
      if (!confirm(`Delete template "${tpl.name}"?`)) return;
      await api("DELETE", `/api/templates/${id}`, {});
      navigate("/templates");
    })
  );
  const saveSteps = async (steps) => {
    await api("PUT", `/api/templates/${id}`, { ...tpl, steps });
    render();
  };

  return h(
    "div",
    {},
    h("div", { class: "page-head" }, h("div", {}, h("div", { class: "small-text" }, h("a", { href: "/templates" }, "← Templates")), h("h1", {}, tpl.name)), h("div", { class: "actions" }, del, useBtn)),
    h(
      "div",
      { class: "grid-side" },
      h(
        "div",
        { class: "panel" },
        h("div", { class: "row-between", style: "margin-bottom:12px" }, h("h2", { style: "margin:0" }, `Steps (${tpl.steps.length})`), h("div", { class: "actions" }, h("a", { class: "btn", href: "/explorer" }, "Add from API Explorer"), h("button", { onclick: () => saveSteps([...tpl.steps, { label: "New step", method: "POST", path: "/", body: {} }]) }, "Blank step"))),
        tpl.steps.some((s) => s.needsReview && !s.disabled) && reviewCallout(tpl.steps.filter((s) => s.needsReview && !s.disabled).length, spec.info.loaded, true),
        tpl.steps.length ? stepsEditor(tpl.steps, { operations: spec.operations, onSave: saveSteps }) : h("div", { class: "empty" }, "No steps yet.")
      ),
      h(
        "div",
        { class: "panel" },
        h("h2", {}, "Details"),
        h("div", { class: "field" }, h("label", {}, "Name"), name, h("div", { class: "hint" }, "n8n refers to templates by this name.")),
        h("div", { class: "field" }, h("label", {}, "Description"), description),
        h("div", { class: "field" }, h("label", {}, "Variables"), variables, h("div", { class: "hint" }, "Comma-separated. Each new setup gets these as blanks to fill in.")),
        saveMeta
      )
    )
  );
}

// ---------- activity ----------
async function viewActivity() {
  const activity = await api("GET", "/api/activity");
  return h(
    "div",
    {},
    h("div", { class: "page-head" }, h("h1", {}, "Activity")),
    h(
      "div",
      { class: "panel flush" },
      activity.length
        ? h("table", {}, h("tbody", {}, activity.map((a) => h("tr", {}, h("td", { class: "muted", style: "width:190px" }, fmtTime(a.at)), h("td", { style: a.level === "error" ? "color:var(--bad)" : "" }, a.setupId ? h("a", { href: `/setups/${a.setupId}` }, a.message) : a.message)))))
        : h("div", { class: "empty" }, "No activity yet.")
    )
  );
}

// ---------- settings ----------
async function viewSettings() {
  const [s, status] = await Promise.all([api("GET", "/api/settings"), api("GET", "/api/status")]);
  const f = {
    apiBaseUrl: h("input", { type: "url", value: s.apiBaseUrl }),
    identityToken: h("input", { type: "password", disabled: s.identityTokenFromEnv, placeholder: s.identityTokenFromEnv ? "Set on the server (LEADASSIST_TOKEN)" : s.identityTokenSet ? "•••••••• (saved — type to replace)" : "Paste your token", autocomplete: "off" }),
    testPath: h("input", { type: "text", class: "mono", value: s.testPath }),
    usersApiBaseUrl: h("input", { type: "url", value: s.usersApiBaseUrl }),
    usersToken: h("input", { type: "password", disabled: s.usersTokenFromEnv, placeholder: s.usersTokenFromEnv ? "Set on the server (USERS_API_TOKEN)" : s.usersTokenSet ? "•••••••• (saved — type to replace)" : "Leave empty to use the identity token", autocomplete: "off" }),
    specUrls: h("textarea", { style: "min-height:70px" }, (s.specUrls || []).join("\n")),
    webhookSecret: h("input", { type: "password", disabled: s.webhookSecretFromEnv, placeholder: s.webhookSecretFromEnv ? "Set on the server (LEADASSIST_WEBHOOK_SECRET)" : s.webhookSecretSet ? "•••••••• (saved — type to replace)" : "Choose a long random string", autocomplete: "off" }),
    n8nCallbackUrl: h("input", { type: "url", value: s.n8nCallbackUrl, placeholder: "https://your-n8n/webhook/leadassist-result" }),
    n8nCallbackMethod: h("select", {}, ["GET", "POST"].map((m) => h("option", { value: m, selected: (s.n8nCallbackMethod || "GET") === m }, m === "GET" ? "GET: ping with ?ticket=<issue key>" : "POST: ?ticket=<issue key>, plus the full result as JSON"))),
    autoRun: h("input", { type: "checkbox", checked: s.autoRun }),
    jiraBrowseUrl: h("input", { type: "url", value: s.jiraBrowseUrl, placeholder: "https://yourcompany.atlassian.net/browse/" }),
    jiraItemsUrl: h("input", { type: "password", disabled: s.jiraItemsUrlFromEnv, placeholder: s.jiraItemsUrlFromEnv ? "Set on the server (JIRA_ITEMS_URL)" : s.jiraItemsUrlSet ? "•••••••• (saved — type to replace)" : "https://your-n8n/webhook/…", autocomplete: "off" }),
    jiraTasksUrl: h("input", { type: "password", disabled: s.jiraTasksUrlFromEnv, placeholder: s.jiraTasksUrlFromEnv ? "Set on the server (JIRA_TASKS_URL)" : s.jiraTasksUrlSet ? "•••••••• (saved — type to replace)" : "https://your-n8n/webhook/…", autocomplete: "off" }),
    jiraTasksCallbackUrl: h("input", { type: "url", value: s.jiraTasksCallbackUrl || "", placeholder: "Empty = the completion webhook URL" }),
  };

  const save = h("button", { class: "primary", disabled: !isAdmin(), title: isAdmin() ? null : "Only admins can change settings" }, "Save settings");
  save.addEventListener("click", () =>
    busy(save, async () => {
      const body = Object.fromEntries(Object.entries(f).map(([k, el]) => [k, el.type === "checkbox" ? el.checked : el.value.trim()]));
      await api("PUT", "/api/settings", body);
      toast("Settings saved.", "ok");
      render();
    })
  );
  const testResult = h("div", {});
  const test = h("button", {}, "Test connection");
  test.addEventListener("click", () =>
    busy(test, async () => {
      const r = await api("POST", "/api/settings/test", {});
      toast(r.ok ? "Connected to Lead Assist." : "Connection failed — details are under Lead Assist API.", r.ok ? "ok" : "bad");
      const ps = `try { $r = Invoke-WebRequest -UseBasicParsing -Uri "${r.sent?.url || ""}" -Headers @{ "${r.sent?.header || "X-Conversion-Identity-Token"}" = "PASTE-YOUR-TOKEN"; "Accept" = "application/json" } -MaximumRedirection 0 -ErrorAction Stop; "Status: $($r.StatusCode)"; "Location: $($r.Headers.Location)"; $r.Content } catch { $e = $_.Exception.Response; if ($e) { "Status: $([int]$e.StatusCode)"; "Location: $($e.Headers['Location'])" } else { $_.Exception.Message } }`;
      const copy = h("button", { class: "small" }, "Copy");
      copy.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(ps);
          toast("Command copied.", "ok");
        } catch {
          toast("Select the command and press Ctrl+C.");
        }
      });
      testResult.replaceChildren(
        h(
          "div",
          { class: `callout ${r.ok ? "info" : "bad"} small-text` },
          h("strong", {}, r.ok ? "Connected. " : "Not connected. "),
          r.message,
          r.sent &&
            h(
              "table",
              { class: "fields-table", style: "margin-top:8px" },
              h("tbody", {}, h("tr", {}, h("td", {}, "Request"), h("td", { class: "mono" }, `GET ${r.sent.url}`)), h("tr", {}, h("td", {}, "Token header"), h("td", { class: "mono" }, `${r.sent.header} (no Authorization header)`)), h("tr", {}, h("td", {}, "Token sent"), h("td", { class: "mono" }, r.sent.token)))
            ),
          !r.ok &&
            (r.status === 401 || (r.status >= 300 && r.status < 400)) &&
            h(
              "div",
              { style: "margin-top:8px" },
              h("div", {}, "To make the same request outside this app, run this in PowerShell with your token pasted in. It shows the status, any redirect address and the answer. If it fails the same way, compare its URL with the one that works in n8n or Postman:"),
              h("div", { class: "inline", style: "margin-top:6px;align-items:flex-start" }, h("pre", { class: "result-box", style: "flex:1" }, ps), copy)
            )
        )
      );
    })
  );
  const testTicket = h("input", { type: "text", class: "mono", placeholder: "Ticket, e.g. PO-700", style: "text-transform:uppercase;max-width:200px" });
  const testLoginOut = h("div", {});
  const testLogin = h("button", { class: "small", disabled: !isAdmin() }, "Send test");
  testLogin.addEventListener("click", () =>
    busy(testLogin, async () => {
      const url = f.jiraTasksCallbackUrl.value.trim() || f.n8nCallbackUrl.value.trim();
      const r = await api("POST", "/api/jira/tasks/test-login", { url, method: f.n8nCallbackMethod.value, ticket: testTicket.value.trim() });
      testLoginOut.replaceChildren(
        h("div", { class: `callout ${r.ok ? "ok" : "bad"} small-text`, style: "margin:8px 0 0" }, r.ok ? `Sent: n8n answered HTTP ${r.status}.` : r.error),
        r.url && h("div", { class: "result-box" }, h("pre", {}, `${r.method} ${r.url}${r.payload ? `\n\n${pretty(r.payload)}` : ""}`))
      );
    })
  );
  const genSecret = h("button", { class: "small", hidden: s.webhookSecretFromEnv }, "Generate");
  genSecret.addEventListener("click", () => {
    const bytes = crypto.getRandomValues(new Uint8Array(24));
    f.webhookSecret.type = "text";
    f.webhookSecret.value = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
    toast("Secret generated — save settings, then copy it into n8n.");
  });

  const webhookUrl = `${location.origin}/webhooks/n8n`;
  const sample = {
    jira: { key: "OPS-1234", summary: "New account: Acme Trucking", url: "https://yourcompany.atlassian.net/browse/OPS-1234" },
    template: "Standard client statuses",
    variables: { client_id: 298 },
    steps: [{ label: "Create admin user", method: "POST", path: "/users", body: { name: "Ann Lee", email: "ann@acme.com", role: "admin" } }],
    auto_run: false,
  };

  return h(
    "div",
    {},
    !isAdmin() && h("div", { class: "callout info" }, "Only admins can change settings."),
    h("div", { class: "page-head" }, h("div", {}, h("h1", {}, "Settings"), h("div", { class: "sub" }, "Saved to config.local.json on the machine running the app (never in GitHub). A token set on the server, such as in Render's environment settings, takes priority.")), h("div", { class: "actions" }, test, save)),
    h(
      "div",
      { class: "grid-2" },
      h(
        "div",
        {},
        h(
          "div",
          { class: "panel" },
          h("h2", {}, "Lead Assist API"),
          h("div", { class: "field" }, h("label", {}, "API base URL"), f.apiBaseUrl, h("div", { class: "hint" }, "Paths from the spec are added to this.")),
          h("div", { class: "field" }, h("label", {}, "Identity token"), h("div", { class: "inline" }, f.identityToken, s.identityTokenSet && !s.identityTokenFromEnv && h("button", { class: "small danger", onclick: async () => { await api("DELETE", "/api/settings/secret/identityToken", {}); render(); } }, "Remove")), h("div", { class: "hint" }, "Passport personal access token from the ConversionIA Identity Server (service account with the super-admin role). Paste just the token; a “Bearer ” prefix or quotes are removed automatically.")),
          h("div", { class: "field" }, h("label", {}, "Token header"), h("div", { class: "mono" }, s.authHeader), h("div", { class: "hint" }, "Fixed: Lead Assist reads the token from this header, not Authorization: Bearer. The app never sends an Authorization header.")),
          h("div", { class: "field" }, h("label", {}, "Test connection path"), f.testPath),
          testResult
        ),
        h(
          "div",
          { class: "panel" },
          h("h2", {}, "Users API"),
          h("p", { class: "muted small-text" }, "Create user steps go here (ConversionIA admin), not to Lead Assist."),
          h("div", { class: "field" }, h("label", {}, "Users API base URL"), f.usersApiBaseUrl),
          h("div", { class: "field" }, h("label", {}, "Users API token"), h("div", { class: "inline" }, f.usersToken, s.usersTokenSet && !s.usersTokenFromEnv && h("button", { class: "small danger", onclick: async () => { await api("DELETE", "/api/settings/secret/usersToken", {}); render(); } }, "Remove")), h("div", { class: "hint" }, "Sent as Authorization: Bearer <token>. Leave it empty to send the Lead Assist identity token. On Render, set USERS_API_TOKEN instead.")),
        ),
        h(
          "div",
          { class: "panel" },
          h("h2", {}, "API spec"),
          status.spec.loaded ? h("p", {}, `Loaded: ${status.spec.title} ${status.spec.version || ""} — ${status.spec.operationCount} operations, in ${status.spec.file}.`) : h("p", { class: "muted" }, "Not loaded yet."),
          h("div", { class: "field" }, h("label", {}, "Spec URLs to try"), f.specUrls, h("div", { class: "hint" }, "One per line, tried in order by “Download spec”.")),
          h("button", { onclick: () => specDialog() }, status.spec.loaded ? "Update spec" : "Load spec")
        ),
        isAdmin() && backupPanel()
      ),
      h(
        "div",
        {},
        h(
          "div",
          { class: "panel" },
          h("h2", {}, "n8n"),
          h("div", { class: "field" }, h("label", {}, "Webhook URL for n8n to call"), h("code", {}, webhookUrl), h("div", { class: "hint" }, "In n8n, add an HTTP Request node: POST, JSON body, header X-Webhook-Secret. If n8n runs in the cloud it can't reach localhost: deploy the app (e.g. on Render) or use a tunnel, as the README explains.")),
          h("div", { class: "field" }, h("label", {}, "Webhook secret"), h("div", { class: "inline" }, f.webhookSecret, genSecret), h("div", { class: "hint" }, "n8n must send this in the X-Webhook-Secret header. Leave unset only while testing.")),
          h("div", { class: "field" }, h("label", {}, "Completion webhook URL (n8n)"), f.n8nCallbackUrl, h("div", { class: "hint" }, "When a setup's last step completes, the app calls this URL with the setup's Jira issue key added, e.g. …?ticket=PO-687. Paste the URL without ?ticket. n8n “webhook-test” URLs only answer while the workflow is listening for a test event; use the production “webhook” URL day to day.")),
          h("div", { class: "field" }, h("label", {}, "Request"), f.n8nCallbackMethod, h("div", { class: "hint" }, "Match the HTTP Method on the n8n Webhook node (GET by default).")),
          h("label", { class: "checkbox field" }, f.autoRun, "Run setups as soon as n8n sends them (no review)"),
          h("div", { class: "field" }, h("label", {}, "Jira Lead Assist Setup webhook URL"), h("div", { class: "inline" }, f.jiraItemsUrl, s.jiraItemsUrlSet && !s.jiraItemsUrlFromEnv && h("button", { class: "small danger", onclick: async () => { await api("DELETE", "/api/settings/secret/jiraItemsUrl", {}); render(); } }, "Remove")), h("div", { class: "hint" }, "The n8n webhook the Jira Lead Assist Setup page calls (GET). It should answer with the open Jira issues as JSON. Kept like a secret, since anyone with it can read those issues.")),
          h("div", { class: "field" }, h("label", {}, "Jira tasks webhook URL"), h("div", { class: "inline" }, f.jiraTasksUrl, s.jiraTasksUrlSet && !s.jiraTasksUrlFromEnv && h("button", { class: "small danger", onclick: async () => { await api("DELETE", "/api/settings/secret/jiraTasksUrl", {}); render(); } }, "Remove")), h("div", { class: "hint" }, "The n8n webhook the Jira Tasks page calls (GET): Jira tickets that aren't a client setup, such as adding a user. Kept like a secret.")),
          h("div", { class: "field" }, h("label", {}, "Jira tasks result webhook URL (optional)"), f.jiraTasksCallbackUrl, h("div", { class: "hint" }, "After Add user, the app sends the login here (?ticket=<key>, with summary \"User Name - … / Password - …\") so n8n can put it on the ticket. Uses the Request method above. Empty = the completion webhook URL.")),
          h("div", { class: "field" }, h("label", {}, "Test the Jira tasks result webhook"), h("div", { class: "inline" }, testTicket, testLogin), testLoginOut, h("div", { class: "hint" }, "Sends a made-up login (test.user@example.com) to the URL above (or the completion URL) with the Request method above, without saving. Nothing is created. To use an n8n webhook-test URL, press Listen for test event in n8n first. Use a real ticket key to try the Jira comment node.")),
          h("div", { class: "field" }, h("label", {}, "Jira browse URL (optional)"), f.jiraBrowseUrl, h("div", { class: "hint" }, "Turns Jira keys into links when n8n doesn't send a URL."))
        ),
        h(
          "div",
          { class: "panel" },
          h("h2", {}, "Example payload from n8n"),
          h("div", { class: "result-box" }, h("pre", {}, pretty(sample))),
          h("p", { class: "hint" }, "All fields are optional. You can also send the raw Jira issue as \"issue\" and the app reads its key, summary, description and custom fields.")
        )
      )
    )
  );
}


// ---------- users ----------
function randomPassword() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  return [...crypto.getRandomValues(new Uint8Array(16))].map((b) => chars[b % chars.length]).join("");
}

// A password box with a Generate button (shows the generated password so it
// can be copied and passed on).
function passwordInput(placeholder) {
  const input = h("input", { type: "password", autocomplete: "new-password", placeholder, minlength: 10 });
  const gen = h("button", { type: "button", class: "small" }, "Generate");
  gen.addEventListener("click", () => {
    input.type = "text";
    input.value = randomPassword();
    input.select();
  });
  return { input, row: h("div", { class: "inline" }, input, gen) };
}

// After adding a user with a generated password: show it once, to copy.
function showPassword(email, password) {
  const box = h("input", { type: "text", class: "mono", value: password, readonly: true });
  const copy = h("button", { class: "primary" }, "Copy password");
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(password);
      toast("Password copied.", "ok");
    } catch {
      box.select();
      toast("Press Ctrl+C to copy.");
    }
  });
  openModal(
    "User added",
    [
      h("p", {}, `Send ${email} the address of this app (${location.origin}) and this password. It isn't shown again; they can change it under My account.`),
      box,
    ],
    copy
  );
}

function userDialog(user, onDone) {
  const isNew = !user;
  const first = isNew && !authOn;
  const name = h("input", { type: "text", value: user?.name || "", autocomplete: "off" });
  const email = h("input", { type: "email", value: user?.email || "", autocomplete: "off" });
  const role = h("select", { disabled: first }, h("option", { value: "member", selected: user?.role !== "admin" && !first }, "Member: runs setups, edits templates"), h("option", { value: "admin", selected: user?.role === "admin" || first }, "Admin: also manages users and settings"));
  const pw = passwordInput(isNew ? "At least 10 characters" : "Leave blank to keep the current password");
  const save = h("button", { class: "primary" }, isNew ? "Add user" : "Save");
  save.addEventListener("click", () =>
    busy(save, async () => {
      const body = { name: name.value.trim(), email: email.value.trim(), role: role.value };
      if (pw.input.value) body.password = pw.input.value;
      if (isNew && !body.password) throw new Error("Choose a password (or press Generate).");
      if (isNew) {
        const r = await api("POST", "/api/users", body);
        modal.close();
        if (r.first) {
          toast("User added. Sign-in is now on: sign in with that email and password.", "ok");
          setTimeout(() => (location.href = "/login"), 1200);
          return;
        }
        if (pw.input.type === "text") {
          showPassword(r.user.email, body.password);
        } else {
          toast(`Added ${r.user.email}. Send them the address of this app and their password.`, "ok");
        }
      } else {
        await api("PUT", `/api/users/${user.id}`, body);
        modal.close();
        toast("User saved.", "ok");
      }
      onDone();
    })
  );
  openModal(
    isNew ? "Add a user" : `Edit ${user.name || user.email}`,
    [
      first && h("div", { class: "callout info small-text" }, "This first user is an admin. Once it's added, everyone has to sign in, including on this computer."),
      h("div", { class: "field" }, h("label", {}, "Name"), name),
      h("div", { class: "field" }, h("label", {}, "Email"), email, h("div", { class: "hint" }, "They sign in with this.")),
      h("div", { class: "field" }, h("label", {}, "Role"), role),
      h("div", { class: "field" }, h("label", {}, isNew ? "Password" : "New password"), pw.row, h("div", { class: "hint" }, isNew ? "Pass it on safely; they can change it under My account." : "Setting one signs them out everywhere.")),
    ],
    save
  );
}

async function viewUsers() {
  if (!isAdmin()) return h("div", { class: "callout warn" }, "Only admins can manage users.");
  const users = authOn ? await api("GET", "/api/users") : [];
  const add = h("button", { class: "primary", onclick: () => userDialog(null, render) }, authOn ? "Add user" : "Add the first user");
  const remove = (u) =>
    openModal(
      `Remove ${u.name || u.email}?`,
      h("p", {}, `${u.email} won't be able to sign in any more. Their setups and history stay.`),
      h("button", { class: "danger", onclick: async () => { try { await api("DELETE", `/api/users/${u.id}`, {}); modal.close(); toast("User removed.", "ok"); render(); } catch (err) { toast(err.message, "bad"); } } }, "Remove user")
    );
  return h(
    "div",
    {},
    h("div", { class: "page-head" }, h("div", {}, h("h1", {}, "Users"), h("div", { class: "sub" }, "People who can sign in to this app.")), h("div", { class: "actions" }, add)),
    !authOn &&
      h(
        "div",
        { class: "callout info" },
        h("strong", {}, "No users yet. "),
        "Right now the dashboard opens without a password, but only on this computer (localhost). Add a user to turn on sign-in; after that it works from anywhere (for example on Render), and everyone signs in. On a server you can also create the first admin with the ADMIN_EMAIL and ADMIN_PASSWORD environment variables."
      ),
    authOn &&
      h(
        "div",
        { class: "panel flush" },
        h(
          "table",
          {},
          h("thead", {}, h("tr", {}, h("th", {}, "Name"), h("th", {}, "Email"), h("th", {}, "Role"), h("th", {}, "Last sign-in"), h("th", {}, ""))),
          h(
            "tbody",
            {},
            users.map((u) =>
              h(
                "tr",
                {},
                h("td", {}, u.name, u.id === me.id && h("span", { class: "muted" }, " (you)")),
                h("td", { class: "mono small-text" }, u.email),
                h("td", {}, h("span", { class: `badge ${u.role === "admin" ? "running" : "pending"}` }, u.role)),
                h("td", { class: "muted" }, u.lastLoginAt ? ago(u.lastLoginAt) : "never"),
                h("td", { style: "text-align:right;white-space:nowrap" }, h("button", { class: "small", onclick: () => userDialog(u, render) }, "Edit"), " ", u.id !== me.id && h("button", { class: "small danger", onclick: () => remove(u) }, "Remove"))
              )
            )
          )
        )
      )
  );
}

// ---------- my account ----------
async function viewAccount() {
  if (!authOn) return h("div", { class: "callout info" }, "There are no users yet, so there's no account to change. Add one on the Users page.");
  const name = h("input", { type: "text", value: me.name || "" });
  const saveName = h("button", {}, "Save name");
  saveName.addEventListener("click", () =>
    busy(saveName, async () => {
      await api("PUT", "/api/me", { name: name.value.trim() });
      await loadMe();
      toast("Name saved.", "ok");
    })
  );
  const current = h("input", { type: "password", autocomplete: "current-password" });
  const next = h("input", { type: "password", autocomplete: "new-password", placeholder: "At least 10 characters" });
  const again = h("input", { type: "password", autocomplete: "new-password" });
  const savePw = h("button", { class: "primary" }, "Change password");
  savePw.addEventListener("click", () =>
    busy(savePw, async () => {
      if (!next.value) throw new Error("Enter a new password.");
      if (next.value !== again.value) throw new Error("The new passwords don't match.");
      await api("PUT", "/api/me", { currentPassword: current.value, password: next.value });
      current.value = next.value = again.value = "";
      toast("Password changed. Other sign-ins were signed out.", "ok");
    })
  );
  return h(
    "div",
    {},
    h("div", { class: "page-head" }, h("div", {}, h("h1", {}, "My account"), h("div", { class: "sub" }, `${me.email} · ${me.role}`)), h("div", { class: "actions" }, h("button", { onclick: signOut }, "Sign out"))),
    h(
      "div",
      { class: "grid-2" },
      h("div", { class: "panel" }, h("h2", {}, "Name"), h("div", { class: "field" }, h("label", {}, "Shown in the activity log"), name), saveName),
      h(
        "div",
        { class: "panel" },
        h("h2", {}, "Password"),
        h("div", { class: "field" }, h("label", {}, "Current password"), current),
        h("div", { class: "field" }, h("label", {}, "New password"), next),
        h("div", { class: "field" }, h("label", {}, "New password again"), again),
        savePw
      )
    )
  );
}

// ---------- backup ----------
function backupPanel() {
  const download = h("button", {}, "Download backup");
  download.addEventListener("click", () =>
    busy(download, async () => {
      const data = await api("GET", "/api/backup");
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
      const a = h("a", { href: URL.createObjectURL(blob), download: `leadassist-backup-${new Date().toISOString().slice(0, 10)}.json` });
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    })
  );
  const file = h("input", { type: "file", accept: ".json,application/json", hidden: true });
  const restore = h("button", { class: "danger", onclick: () => file.click() }, "Restore from file…");
  file.addEventListener("change", () => {
    const chosen = file.files[0];
    file.value = "";
    if (!chosen) return;
    openModal(
      "Replace everything with this backup?",
      h("p", {}, `All setups, templates and activity here are replaced with the ones in ${chosen.name}. Users and settings stay as they are.`),
      h("button", { class: "danger", onclick: async (e) => busy(e.currentTarget, async () => {
        let data;
        try { data = JSON.parse(await chosen.text()); } catch { throw new Error("That file isn't valid JSON."); }
        const r = await api("POST", "/api/backup/restore", { data });
        modal.close();
        toast(`Restored ${r.setups} setups and ${r.templates} templates.`, "ok");
        render();
      }) }, "Replace")
    );
  });
  return h(
    "div",
    { class: "panel" },
    h("h2", {}, "Backup"),
    h("p", { class: "small-text" }, "Moves setups, templates and activity between computers or servers, e.g. from your PC to Render. Restore also takes the data\\db.json file from another copy of the app. Users, the token and other settings aren't included."),
    h("div", { class: "inline" }, download, restore, file)
  );
}

// ---------- client forms ----------
async function viewForms() {
  const forms = await api("GET", "/api/forms");
  const search = h("input", { type: "search", placeholder: "Search company, contact or Jira key", style: "max-width:320px" });
  const body = h("tbody", {});
  const remove = (f) =>
    openModal(
      `Delete the form${f.company ? ` for ${f.company}` : ""}?`,
      h("p", {}, "Its answers are deleted and its link stops working. A setup already made from it stays."),
      h("button", { class: "danger", onclick: async (e) => busy(e.currentTarget, async () => { await api("DELETE", `/api/forms/${f.id}`, {}); modal.close(); toast("Form deleted.", "ok"); render(); }) }, "Delete form")
    );
  const rows = () => {
    const q = search.value.trim().toLowerCase();
    const shown = forms.filter((f) => !q || [f.company, f.contact, f.email, f.ticket].join(" ").toLowerCase().includes(q));
    body.replaceChildren(
      ...(shown.length
        ? shown.map((f) =>
            h(
              "tr",
              {},
              h("td", {}, h("div", {}, f.company || h("span", { class: "muted" }, "(no company yet)"), f.type === "lite" && h("span", { class: "badge", style: "margin-left:6px" }, "Lite")), (f.contact || f.email) && h("div", { class: "muted small-text" }, [f.contact, f.email].filter(Boolean).join(" · "))),
              h("td", { class: "mono small-text" }, f.ticket || "—"),
              h("td", {}, h("span", { class: `badge ${f.status === "submitted" ? "completed" : "pending"}` }, f.status === "submitted" ? "Submitted" : "Draft"), f.submittedAt && h("div", { class: "muted small-text" }, ago(f.submittedAt))),
              h("td", {}, f.setupId ? h("a", { href: `/setups/${f.setupId}` }, f.setupTitle || "Setup") : h("span", { class: "muted" }, "—")),
              h("td", { class: "muted" }, ago(f.updatedAt), f.updatedBy && h("div", { class: "small-text" }, f.updatedBy === "client" ? "by the client" : `by ${f.updatedBy}`)),
              h("td", { style: "text-align:right;white-space:nowrap" }, h("a", { class: "btn small", href: f.path, target: "_blank", rel: "noopener" }, "Open"), " ", copyButton(location.origin + f.path), " ", h("button", { class: "small danger", onclick: () => remove(f) }, "Delete"))
            )
          )
        : [h("tr", {}, h("td", { colspan: 6, class: "empty" }, forms.length ? "No forms match." : "No client forms yet. Create a link with “New form link”, or share /form."))])
    );
  };
  search.addEventListener("input", rows);
  rows();
  return h(
    "div",
    {},
    h(
      "div",
      { class: "page-head" },
      h("div", {}, h("h1", {}, "Client forms"), h("div", { class: "sub" }, "Every client setup form and its saved answers. Open one to see or edit it; changes save as you type. Anyone with a form's link can do the same.")),
      h("div", { class: "actions" }, h("button", { class: "primary", onclick: () => shareFormDialog(render) }, "New form link"))
    ),
    h("div", { style: "margin-bottom:12px" }, search),
    h("div", { class: "panel flush" }, h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, "Company"), h("th", {}, "Jira"), h("th", {}, "Status"), h("th", {}, "Setup"), h("th", {}, "Updated"), h("th", {}, ""))), body))
  );
}

// ---------- open Jira items ----------
const JIRA_STATUS = { new: "pending", indeterminate: "running", done: "completed" };
const fmtDate = (d) => (d ? new Date(`${d.slice(0, 10)}T12:00:00`).toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" }) : "");

async function viewJira() {
  const holder = h("div", {}, h("div", { class: "panel muted" }, "Loading Jira Lead Assist Setup items…"));
  const refresh = h("button", {}, "Refresh");
  const search = h("input", { type: "search", placeholder: "Search client, key or summary", style: "max-width:320px" });
  let data = null;

  const jiraTag = (item) => h("span", { class: `badge ${JIRA_STATUS[item.statusCategory] || ""}`, title: item.status }, item.status || "—");
  const keyLink = (key, url) => (url ? h("a", { class: "mono", href: url, target: "_blank", rel: "noopener" }, key, " ↗") : h("span", { class: "mono" }, key));
  const meta = (label, value) => value && h("span", {}, h("span", { class: "muted" }, `${label} `), value);

  const groupCard = (g) => {
    const company = g.client || g.summary.replace(/^Lead Assist Setup Tasks\s+/i, "").replace(/\s+\d{4}-\d{2}-\d{2}$/, "");
    const lite = /quick ?start|lite/i.test(g.requestType);
    const actions = [
      g.setup
        ? h("a", { class: "btn small", href: `/setups/${g.setup.id}` }, "Open setup ", badge(g.setup.status))
        : h("button", { class: "small primary", onclick: () => newSetupDialog({ title: `${company} — ${lite ? "Lite messaging" : "onboarding"}`, jiraKey: g.key, jiraSummary: g.summary, template: lite ? "Lite messaging" : "Client onboarding" }) }, "Start setup"),
      g.form
        ? h("a", { class: "btn small", href: g.form.path, target: "_blank", rel: "noopener" }, g.form.status === "submitted" ? "Client form (submitted)" : "Client form (draft)")
        : h("button", { class: "small", onclick: () => shareFormDialog(null, { ticket: g.key, company, type: lite ? "lite" : "full" }) }, "Share client form"),
    ];
    return h(
      "div",
      { class: "panel flush", style: "margin-bottom:14px" },
      h(
        "div",
        { style: "padding:14px 18px;display:flex;gap:12px;align-items:flex-start;flex-wrap:wrap;border-bottom:1px solid var(--line)" },
        h(
          "div",
          { style: "flex:1;min-width:260px" },
          h("div", { class: "inline", style: "gap:10px;flex-wrap:wrap" }, h("strong", { style: "font-size:16px" }, company || g.summary), keyLink(g.key, g.url), g.epic && jiraTag(g.epic)),
          h(
            "div",
            { class: "small-text", style: "display:flex;gap:16px;flex-wrap:wrap;margin-top:6px" },
            meta("Launch", fmtDate(g.launchDate)),
            meta("Package", g.package),
            meta("Type", g.requestType),
            g.onboarding && h("span", {}, h("span", { class: "muted" }, "Onboarding "), h("span", { class: "mono" }, g.onboarding.key))
          )
        ),
        h("div", { class: "actions" }, actions)
      ),
      g.items.length
        ? h(
            "table",
            {},
            h("tbody", {}, g.items.map((it) => h("tr", {}, h("td", { style: "width:110px" }, keyLink(it.key, it.url)), h("td", {}, it.summary), h("td", {}, jiraTag(it)), h("td", { class: "muted" }, it.assignee || "Unassigned"), h("td", { class: "muted small-text", style: "white-space:nowrap" }, it.dueDate ? `Due ${fmtDate(it.dueDate)}` : ""))))
          )
        : h("div", { class: "muted small-text", style: "padding:10px 18px" }, "No open tasks under this epic.")
    );
  };

  const draw = () => {
    if (!data) return;
    if (!data.configured) {
      holder.replaceChildren(h("div", { class: "callout warn" }, h("strong", {}, "No Jira items webhook yet. "), "Add the n8n webhook URL that returns the open Jira items under ", h("a", { href: "/settings" }, "Settings → n8n"), isAdmin() ? "." : " (ask an admin)."));
      return;
    }
    const q = search.value.trim().toLowerCase();
    const groups = data.groups.filter((g) => !q || JSON.stringify([g.key, g.summary, g.client, g.items.map((i) => [i.key, i.summary, i.assignee])]).toLowerCase().includes(q));
    holder.replaceChildren(
      h("div", { class: "muted small-text", style: "margin-bottom:10px" }, `${data.count} open item${data.count === 1 ? "" : "s"} in ${data.groups.length} group${data.groups.length === 1 ? "" : "s"} · fetched ${fmtTime(data.fetchedAt)}`),
      ...(groups.length ? groups.map(groupCard) : [h("div", { class: "panel empty" }, data.groups.length ? "Nothing matches." : "No open Jira items.")])
    );
  };
  const load = () =>
    busy(refresh, async () => {
      try {
        data = await api("GET", "/api/jira/items");
        draw();
      } catch (err) {
        holder.replaceChildren(h("div", { class: "callout bad" }, h("strong", {}, "Couldn't load the Jira items. "), err.message));
      }
    });
  refresh.addEventListener("click", load);
  search.addEventListener("input", draw);
  load();
  return h(
    "div",
    {},
    h("div", { class: "page-head" }, h("div", {}, h("h1", {}, "Jira Lead Assist Setup"), h("div", { class: "sub" }, "Open Lead Assist setup tickets from Jira (through n8n), grouped by epic. Start a setup or share the client form from here; the setup is linked to the epic's key, so n8n gets ?ticket= when it completes.")), h("div", { class: "actions" }, search, refresh)),
    holder
  );
}

// ---------- Jira tasks (tickets that aren't a setup) ----------
const TASK_PASSWORD_SUFFIX = "123!";

async function viewJiraTasks() {
  const holder = h("div", {}, h("div", { class: "panel muted" }, "Loading Jira tasks…"));
  const refresh = h("button", {}, "Refresh");
  const search = h("input", { type: "search", placeholder: "Search key, summary or email", style: "max-width:320px" });
  let data = null;

  const jiraTag = (t) => h("span", { class: `badge ${JIRA_STATUS[t.statusCategory] || ""}`, title: t.status }, t.status || "—");
  const keyLink = (t) => (t.url ? h("a", { class: "mono", href: t.url, target: "_blank", rel: "noopener" }, t.key, " ↗") : h("span", { class: "mono" }, t.key));
  const meta = (label, value) => value && h("span", {}, h("span", { class: "muted" }, `${label} `), value);

  const stepList = (rec) =>
    h(
      "ul",
      { class: "small-text", style: "margin:6px 0 0;padding-left:18px" },
      Object.values(rec.steps || {}).map((st) => h("li", {}, h("span", { class: `badge ${st.ok ? "completed" : "failed"}` }, st.ok ? "done" : "failed"), " ", st.label, !st.ok && st.error && h("span", { class: "muted" }, ` — ${st.error}`)))
    );

  const addUserDialog = (task) => {
    const prev = task.userTask || {};
    const name = h("input", { type: "text", value: prev.name || task.guess.name || "", placeholder: "e.g. Pat Lee" });
    const email = h("input", { type: "email", value: prev.email || task.guess.email || "", placeholder: "e.g. pat@client.com" });
    const client = prev.clientId ? data.clients.find((c) => c.client_id === prev.clientId) : task.client;
    const clientId = h("input", { type: "text", inputmode: "numeric", class: "mono", value: prev.clientId || client?.client_id || "", placeholder: "e.g. 740" });
    const identityId = h("input", { type: "text", inputmode: "numeric", class: "mono", value: prev.identityId || client?.identity_client_id || "", placeholder: "e.g. 5150" });
    let chosenName = client?.name || "";
    const picker = clientPicker(
      (c) => {
        clientId.value = c.client_id;
        identityId.value = c.identity_client_id;
        chosenName = c.name;
      },
      { initial: client ? clientLabel(client) : "", placeholder: task.guess.client ? `Search, e.g. ${task.guess.client}` : "Search the client list…" }
    );
    const login = h("div", { class: "result-box" });
    const showLogin = () => {
      const e = email.value.trim().toLowerCase();
      login.replaceChildren(h("pre", {}, `User Name - ${e || "(email)"}\nPassword - ${PASSWORD_MASK}`));
    };
    email.addEventListener("input", showLogin);
    showLogin();
    const result = h("div", {});
    const run = h("button", { class: "primary" }, prev.status === "failed" ? "Retry" : "Add user");
    run.addEventListener("click", () =>
      busy(run, async () => {
        const chosen = data.clients.find((c) => c.client_id === clientId.value.trim()) || (chosenName ? { name: chosenName } : null);
        const rec = await api("POST", `/api/jira/tasks/${encodeURIComponent(task.key)}/add-user`, {
          name: name.value.trim(),
          email: email.value.trim(),
          client_id: clientId.value.trim(),
          identity_client_id: identityId.value.trim(),
          client_name: chosen?.name || task.guess.client || "",
        });
        task.userTask = rec;
        if (rec.sent?.length) task.comments = [...(task.comments || []), { author: rec.by || "This app", created: rec.sent.at(-1).at, body: rec.sent.at(-1).text, source: "app", fromApp: true }];
        result.replaceChildren(
          h("div", { class: `callout ${rec.status === "completed" ? "ok" : "bad"}` }, rec.status === "completed" ? "User added and the login sent to Jira." : "Stopped at a failed step. Fix it and press Retry: user calls that worked aren't sent again."),
          stepList(rec)
        );
        if (rec.status === "completed") run.hidden = true;
        else run.textContent = "Retry";
        draw();
      })
    );
    openModal(
      `Add user — ${task.key}`,
      [
        h("p", { class: "small-text" }, h("strong", {}, task.summary)),
        task.description && h("details", {}, h("summary", { class: "small-text" }, "Ticket description"), h("pre", { class: "small-text", style: "white-space:pre-wrap;max-height:180px;overflow:auto" }, task.description)),
        h("div", { class: "field" }, h("label", {}, "Name"), name),
        h("div", { class: "field" }, h("label", {}, "Email (the user name)"), email),
        picker.field,
        task.guess.client && h("div", { class: "hint", style: "margin-top:-8px;margin-bottom:10px" }, `The ticket names “${task.guess.client}”.`),
        h("div", { class: "grid-2" }, h("div", { class: "field" }, h("label", {}, "Lead Assist client ID"), clientId), h("div", { class: "field" }, h("label", {}, "Conversion Identity ID"), identityId)),
        h("div", { class: "field" }, h("label", {}, "Login sent to the ticket"), login),
        h("div", { class: "hint" }, `Runs: create the user (Users API) → give application 7 → attach to the client in Lead Assist → send the login to Jira through n8n. If the email already has a user, that user is used and their password isn't changed. The password (the email followed by ${TASK_PASSWORD_SUFFIX}) goes only to the Users API and the Jira ticket; this app shows ${PASSWORD_MASK}.`),
        result,
      ],
      run
    );
  };

  const commentList = (comments) =>
    comments.length > 0 &&
    h(
      "div",
      { style: "margin-top:12px;border-top:1px solid var(--line);padding-top:10px" },
      h("div", { class: "small-text muted", style: "margin-bottom:6px" }, `Comments (${comments.length})`),
      h(
        "div",
        { style: "display:flex;flex-direction:column;gap:8px;max-height:340px;overflow:auto" },
        comments.map((c) =>
          h(
            "div",
            { style: `border-left:3px solid ${c.fromApp ? "var(--accent)" : "var(--line)"};padding:4px 0 4px 10px` },
            h(
              "div",
              { class: "small-text", style: "display:flex;gap:8px;flex-wrap:wrap;align-items:center" },
              h("strong", {}, c.author || "Unknown"),
              h("span", { class: "muted" }, fmtTime(c.created)),
              c.fromApp && h("span", { class: "badge" }, c.source === "app" ? "Sent from this app · not in Jira yet" : "From this app")
            ),
            h("div", { class: "small-text", style: "white-space:pre-wrap;margin-top:2px" }, c.body)
          )
        )
      )
    );

  const questionsDialog = (task) => {
    const prev = task.userTask?.questions;
    const known = prev?.clientId ? data.clients.find((c) => c.client_id === prev.clientId) : task.client;
    const clientId = h("input", { type: "text", inputmode: "numeric", class: "mono", value: prev?.clientId || known?.client_id || "", placeholder: "e.g. 740" });
    let chosenName = prev?.clientName || known?.name || "";
    const picker = clientPicker(
      (c) => {
        clientId.value = c.client_id;
        chosenName = c.name;
      },
      { initial: known ? clientLabel(known) : "", placeholder: task.guess.client ? `Search, e.g. ${task.guess.client}` : "Search the client list…" }
    );
    const description = h("textarea", { style: "min-height:120px;font-size:13px" }, task.description || "");
    const list = h("div", {});
    const status = h("div", { class: "small-text muted", style: "margin:6px 0" });
    let items = [];

    let keys = [];
    const drawItems = () => {
      const used = (except) => new Set(items.filter((x) => x !== except).map((x) => x.body.key));
      list.replaceChildren(
        ...items.map((q, i) => {
          const taken = used(q);
          const key = h(
            "select",
            {},
            keys.map((k) => h("option", { value: k.value, selected: k.value === q.body.key }, `${k.label}${taken.has(k.value) ? " (used above)" : ""}`))
          );
          key.addEventListener("change", () => {
            q.body.key = key.value;
            drawItems();
          });
          const rank = h("input", { type: "number", min: 1, step: 1, value: q.body.rank, style: "max-width:90px" });
          rank.addEventListener("input", () => (q.body.rank = Number(rank.value)));
          const regex = h("input", { type: "text", class: "mono", value: q.body.question_regex });
          const regexHint = h("div", { class: "hint" });
          const checkRegex = () => {
            q.body.question_regex = regex.value;
            try {
              const ok = new RegExp(regex.value).test(q.question || "");
              regex.classList.remove("invalid");
              q.bad = false;
              regexHint.textContent = q.question ? (ok ? "Matches the question as written." : "Doesn't match the question as written: check it.") : "";
            } catch {
              regex.classList.add("invalid");
              q.bad = true;
              regexHint.textContent = "Not a valid regular expression.";
            }
          };
          regex.addEventListener("input", checkRegex);
          checkRegex();
          return h(
            "div",
            { class: "panel", style: "margin:8px 0;padding:10px 12px" },
            h("div", { class: "inline", style: "justify-content:space-between;gap:8px" }, h("strong", {}, `${i + 1}. ${q.question || "New question"}`), h("button", { class: "small danger", onclick: () => { items.splice(i, 1); drawItems(); } }, "Remove")),
            q.rules?.length > 0 && h("div", { class: "small-text muted", style: "margin:4px 0" }, `Ticket: ${q.rules.join(" · ")}`),
            q.note && h("div", { class: "callout warn small-text", style: "margin:6px 0;padding:6px 10px" }, q.note),
            h("div", { style: "display:grid;grid-template-columns:1fr 90px;gap:10px" }, h("div", { class: "field" }, h("label", {}, "Key (lead field)"), key), h("div", { class: "field" }, h("label", {}, "Rank"), rank)),
            h("div", { class: "field" }, h("label", {}, "Question regex"), regex, regexHint),
            taken.has(q.body.key) && h("div", { class: "callout warn small-text", style: "margin:0;padding:6px 10px" }, "Another question uses this key too.")
          );
        }),
        h("button", { class: "small", onclick: () => { const t = used(null); items.push({ question: "", body: { key: (keys.find((k) => /^custom_field/.test(k.value) && !t.has(k.value)) || keys[0]).value, rank: items.length + 1, question_regex: "" } }); drawItems(); } }, "Add a question by hand")
      );
    };
    const draft = async (useClaude) => {
      status.textContent = useClaude ? "Asking Claude…" : "Reading the ticket…";
      const r = await api("POST", `/api/jira/tasks/${encodeURIComponent(task.key)}/questions/draft`, { description: description.value, useClaude });
      items = r.questions;
      keys = r.keys || keys;
      drawItems();
      status.textContent = items.length
        ? `${items.length} question${items.length === 1 ? "" : "s"} ${r.source === "claude" ? "drafted by Claude" : "read from the ticket"}. Check each key and regex before adding.`
        : r.source === "claude"
          ? "Claude found no questions in the ticket."
          : `No "Question 1: …" lines found.${data.claude ? " Try Draft with Claude." : " Add them by hand."}`;
    };
    const claudeBtn = h("button", { class: "small", hidden: !data.claude, title: "Uses the Claude API (key on the server)" }, "Draft with Claude");
    claudeBtn.addEventListener("click", () => busy(claudeBtn, () => draft(true)));
    const rereadBtn = h("button", { class: "small" }, "Read again");
    rereadBtn.addEventListener("click", () => busy(rereadBtn, () => draft(false)));

    const result = h("div", {});
    const run = h("button", { class: "primary" }, "Add questions");
    run.addEventListener("click", () =>
      busy(run, async () => {
        if (items.some((q) => q.bad)) return toast("One of the question regexes isn't valid.", "bad");
        if (new Set(items.map((q) => q.body.key)).size < items.length) return toast("Two questions use the same key: give each its own.", "bad");
        const rec = await api("POST", `/api/jira/tasks/${encodeURIComponent(task.key)}/questions`, {
          client_id: clientId.value.trim(),
          client_name: chosenName || task.guess.client || "",
          questions: items.map((q) => ({ question: q.question, body: q.body })),
        });
        task.userTask = { ...(task.userTask || {}), questions: rec };
        if (rec.sent?.length && rec.status === "completed") task.comments = [...(task.comments || []), { author: rec.by || "This app", created: rec.sent.at(-1).at, body: rec.sent.at(-1).text, source: "app", fromApp: true }];
        result.replaceChildren(
          h("div", { class: `callout ${rec.status === "completed" ? "ok" : "bad"}` }, rec.status === "completed" ? "Questions added and the summary sent to Jira." : "Stopped at a failed step. Fix it and press Add questions again: Lead Assist returns a question that already exists instead of adding it twice."),
          questionResults(rec)
        );
        draw();
      })
    );
    openModal(
      `Add questions — ${task.key}`,
      [
        h("p", { class: "small-text" }, h("strong", {}, task.summary)),
        picker.field,
        h("div", { class: "field" }, h("label", {}, "Lead Assist client ID"), clientId),
        h("details", {}, h("summary", { class: "small-text" }, "Ticket text (edit and press Read again)"), description),
        h("div", { class: "inline", style: "gap:8px;margin-top:8px" }, rereadBtn, claudeBtn),
        status,
        list,
        h("div", { class: "hint" }, "Each question is sent to POST /clients/{client}/questions as { key, rank, question_regex }, then a summary goes to the ticket through n8n. Questions that aren't about a standard field get the next free Custom Field: check that it's free on this client. The ticket's rules (e.g. “show question 2”) are for reference only."),
        result,
      ],
      run
    );
    busy(null, () => draft(false));
  };

  const questionResults = (q) =>
    h(
      "ul",
      { class: "small-text", style: "margin:6px 0 0;padding-left:18px" },
      [...(q.results || []).map((r) => h("li", {}, h("span", { class: `badge ${r.ok ? "completed" : "failed"}` }, r.ok ? "added" : "failed"), " ", r.key, !r.ok && r.error && h("span", { class: "muted" }, ` — ${r.error}`))),
        q.jira && h("li", {}, h("span", { class: `badge ${q.jira.ok ? "completed" : "failed"}` }, q.jira.ok ? "sent" : "failed"), " Summary to Jira (n8n)", !q.jira.ok && q.jira.error && h("span", { class: "muted" }, ` — ${q.jira.error}`))]
    );

  const taskCard = (t) => {
    const rec = t.userTask?.email ? t.userTask : null;
    const done = rec?.status === "completed";
    const q = t.userTask?.questions;
    const qDone = q?.status === "completed";
    const userBtn = h("button", { class: done ? "small" : "small primary", onclick: () => addUserDialog(t) }, done ? "Add user again" : rec ? "Retry add user" : "Add user");
    const qBtn = h("button", { class: qDone ? "small" : "small primary", onclick: () => questionsDialog(t) }, qDone ? "Add questions again" : q ? "Retry add questions" : "Add questions");
    return h(
      "div",
      { class: "panel", style: "margin-bottom:12px" },
      h(
        "div",
        { style: "display:flex;gap:12px;align-items:flex-start;flex-wrap:wrap" },
        h(
          "div",
          { style: "flex:1;min-width:260px" },
          h("div", { class: "inline", style: "gap:10px;flex-wrap:wrap" }, keyLink(t), h("strong", {}, t.summary), jiraTag(t)),
          h(
            "div",
            { class: "small-text", style: "display:flex;gap:16px;flex-wrap:wrap;margin-top:6px" },
            meta("Type", t.type),
            meta("Assignee", t.assignee || "Unassigned"),
            meta("Reporter", t.reporter),
            meta("Created", fmtDate(t.created)),
            t.dueDate && meta("Due", fmtDate(t.dueDate))
          ),
          (t.guess.name || t.guess.email || t.guess.client) &&
            h("div", { class: "small-text", style: "margin-top:6px" }, h("span", { class: "muted" }, "From the ticket: "), [t.guess.name, t.guess.email, t.guess.client].filter(Boolean).join(" · ")),
          t.description && h("details", { style: "margin-top:6px" }, h("summary", { class: "small-text muted" }, "Description"), h("pre", { class: "small-text", style: "white-space:pre-wrap;max-height:220px;overflow:auto" }, t.description)),
          rec &&
            h(
              "div",
              { class: "small-text", style: "margin-top:8px" },
              h("span", { class: `badge ${done ? "completed" : "failed"}` }, done ? "User added" : "Add user failed"),
              " ",
              rec.email,
              rec.clientName ? ` · ${rec.clientName}` : "",
              ` · client ${rec.clientId}`,
              rec.updatedAt ? h("span", { class: "muted" }, ` · ${fmtTime(rec.updatedAt)}${rec.by ? ` by ${rec.by}` : ""}`) : "",
              !done && stepList(rec)
            ),
          q &&
            h(
              "div",
              { class: "small-text", style: "margin-top:8px" },
              h("span", { class: `badge ${qDone ? "completed" : "failed"}` }, qDone ? "Questions added" : "Add questions failed"),
              ` ${q.items.length} question${q.items.length === 1 ? "" : "s"}`,
              q.clientName ? ` · ${q.clientName}` : "",
              ` · client ${q.clientId}`,
              q.at ? h("span", { class: "muted" }, ` · ${fmtTime(q.at)}${q.by ? ` by ${q.by}` : ""}`) : "",
              !qDone && questionResults(q)
            )
        ),
        // Only the action the ticket asks for (both if it's not clear which).
        h("div", { class: "actions" }, t.kind === "questions" ? qBtn : t.kind === "user" ? userBtn : [userBtn, qBtn])
      ),
      commentList(t.comments || [])
    );
  };

  const draw = () => {
    if (!data) return;
    if (!data.configured) {
      holder.replaceChildren(h("div", { class: "callout warn" }, h("strong", {}, "No Jira tasks webhook yet. "), "Add the n8n webhook URL that returns the Jira tasks under ", h("a", { href: "/settings" }, "Settings → n8n"), isAdmin() ? "." : " (ask an admin)."));
      return;
    }
    const q = search.value.trim().toLowerCase();
    const tasks = data.tasks.filter((t) => !q || JSON.stringify([t.key, t.summary, t.guess, t.assignee, t.description]).toLowerCase().includes(q));
    holder.replaceChildren(
      h("div", { class: "muted small-text", style: "margin-bottom:10px" }, `${data.count} task${data.count === 1 ? "" : "s"} · fetched ${fmtTime(data.fetchedAt)}`),
      ...(tasks.length ? tasks.map(taskCard) : [h("div", { class: "panel empty" }, data.tasks.length ? "Nothing matches." : "No open Jira tasks.")])
    );
  };
  const load = () =>
    busy(refresh, async () => {
      try {
        data = await api("GET", "/api/jira/tasks");
        draw();
      } catch (err) {
        holder.replaceChildren(h("div", { class: "callout bad" }, h("strong", {}, "Couldn't load the Jira tasks. "), err.message));
      }
    });
  refresh.addEventListener("click", load);
  search.addEventListener("input", draw);
  load();
  return h(
    "div",
    {},
    h("div", { class: "page-head" }, h("div", {}, h("h1", {}, "Jira Tasks"), h("div", { class: "sub" }, "Jira tickets that aren't a client setup, from n8n. Add user creates the user (their email is the user name, the password is their email followed by 123!), gives them application 7, attaches them to the client and sends the login back to the ticket. Add questions reads the ticket's screening questions into lead email questions for you to check, adds them to the client and sends a summary back.")), h("div", { class: "actions" }, search, refresh)),
    holder
  );
}

// ---------- client list (admins) ----------
async function viewClients() {
  const clients = await api("GET", "/api/clients");
  const admin = isAdmin();
  const search = h("input", { type: "search", placeholder: "Search name or ID", style: "max-width:320px" });
  const holder = h("div", {});
  const changed = () => {
    clientsCache = null;
    render();
  };

  const clientDialog = (c) => {
    const name = h("input", { type: "text", value: c?.name || "", placeholder: "e.g. Highway Transport" });
    const clientId = h("input", { type: "text", inputmode: "numeric", class: "mono", value: c?.client_id || "", placeholder: "e.g. 337" });
    const identityId = h("input", { type: "text", inputmode: "numeric", class: "mono", value: c?.identity_client_id || "", placeholder: "e.g. 115 (blank if none yet)" });
    const save = h("button", { class: "primary" }, c ? "Save" : "Add client");
    save.addEventListener("click", () =>
      busy(save, async () => {
        const body = { name: name.value.trim(), client_id: clientId.value.trim(), identity_client_id: identityId.value.trim() };
        await api(c ? "PUT" : "POST", c ? `/api/clients/${c.id}` : "/api/clients", body);
        modal.close();
        toast(c ? "Client saved." : "Client added.", "ok");
        changed();
      })
    );
    openModal(
      c ? `Edit ${c.name}` : "Add a client",
      [
        h("div", { class: "field" }, h("label", {}, "Name"), name),
        h("div", { class: "grid-2" }, h("div", { class: "field" }, h("label", {}, "Lead Assist ID"), clientId), h("div", { class: "field" }, h("label", {}, "Conversion Identity ID"), identityId)),
        c && h("div", { class: "actions", style: "justify-content:flex-start" }, h("button", { class: "small danger", onclick: () => busy(null, async () => { if (!confirm(`Remove ${c.name} from the client list? Nothing changes in Lead Assist.`)) return; await api("DELETE", `/api/clients/${c.id}`, {}); modal.close(); toast("Client removed.", "ok"); changed(); }) }, "Remove from the list")),
      ],
      save
    );
  };

  const importDialog = () => {
    const file = h("input", { type: "file", accept: ".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
    const mode = h("select", {}, h("option", { value: "merge" }, "Add new clients and update changed ones"), h("option", { value: "replace" }, "Replace the whole list with this file"));
    const preview = h("div", {}, h("p", { class: "muted small-text" }, 'An Excel (.xlsx) or CSV file with "Lead Assist ID", "Name" and "Conversion Identity ID" columns. Clients are matched by Lead Assist ID. "—" or blank means no Conversion Identity ID yet.'));
    const go = h("button", { class: "primary", disabled: true }, "Import");
    let payload = null;
    file.addEventListener("change", () =>
      busy(null, async () => {
        const f = file.files[0];
        if (!f) return;
        payload = { filename: f.name, data: await readFileBase64(f) };
        const p = await api("POST", "/api/clients/import", { ...payload, preview: true });
        preview.replaceChildren(
          h("p", {}, `${p.valid} clients found`, p.rows > p.valid ? ` (${p.rows - p.valid} rows skipped: no name or Lead Assist ID)` : "", p.withoutIdentity ? `, ${p.withoutIdentity} without a Conversion Identity ID.` : "."),
          h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, "Name"), h("th", {}, "Lead Assist ID"), h("th", {}, "Conversion Identity ID"))), h("tbody", {}, p.sample.map((r) => h("tr", {}, h("td", {}, r.name), h("td", { class: "mono" }, r.client_id), h("td", { class: "mono" }, r.identity_client_id))))),
          p.valid > p.sample.length && h("p", { class: "muted small-text" }, `…and ${p.valid - p.sample.length} more.`)
        );
        go.disabled = !p.valid;
      })
    );
    go.addEventListener("click", () =>
      busy(go, async () => {
        if (mode.value === "replace" && !confirm("Replace the whole client list? Clients not in this file are removed from the list.")) return;
        const r = await api("POST", "/api/clients/import", { ...payload, mode: mode.value });
        modal.close();
        toast(`Imported: ${r.added} added, ${r.updated} updated${r.removed ? `, ${r.removed} removed` : ""}. ${r.total} clients in the list.`, "ok");
        changed();
      })
    );
    openModal("Import the client list", [h("div", { class: "field" }, h("label", {}, "File"), file), h("div", { class: "field" }, h("label", {}, "How"), mode), preview], go);
  };

  const draw = () => {
    const q = search.value.trim().toLowerCase();
    const shown = clients.filter((c) => !q || [c.name, c.client_id, c.identity_client_id].join(" ").toLowerCase().includes(q));
    const missing = clients.filter((c) => !c.identity_client_id).length;
    holder.replaceChildren(
      h("div", { class: "muted small-text", style: "margin-bottom:10px" }, `${clients.length} client${clients.length === 1 ? "" : "s"}`, missing ? ` · ${missing} without a Conversion Identity ID` : "", q ? ` · ${shown.length} shown` : ""),
      clients.length
        ? h(
            "div",
            { class: "panel flush" },
            h(
              "table",
              {},
              h("thead", {}, h("tr", {}, h("th", {}, "Name"), h("th", {}, "Lead Assist ID"), h("th", {}, "Conversion Identity ID"), h("th", {}))),
              h(
                "tbody",
                {},
                shown.map((c) =>
                  h(
                    "tr",
                    {},
                    h("td", {}, c.name),
                    h("td", { class: "mono" }, c.client_id),
                    h("td", { class: "mono" }, c.identity_client_id || h("span", { class: "muted" }, "—")),
                    h("td", { style: "text-align:right" }, admin && h("button", { class: "small", onclick: () => clientDialog(c) }, "Edit"))
                  )
                )
              )
            )
          )
        : h("div", { class: "panel empty" }, "No clients yet. Import the client list spreadsheet to fill it.")
    );
  };
  search.addEventListener("input", draw);
  draw();
  return h(
    "div",
    {},
    !admin && h("div", { class: "callout info" }, "Only admins can change the client list."),
    h(
      "div",
      { class: "page-head" },
      h("div", {}, h("h1", {}, "Client List"), h("div", { class: "sub" }, "Each client's Lead Assist ID and Conversion Identity ID. Picking a client in New setup, a setup's Client account or Jira Tasks → Add user fills both in. Kept in the app's data, not in GitHub.")),
      h("div", { class: "actions" }, search, admin && h("button", { onclick: importDialog }, "Import file"), admin && h("button", { class: "primary", onclick: () => clientDialog(null) }, "Add client"))
    ),
    holder
  );
}

// Profile questions (admin): the Conversion Identity server's questions, and
// which setup form field each one fills in.
async function viewProfileQuestions() {
  if (!isAdmin()) return h("div", { class: "callout info" }, "Only admins can see the profile questions.");
  let { questions, fields } = await api("GET", "/api/profile-questions");
  const fieldLabel = Object.fromEntries(fields.map((f) => [f.key, f.label]));
  const secret = (q) => /password/i.test(`${q.type} ${q.name}`);
  const search = h("input", { type: "search", placeholder: "Search question, ID or subtopic", style: "max-width:300px" });
  const subtopics = [...new Set(questions.map((q) => q.subtopic).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const topic = h("select", { style: "width:auto" }, h("option", { value: "" }, "All subtopics"), subtopics.map((t) => h("option", { value: t }, t)));
  const mappedOnly = h("input", { type: "checkbox" });
  const holder = h("div", {});

  const reload = async () => {
    ({ questions, fields } = await api("GET", "/api/profile-questions"));
    draw();
  };

  const fieldSelect = (q) => {
    if (secret(q)) return h("span", { class: "muted small-text" }, "Password: never filled in");
    const sel = h(
      "select",
      { style: "width:auto;max-width:280px" },
      h("option", { value: "" }, "—"),
      fields.map((f) => {
        const other = questions.find((x) => x.field === f.key && x.id !== q.id);
        return h("option", { value: f.key, selected: q.field === f.key }, other ? `${f.label} (now #${other.id})` : f.label);
      })
    );
    sel.addEventListener("change", () =>
      busy(null, async () => {
        try {
          const r = await api("PUT", `/api/profile-questions/${q.id}`, { field: sel.value });
          toast(sel.value ? `“${q.name}” fills in ${fieldLabel[sel.value]}${r.unmapped ? ` (instead of #${r.unmapped.id})` : ""}.` : `“${q.name}” no longer fills in a form field.`, "ok");
        } finally {
          await reload();
        }
      })
    );
    return sel;
  };

  const importDialog = () => {
    const file = h("input", { type: "file", accept: ".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
    const mode = h("select", {}, h("option", { value: "merge" }, "Add new questions and update changed ones"), h("option", { value: "replace" }, "Replace the whole list with this file"));
    const preview = h("div", {}, h("p", { class: "muted small-text" }, 'An Excel (.xlsx) or CSV file with "ID", "Subtopic", "QuestionType" and "Short Name" columns. Questions are matched by ID, and their mappings are kept.'));
    const go = h("button", { class: "primary", disabled: true }, "Import");
    let payload = null;
    file.addEventListener("change", () =>
      busy(null, async () => {
        const f = file.files[0];
        if (!f) return;
        payload = { filename: f.name, data: await readFileBase64(f) };
        const p = await api("POST", "/api/profile-questions/import", { ...payload, preview: true });
        preview.replaceChildren(
          h("p", {}, `${p.valid} questions in ${p.subtopics} subtopic${p.subtopics === 1 ? "" : "s"}`, p.rows > p.valid ? ` (${p.rows - p.valid} rows skipped: no ID or name).` : "."),
          h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, "ID"), h("th", {}, "Subtopic"), h("th", {}, "Type"), h("th", {}, "Short name"))), h("tbody", {}, p.sample.map((r) => h("tr", {}, h("td", { class: "mono" }, r.id), h("td", {}, r.subtopic), h("td", {}, r.type), h("td", {}, r.name))))),
          p.valid > p.sample.length && h("p", { class: "muted small-text" }, `…and ${p.valid - p.sample.length} more.`)
        );
        go.disabled = !p.valid;
      })
    );
    go.addEventListener("click", () =>
      busy(go, async () => {
        if (mode.value === "replace" && !confirm("Replace the whole list? Questions not in this file are removed, with their mappings.")) return;
        const r = await api("POST", "/api/profile-questions/import", { ...payload, mode: mode.value });
        modal.close();
        toast(`Imported: ${r.added} added, ${r.updated} updated${r.removed ? `, ${r.removed} removed` : ""}. ${r.total} questions.`, "ok");
        render();
      })
    );
    openModal("Import profile questions", [h("div", { class: "field" }, h("label", {}, "File"), file), h("div", { class: "field" }, h("label", {}, "How"), mode), preview], go);
  };

  const draw = () => {
    const q = search.value.trim().toLowerCase();
    const shown = questions.filter(
      (x) => (!topic.value || x.subtopic === topic.value) && (!mappedOnly.checked || x.field) && (!q || [x.id, x.subtopic, x.type, x.name, fieldLabel[x.field] || ""].join(" ").toLowerCase().includes(q))
    );
    const mapped = questions.filter((x) => x.field);
    holder.replaceChildren(
      h(
        "details",
        { class: "panel" },
        h("summary", {}, h("strong", {}, "Form fields filled from the profile"), h("span", { class: "muted small-text" }, ` · ${mapped.length} of ${fields.length} mapped`)),
        h("p", { class: "muted small-text" }, "Pick a field next to a question below to map it; each field is filled by one question."),
        h(
          "table",
          { class: "fields-table" },
          h("tbody", {}, fields.map((f) => {
            const m = questions.find((x) => x.field === f.key);
            return h("tr", {}, h("td", {}, f.label), h("td", { class: "small-text" }, m ? [h("span", { class: "mono muted" }, `#${m.id} `), m.name, h("span", { class: "muted" }, ` · ${m.subtopic}`)] : h("span", { class: "muted" }, "—")));
          }))
        )
      ),
      h("div", { class: "muted small-text", style: "margin:10px 0" }, `${questions.length} question${questions.length === 1 ? "" : "s"}`, shown.length !== questions.length ? ` · ${shown.length} shown` : ""),
      questions.length
        ? h(
            "div",
            { class: "panel flush" },
            h(
              "table",
              {},
              h("thead", {}, h("tr", {}, h("th", {}, "ID"), h("th", {}, "Subtopic"), h("th", {}, "Type"), h("th", {}, "Short name"), h("th", {}, "Fills in form field"))),
              h("tbody", {}, shown.map((x) => h("tr", {}, h("td", { class: "mono" }, x.id), h("td", {}, x.subtopic), h("td", { class: "small-text muted" }, x.type), h("td", {}, x.name), h("td", {}, fieldSelect(x)))))
            )
          )
        : h("div", { class: "panel empty" }, "No questions yet. Import the profile questions spreadsheet to fill the list.")
    );
  };
  for (const el of [search, topic, mappedOnly]) el.addEventListener(el === search ? "input" : "change", draw);
  draw();
  return h(
    "div",
    {},
    h(
      "div",
      { class: "page-head" },
      h("div", {}, h("h1", {}, "Profile Questions"), h("div", { class: "sub" }, "The Conversion Identity server's profile questions. Map a question to a setup form field and, once the answers endpoint is ready, the form fills that field from the client's answer. Kept in the app's data, not in GitHub.")),
      h("div", { class: "actions" }, search, topic, h("label", { class: "inline small-text", style: "gap:6px" }, mappedOnly, "Mapped only"), h("button", { onclick: importDialog }, "Import file"))
    ),
    h("div", { class: "callout info" }, "Waiting on the Identity server endpoint that returns a client's answers by Conversion Identity ID. Until then the mapping is saved but nothing is filled in yet."),
    holder
  );
}

loadMe().catch(() => {}).finally(render);
