// Settings for the local app. They live in config.local.json at the project
// root, which is gitignored, so your token never ends up in the repository.
// The Settings page in the app reads and writes this same file.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG_FILE = process.env.LEADASSIST_CONFIG || path.join(ROOT, "config.local.json");

const DEFAULTS = {
  // Lead Assist API. Endpoint paths from the spec are appended to this.
  apiBaseUrl: "https://leadassist.ai/api/v1",
  // Passport token from the ConversionIA Identity Server.
  identityToken: "",
  // Lead Assist reads the token from this header (not Authorization: Bearer).
  authHeader: "X-Conversion-Identity-Token",
  // Where "Download spec" looks for the OpenAPI document, in order.
  specUrls: [
    "https://leadassist.ai/docs/api-docs.json",
    "https://leadassist.ai/docs?api-docs.json",
    "https://leadassist.ai/api/documentation/json",
  ],
  // Endpoint used by "Test connection" (any cheap authenticated GET).
  testPath: "/users",
  // n8n sends this in the X-Webhook-Secret header. Empty = no check.
  webhookSecret: "",
  // Optional n8n webhook URL that receives the result of every setup run,
  // so n8n can comment on / transition the Jira ticket.
  n8nCallbackUrl: "",
  // GET: a ping to the URL with ?ticket=<Jira key>. POST: the same URL, with
  // the full result as JSON.
  n8nCallbackMethod: "GET",
  // Run setups automatically as soon as n8n delivers them (otherwise they
  // wait for you to review them and press Run).
  autoRun: false,
  // Optional link prefix for Jira keys, e.g. https://yourco.atlassian.net/browse/
  jiraBrowseUrl: "",
};

// Lead Assist only accepts the token in X-Conversion-Identity-Token, never in
// Authorization (Bearer or otherwise).
export const DEFAULT_AUTH_HEADER = DEFAULTS.authHeader;
// The header is fixed: an earlier version copied a header name from the API
// spec into config.local.json, and any other name means 401s. Only an
// explicit LEADASSIST_AUTH_HEADER environment variable can change it.
function cleanAuthHeader() {
  const override = String(process.env.LEADASSIST_AUTH_HEADER || "").trim();
  return /^[A-Za-z0-9-]+$/.test(override) && !/^authorization$/i.test(override) ? override : DEFAULT_AUTH_HEADER;
}

// People paste tokens with extras: "Bearer …", quotes, the header name, a
// trailing line break. Send only the token itself.
export function cleanToken(token) {
  let t = String(token || "").trim();
  t = t.replace(/^["'](.*)["']$/s, "$1").trim();
  t = t.replace(/^x-conversion-identity-token\s*:\s*/i, "");
  t = t.replace(/^authorization\s*:\s*/i, "");
  t = t.replace(/^bearer\s+/i, "");
  return t.replace(/\s+/g, "");
}

// Keys whose values are never sent to the browser in full.
const SECRET_KEYS = ["identityToken", "webhookSecret"];

let cache;

export function getConfig() {
  if (!cache) {
    let fileValues = {};
    try {
      fileValues = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
    } catch (err) {
      if (err.code !== "ENOENT") {
        console.warn(`Could not read ${CONFIG_FILE}: ${err.message}`);
      }
    }
    cache = { ...DEFAULTS, ...fileValues };
    cache.identityToken = cleanToken(cache.identityToken);
    cache.authHeader = cleanAuthHeader(cache.authHeader);
  }
  return cache;
}

export function saveConfig(patch) {
  const current = getConfig();
  const next = { ...current };
  for (const [key, value] of Object.entries(patch || {})) {
    if (!(key in DEFAULTS)) continue;
    // A blank secret from the form means "keep the stored one".
    if (SECRET_KEYS.includes(key) && (value === "" || value == null)) continue;
    next[key] = value;
  }
  next.identityToken = cleanToken(next.identityToken);
  next.authHeader = cleanAuthHeader(next.authHeader);
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
  cache = next;
  return next;
}

export function clearSecret(key) {
  if (!SECRET_KEYS.includes(key)) return getConfig();
  const next = { ...getConfig(), [key]: "" };
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
  cache = next;
  return next;
}

// What the browser is allowed to see: secrets are reduced to "is it set".
export function publicConfig() {
  const config = getConfig();
  const out = { ...config };
  for (const key of SECRET_KEYS) {
    out[key] = "";
    out[`${key}Set`] = Boolean(config[key]);
  }
  return out;
}
