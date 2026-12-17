// Calls to the Lead Assist API. Every request goes through this local server,
// so the token stays on your machine and the browser never deals with CORS.

import { getConfig } from "./config.js";
import { specInfo, listOperations, relativePath } from "./openapi.js";

const TIMEOUT_MS = 60_000;

// Which API a step calls: "users" is the ConversionIA admin Users API
// (admin.conversionext.com), anything else is Lead Assist.
export const USERS_API = "users";
export const apiName = (api) => (api === USERS_API ? "Users API" : "Lead Assist");

export function buildUrl(path, query = {}, api) {
  const config = getConfig();
  const apiBaseUrl = api === USERS_API ? config.usersApiBaseUrl : config.apiBaseUrl;
  if (!apiBaseUrl) throw new Error(`${apiName(api)} base URL is not set. Open Settings.`);
  if (/^https?:\/\//i.test(path)) {
    throw new Error("Use a path relative to the API base URL, not a full URL.");
  }
  const base = apiBaseUrl.replace(/\/+$/, "");
  // A path that starts with /api/ while the base already ends in /api/v1
  // replaces that part (e.g. the Users API's /api/application_users).
  const apiRoot = base.match(/^(.*)\/api(\/v\d+)?$/i);
  const fromRoot = apiRoot && /^\/api\//i.test(path);
  const url = new URL(fromRoot ? apiRoot[1] + path : base + "/" + String(path).replace(/^\/+/, ""));
  for (const [key, value] of Object.entries(query || {})) {
    if (value === "" || value == null) continue;
    if (Array.isArray(value)) value.forEach((v) => url.searchParams.append(`${key}[]`, v));
    else url.searchParams.set(key, value);
  }
  return url;
}

// Returns { ok, status, durationMs, url, data } and never throws for HTTP
// errors, so callers can show exactly what the API said.
export async function callApi({ method = "GET", path, query, body, api }) {
  const config = getConfig();
  const users = api === USERS_API;
  const url = buildUrl(path, query, api);
  method = method.toUpperCase();

  const headers = { Accept: "application/json" };
  // Lead Assist reads X-Conversion-Identity-Token; the Users API wants
  // Authorization: Bearer (its own token, or the identity token).
  const identityToken = users ? config.usersToken || config.identityToken : config.identityToken;
  if (identityToken) {
    if (users) headers.Authorization = `Bearer ${identityToken}`;
    else headers[config.authHeader || "X-Conversion-Identity-Token"] = identityToken;
  }
  const hasBody = body !== undefined && body !== null && !["GET", "HEAD"].includes(method);
  if (hasBody) headers["Content-Type"] = "application/json";

  // One line per request in the terminal, to compare with a request that
  // works elsewhere (e.g. n8n or Postman). Only a fingerprint of the token.
  const fingerprint = identityToken ? `${identityToken.length} chars ${identityToken.slice(0, 4)}…${identityToken.slice(-4)}` : "NO TOKEN";
  console.log(`[${apiName(api)}] ${method} ${url} — headers: ${Object.keys(headers).join(", ")} — token ${fingerprint}`);

  const started = Date.now();
  let response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: hasBody ? JSON.stringify(body) : undefined,
      // An API answers with data, not a redirect. Following one lands on a web
      // page (e.g. /dashboard) and hides what went wrong, so stop and report it.
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    const reason = err.name === "TimeoutError" ? `no response after ${TIMEOUT_MS / 1000}s` : err.cause?.message || err.message;
    return { ok: false, status: 0, durationMs: Date.now() - started, url: url.toString(), data: null, error: `Could not reach the API: ${reason}` };
  }

  const text = await response.text();
  let data = text;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      // Not JSON: keep the text.
    }
  } else {
    data = null;
  }

  let location;
  if (response.status >= 300 && response.status < 400) {
    const raw = response.headers.get("location");
    try {
      location = raw ? new URL(raw, url).toString() : undefined;
    } catch {
      location = raw || undefined;
    }
    console.log(`[${apiName(api)}]   → ${response.status} redirect to ${location || "(no Location)"}: not an API answer`);
  } else {
    console.log(`[${apiName(api)}]   → ${response.status} in ${Date.now() - started} ms`);
  }

  const result = {
    ok: response.ok,
    status: response.status,
    durationMs: Date.now() - started,
    url: url.toString(),
    location,
    data,
  };
  if (location !== undefined || (response.status >= 300 && response.status < 400)) {
    result.error =
      `HTTP ${response.status}: ${apiName(api)} redirected to ${location || "another page"} instead of answering. ` +
      `${url.pathname} probably isn't an API address: check the API base URL and path in Settings.`;
    return result;
  }
  if (!response.ok) result.error = describeError(response.status, data, api);
  return result;
}

