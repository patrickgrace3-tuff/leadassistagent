// The setup-sheet importer, run against a made-up form laid out like the
// real LeadAssist Client Setup Form (no real client data in the repo).

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "la-sheet-"));
process.env.LEADASSIST_DATA_DIR = path.join(tmp, "data");
process.env.LEADASSIST_CONFIG = path.join(tmp, "config.json");

const { readDocx } = await import("../server/docx.js");
const { setupFromDocx, checkboxes, e164 } = await import("../server/sheet.js");

// ---- build a .docx (zip with stored entries) ----
const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
function zip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content, "utf8");
    const nameBuf = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, data);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const para = (text) => `<w:p>${text.split("\n").map((line, i) => `${i ? "<w:r><w:br/></w:r>" : ""}<w:r><w:t xml:space="preserve">${esc(line)}</w:t></w:r>`).join("")}</w:p>`;
const table = (rows) => `<w:tbl>${rows.map((r) => `<w:tr>${r.map((c) => `<w:tc>${para(c)}</w:tc>`).join("")}</w:tr>`).join("")}</w:tbl>`;
const docx = (body) => zip({ "word/document.xml": `<?xml version="1.0"?><w:document xmlns:w="x"><w:body>${body}</w:body></w:document>` });

const FORM = docx(
  para("COMPANY AND ONBOARDING CONTACTS") +
    table([
      ["Company name", "Example Freight LLC"],
      ["Company website", "www. examplefreight.test"],
      ["Headquarters Address", "1 Main St, Springfield"],
      ["Primary onboarding contact", "Pat Example"],
      ["Title / role", "Recruiting Director"],
      ["Email address", "pat@examplefreight.test"],
      ["Phone number", "555.010.1234"],
      ["Target launch date", "March 3, 2027"],
    ]) +
    para("SYSTEM AND APPLICATION DETAILS") +
    table([
      ["Applicant Tracking System (ATS)", "[ x] Tenstreet   [ ] Other: ________"],
      ["Tenstreet company ID (if known)", "4242"],
      ["LeadFlex URL (if known)", ""],
      ["Full application link", "https://apply.example.test/c/ef"],
      ["Preferred local area code", "(555)"],
      ["Email address messages should send from", ""],
    ]) +
    table([
      ["Name", "Email", "Phone", "Need Access Credentials [Yes/No]"],
      ["Rae Recruiter", "rae@examplefreight.test", "555-010-2000", "Yes"],
      ["Sam Sourcer", "sam@examplefreight.test", "555-010-3000", "No"],
      ["Lee Lead", "lee@examplefreight.test", "", ""],
      ["", "", "", ""],
    ]) +
    table([["Lead types to nurture", "☐ Short forms   ☒ Full applications   ☐ Both"], ["Messaging package", "☒ Basic (10,000)   ☐ Pro (25,000)"]]) +
    table([
      ["Welcome email |  Immediate | Status: New", "[x] Approved   [ ] Edits requested"],
      ["Subject: Thanks for your interest in [Company Name]\n\nHi [lead_first_name]! Apply: [FULL APPLICATION LINK]", "Requested edits / notes:"],
      ["24-hour SMS  |  24 hours | Status: New, Attempted Contact", "[ ] Approved   [x] Edits requested"],
      ["Checking in about [Company Name]: [FULL APPLICATION LINK]", "Requested edits / notes: shorter please"],
    ]) +
    table([
      ["ATS status name", "What the status means", "Continue messages?"],
      ["EX. Attempting Contact", "Trying to reach", "[X] Yes [ ] No"],
      ["New", "Fresh lead", "[X] Yes  [ ] No"],
      ["Hired", "Done", "[ ] Yes  [x] No"],
      ["", "", "[ ] Yes  [ ] No"],
    ])
);

test("checkboxes reads [x] and ☒ styles", () => {
  assert.deepEqual(checkboxes("[ x] Tenstreet [ ] Other: ___"), [
    { label: "Tenstreet", checked: true },
    { label: "Other:", checked: false },
  ]);
  assert.deepEqual(checkboxes("☐ A ☒ B").map((c) => c.checked), [false, true]);
});

test("e164 formats US numbers", () => {
  assert.equal(e164("918.348.7489"), "+19183487489");
  assert.equal(e164("1 (918) 348-7489"), "+19183487489");
  assert.equal(e164("+44 20 7946 0000"), "+44 20 7946 0000");
});

