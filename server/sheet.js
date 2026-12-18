// Reads the "Lead Assist Client Setup Form" (.docx) and turns it into a setup
// that gets the client account itself running (the Client Onboarding
// endpoints): variables for every value on the form, ready-to-run steps where
// the API body is known (statuses), "needs review" steps with the form's
// details attached for everything else, and a list of what the form left
// blank. Each recruiter who needs access gets a user (POST /users, which
// creates the user or finds the existing one) and is attached to the client.

import { readDocx } from "./docx.js";
import { autoTriggeredStep, combinedMessagesStep, keepMessagingReasons } from "./campaigns.js";
import { normalizeStep, CLIENT_SETTINGS_BODY, CLIENT_SETTINGS_NOTES, DEFAULT_PACKAGE, MESSAGE_PACKAGES, PHONE_BODY, PHONE_NOTES, statusesStep, liteSettingsBody, LITE_SETTINGS_NOTES, liteMessagesStep, liteIngestionStep, patchUserStep, USER_NOTES, ATTACH_PATH, ATTACH_NOTES, applicationStep } from "./store.js";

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
  [/^ein( number)?$/, "ein"],
  [/^privacy policy( page)?/, "privacyPolicyUrl"],
  [/^terms (and )?conditions( page)?/, "termsUrl"],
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
    ein: "",
    privacyPolicyUrl: "",
    termsUrl: "",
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
    autoMessages: [],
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
    throw new Error("This doesn't look like the Lead Assist Client Setup Form: none of its sections were found.");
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
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text; // already a date (and not shifted by time zone)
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

// "123456789" → "12-3456789"; anything else is kept as written.
function einText(value) {
  const digits = String(value || "").replace(/\D/g, "");
  return digits.length === 9 ? `${digits.slice(0, 2)}-${digits.slice(2)}` : String(value || "").trim();
}

// Client settings: the standard body, with the Tenstreet sync off when the
// client uses another ATS (so no Tenstreet ID is needed).
function settingsBody(sheet) {
  const body = structuredClone(CLIENT_SETTINGS_BODY);
  if (sheet.ats && !/tenstreet/i.test(sheet.ats)) {
    body.tenstreet = { ...body.tenstreet, id: "", insert_enabled: false, update_enabled: false };
  }
  return body;
}

// Client settings, email address and phone number: the same three steps
// for the full form and the Lite form.
function accountSteps(sheet) {
  const lines = (...items) => items.filter(Boolean).join("\n");
  const out = [];
  out.push({
    label: "Update client settings",
    method: "PUT",
    path: "/clients/{{client_id}}/settings",
    body: settingsBody(sheet),
    needsReview: false,
    notes: lines(
      CLIENT_SETTINGS_NOTES,
      " ",
      "From the setup sheet:",
      sheet.website && `Website: ${sheet.website}`,
      sheet.address && `Headquarters: ${sheet.address}`,
      sheet.ein && `EIN: ${einText(sheet.ein)}`,
      sheet.privacyPolicyUrl && `Privacy policy: ${sheet.privacyPolicyUrl}`,
      sheet.termsUrl && `Terms and conditions: ${sheet.termsUrl}`,
      sheet.ats && `ATS: ${sheet.ats}`,
      sheet.tenstreetCompanyId && `Tenstreet company ID: ${sheet.tenstreetCompanyId}`,
      `LeadFlex URL: ${sheet.leadflexUrl || "(not on the sheet)"}`,
      sheet.applicationUrl && `Full application link: ${sheet.applicationUrl}`,
      sheet.leadTypes.length ? `Lead types: ${sheet.leadTypes.join(", ")}` : "Lead types: (not chosen on the sheet)",
      `Messaging package: ${MESSAGE_PACKAGES[DEFAULT_PACKAGE].toLocaleString("en-US")} messages`,
      sheet.launchDate && `Target launch: ${sheet.launchDate}`,
      "Variables hold each of these, e.g. {{full_application_url}}."
    ),
  });
  out.push({
    label: "Create client email address",
    method: "POST",
    path: "/clients/{{client_id}}/email",
    needsReview: false,
    notes: lines(
      "Sets up the client's email using its Lead Assist client ID (client_id); nothing else is sent.",
      sheet.fromEmail ? `Messages send from: ${sheet.fromEmail} ({{from_email}}, set in client settings)` : "The sheet doesn't say which address messages should send from."
    ),
  });
  out.push({
    label: "Create client phone number",
    method: "POST",
    path: "/clients/{{client_id}}/phone",
    body: structuredClone(PHONE_BODY),
    needsReview: false,
    notes: lines(
      PHONE_NOTES,
      sheet.areaCode
        ? `Preferred local area code: ${sheet.areaCode} ({{area_code}})`
        : `The sheet doesn't give a preferred area code.${sheet.address ? ` Headquarters: ${sheet.address}.` : ""}`,
      sheet.contactPhone && `Onboarding contact's phone (for reference): ${sheet.contactPhone} ({{contact_phone}})`
    ),
  });
  return out;
}

