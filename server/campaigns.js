// Bodies for POST /clients/{client}/scheduled-messages and
// /auto-triggered-messages: { campaigns: [...] }, one campaign per message
// (and per status it is filtered on).

// Merge tags Lead Assist fills in when it sends a message.
export const KNOWN_TAGS = ["lead_first_name", "application_link", "recruiter_name", "lead_jobs", "company name"];

// The setup form's tags, in Lead Assist's spelling.
export function toLeadAssistText(text) {
  return String(text || "").replace(/\[\s*full application link\s*\]/gi, "[application_link]");
}

// Tags in a text that Lead Assist doesn't know, e.g. "[recruiter number]".
export function unknownTags(text) {
  const found = [...String(text || "").matchAll(/\[([^\][]+)\]/g)].map((m) => m[1].trim());
  return [...new Set(found.filter((t) => !KNOWN_TAGS.includes(t.toLowerCase())))];
}

// One campaign for each status the message is filtered on (one with no
// filter when it names none).
export function campaignsForMessage(msg) {
  const units = msg.delayHours == null ? null : Math.round(msg.delayHours);
  const base = {
    message_platform: msg.channel || "",
    time_unit: "hours",
    units,
    title: msg.name,
  };
  if (msg.channel === "email") base.subject = toLeadAssistText(msg.subject);
  base.message = toLeadAssistText(msg.text);
  base.send_to_previously_completed_applicants = false;
  const statuses = msg.statuses?.length ? msg.statuses : [null];
  return statuses.map((status) => ({
    ...base,
    filters: status ? [{ field: "client_status", operator: "equals", value: status }] : [],
    lead_sources: ["All"],
  }));
}

// Why a message from the setup sheet can't be sent as it is.
export function messageReviewReasons(msg) {
  const reasons = [];
  if (msg.approval !== "approved") {
    reasons.push(msg.approval === "edits requested" ? "the client asked for edits" : "the client hasn't approved it");
  }
  if (!["email", "sms"].includes(msg.channel)) reasons.push("it doesn't say whether it's an email or an SMS (set message_platform)");
  if (msg.delayHours == null) reasons.push("its timing couldn't be read (set units)");
  else if (msg.delayHours !== Math.round(msg.delayHours)) reasons.push(`its timing (${msg.timing}) isn't whole hours`);
  if (!msg.statuses?.length) reasons.push("it names no status (filters is empty, so it would go to every lead)");
  if (msg.channel === "email" && !msg.subject) reasons.push("the email has no subject");
  const unknown = unknownTags(toLeadAssistText(`${msg.subject || ""} ${msg.text || ""}`));
  if (unknown.length) reasons.push(`it uses ${unknown.map((t) => `[${t}]`).join(", ")}, which Lead Assist won't fill in`);
  return reasons;
}

// Example campaigns, one email and one SMS, for templates. Their text is an
// example: edit it for the client before sending.
export const EXAMPLE_CAMPAIGNS = [
  {
    message_platform: "email",
    time_unit: "hours",
    units: 48,
    title: "48 hour follow-up email",
    subject: "Still interested in [Company Name]?",
    message:
      "Hi [lead_first_name],\n\nWe have your info, and the next step is the full application. You can complete it here:\n[application_link]\n\n" +
      "Once it’s submitted, our team can move you to the next step.\n– [recruiter_name]\n\nI found these other potential job matches for you:\n[lead_jobs]",
    send_to_previously_completed_applicants: false,
    filters: [{ field: "client_status", operator: "equals", value: "Qualified" }],
    lead_sources: ["All"],
  },
  {
    message_platform: "sms",
    time_unit: "hours",
    units: 48,
    title: "welcome sms 2",
    message:
      "Hi [lead_first_name] — we’re still holding your spot in line at [Company Name]. Finish your full application here when you’re ready: " +
      "[application_link] Reply STOP to opt out.",
    send_to_previously_completed_applicants: false,
    filters: [{ field: "client_status", operator: "equals", value: "Qualified" }],
    lead_sources: ["All"],
  },
];

export const CAMPAIGN_NOTES =
  "Body: { campaigns: [...] }. Each campaign: message_platform (email or sms), time_unit and units (when to send), " +
  "title, subject (email only), message, send_to_previously_completed_applicants, filters (e.g. client_status equals " +
  "Qualified) and lead_sources. Merge tags: [lead_first_name], [Company Name], [application_link], [recruiter_name], [lead_jobs].";

// ---------- from the setup sheet ----------