test("readDocx keeps tables, cells and line breaks", () => {
  const blocks = readDocx(FORM);
  const first = blocks.find((b) => b.type === "table");
  assert.deepEqual(first.rows[0], ["Company name", "Example Freight LLC"]);
});

test("a filled-in form becomes a setup", () => {
  const { title, variables, steps, missing, sheet } = setupFromDocx(FORM, "form.docx");
  assert.equal(title, "Example Freight LLC — onboarding");
  assert.equal(sheet.ats, "Tenstreet");
  assert.deepEqual(sheet.leadTypes, ["Full applications"]);
  assert.equal(variables.company_website, "www.examplefreight.test");
  assert.equal(variables.contact_phone, "+15550101234");
  // Not on the Word form: listed as missing until filled in.
  for (const label of ["EIN number", "Privacy policy page", "Terms and conditions page"]) assert.ok(missing.includes(label), label);
  assert.equal(variables.tenstreet_company_id, 4242);
  assert.equal(variables.area_code, "555");
  assert.equal(variables.launch_date, "2027-03-03");
  assert.equal(variables.client_id, "");
  assert.equal(variables.identity_client_id, "");
  assert.equal(variables.message_package, 25000); // always 25,000
  assert.equal(variables.event_email, "pat@examplefreight.test"); // the contact email
  const phone = steps.find((s) => s.label === "Create client phone number");
  assert.deepEqual(phone.body, { number: "{{twilio_number|text}}" });
  assert.equal(phone.needsReview, false);
  assert.equal(variables.twilio_number, "");
  assert.ok(!missing.some((m) => /event_email/.test(m)));

  const byLabel = (l) => steps.find((s) => s.label === l);
  // Statuses from the table (examples skipped) are ready to run.
  // All in one call; the Word form has no Not qualified / scheduled calls
  // columns, so those are sent as false (and listed as missing).
  const statuses = byLabel("Create client statuses");
  assert.equal(statuses.needsReview, false);
  assert.equal(statuses.path, "/clients/{{client_id}}/statuses");
  assert.deepEqual(statuses.body.statuses[1], { name: "Hired", priority: 2, active: true, not_qualified: false, allow_scheduled_calls: false });
  assert.equal(statuses.body.statuses.length, 2);
  assert.equal(steps.filter((s) => s.path === "/clients/{{client_id}}/statuses").length, 1);
  assert.ok(missing.some((m) => /Not qualified/.test(m)));
  // Recruiters who need access become users attached to the client.
  assert.equal(sheet.recruiters.length, 3);
  assert.equal(sheet.recruiters[0].access, "yes");
  assert.equal(sheet.recruiters[1].access, "no");
  const rae = byLabel("Create user: Rae Recruiter");
  assert.equal(rae.needsReview, false);
  assert.deepEqual(rae.body, {
    name: "Rae Recruiter",
    email: "rae@examplefreight.test",
    client_id: "{{identity_client_id}}",
    password: "*****",
  });
  assert.equal(rae.api, "users");
  assert.equal(byLabel("Attach Rae Recruiter to the client").path, "/clients/{{client_id}}/users");
  assert.deepEqual(byLabel("Attach Rae Recruiter to the client").body, { user_id: `{{steps.${rae.id}.result.data.data.id}}` });
  assert.ok(!byLabel("Create user: Sam Sourcer")); // access: no
  assert.equal(byLabel("Create user: Lee Lead").needsReview, true); // access not stated
  // All scheduled messages go in one step (one call), as campaigns in
  // Lead Assist's format. One needs edits, so the step waits for review.
  assert.equal(steps.filter((s) => s.path === "/clients/{{client_id}}/scheduled-messages").length, 1);
  const scheduled = byLabel("Create scheduled messages");
  assert.equal(scheduled.needsReview, true);
  assert.deepEqual(scheduled.body.campaigns[0], {
    message_platform: "email",
    time_unit: "hours",
    units: 0,
    title: "Welcome email",
    subject: "Thanks for your interest in [Company Name]",
    message: "Hi [lead_first_name]! Apply: [application_link]",
    send_to_previously_completed_applicants: false,
    filters: [{ field: "client_status", operator: "equals", value: "New" }],
    lead_sources: ["All"],
  });
  // The 24-hour SMS has two statuses: one campaign each.
  assert.deepEqual(scheduled.body.campaigns.slice(1).map((c) => [c.title, c.message_platform, c.units, c.filters[0].value, "subject" in c]), [
    ["24-hour SMS", "sms", 24, "New", false],
    ["24-hour SMS", "sms", 24, "Attempted Contact", false],
  ]);
  assert.match(scheduled.notes, /Needs review: 1 of 2 messages/);
  assert.match(scheduled.notes, /1\. Welcome email .*\n   Ready\./);
  assert.match(scheduled.notes, /2\. 24-hour SMS .*\n   Needs review: the client asked for edits/);
  assert.match(scheduled.notes, /Requested edits: shorter please/);

  assert.ok(missing.includes("LeadFlex URL"));
  assert.ok(missing.includes("Email address messages should send from"));
  assert.ok(!missing.some((m) => /recruiter/i.test(m)));
  assert.ok(missing.some((m) => /Edits were requested for: 24-hour SMS/.test(m)));
  assert.ok(!missing.some((m) => /Approval of these messages/.test(m) && /Welcome email/.test(m)));
});

