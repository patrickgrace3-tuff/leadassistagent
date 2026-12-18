// Passwords are never stored or shown: every place keeps "*****" instead.
// The real password is put in only on the request that goes out (the API
// call, or the login sent to Jira), and is worked out from the email there.

export const PASSWORD_MASK = "*****";
// Setup "Create user" steps: the user's email followed by 123$.
export const USER_PASSWORD_SUFFIX = "123$";

const isPasswordKey = (key) => /pass(word|wd)/i.test(key);

// A copy with the value of every password field replaced by the mask.
export function maskSecrets(value) {
  if (Array.isArray(value)) return value.map(maskSecrets);
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = isPasswordKey(k) && v !== null && v !== undefined && v !== "" && (typeof v !== "object") ? PASSWORD_MASK : maskSecrets(v);
    }
    return out;
  }
  if (typeof value === "string") return maskText(value);
  return value;
}

// Text such as "Password - jo@x.com123!" or "password: abc" → "Password - *****".
export function maskText(text) {
  if (typeof text !== "string" || !/pass/i.test(text)) return text;
  return text
    .replace(/("pass(?:word|wd)[^"]*"\s*:\s*)"(?:[^"\\]|\\.)*"/gi, `$1"${PASSWORD_MASK}"`)
    .replace(/(\bpass(?:word|wd)\b[ \t]*[-:=–—][ \t]*)(?!\*{5})[^\s"',}]+/gi, `$1${PASSWORD_MASK}`);
}

// The body to send: a password left as the mask becomes the email + suffix.
export function revealPasswords(value, suffix = USER_PASSWORD_SUFFIX) {
  if (Array.isArray(value)) return value.map((v) => revealPasswords(v, suffix));
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) out[k] = revealPasswords(v, suffix);
  const email = typeof out.email === "string" ? out.email.trim() : "";
  for (const k of Object.keys(out)) {
    if (isPasswordKey(k) && out[k] === PASSWORD_MASK && email) out[k] = `${email}${suffix}`;
  }
  return out;
}

// Mask the password fields of stored data where it is (the same objects stay
// in use). Says whether anything changed.
export function maskInPlace(value) {
  let changed = false;
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    const entries = Array.isArray(node) ? node.map((v, i) => [i, v]) : Object.entries(node);
    for (const [k, v] of entries) {
      if (!Array.isArray(node) && isPasswordKey(k) && v !== null && v !== undefined && v !== "" && typeof v !== "object") {
        if (v !== PASSWORD_MASK) {
          node[k] = PASSWORD_MASK;
          changed = true;
        }
      } else if (typeof v === "string") {
        const masked = maskText(v);
        if (masked !== v) {
          node[k] = masked;
          changed = true;
        }
      } else walk(v);
    }
  };
  walk(value);
  return changed;
}