// Body, review flag and notes for one scheduled message on the setup sheet.
export function scheduledMessageStep(msg, extraReasons = []) {
  const reasons = [...messageReviewReasons(msg), ...extraReasons];
  const notes = [
    reasons.length ? `Needs review: ${reasons.join("; ")}.` : "Ready: approved on the sheet.",
    `From the sheet: ${msg.channel || "?"} · when: ${msg.timing || "?"} · statuses: ${msg.statuses?.join(", ") || "?"} · approval: ${msg.approval || "not marked"}`,
    msg.editNotes && `Requested edits: ${msg.editNotes}`,
    msg.statuses?.length > 1 && "One campaign per status, so the message goes to leads in any of them.",
  ].filter(Boolean);
  return { body: { campaigns: campaignsForMessage(msg) }, needsReview: reasons.length > 0, notes: notes.join("\n") };
}

// One auto-trigger message from the setup form. Each of its statuses must be
// one the client set to "Keep messaging: Yes".
// All of a sheet's messages in one step, so they go to Lead Assist in one
// call: { campaigns: [every message's campaigns] }. The step waits for
// review if any message needs it; its notes say which and why.
export function combinedMessagesStep(messages, extraReasonsFor = () => []) {
  const parts = messages.map((msg) => ({ msg, reasons: [...messageReviewReasons(msg), ...extraReasonsFor(msg)] }));
  const waiting = parts.filter((p) => p.reasons.length);
  const lines = [
    waiting.length
      ? `Needs review: ${waiting.length} of ${parts.length} message${parts.length === 1 ? "" : "s"} can't be sent as they are. Fix them in the body (or remove their campaigns), then press Save step.`
      : `Ready: all ${parts.length} message${parts.length === 1 ? " is" : "s are"} approved on the sheet. They're sent together, in one call.`,
    "",
    ...parts.map(({ msg, reasons }, i) =>
      [
        `${i + 1}. ${msg.name} — ${msg.channel || "?"}, ${msg.timing || "?"}, statuses: ${msg.statuses?.join(", ") || "?"}${msg.statuses?.length > 1 ? " (one campaign each)" : ""}`,
        reasons.length ? `   Needs review: ${reasons.join("; ")}.` : "   Ready.",
        msg.editNotes && `   Requested edits: ${msg.editNotes}`,
      ].filter(Boolean).join("\n")
    ),
  ];
  return {
    body: { campaigns: messages.flatMap(campaignsForMessage) },
    needsReview: waiting.length > 0,
    notes: lines.join("\n"),
  };
}

// Reasons an auto-trigger message's statuses can't be used.
export const keepMessagingReasons = (keepStatuses) => (msg) =>
  (msg.statuses || [])
    .filter((status) => !keepStatuses.includes(status))
    .map((status) => `“${status}” isn't set to Keep messaging: Yes on the sheet`);

export function autoMessageStep(msg, keepStatuses = []) {
  const extra = (msg.statuses || [])
    .filter((status) => !keepStatuses.includes(status))
    .map((status) => `“${status}” isn't set to Keep messaging: Yes on the sheet`);
  return scheduledMessageStep(msg, extra);
}

// Auto-triggered messages: the sheet only says which statuses keep getting
// messages (7, 30, 60 and 90 days after the status is set), not their text.
export function autoTriggeredStep(sheet) {
  const keep = (sheet.statuses || []).filter((s) => s.continueMessages === "yes").map((s) => s.name);
  const campaigns = keep.flatMap((status) =>
    [7, 30, 60, 90].map((days) => ({
      message_platform: "sms",
      time_unit: "hours",
      units: days * 24,
      title: `${status} — ${days} days`,
      message: "",
      send_to_previously_completed_applicants: false,
      filters: [{ field: "client_status", operator: "equals", value: status }],
      lead_sources: ["All"],
    }))
  );
  return {
    body: { campaigns: campaigns.length ? campaigns : structuredClone(EXAMPLE_CAMPAIGNS) },
    needsReview: true,
    notes: [
      campaigns.length
        ? `Keep messaging leads in: ${keep.join(", ")}. A campaign is ready for each at 7, 30, 60 and 90 days: write each message (and remove any you don't need), then save.`
        : "The sheet doesn't list which statuses should keep getting messages. The body holds example campaigns: replace them with the client's, then save.",
      CAMPAIGN_NOTES,
    ].join("\n"),
  };
}

// Problems Lead Assist would reject a { campaigns } body for, checked before
// sending so the step can say which campaigns to fix. Numbers are 1-based,
// as they appear in the step; Lead Assist counts from 0.
export function campaignProblems(body) {
  const campaigns = body && Array.isArray(body.campaigns) ? body.campaigns : null;
  if (!campaigns) return [];
  const problems = [];
  campaigns.forEach((c, i) => {
    const name = `campaign ${i + 1}${c?.title ? ` (“${c.title}”)` : ""}`;
    const missing = [];
    if (!String(c?.message ?? "").trim()) missing.push("message");
    if (c?.message_platform === "email" && !String(c?.subject ?? "").trim()) missing.push("subject");
    if (!["email", "sms"].includes(c?.message_platform)) missing.push("message_platform (email or sms)");
    if (missing.length) problems.push(`${name}: no ${missing.join(", ")}`);
  });
  return problems;
}
