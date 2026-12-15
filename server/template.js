// Placeholder filling for setup steps.
//
//   {{client_id}}            → the setup's variable "client_id"
//   {{jira.key}}             → a field of the Jira ticket the setup came from
//   {{steps.1.result.id}}    → a field of step 1's API response (1-based)
//   {{steps.step_ab12.result.data.id}} → same, addressed by step id
//
//   {{tenstreet_company_id|text}} → the value as text, e.g. 12345 → "12345"
//
// A string that is exactly one placeholder keeps the value's type (numbers
// stay numbers, objects stay objects). Placeholders inside longer strings are
// stringified. Unknown placeholders are an error, so a setup never sends a
// literal "{{client_id}}" to the API.

const PLACEHOLDER = /\{\{\s*([^{}]+?)\s*\}\}/g;
const WHOLE = /^\{\{\s*([^{}]+?)\s*\}\}$/;

export function getPath(obj, dotted) {
  let cur = obj;
  for (const part of dotted.split(".")) {
    if (cur == null) return undefined;
    cur = cur[part];
  }
  return cur;
}

function lookup(expr, ctx) {
  const [head, ...rest] = expr.split(".");
  if (head === "steps") {
    const [ref, ...field] = rest;
    const steps = ctx.steps || [];
    const step = /^\d+$/.test(ref) ? steps[Number(ref) - 1] : steps.find((s) => s.id === ref);
    if (!step) throw new Error(`{{${expr}}}: no step "${ref}"`);
    if (step.state !== "succeeded") {
      throw new Error(`{{${expr}}}: step "${step.label}" has not succeeded yet`);
    }
    const value = getPath(step, field.join("."));
    if (value === undefined) throw new Error(`{{${expr}}}: not found in that step's result`);
    return value;
  }
  if (head === "jira") {
    const value = getPath(ctx.jira || {}, rest.join("."));
    if (value === undefined) throw new Error(`{{${expr}}}: the setup has no such Jira field`);
    return value;
  }
  const vars = ctx.variables || {};
  if (!(expr in vars) && getPath(vars, expr) === undefined) {
    throw new Error(`{{${expr}}}: variable "${expr}" is not set on this setup`);
  }
  const value = expr in vars ? vars[expr] : getPath(vars, expr);
  if (value === "" || value == null) {
    throw new Error(`{{${expr}}}: variable "${expr}" is empty`);
  }
  return value;
}

// "name|text" → the value of name, as text.
function resolve(expr, ctx) {
  const [name, filter] = expr.split("|").map((x) => x.trim());
  const value = lookup(name, ctx);
  if (filter === undefined) return value;
  if (filter === "text") return typeof value === "object" ? JSON.stringify(value) : String(value);
  throw new Error(`{{${expr}}}: unknown option "${filter}" (only |text is supported)`);
}

export function fillString(str, ctx, { encode = false } = {}) {
  const whole = str.match(WHOLE);
  if (whole && !encode) return resolve(whole[1], ctx);
  return str.replace(PLACEHOLDER, (_, expr) => {
    const value = resolve(expr, ctx);
    const text = typeof value === "object" ? JSON.stringify(value) : String(value);
    return encode ? encodeURIComponent(text) : text;
  });
}

export function fill(value, ctx) {
  if (typeof value === "string") return fillString(value, ctx);
  if (Array.isArray(value)) return value.map((v) => fill(v, ctx));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, ctx)]));
  }
  return value;
}

// Names of plain variables a value refers to (for showing what a setup needs).
export function variablesUsed(value, found = new Set()) {
  if (typeof value === "string") {
    for (const [, expr] of value.matchAll(PLACEHOLDER)) {
      const name = expr.split("|")[0].trim();
      const head = name.split(".")[0];
      if (head !== "steps" && head !== "jira") found.add(name);
    }
  } else if (Array.isArray(value)) {
    value.forEach((v) => variablesUsed(v, found));
  } else if (value && typeof value === "object") {
    Object.values(value).forEach((v) => variablesUsed(v, found));
  }
  return found;
}