export function buildSetupFromSheet(sheet) {
  if (sheet.formType === "lite") return buildLiteSetup(sheet);
  const company = sheet.companyName || "the client";

  const variables = {
    client_id: "",
    identity_client_id: "",
    twilio_number: "",
    company_name: sheet.companyName,
    company_website: sheet.website,
    hq_address: sheet.address,
    ein: einText(sheet.ein),
    privacy_policy_url: sheet.privacyPolicyUrl || "",
    terms_url: sheet.termsUrl || "",
    contact_name: sheet.contactName,
    contact_title: sheet.contactTitle,
    contact_email: sheet.contactEmail,
    contact_phone: e164(sheet.contactPhone),
    launch_date: sheet.launchDateIso || sheet.launchDate,
    ats: sheet.ats,
    tenstreet_company_id: /^\d+$/.test(sheet.tenstreetCompanyId) ? Number(sheet.tenstreetCompanyId) : sheet.tenstreetCompanyId,
    leadflex_url: sheet.leadflexUrl,
    full_application_url: sheet.applicationUrl,
    recruiting_phone: e164(sheet.recruitingPhone),
    recruiting_phone_text: sheet.recruitingPhone,
    area_code: sheet.areaCode,
    from_email: sheet.fromEmail,
    // Lead event emails go to the onboarding contact.
    event_email: sheet.contactEmail,
    lead_types: sheet.leadTypes.join(", "),
    // Every client gets the same messaging package.
    package: DEFAULT_PACKAGE,
    message_package: MESSAGE_PACKAGES[DEFAULT_PACKAGE],
  };

  // What the form left open.
  const missing = [];
  const need = (value, label) => !value && missing.push(label);
  need(sheet.companyName, "Company name");
  need(sheet.contactEmail, "Onboarding contact email");
  need(sheet.ein, "EIN number");
  need(sheet.privacyPolicyUrl, "Privacy policy page");
  need(sheet.termsUrl, "Terms and conditions page");
  need(sheet.ats, "Applicant tracking system");
  if (/tenstreet/i.test(sheet.ats)) need(sheet.tenstreetCompanyId, "Tenstreet company ID");
  need(sheet.applicationUrl, "Full application link");
  need(sheet.recruitingPhone, "Recruiting main phone number");
  need(sheet.leadflexUrl, "LeadFlex URL");
  need(sheet.areaCode, "Preferred local area code");
  need(sheet.fromEmail, "Email address messages should send from");
  if (!sheet.leadTypes.length) missing.push("Lead types to nurture (short forms, full applications or both)");
  const autoUnapproved = (sheet.autoMessages || []).filter((m) => m.approval !== "approved").map((m) => m.name);
  if (autoUnapproved.length) missing.push(`Approval of these auto-trigger messages: ${autoUnapproved.join(", ")}`);
  const unapproved = sheet.messages.filter((m) => !m.approval).map((m) => m.name);
  if (unapproved.length) missing.push(`Approval of these messages: ${unapproved.join(", ")}`);
  const edits = sheet.messages.filter((m) => m.approval === "edits requested").map((m) => m.name);
  if (edits.length) missing.push(`Edits were requested for: ${edits.join(", ")}`);
  const noEmail = sheet.recruiters.filter((r) => r.access !== "no" && !r.email).map((r) => r.name);
  if (noEmail.length) missing.push(`Email for recruiters: ${noEmail.join(", ")}`);
  if (!sheet.statuses.length) missing.push("ATS statuses (only the form's examples were filled in)");
  const statusesNoChoice = sheet.statuses.filter((s) => !s.continueMessages).map((s) => s.name);
  if (statusesNoChoice.length) missing.push(`Whether to keep messaging leads in: ${statusesNoChoice.join(", ")}`);
  const statusesNoFlags = sheet.statuses.filter((s) => s.notQualified === undefined || s.notQualified === "" || s.allowScheduledCalls === undefined || s.allowScheduledCalls === "").map((s) => s.name);
  if (statusesNoFlags.length) missing.push(`Not qualified / allow scheduled calls (sent as No) for: ${statusesNoFlags.join(", ")}`);

  const lines = (...items) => items.filter(Boolean).join("\n");
  const steps = [];
  const add = (step) => steps.push(normalizeStep({ body: {}, needsReview: true, ...step }));

  add({
    label: "Verify the client exists",
    method: "GET",
    path: "/clients/verify",
    query: { conversion_identity_id: "{{identity_client_id}}" },
    body: null,
    needsReview: false,
    notes: lines(
      `Looks ${company} up by its Identity server ID (identity_client_id).`,
      sheet.tenstreetCompanyId && `Tenstreet company ID: ${sheet.tenstreetCompanyId}`,
      "Then put the client's Lead Assist ID in client_id."
    ),
  });
  accountSteps(sheet).forEach(add);

  // Statuses: all in one call. The body is known, so it's ready to run.
  // A Not qualified / Allow scheduled calls answer left blank is sent as No.
  const yes = (v) => v === "yes";
  if (sheet.statuses.length) {
    add(statusesStep(
      sheet.statuses.map((status, i) => ({
        name: status.name,
        priority: i + 1,
        active: true,
        not_qualified: yes(status.notQualified),
        allow_scheduled_calls: yes(status.allowScheduledCalls),
      })),
      {
        notes: lines(
          `${sheet.statuses.length} statuses, created together in one call.`,
          ...sheet.statuses.map((status, i) => lines(
            `${i + 1}. ${status.name}${status.meaning ? ` — ${status.meaning}` : ""}`,
            `   Keep messaging: ${status.continueMessages || "(not answered)"} · Not qualified: ${status.notQualified || "(not answered, sent as no)"} · Allow scheduled calls: ${status.allowScheduledCalls || "(not answered, sent as no)"}`
          ))
        ),
      }
    ));
  } else {
    // No statuses on the form: the scheduled messages still name statuses,
    // and those have to exist for the messages to work.
    const named = [...new Set(sheet.messages.flatMap((m) => m.statuses))];
    if (named.length) {
      add(statusesStep(
        named.map((name, i) => ({ name, priority: i + 1, active: true, not_qualified: false, allow_scheduled_calls: false })),
        {
          needsReview: true,
          notes: `The sheet's status table is empty, but its scheduled messages use these statuses: ${named.join(", ")}. Check they match the status names in ${sheet.ats || "the ATS"} (and set not_qualified / allow_scheduled_calls), then save.`,
        }
      ));
    }
  }

  add({
    label: "Load jobs for the client",
    method: "POST",
    path: "/clients/{{client_id}}/jobs/load",
    needsReview: false,
    notes: lines("Loads the client's jobs using its Lead Assist client ID (client_id); nothing else is sent.", sheet.ats && `ATS: ${sheet.ats}`, sheet.tenstreetCompanyId && `Tenstreet company ID: ${sheet.tenstreetCompanyId}`),
  });

  // All scheduled messages in one step: one call to Lead Assist.
  if (sheet.messages.length) {
    add({
      label: "Create scheduled messages",
      method: "POST",
      path: "/clients/{{client_id}}/scheduled-messages",
      ...combinedMessagesStep(sheet.messages),
    });
  }

  // Auto-trigger messages from the form, also in one step; without any, one
  // step with a campaign to write for each status that keeps messaging.
  const keepStatuses = sheet.statuses.filter((st) => st.continueMessages === "yes").map((st) => st.name);
  if (sheet.autoMessages?.length) {
    add({
      label: "Create auto-triggered messages",
      method: "POST",
      path: "/clients/{{client_id}}/auto-triggered-messages",
      ...combinedMessagesStep(sheet.autoMessages, keepMessagingReasons(keepStatuses)),
    });
  } else {
    add({
      label: "Create auto-triggered messages",
      method: "POST",
      path: "/clients/{{client_id}}/auto-triggered-messages",
      ...autoTriggeredStep(sheet),
    });
  }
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

  // Users: one per recruiter who needs access. POST /users returns the
  // existing user when the email is already taken, and the attach call is a
  // no-op when already attached, so re-running these is safe.
  for (const r of sheet.recruiters) {
    if (r.access === "no") continue;
    const who = r.name || r.email;
    const unsure = r.access !== "yes";
    const noEmail = !r.email;
    add({
      label: `Create user: ${who}`,
      method: "POST",
      api: "users",
      path: "/users",
      body: patchUserStep({ method: "POST", path: "/users", body: { name: r.name || r.email, email: r.email, client_id: "{{identity_client_id}}" } }).body,
      needsReview: unsure || noEmail,
      notes: lines(
        noEmail && "The sheet has no email for this recruiter: add it to the body.",
        unsure && "The sheet doesn't say whether this recruiter needs access.",
        r.phone && `Phone: ${r.phone}`,
        USER_NOTES
      ),
    });
    const created = steps.at(-1);
    add(applicationStep(created.id, { label: `Give ${who} application 7`, needsReview: unsure || noEmail }));
    add({
      label: `Attach ${who} to the client`,
      method: "POST",
      path: ATTACH_PATH,
      body: { user_id: `{{steps.${created.id}.result.data.data.id}}` },
      needsReview: unsure || noEmail,
      notes: ATTACH_NOTES,
    });
  }

  return {
    title: `${sheet.companyName || "New client"} — onboarding`,
    variables,
    steps,
    missing,
  };
}