function describeError(status, data, api) {
  const hint =
    (status === 401 || status === 403) && api === USERS_API
      ? " The Users API didn't accept the token: check the Users API token in Settings (it's sent as Authorization: Bearer)."
      : status === 401 || status === 403
      ? " Lead Assist didn't accept the identity token: open Settings and press Test connection for details."
      : status === 404
        ? " Check the path and the API base URL."
        : "";
  let detail = "";
  if (data && typeof data === "object") {
    detail = data.message || data.error || "";
    if (data.errors && typeof data.errors === "object") {
      const fields = Object.entries(data.errors)
        .map(([field, msgs]) => `${field}: ${[].concat(msgs).join(" ")}`)
        .join("; ");
      detail = [detail, fields].filter(Boolean).join(" — ");
    }
  } else if (typeof data === "string") {
    detail = data.slice(0, 300);
  }
  detail = String(detail || "").trim().replace(/\.+$/, "");
  return `HTTP ${status}${detail ? `: ${detail}` : ""}.${hint}`;
}

export async function testConnection() {
  const { testPath, identityToken, authHeader, apiBaseUrl } = getConfig();
  const header = authHeader || "X-Conversion-Identity-Token";
  const sent = {
    url: "",
    header,
    token: identityToken ? `${identityToken.length} characters, ${identityToken.slice(0, 4)}…${identityToken.slice(-4)}` : "none",
  };
  try {
    sent.url = buildUrl(testPath || "/users").toString();
  } catch (err) {
    return { ok: false, message: err.message, sent };
  }
  if (!identityToken) {
    return { ok: false, message: "No identity token yet. Add it in Settings first.", sent };
  }
  const result = await callApi({ method: "GET", path: testPath || "/users" });
  let message;
  if (result.ok) {
    message = `Connected: GET ${testPath} answered ${result.status} in ${result.durationMs} ms.`;
  } else if (result.status >= 300 && result.status < 400) {
    message =
      `Lead Assist answered ${sent.url} with a redirect to ${result.location || "another page"} (${result.status}), ` +
      `which is what its website does for an address that isn't part of the API, or for a visitor it doesn't recognise. ` +
      `Most likely the API base URL or the test path is wrong. ${specHint(apiBaseUrl, testPath || "/users")}`;
  } else if (result.status === 401) {
    message =
      `Lead Assist rejected the token (401). The request went to ${sent.url} with the token in the ${header} header ` +
      `(no Authorization header). Check that the token is current and complete: create a new Personal Access Token ` +
      `for the service account, paste just the token, and save. ${result.error}`;
  } else if (result.status === 403) {
    message = `The token was accepted but isn't allowed to do this (403). Check the service account has the super-admin role. ${result.error}`;
  } else if (result.status === 404) {
    message = `Nothing at ${sent.url} (404). Check the API base URL (currently ${apiBaseUrl}) and the test path.`;
  } else {
    message = result.error;
  }
  if (!result.ok && result.status !== 403) {
    const hint = specHint(apiBaseUrl, testPath || "/users");
    if (hint && !message.includes(hint)) message += ` ${hint}`;
  }
  return { ok: result.ok, status: result.status, message, sent, location: result.location };
}

// What the downloaded API spec says about the base URL and test path, if loaded.
function specHint(apiBaseUrl, testPath) {
  const info = specInfo();
  if (!info.loaded) {
    return "To learn the right base URL, download the API spec (API Explorer → Download spec): it lists the API's server address.";
  }
  const notes = [];
  if (info.serverUrl && info.serverUrl.replace(/\/+$/, "") !== String(apiBaseUrl).replace(/\/+$/, "")) {
    notes.push(`The API spec gives the server address as ${info.serverUrl}: try that as the API base URL.`);
  }
  const ops = listOperations();
  const path = "/" + String(testPath).replace(/^\/+/, "");
  const known = ops.some((op) => op.method === "GET" && (relativePath(op) === path || op.specPath === path));
  if (!known) {
    const simple = ops.find((op) => op.method === "GET" && !(op.parameters || []).some((p) => p.required));
    notes.push(
      `The spec has no GET ${path}` +
        (simple ? `; set the test path to ${relativePath(simple)} (${simple.summary || "a GET with no required parameters"}).` : ".")
    );
  }
  return notes.join(" ");
}
