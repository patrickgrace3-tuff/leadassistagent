// Jira tasks → lead email questions: turns a ticket's description into the
// bodies for POST /clients/{client}/questions, one per question:
//   { key, rank, question_regex, matches, answers, answer_positive, answer_negative }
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
const NEGATIVE = /disqualif|block|reject|declin|not (?:eligible|qualified)|ineligible|end (?:the )?application|do not proceed|cannot proceed|stop/i;
const POSITIVE = /proceed|continue|qualif|allow|accept|pass|eligible/i;

const clean = (s) => String(s || "").replace(/[*_{}]+/g, "").replace(/\s+/g, " ").trim();
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// "Do you own your own truck?" → "own_your_own_truck"
export function questionKey(text, taken = new Set()) {
  let key = clean(text)
    .toLowerCase()
    .replace(/^(do|are|have|is|can|will|did|would)\s+you\s+/, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 50)
    .replace(/_+$/, "") || "question";
  const base = key;
  for (let n = 2; taken.has(key); n++) key = `${base}_${n}`;
  taken.add(key);
  return key;
}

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
      const key = questionKey(q.text, taken);
      const answers = q.options.map((o) => o.label.toLowerCase()).filter(Boolean);
      const positive = q.options.find((o) => POSITIVE.test(o.outcome) && !NEGATIVE.test(o.outcome));
      const negative = q.options.find((o) => NEGATIVE.test(o.outcome));
      let answer_positive = positive?.label.toLowerCase() || (answers.includes("yes") ? "yes" : answers[0] || "yes");
      let answer_negative = negative?.label.toLowerCase() || answers.find((a) => a !== answer_positive) || "no";
      if (answer_negative === answer_positive) answer_negative = answers.find((a) => a !== answer_positive) || "no";
      return {
        body: {
          key,
          rank: i + 1,
          question_regex: escapeRegex(q.text),
          matches: [key],
          answers: answers.length ? answers : ["yes", "no"],
          answer_positive,
          answer_negative,
        },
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
          key: { type: "string" },
          rank: { type: "integer" },
          question_regex: { type: "string" },
          matches: { type: "array", items: { type: "string" } },
          answers: { type: "array", items: { type: "string" } },
          answer_positive: { type: "string" },
          answer_negative: { type: "string" },
          rules: { type: "array", items: { type: "string" }, description: "What the ticket says each answer does, one line per answer." },
          note: { type: "string", description: "Anything a person should check before this is posted; empty if nothing." },
        },
        required: ["question", "key", "rank", "question_regex", "matches", "answers", "answer_positive", "answer_negative", "rules", "note"],
        additionalProperties: false,
      },
    },
  },
  required: ["questions"],
  additionalProperties: false,
};

const SYSTEM = `You turn a Jira ticket that lists screening questions for truck-driver job applicants into request bodies for Lead Assist's "Create a lead email question" API (POST /clients/{client}/questions). Lead Assist reads incoming lead emails, finds each question with question_regex, and records the applicant's answer under the key.

Example body:
{"key":"years_of_experience","rank":1,"question_regex":"Do you have \\\\d+ years of experience\\\\?","matches":["years_of_experience"],"answers":["1","2","3","4","5+"],"answer_positive":"yes","answer_negative":"no"}

For each question in the ticket, in the ticket's order:
- key: snake_case, short, from the question's meaning, unique within the ticket (e.g. "own_truck").
- rank: 1, 2, 3… in ticket order.
- question_regex: a JavaScript regular expression matching the question text as written, with regex special characters escaped (for example "?" becomes "\\?"). Only generalize a part with a pattern such as \\d+ when the ticket shows that part varies.
- matches: [key].
- answers: the answer choices, lowercase, as the ticket lists them.
- answer_positive: the answer that lets the applicant continue or qualifies them.
- answer_negative: the answer that disqualifies or blocks them; when no answer does, the other answer.
- rules: one line per answer saying what the ticket says it does.
- note: anything unclear a person should check (for example, a branch to another question, which the API cannot express); empty string otherwise.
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
    const key = questionKey(q.key || q.question, taken);
    return {
      body: {
        key,
        rank: i + 1,
        question_regex: String(q.question_regex || escapeRegex(clean(q.question))),
        matches: Array.isArray(q.matches) && q.matches.length ? q.matches.map(String) : [key],
        answers: (q.answers || []).map((a) => String(a)),
        answer_positive: String(q.answer_positive || ""),
        answer_negative: String(q.answer_negative || ""),
      },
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
  if (!/^[a-z0-9_]+$/i.test(String(body.key || ""))) throw new Error(`${where} needs a key (letters, numbers and _).`);
  if (!String(body.question_regex || "").trim()) throw new Error(`${where} needs a question_regex.`);
  try {
    new RegExp(body.question_regex);
  } catch {
    throw new Error(`${where}'s question_regex isn't a valid regular expression.`);
  }
  for (const k of ["matches", "answers"]) if (!Array.isArray(body[k])) throw new Error(`${where} needs ${k} as a list.`);
  return body;
}
