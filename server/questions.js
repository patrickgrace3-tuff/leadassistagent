// Jira tasks → lead email questions: turns a ticket's description into the
// bodies for POST /clients/{client}/questions, one per question:
//   { key, rank, question_regex }
// where key is one of Lead Assist's lead fields (QUESTION_KEYS).
//
// The built-in parser reads tickets written like
//   *Question 1:* Do you own your own truck?
//   * Yes — Allow applicant to proceed.
//   * No — Display Question 2.
// For tickets written some other way, "Draft with Claude" asks the Claude API
// (only when ANTHROPIC_API_KEY is set on the server, e.g. in Render's
// environment; the key is never stored by the app or sent to the browser). Either way the bodies are shown
// for review and editing before anything is sent to Lead Assist.

// The Claude SDK is loaded only when drafting with Claude, so the app still
// starts on a copy where `npm install` hasn't been run since it was added.
const loadSdk = async () => {
  try {
    return (await import("@anthropic-ai/sdk")).default;
  } catch {
    throw new Error("The Claude SDK isn't installed here: run npm install, then restart the app.");
  }
};

export const QUESTIONS_PATH = "/clients/{client_id}/questions";

const QUESTION_LINE = /^\s*[*_]*\s*(?:question|q)\s*#?\s*(\d+)\s*[*_]*\s*[:.)\-–—]?\s*[*_]*\s*[:.\-–—]?\s*(.+?)\s*$/i;
const OPTION_LINE = /^\s*(?:[*•#\-–]+|\d+[.)]|[a-z][.)])\s+(.+?)\s*$/i;
const OUTCOME_SPLIT = /^(.+?)\s+(?:[—–]|-{1,2}|:|=>|->|→)\s+(.+)$/;

const clean = (s) => String(s || "").replace(/[*_{}]+/g, "").replace(/\s+/g, " ").trim();
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The lead fields a question can be saved to, as Lead Assist lists them.
// The value sent is the label in snake_case ("Custom Field 9" → custom_field_9).
export const QUESTION_KEY_LABELS = [
  "accidents", "Application link", "CDL", "City", "City and State",
  "Custom Field 1", "Custom Field 2", "Custom Field 3", "Custom Field 4", "Custom Field 5",
  "Custom Field 6", "Custom Field 7", "Custom Field 8", "Custom Field 9", "Custom Field 10",
  "Driver Type", "DUI", "Email", "First Name", "Last Name", "Min Age", "Most Important",
  "Numeric Experience", "Opt-in (I Agree)", "Phone", "Preferred Platform", "Rating",
  "Recruiter Email", "Reference", "Source", "State", "Text Experience",
  "When Looking to Change", "Worklist ID", "Zip",
];
export const keyValue = (label) => label.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
export const QUESTION_KEYS = QUESTION_KEY_LABELS.map((label) => ({ label, value: keyValue(label) }));
const KEY_VALUES = new Set(QUESTION_KEYS.map((k) => k.value));
const CUSTOM_KEYS = QUESTION_KEYS.filter((k) => /^custom_field_\d+$/.test(k.value)).map((k) => k.value);

// A standard field a question is clearly about; otherwise null (it then gets
// the next free Custom Field).
const STANDARD = [
  [/\bdui\b|\bdwi\b|driving under the influence/i, "dui"],
  [/\bcdl\b|commercial driver'?s? licen[cs]e/i, "cdl"],
  [/accident/i, "accidents"],
  [/how (?:many|much) .*experience|years? of experience/i, "numeric_experience"],
  [/how old|\bage\b|years old/i, "min_age"],
  [/when .*(?:looking|plan(?:ning)?) to (?:change|switch|move)/i, "when_looking_to_change"],
  [/most important/i, "most_important"],
  [/owner.?operator|company driver|lease.?purchase|type of driv/i, "driver_type"],
];
export function standardKey(question) {
  return STANDARD.find(([re]) => re.test(question))?.[1] || null;
}
const nextCustom = (taken) => CUSTOM_KEYS.find((k) => !taken.has(k)) || "custom_field_1";

// The bodies from a ticket written as "Question N: …" with bulleted answers.
// Returns [] when the description isn't in that shape.
export function parseQuestions(description) {
  const questions = [];
  let current = null;
  for (const raw of String(description || "").split(/\r?\n/)) {
    const q = raw.match(QUESTION_LINE);
    if (q) {
      current = { number: Number(q[1]), text: clean(q[2]), options: [] };
      questions.push(current);
      continue;
    }
    const o = current && raw.match(OPTION_LINE);
    if (o) {
      const text = clean(o[1]);
      const split = text.match(OUTCOME_SPLIT);
      current.options.push({ label: clean(split ? split[1] : text), outcome: clean(split ? split[2] : "") });
    }
  }
  const taken = new Set();
  return questions
    .filter((q) => q.text)
    .map((q, i) => {
      const key = standardKey(q.text) && !taken.has(standardKey(q.text)) ? standardKey(q.text) : nextCustom(taken);
      taken.add(key);
      return {
        body: { key, rank: i + 1, question_regex: escapeRegex(q.text) },
        question: q.text,
        // What the ticket says each answer does (not sent; Lead Assist has no
        // field for "show question 2").
        rules: q.options.filter((o) => o.outcome).map((o) => `${o.label}: ${o.outcome}`),
      };
    });
}

// ---------- Claude ----------

const MODEL = "claude-opus-5-5";

export const claudeConfigured = () => Boolean(String(process.env.ANTHROPIC_API_KEY || "").trim());

const QUESTION_SCHEMA = {
  type: "object",
  properties: {
    questions: {
      type: "array",
      items: {
        type: "object",
        properties: {
          question: { type: "string", description: "The question as the applicant sees it." },
          key: { type: "string", enum: QUESTION_KEYS.map((k) => k.value) },
          rank: { type: "integer" },
          question_regex: { type: "string" },
          rules: { type: "array", items: { type: "string" }, description: "What the ticket says each answer does, one line per answer." },
          note: { type: "string", description: "Anything a person should check before this is posted; empty if nothing." },
        },
        required: ["question", "key", "rank", "question_regex", "rules", "note"],
        additionalProperties: false,
      },
    },
  },
  required: ["questions"],
  additionalProperties: false,
};

export const SYSTEM = `You turn a Jira ticket that lists screening questions for truck-driver job applicants into request bodies for Lead Assist's "Create a lead email question" API (POST /clients/{client}/questions). Lead Assist reads incoming lead emails, finds each question with question_regex, and saves the applicant's answer to the lead field named by key.

Example body: {"key":"numeric_experience","rank":1,"question_regex":"Do you have \\\\d+ years of experience\\\\?"}

For each question in the ticket, in the ticket's order:
- key: the lead field to save the answer to, from the allowed values: ${QUESTION_KEYS.map((k) => `${k.value} (${k.label})`).join(", ")}. Use a standard field only when the question is clearly about it (for example dui, cdl, accidents, min_age, numeric_experience, driver_type). Otherwise use the lowest-numbered custom_field_N not already used for this ticket. Never use the same key twice.
- rank: 1, 2, 3… in ticket order.
- question_regex: a JavaScript regular expression matching the question text as written, with regex special characters escaped (for example "?" becomes "\\?"). Only generalize a part with a pattern such as \\d+ when the ticket shows that part varies.
- rules: one line per answer saying what the ticket says it does.
- note: anything a person should check (for example, which custom field to use, or a branch to another question, which the API cannot express); empty string otherwise.
Use only what the ticket says. If the ticket has no screening questions, return an empty list.`;

export async function draftWithClaude(description) {
  if (!claudeConfigured()) throw new Error("Drafting with Claude needs ANTHROPIC_API_KEY set on the server (Render → Environment).");
  const Anthropic = await loadSdk();
  const client = new Anthropic(); // reads ANTHROPIC_API_KEY
  let response;
  try {
    response = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      // If Claude Opus 5.5 declines, the API retries the request on a fallback model.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "medium", format: { type: "json_schema", schema: QUESTION_SCHEMA } },
      system: SYSTEM,
      messages: [{ role: "user", content: `Ticket description:\n\n${description}` }],
    });
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) throw new Error("Claude didn't accept the Anthropic API key. Check ANTHROPIC_API_KEY on Render.");
    if (err instanceof Anthropic.RateLimitError) throw new Error("Claude is busy (rate limited). Try again in a minute.");
    if (err instanceof Anthropic.APIError) throw new Error(`Claude API error ${err.status ?? ""}: ${err.message}`.trim());
    throw new Error(`Couldn't reach Claude: ${err.message}`);
  }
  if (response.stop_reason === "refusal") throw new Error("Claude declined to draft these questions. Write them in by hand instead.");
  if (response.stop_reason === "max_tokens") throw new Error("Claude's answer was cut off. Try a shorter ticket, or write the questions by hand.");
  const text = response.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Claude's answer wasn't valid JSON. Try again.");
  }
  const taken = new Set();
  return (parsed.questions || []).map((q, i) => {
    const key = KEY_VALUES.has(q.key) && !taken.has(q.key) ? q.key : nextCustom(taken);
    taken.add(key);
    return {
      body: { key, rank: i + 1, question_regex: String(q.question_regex || escapeRegex(clean(q.question))) },
      question: clean(q.question),
      rules: (q.rules || []).map(String),
      note: String(q.note || ""),
    };
  });
}

// A body as typed in the review box: the fields Lead Assist takes, checked.
export function checkQuestionBody(body, n) {
  const where = `Question ${n}`;
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error(`${where} isn't a JSON object.`);
  if (!KEY_VALUES.has(String(body.key || ""))) throw new Error(`${where} needs a key from the list (e.g. custom_field_1).`);
  if (!String(body.question_regex || "").trim()) throw new Error(`${where} needs a question_regex.`);
  try {
    new RegExp(body.question_regex);
  } catch {
    throw new Error(`${where}'s question_regex isn't a valid regular expression.`);
  }
  const rank = Number(body.rank);
  if (!Number.isInteger(rank) || rank < 1) throw new Error(`${where} needs a rank (1, 2, 3…).`);
  // Only these three fields are sent.
  return { key: body.key, rank, question_regex: String(body.question_regex) };
}