// The Lite form: the company, its application link and recruiting phone
// number, and three SMS messages (immediate, 7 hours, 24 hours) with those
// filled in. The setup is the standard Lite one: verify the client, update
// its settings (without event email, from address, Tenstreet or LeadFlex),
// create its email address and phone number, then create the messages.
export function buildLiteSetup(sheet) {
  const company = sheet.companyName || "the client";
  const variables = {
    client_id: "",
    identity_client_id: "",
    twilio_number: "",
    company_name: sheet.companyName,
    full_application_url: sheet.applicationUrl,
    recruiting_phone: e164(sheet.recruitingPhone),
    recruiting_phone_text: sheet.recruitingPhone,
    package: DEFAULT_PACKAGE,
    message_package: MESSAGE_PACKAGES[DEFAULT_PACKAGE],
  };
  const missing = [];
  if (!sheet.companyName) missing.push("Company name");
  if (!sheet.applicationUrl) missing.push("Full application link");
  if (!sheet.recruitingPhone) missing.push("Recruiting main phone number");
  const steps = [
    {
      label: "Verify the client exists",
      method: "GET",
      path: "/clients/verify",
      query: { conversion_identity_id: "{{identity_client_id}}" },
      body: null,
      needsReview: false,
      notes: `Looks ${company} up by its Identity server ID (identity_client_id). Then put the client's Lead Assist ID in client_id.`,
    },
    ...accountSteps(sheet).map((st) => (st.method === "PUT" ? { ...st, body: liteSettingsBody(), notes: LITE_SETTINGS_NOTES } : st)),
    liteIngestionStep(),
  ];
  // No messages in the answers (e.g. an older page): the standard three,
  // filled from variables when the step runs.
  if (!sheet.messages.length) steps.push(liteMessagesStep());
  else {
    const step = combinedMessagesStep(sheet.messages);
    steps.push({
      label: "Create scheduled messages",
      method: "POST",
      path: "/clients/{{client_id}}/scheduled-messages",
      ...step,
      notes: [
        "From the Lite form: the client's company name, application link and recruiting phone number are already in the text; Lead Assist fills in [lead_first_name].",
        `Each message goes to leads in the “${sheet.messages[0].statuses.join(", ") || "?"}” status: change the filters in the body if this client's status is named differently.`,
        sheet.recruitingPhone && `Recruiting phone: ${sheet.recruitingPhone}`,
        "",
        step.notes,
      ].filter((x) => x !== false && x != null).join("\n"),
    });
  }
  return {
    title: `${sheet.companyName || "New client"} — Lite messaging`,
    variables,
    steps: steps.map((st) => normalizeStep({ body: {}, needsReview: true, ...st })),
    missing,
  };
}

