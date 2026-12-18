// Profile questions: the questions the Conversion Identity server keeps a
// client's answers to (ID, subtopic, question type, short name), imported
// from a spreadsheet. Each can be mapped to a field of the client setup form,
// so the form can be filled in from the client's answers instead of retyped.
//
// The answers will come from an Identity server endpoint (by the client's
// Conversion Identity ID) that isn't available yet; prefillFromAnswers is
// what turns them into form answers once it is.

import { readXlsx } from "./xlsx.js";
import { parseCsv } from "./sheet.js";

// The setup form's single-value fields a question can fill in.
export const FORM_FIELDS = [
  { key: "company_name", label: "Company name" },
  { key: "website", label: "Company website" },
  { key: "address", label: "Headquarters address" },
  { key: "ein", label: "EIN number" },
  { key: "privacy_policy_url", label: "Privacy policy page" },
  { key: "terms_url", label: "Terms and conditions page" },
  { key: "contact_name", label: "Primary onboarding contact" },
  { key: "contact_title", label: "Contact title / role" },
  { key: "contact_email", label: "Contact email address" },
  { key: "contact_phone", label: "Contact phone number" },
  { key: "launch_date", label: "Target launch date" },
  { key: "ats", label: "Applicant tracking system (ATS)" },
  { key: "ats_other", label: "Which ATS (other)" },
  { key: "tenstreet_company_id", label: "Tenstreet company ID" },
  { key: "leadflex_url", label: "LeadFlex URL" },
  { key: "application_url", label: "Full application link" },
  { key: "recruiting_phone", label: "Recruiting main phone number (Lite)" },
  { key: "area_code", label: "Preferred local area code" },
  { key: "from_email", label: "Email address messages send from" },
];
export const FORM_FIELD_KEYS = new Set(FORM_FIELDS.map((f) => f.key));

// Password questions are never mapped: the app doesn't keep passwords.
export const isSecretQuestion = (q) => /password/i.test(`${q.type} ${q.name}`);

const COLUMNS = {
  id: /^(question\s*)?id$/i,
  subtopic: /sub\s*topic|topic|section|category/i,
  type: /type/i,
  name: /short\s*name|^name$|question/i,
};

export function questionsFromRows(rows) {
  const at = rows.findIndex((r) => r.some((c) => COLUMNS.id.test(String(c).trim())) && r.some((c) => /short\s*name|^name$/i.test(String(c).trim())));
  if (at === -1) throw new Error('Couldn\'t find the header row: the sheet needs "ID", "Subtopic", "QuestionType" and "Short Name" columns.');
  const header = rows[at].map((c) => String(c).trim());
  const col = {};
  for (const key of ["id", "type", "subtopic", "name"]) col[key] = header.findIndex((c, i) => c && COLUMNS[key].test(c) && !Object.values(col).includes(i));
  return rows
    .slice(at + 1)
    .filter((r) => r.some((c) => String(c).trim()))
    .map((r) => ({
      id: String(r[col.id] ?? "").trim(),
      subtopic: col.subtopic === -1 ? "" : String(r[col.subtopic] ?? "").trim(),
      type: col.type === -1 ? "" : String(r[col.type] ?? "").trim(),
      name: String(r[col.name] ?? "").trim(),
    }));
}

export function questionsFromFile({ filename = "", data = "" }) {
  const buffer = Buffer.from(String(data), "base64");
  if (!buffer.length) throw new Error("Choose a file first.");
  const rows = /\.csv$/i.test(filename) || buffer[0] !== 0x50 ? parseCsv(buffer.toString("utf8")) : readXlsx(buffer);
  return questionsFromRows(rows);
}

// The client's answers ({ question id: answer }, or a list of
// { question_id, answer }) → setup form answers, through the mapping.
export function prefillFromAnswers(questions, answers) {
  const byId = new Map();
  if (Array.isArray(answers)) {
    for (const a of answers) byId.set(String(a?.question_id ?? a?.id ?? ""), a?.answer ?? a?.value);
  } else for (const [k, v] of Object.entries(answers || {})) byId.set(String(k), v);
  const out = {};
  for (const q of questions) {
    if (!q.field || isSecretQuestion(q) || !byId.has(q.id)) continue;
    const v = byId.get(q.id);
    const text = Array.isArray(v) ? v.join(", ") : v == null ? "" : String(v).trim();
    if (text) out[q.field] = text;
  }
  return out;
}
