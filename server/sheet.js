// Reads the "LeadAssist Client Setup Form" (.docx) and turns it into a setup:
// variables for every value on the form, ready-to-run steps where the API
// body is known (users, statuses), "needs review" steps with the form's
// details attached for everything else, and a list of what the form left
// blank.

import { readDocx } from "./docx.js";
import { normalizeStep } from "./store.js";

// ---------- reading the form ----------

const blank = (v) => !v || /^[\s_\-–—.]*$/.test(v) || /^(n\/?a|tbd|none)$/i.test(v.trim());
const clean = (v) => (blank(v) ? "" : v.replace(/\s+/g, " ").trim());
const normLabel = (s) =>
  s
    .toLowerCase()
    .replace(/\(if known\)/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

// "[ x] Tenstreet  [ ] Other: ____" → [{ label: "Tenstreet", checked: true }, …]
export function checkboxes(text) {
  const t = String(text || "").replace(/[☒☑✔✓]/g, "[x]").replace(/☐/g, "[ ]");
  const out = [];
  for (const m of t.matchAll(/\[\s*([xX✓✔*])?\s*\]\s*([^[]*)/g)) {
    out.push({ label: m[2].replace(/_+/g, "").replace(/\s+/g, " ").trim(), checked: Boolean(m[1]) });
  }
  return out;
}
const ticked = (text) => checkboxes(text).filter((c) => c.checked).map((c) => c.label);

// Form label → where its value goes.
const FIELDS = [
  [/^company name$/, "companyName"],
  [/^company website$/, "website"],
  [/^headquarters address$/, "address"],
  [/^primary onboarding contact$/, "contactName"],
  [/^title role$/, "contactTitle"],
  [/^email address$/, "contactEmail"],
  [/^phone number$/, "contactPhone"],
  [/^target launch date$/, "launchDate"],
  [/^applicant tracking system/, "ats"],
  [/^tenstreet company id$/, "tenstreetCompanyId"],
  [/^leadflex url$/, "leadflexUrl"],
  [/^full application link$/, "applicationUrl"],
  [/^preferred local area code$/, "areaCode"],
  [/^email address messages should send from$/, "fromEmail"],
  [/^lead types to nurture$/, "leadTypes"],
];

function parseMessageHeader(text) {
  const parts = text.split("|").map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2) return null;
  const name = parts[0];
  const statusPart = parts.find((p) => /^status(es)?\s*:/i.test(p));
  const timing = parts.find((p, i) => i > 0 && p !== statusPart) || "";
  const statuses = statusPart ? statusPart.replace(/^status(es)?\s*:/i, "").split(/,|\band\b/).map((s) => s.trim()).filter(Boolean) : [];
  let delayHours = null;
  if (/immediate/i.test(timing)) delayHours = 0;
  else {
    const m = timing.match(/(\d+(?:\.\d+)?)\s*(minute|min|hour|hr|day|week)/i);
    if (m) {
      const n = Number(m[1]);
      const unit = m[2].toLowerCase();
      delayHours = unit.startsWith("min") ? n / 60 : unit.startsWith("h") ? n : unit.startsWith("d") ? n * 24 : n * 168;
    }
  }
  const channel = /e-?mail/i.test(name) ? "email" : /sms|text/i.test(name) ? "sms" : "";
  return { name, channel, timing, delayHours, statuses };
}

export function parseSheet(buffer) {
  const blocks = readDocx(buffer);
  const sheet = {
    companyName: "",
    website: "",
    address: "",
    contactName: "",
    contactTitle: "",
    contactEmail: "",
    contactPhone: "",
    launchDate: "",
    ats: "",
    tenstreetCompanyId: "",
    leadflexUrl: "",
    applicationUrl: "",
    areaCode: "",
    fromEmail: "",
    leadTypes: [],
    recruiters: [],
    messages: [],
    statuses: [],
  };
  let recognised = 0;

  for (const block of blocks) {
    if (block.type !== "table") continue;
    const header = (block.rows[0] || []).map(normLabel);

    // Recruiters: Name | Email | Phone | Need access
    if (header.includes("name") && header.includes("email")) {
      const col = (re) => header.findIndex((h) => re.test(h));
      const [iName, iEmail, iPhone, iAccess] = [col(/^name$/), col(/^email$/), col(/phone/), col(/access/)];
      for (const row of block.rows.slice(1)) {
        const name = clean(row[iName]);
        const email = clean(row[iEmail]).replace(/^mailto:/i, "");
        if (!name && !email) continue;
        const accessText = iAccess >= 0 ? row[iAccess] || "" : "";
        const boxes = ticked(accessText).map((l) => l.toLowerCase());
        const access = boxes.includes("yes") || /^\s*y(es)?\b/i.test(accessText) ? "yes" : boxes.includes("no") || /^\s*no?\b/i.test(accessText) ? "no" : "";
        sheet.recruiters.push({ name, email, phone: iPhone >= 0 ? clean(row[iPhone]) : "", access });
      }
      recognised++;
      continue;
    }

    // ATS statuses: name | meaning | continue messages?
    if (header.some((h) => h.startsWith("ats status"))) {
      for (const row of block.rows.slice(1)) {
        const name = clean(row[0]);
        if (!name || /^ex\b\.?/i.test(name)) continue; // skip the form's examples
        const boxes = ticked(row[2]).map((l) => l.toLowerCase());
        sheet.statuses.push({
          name,
          meaning: clean(row[1]),
          continueMessages: boxes.includes("yes") ? "yes" : boxes.includes("no") ? "no" : "",
        });
      }
      recognised++;
      continue;
    }

    // Scheduled messages: a header row "Name | timing | Status: …" followed
    // by a row with the message text.
    let lastMessage = null;
    for (const row of block.rows) {
      const head = row.length ? parseMessageHeader(row[0]) : null;
      if (head && /status/i.test(row[0])) {
        const boxes = checkboxes(row[1]);
        const isTicked = (re) => boxes.some((b) => b.checked && re.test(b.label));
        lastMessage = {
          ...head,
          subject: "",
          text: "",
          approval: isTicked(/approved/i) ? "approved" : isTicked(/edit/i) ? "edits requested" : "",
          editNotes: "",
        };
        sheet.messages.push(lastMessage);
        continue;
      }
      if (lastMessage && !lastMessage.text && row[0]) {
        let text = row[0];
        const subject = text.match(/^\s*subject:\s*(.+)$/im);
        if (subject) {
          lastMessage.subject = subject[1].trim();
          text = text.replace(subject[0], "");
        }
        lastMessage.text = text.replace(/^\s+|\s+$/g, "");
        lastMessage.editNotes = clean((row[1] || "").replace(/requested edits\s*\/\s*notes:?/i, ""));
        continue;
      }

      // Label | value rows
      if (row.length >= 2) {
        const label = normLabel(row[0]);
        const field = FIELDS.find(([re]) => re.test(label))?.[1];
        if (!field) continue;
        recognised++;
        if (field === "ats") {
          const choice = checkboxes(row[1]).find((c) => c.checked);
          const other = row[1].match(/other:\s*([^\n[]*)/i)?.[1]?.replace(/_+/g, "").trim();
          sheet.ats = choice ? (/^other/i.test(choice.label) ? other || "Other" : choice.label) : "";
        } else if (field === "leadTypes") {
          sheet.leadTypes = ticked(row[1]);
        } else {
          sheet[field] = clean(row[1]);
        }
      }
    }
  }

  if (!recognised) {
    throw new Error("This doesn't look like the LeadAssist Client Setup Form: none of its sections were found.");
  }

  // Tidy values people type loosely.
  sheet.website = sheet.website.replace(/\s+/g, "");
  sheet.contactEmail = sheet.contactEmail.replace(/^mailto:/i, "");
  sheet.areaCode = sheet.areaCode.replace(/\D/g, "").slice(0, 3);
  sheet.launchDateIso = isoDate(sheet.launchDate);
  return sheet;
}

function isoDate(text) {
  if (!text) return "";
  const d = new Date(text);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// US numbers become +1XXXXXXXXXX; anything else is kept as written.
export function e164(phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return phone || "";
}

// ---------- building the setup ----------

const STATUS_PATH = "/clients/{{client_id}}/statuses";

export function buildSetupFromSheet(sheet) {
  const company = sheet.companyName || "the client";
  const fillMessage = (text) =>
    text
      .replace(/\[company name\]/gi, sheet.companyName || "[Company Name]")
      .replace(/\[full application link\]/gi, sheet.applicationUrl || "[FULL APPLICATION LINK]");

  const variables = {
    client_id: "",
    company_name: sheet.companyName,
    company_website: sheet.website,
    hq_address: sheet.address,
    contact_name: sheet.contactName,
    contact_title: sheet.contactTitle,
    contact_email: sheet.contactEmail,
    contact_phone: e164(sheet.contactPhone),
    launch_date: sheet.launchDateIso || sheet.launchDate,
    ats: sheet.ats,
    tenstreet_company_id: /^\d+$/.test(sheet.tenstreetCompanyId) ? Number(sheet.tenstreetCompanyId) : sheet.tenstreetCompanyId,
    leadflex_url: sheet.leadflexUrl,
    full_application_url: sheet.applicationUrl,
    area_code: sheet.areaCode,
    from_email: sheet.fromEmail,
    lead_types: sheet.leadTypes.join(", "),
  };

  // What the form left open.
  const missing = [];
  const need = (value, label) => !value && missing.push(label);
  need(sheet.companyName, "Company name");
  need(sheet.contactEmail, "Onboarding contact email");
  need(sheet.ats, "Applicant tracking system");
  if (/tenstreet/i.test(sheet.ats)) need(sheet.tenstreetCompanyId, "Tenstreet company ID");
  need(sheet.applicationUrl, "Full application link");
  need(sheet.leadflexUrl, "LeadFlex URL");
  need(sheet.areaCode, "Preferred local area code");
  need(sheet.fromEmail, "Email address messages should send from");
  if (!sheet.leadTypes.length) missing.push("Lead types to nurture (short forms, full applications or both)");
  if (!sheet.recruiters.length) missing.push("Recruiters");
  const noAccess = sheet.recruiters.filter((r) => !r.access).map((r) => r.name || r.email);
  if (noAccess.length) missing.push(`Whether these recruiters need access: ${noAccess.join(", ")}`);
  const unapproved = sheet.messages.filter((m) => !m.approval).map((m) => m.name);
  if (unapproved.length) missing.push(`Approval of these messages: ${unapproved.join(", ")}`);
  const edits = sheet.messages.filter((m) => m.approval === "edits requested").map((m) => m.name);
  if (edits.length) missing.push(`Edits were requested for: ${edits.join(", ")}`);
  if (!sheet.statuses.length) missing.push("ATS statuses (only the form's examples were filled in)");
  const statusesNoChoice = sheet.statuses.filter((s) => !s.continueMessages).map((s) => s.name);
  if (statusesNoChoice.length) missing.push(`Whether to keep messaging leads in: ${statusesNoChoice.join(", ")}`);

  const lines = (...items) => items.filter(Boolean).join("\n");
  const steps = [];
  const add = (step) => steps.push(normalizeStep({ body: {}, needsReview: true, ...step }));

  add({
    label: "Verify the client exists",
    method: "GET",
    path: "/clients/verify",
    body: null,
    notes: lines(
      `Look up ${company}.`,
      sheet.tenstreetCompanyId && `Tenstreet company ID: ${sheet.tenstreetCompanyId}`,
      "Then put the client's Lead Assist ID in the client_id variable."
    ),
  });
  add({
    label: "Update client settings",
    method: "PUT",
    path: "/clients/{{client_id}}/settings",
    notes: lines(
      "From the setup sheet:",
      sheet.website && `Website: ${sheet.website}`,
      sheet.address && `Headquarters: ${sheet.address}`,
      sheet.ats && `ATS: ${sheet.ats}`,
      sheet.tenstreetCompanyId && `Tenstreet company ID: ${sheet.tenstreetCompanyId}`,
      `LeadFlex URL: ${sheet.leadflexUrl || "(not on the sheet)"}`,
      sheet.applicationUrl && `Full application link: ${sheet.applicationUrl}`,
      sheet.leadTypes.length ? `Lead types: ${sheet.leadTypes.join(", ")}` : "Lead types: (not chosen on the sheet)",
      sheet.launchDate && `Target launch: ${sheet.launchDate}`,
      "Variables hold each of these, e.g. {{full_application_url}}."
    ),
  });
  add({
    label: "Create client email address",
    method: "POST",
    path: "/clients/{{client_id}}/email",
    notes: sheet.fromEmail
      ? `Send messages from: ${sheet.fromEmail} ({{from_email}})`
      : "The sheet doesn't say which address messages should send from. Ask the client, or skip this step for now.",
  });
  add({
    label: "Create client phone number",
    method: "POST",
    path: "/clients/{{client_id}}/phone",
    notes: lines(
      sheet.contactPhone && `Onboarding contact's phone: ${sheet.contactPhone} ({{contact_phone}})`,
      "Check which number the client wants on its account."
    ),
  });

  // Statuses: the body is known, so these are ready to run.
  sheet.statuses.forEach((status, i) => {
    add({
      label: `Create client status: ${status.name}`,
      method: "POST",
      path: STATUS_PATH,
      body: { name: status.name, priority: i + 1, active: true, not_qualified: false, allow_scheduled_calls: false },
      needsReview: false,
      notes: lines(
        status.meaning && `Means: ${status.meaning}`,
        `Keep messaging leads in this status: ${status.continueMessages || "(not answered on the sheet)"}`
      ),
    });
  });

  // No statuses on the form: the scheduled messages still name statuses,
  // and those have to exist for the messages to work.
  if (!sheet.statuses.length) {
    const named = [...new Set(sheet.messages.flatMap((m) => m.statuses))];
    named.forEach((name, i) => {
      add({
        label: `Create client status: ${name}`,
        method: "POST",
        path: STATUS_PATH,
        body: { name, priority: i + 1, active: true, not_qualified: false, allow_scheduled_calls: false },
        notes: `The sheet's status table is empty, but its scheduled messages use the “${name}” status. Check it matches the status name in ${sheet.ats || "the ATS"}, then save.`,
      });
    });
  }

  // Recruiters → users. Ready when the sheet says they need access, skipped
  // when it says no, and held for review when it doesn't say.
  for (const r of sheet.recruiters) {
    add({
      label: `Create user: ${r.name || r.email}`,
      method: "POST",
      path: "/users",
      body: Object.fromEntries(Object.entries({ name: r.name, email: r.email, phone: e164(r.phone) }).filter(([, v]) => v)),
      needsReview: r.access === "",
      disabled: r.access === "no",
      notes:
        r.access === "yes"
          ? "The sheet says this recruiter needs access credentials."
          : r.access === "no"
            ? "The sheet says this recruiter doesn't need access, so this step is skipped."
            : `The sheet doesn't say whether ${r.name || "this recruiter"} needs access. Save the step to create the user, or tick Skip.`,
    });
  }

  add({
    label: "Load jobs for the client",
    method: "POST",
    path: "/clients/{{client_id}}/jobs/load",
    notes: lines(sheet.ats && `ATS: ${sheet.ats}`, sheet.tenstreetCompanyId && `Tenstreet company ID: ${sheet.tenstreetCompanyId}`),
  });

  for (const msg of sheet.messages) {
    add({
      label: `Scheduled message: ${msg.name}`,
      method: "POST",
      path: "/clients/{{client_id}}/scheduled-messages",
      notes: lines(
        `Channel: ${msg.channel || "?"} · When: ${msg.timing || "?"}${msg.delayHours != null ? ` (${msg.delayHours} h)` : ""} · Statuses: ${msg.statuses.join(", ") || "?"}`,
        `Approval on the sheet: ${msg.approval || "not marked"}`,
        msg.editNotes && `Requested edits: ${msg.editNotes}`,
        "",
        msg.subject && `Subject: ${fillMessage(msg.subject)}`,
        fillMessage(msg.text)
      ),
    });
  }

  const keepMessaging = sheet.statuses.filter((s) => s.continueMessages === "yes").map((s) => s.name);
  add({
    label: "Create auto-triggered messages",
    method: "POST",
    path: "/clients/{{client_id}}/auto-triggered-messages",
    notes: keepMessaging.length
      ? `Keep messaging leads in: ${keepMessaging.join(", ")} (e.g. 7, 30, 60 and 90 days after the status is set).`
      : "The sheet doesn't list which statuses should keep getting messages (it suggests 7, 30, 60 and 90-day messages). Confirm with the client.",
  });
  add({
    label: "Create a Lead ChatGPT question",
    method: "POST",
    path: "/clients/{{client_id}}/chatgpt-questions",
    disabled: true,
    notes: "Nothing on the setup sheet for this; skipped. Untick Skip if the client needs it.",
  });
  add({
    label: "Create a lead email question",
    method: "POST",
    path: "/clients/{{client_id}}/questions",
    disabled: true,
    notes: "Nothing on the setup sheet for this; skipped. Untick Skip if the client needs it.",
  });
  add({
    label: "Assign an ingestion hook",
    method: "POST",
    path: "/clients/{{client_id}}/ingestion-hooks",
    notes: lines(sheet.ats && `Leads come from: ${sheet.ats}`, sheet.tenstreetCompanyId && `Tenstreet company ID: ${sheet.tenstreetCompanyId}`),
  });
  add({
    label: "Create a Twilio phone number",
    method: "POST",
    path: "/clients/{{client_id}}/twilio-client-numbers",
    notes: sheet.areaCode
      ? `Preferred local area code: ${sheet.areaCode} ({{area_code}})`
      : `The sheet doesn't give a preferred area code.${sheet.address ? ` Headquarters: ${sheet.address}.` : ""}`,
  });

  return {
    title: `${sheet.companyName || "New client"} — onboarding`,
    variables,
    steps,
    missing,
  };
}

export function setupFromDocx(buffer, filename = "") {
  const sheet = parseSheet(buffer);
  const built = buildSetupFromSheet(sheet);
  return { ...built, sheet: { ...sheet, filename } };
}