test("an empty status table falls back to the statuses the messages use", () => {
  const form = docx(
    table([["Company name", "Example Freight LLC"]]) +
      table([
        ["Welcome SMS | Immediate | Status: New", "[ ] Approved"],
        ["Hi!", ""],
        ["24-hour SMS | 24 hours | Status: New, Attempted Contact", "[ ] Approved"],
        ["Hi again", ""],
      ]) +
      table([["ATS status name", "What the status means", "Continue messages?"], ["EX. Need Full App", "x", "[X] Yes"]])
  );
  const { steps, missing } = setupFromDocx(form);
  const statuses = steps.filter((s) => s.path === "/clients/{{client_id}}/statuses");
  assert.equal(statuses.length, 1);
  assert.deepEqual(statuses[0].body.statuses.map((s) => s.name), ["New", "Attempted Contact"]);
  assert.ok(statuses[0].needsReview);
  assert.ok(missing.some((m) => /ATS statuses/.test(m)));
});

test("other documents are rejected with a clear message", () => {
  assert.throws(() => setupFromDocx(docx(para("Hello"))), /doesn't look like the Lead Assist Client Setup Form/);
  assert.throws(() => setupFromDocx(Buffer.from("not a zip")), /isn't a .docx/);
});

export { FORM };

// ---- the online form's CSV ----
const { parseCsv, setupFromFile } = await import("../server/sheet.js");

const CSV = [
  "﻿section,item,field,value",
  "form,,version,1",
  "company,,company_name,\"Example Freight, LLC\"",
  "company,,website,www.examplefreight.test",
  "company,,ein,123456789",
  "company,,privacy_policy_url,https://examplefreight.test/privacy",
  "company,,terms_url,https://examplefreight.test/terms",
  "company,,contact_name,Pat Example",
  "company,,contact_email,pat@examplefreight.test",
  "company,,contact_phone,'+1 555 010 1234",
  "company,,launch_date,2027-01-01",
  "system,,ats,Other",
  "system,,ats_other,Avionte",
  "system,,application_url,https://apply.example.test",
  "system,,area_code,555",
  "leads,,lead_types,Both",
  "message,1,name,Welcome email",
  "message,1,channel,email",
  "message,1,timing,Immediate",
  "message,1,statuses,New",
  "message,1,subject,Hi from [Company Name]",
  "message,1,text,\"Line one, with comma\nLine \"\"two\"\"\"",
  "message,1,approval,approved",
  "message,2,name,7-day SMS",
  "message,2,channel,sms",
  "message,2,timing,7 days",
  "message,2,statuses,\"New, Attempted Contact\"",
  "message,2,text,Still there?",
  "status,1,name,New",
  "status,1,continue_messages,yes",
  "status,1,not_qualified,no",
  "status,1,allow_scheduled_calls,yes",
  "status,2,name,Hired",
  "status,2,continue_messages,no",
  "status,2,not_qualified,no",
  "status,2,allow_scheduled_calls,no",
  "status,3,name,Attempted Contact",
  "status,3,continue_messages,yes",
  "status,3,not_qualified,Yes",
  "status,3,allow_scheduled_calls,no",
  "auto,1,name,30-day check-in",
  "auto,1,channel,sms",
  "auto,1,timing,30 days",
  "auto,1,statuses,\"New, Attempted Contact\"",
  "auto,1,text,Still looking? Apply here: [FULL APPLICATION LINK]",
  "auto,1,approval,approved",
  "auto,2,name,Hired follow-up",
  "auto,2,channel,email",
  "auto,2,timing,7 days",
  "auto,2,status,Hired",
  "auto,2,subject,Welcome aboard",
  "auto,2,text,Congrats [lead_first_name]!",
  "auto,2,approval,approved",
  "recruiter,1,name,Rae Recruiter",
  "recruiter,1,access,yes",
].join("\r\n");

test("parseCsv handles quotes, commas and line breaks", () => {
  const rows = parseCsv('a,b\r\n"x, y","say ""hi""\nthere"\n');
  assert.deepEqual(rows, [["a", "b"], ["x, y", 'say "hi"\nthere']]);
});

test("the online form's CSV becomes the same kind of setup", () => {
  const { title, variables, steps, missing, sheet } = setupFromFile(Buffer.from(CSV), "form.csv");
  assert.equal(title, "Example Freight, LLC — onboarding");
  assert.equal(sheet.ats, "Avionte");
  assert.equal(variables.message_package, 25000);
  assert.equal(variables.package, "Pro");
  const settings = steps.find((s) => s.label === "Update client settings");
  assert.equal(settings.needsReview, false);
  assert.deepEqual(settings.body.tenstreet, { id: "", id_secondary: "", insert_enabled: false, update_enabled: false, recruiter_assignment: "assignAvailableRecruiter" });
  assert.deepEqual(sheet.leadTypes, ["Short forms", "Full applications"]);
  assert.equal(variables.contact_phone, "+15550101234"); // formula guard removed
  assert.equal(variables.ein, "12-3456789");
  assert.equal(variables.privacy_policy_url, "https://examplefreight.test/privacy");
  assert.equal(variables.terms_url, "https://examplefreight.test/terms");
  assert.ok(!missing.some((m) => /EIN|Privacy|Terms/.test(m)));
  assert.equal(variables.launch_date, "2027-01-01"); // not shifted by time zone
  assert.equal(sheet.messages[0].text, 'Line one, with comma\nLine "two"');
  assert.equal(sheet.messages[1].delayHours, 168);
  assert.deepEqual(sheet.messages[1].statuses, ["New", "Attempted Contact"]);
  const statusSteps = steps.filter((s) => s.path === "/clients/{{client_id}}/statuses");
  assert.equal(statusSteps.length, 1); // one call for all statuses
  assert.equal(statusSteps[0].needsReview, false);
  assert.deepEqual(statusSteps[0].body, {
    statuses: [
      { name: "New", priority: 1, active: true, not_qualified: false, allow_scheduled_calls: true },
      { name: "Hired", priority: 2, active: true, not_qualified: false, allow_scheduled_calls: false },
      { name: "Attempted Contact", priority: 3, active: true, not_qualified: true, allow_scheduled_calls: false },
    ],
  });
  assert.ok(!missing.some((m) => /Not qualified/.test(m)));
  const scheduled = steps.find((s) => s.label === "Create scheduled messages");
  assert.equal(scheduled.body.campaigns[0].subject, "Hi from [Company Name]");
  assert.equal(scheduled.body.campaigns.find((c) => c.title === "7-day SMS").units, 168);
  assert.equal(scheduled.needsReview, true); // the 7-day SMS isn't approved
  // Auto-trigger messages from the form: also one step.
  const autoSteps = steps.filter((s) => s.path === "/clients/{{client_id}}/auto-triggered-messages");
  assert.equal(autoSteps.length, 1);
  const auto = autoSteps[0];
  assert.equal(auto.label, "Create auto-triggered messages");
  // Several statuses: one campaign each.
  const base = { message_platform: "sms", time_unit: "hours", units: 720, title: "30-day check-in", message: "Still looking? Apply here: [application_link]", send_to_previously_completed_applicants: false };
  assert.deepEqual(auto.body.campaigns.slice(0, 2), [
    { ...base, filters: [{ field: "client_status", operator: "equals", value: "New" }], lead_sources: ["All"] },
    { ...base, filters: [{ field: "client_status", operator: "equals", value: "Attempted Contact" }], lead_sources: ["All"] },
  ]);
  assert.equal(auto.body.campaigns[2].subject, "Welcome aboard");
  // Hired isn't set to keep messaging, so the step waits for review.
  assert.equal(auto.needsReview, true);
  assert.match(auto.notes, /2\. Hired follow-up .*\n   Needs review: “Hired” isn't set to Keep messaging: Yes/);
  assert.equal(steps.find((s) => s.label === "Create user: Rae Recruiter").needsReview, true); // no email in the CSV
  assert.ok(missing.some((m) => /Email for recruiters: Rae Recruiter/.test(m)));
  assert.ok(missing.some((m) => /Approval of these messages: 7-day SMS/.test(m)));
  // The full form asks for the recruiting phone too; this CSV predates it.
  assert.ok(missing.includes("Recruiting main phone number"));
  const withPhone = setupFromFile(Buffer.from(`${CSV.trimEnd()}\nsystem,,recruiting_phone,(555) 555-0100\n`), "form.csv");
  assert.equal(withPhone.variables.recruiting_phone, "+15555550100");
  assert.equal(withPhone.variables.recruiting_phone_text, "(555) 555-0100");
  assert.ok(!withPhone.missing.includes("Recruiting main phone number"));
});

test("a CSV that isn't from the form is rejected", () => {
  assert.throws(() => setupFromFile(Buffer.from("name,email\nA,b"), "x.csv"), /isn't from the Lead Assist Client Setup Form/);
});

test("the Lite form's CSV becomes a messaging-only setup", async () => {
  const { setupFromFile } = await import("../server/sheet.js");
  const rows = [
    ["section", "item", "field", "value"],
    ["company", "", "form_type", "lite"],
    ["company", "", "company_name", "Example Freight"],
    ["system", "", "application_url", "https://apply.example.test"],
    ["system", "", "recruiting_phone", "(555) 555-0100"],
    ...[
      ["Welcome SMS", "Immediate", "Hi [lead_first_name], thanks for your interest in Example Freight! Apply: https://apply.example.test Call (555) 555-0100."],
      ["7-hour SMS", "7 hours", "Hi [lead_first_name], apply: https://apply.example.test"],
      ["24-hour SMS", "24 hours", "Hi [lead_first_name], still interested? https://apply.example.test"],
    ].flatMap(([name, timing, text], i) =>
      Object.entries({ name, channel: "sms", timing, statuses: "New", text, approval: "approved" }).map(([k, v]) => ["message", String(i + 1), k, v])
    ),
  ];
  const csv = rows.map((r) => r.map((c) => `"${c}"`).join(",")).join("\n");
  const built = setupFromFile(Buffer.from(csv), "form.csv");
  assert.equal(built.title, "Example Freight — Lite messaging");
  assert.deepEqual(built.missing, []);
  assert.equal(built.variables.recruiting_phone, "+15555550100");
  assert.deepEqual(built.steps.map((s) => s.label), ["Verify the client exists", "Update client settings", "Create client email address", "Create client phone number", "Assign an ingestion hook", "Create scheduled messages"]);
  assert.ok(built.steps.slice(0, 5).every((s) => !s.needsReview));
  assert.deepEqual(built.steps[4].body, { ingestion_hook_id: 1 });
  assert.equal(built.steps[1].body.account_name, "{{company_name}}");
  assert.equal(built.variables.message_package, 25000);
  assert.ok("twilio_number" in built.variables);
  for (const gone of ["event_email", "from_email", "tenstreet_company_id", "leadflex_url"]) assert.ok(!(gone in built.variables), gone);
  const settings = JSON.stringify(built.steps[1].body);
  for (const gone of ["event_email", "email_from", "tenstreet", "leadflex_endpoint"]) assert.ok(!settings.includes(gone), gone);
  const messages = built.steps[5];
  assert.equal(messages.needsReview, false, messages.notes);
  assert.deepEqual(messages.body.campaigns.map((c) => [c.title, c.message_platform, c.units]), [["Welcome SMS", "sms", 0], ["7-hour SMS", "sms", 7], ["24-hour SMS", "sms", 24]]);
  assert.deepEqual(messages.body.campaigns[0].filters, [{ field: "client_status", operator: "equals", value: "New" }]);
});
