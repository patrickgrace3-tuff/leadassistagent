// Calls to the Lead Assist API. Every request goes through this local server,
// so the token stays on your machine and the browser never deals with CORS.

import { getConfig } from "./config.js";

const TIMEOUT_MS = 60_000;

export function buildUrl(path, query = {}) {
  const { apiBaseUrl } = getConfig();
  if (!apiBaseUrl) throw new Error("API base URL is not set. Open Settings.");
  if (/^https?:\/\//i.test(path)) {
    throw new Error("Use a path relative to the API base URL, not a full URL.");
  }
  const url = new URL(apiBaseUrl.replace(/\/+$/, "") + "/" + String(path).replace(/^\/+/, ""));
  for (const [key, value] of Object.entries(query || {})) {
    if (value === "" || value == null) continue;
    if (Array.isArray(value)) value.forEach((v) => url.searchParams.append(`${key}[]`, v));
    else url.searchParams.set(key, value);
  }
  return url;
}

// Returns { ok, status, durationMs, url, data } and never throws for HTTP
// errors, so callers can show exactly what the API said.
export async function callApi({ method = "GET", path, query, body }) {
  const { identityToken, authHeader } = getConfig();
  const url = buildUrl(path, query);
  method = method.toUpperCase();

  const headers = { Accept: "application/json" };
  if (identityToken) headers[authHeader || "X-Conversion-Identity-Token"] = identityToken;
  const hasBody = body !== undefined && body !== null && !["GET", "HEAD"].includes(method);
  if (hasBody) headers["Content-Type"] = "application/json";

  // One line per request in the terminal, to compare with a request that
  // works elsewhere (e.g. n8n or Postman). Only a fingerprint of the token.
  const fingerprint = identityToken ? `${identityToken.length} chars ${identityToken.slice(0, 4)}…${identityToken.slice(-4)}` : "NO TOKEN";
  console.log(`[Lead Assist] ${method} ${url} — headers: ${Object.keys(headers).join(", ")} — token ${fingerprint}`);

  const started = Date.now();
  let response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: hasBody ? JSON.stringify(body) : undefined,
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

  if (response.redirected) {
    console.log(`[Lead Assist]   redirected to ${response.url} — set the API base URL to that address`);
  }
  console.log(`[Lead Assist]   → ${response.status} in ${Date.now() - started} ms`);

  const result = {
    ok: response.ok,
    status: response.status,
    durationMs: Date.now() - started,
    url: url.toString(),
    finalUrl: response.redirected ? response.url : undefined,
    data,
  };
  if (!response.ok) result.error = describeError(response.status, data);
  return result;
}

function describeError(status, data) {
  const hint =
    status === 401 || status === 403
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
  } else if (result.status === 401 && result.finalUrl) {
    message =
      `The API base URL redirects to ${result.finalUrl}, and the token can be dropped on the way. ` +
      `Set the API base URL to the address it redirects to and test again. ${result.error}`;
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
  return { ok: result.ok, status: result.status, message, sent };
}