export function setupFromDocx(buffer, filename = "") {
  const sheet = parseSheet(buffer);
  const built = buildSetupFromSheet(sheet);
  return { ...built, sheet: { ...sheet, filename } };
}

// ---------- the online form's CSV ----------

// RFC 4180 CSV: quoted fields may hold commas, quotes ("") and line breaks.
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  text = String(text).replace(/^\ufeff/, "");
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(cell);
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += c;
  }
  if (cell !== "" || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c !== ""));
}

// A scheduled or auto-trigger message row from the form's CSV.
function csvMessage(m, statuses) {
  const lower = (v) => String(v || "").toLowerCase();
  const head = parseMessageHeader(`${m.name || "Message"} | ${m.timing || ""} | Status: ${statuses || ""}`) || {};
  return {
    name: m.name || "Message",
    channel: ["sms", "email"].includes(lower(m.channel)) ? lower(m.channel) : head.channel || "",
    timing: m.timing || "",
    delayHours: head.delayHours ?? null,
    statuses: head.statuses || [],
    subject: m.subject || "",
    text: m.text || "",
    approval: ["approved", "edits requested"].includes(lower(m.approval)) ? lower(m.approval) : "",
    editNotes: m.edit_notes || "",
  };
}

// The form writes one answer per row: section, item, field, value.
export function sheetFromCsv(text) {
  const rows = parseCsv(text);
  const header = (rows[0] || []).map((h) => h.trim().toLowerCase());
  if (header.join(",") !== "section,item,field,value") {
    throw new Error("This CSV isn't from the Lead Assist Client Setup Form (its first row should be: section,item,field,value).");
  }
  // The form puts ' before values starting with = + - @ so spreadsheets
  // don't treat them as formulas; take it off again.
  const unguard = (v) => (/^'[=+\-@]/.test(v) ? v.slice(1) : v);
  const flat = {};
  const groups = { message: [], status: [], recruiter: [], auto: [] };
  for (const [section, item, field, rawValue = ""] of rows.slice(1)) {
    const value = unguard(rawValue).trim();
    if (groups[section]) {
      const i = Number(item) - 1;
      if (!(i >= 0)) continue;
      (groups[section][i] ||= {})[field] = value;
    } else if (section !== "form") {
      flat[field] = value;
    }
  }

  const lower = (v) => String(v || "").toLowerCase();
  const sheet = {
    formType: flat.form_type === "lite" ? "lite" : "",
    recruitingPhone: flat.recruiting_phone || "",
    companyName: flat.company_name || "",
    website: (flat.website || "").replace(/\s+/g, ""),
    address: flat.address || "",
    ein: flat.ein || "",
    privacyPolicyUrl: (flat.privacy_policy_url || "").replace(/\s+/g, ""),
    termsUrl: (flat.terms_url || "").replace(/\s+/g, ""),
    contactName: flat.contact_name || "",
    contactTitle: flat.contact_title || "",
    contactEmail: flat.contact_email || "",
    contactPhone: flat.contact_phone || "",
    launchDate: flat.launch_date || "",
    ats: flat.ats === "Other" ? flat.ats_other || "Other" : flat.ats || "",
    tenstreetCompanyId: flat.tenstreet_company_id || "",
    leadflexUrl: flat.leadflex_url || "",
    applicationUrl: flat.application_url || "",
    areaCode: (flat.area_code || "").replace(/\D/g, "").slice(0, 3),
    fromEmail: flat.from_email || "",
    leadTypes: flat.lead_types === "Both" ? ["Short forms", "Full applications"] : flat.lead_types ? [flat.lead_types] : [],
    recruiters: groups.recruiter.filter(Boolean).filter((r) => r.name || r.email).map((r) => ({
      name: r.name || "",
      email: r.email || "",
      phone: r.phone || "",
      access: ["yes", "no"].includes(lower(r.access)) ? lower(r.access) : "",
    })),
    messages: groups.message.filter(Boolean).filter((m) => m.name || m.text).map((m) => csvMessage(m, m.statuses)),
    // Older forms sent one "status"; now "statuses" can list several.
    autoMessages: groups.auto.filter(Boolean).filter((m) => m.name || m.text || m.statuses || m.status).map((m) => csvMessage(m, m.statuses || m.status)),
    statuses: groups.status.filter(Boolean).filter((x) => x.name).map((x) => ({
      name: x.name,
      meaning: x.meaning || "",
      continueMessages: ["yes", "no"].includes(lower(x.continue_messages)) ? lower(x.continue_messages) : "",
      notQualified: ["yes", "no"].includes(lower(x.not_qualified)) ? lower(x.not_qualified) : "",
      allowScheduledCalls: ["yes", "no"].includes(lower(x.allow_scheduled_calls)) ? lower(x.allow_scheduled_calls) : "",
    })),
  };
  sheet.launchDateIso = isoDate(sheet.launchDate);
  return sheet;
}

// A setup from either kind of setup sheet: the Word form or the online
// form's CSV. The file's first bytes decide, not just its name.
export function setupFromFile(buffer, filename = "") {
  const isZip = buffer.length > 4 && buffer.readUInt32LE(0) === 0x04034b50;
  if (isZip) return setupFromDocx(buffer, filename);
  if (/\.docx$/i.test(filename)) throw new Error("This .docx file is damaged or isn't a Word document.");
  const sheet = sheetFromCsv(buffer.toString("utf8"));
  if (!sheet.companyName) throw new Error("The CSV has no company name.");
  return { ...buildSetupFromSheet(sheet), sheet: { ...sheet, filename } };
}
