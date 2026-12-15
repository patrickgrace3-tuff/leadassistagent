// Reads the Lead Assist OpenAPI (Swagger) document and turns it into a flat
// list of operations the app can show as forms. Works with OpenAPI 3.x and
// Swagger 2.0. The document is kept in spec/openapi.json; the app can
// download it for you from leadassist.ai (Settings → API spec).

import fs from "node:fs";
import path from "node:path";
import { ROOT, getConfig } from "./config.js";

const SPEC_FILE = process.env.LEADASSIST_SPEC || path.join(ROOT, "spec", "openapi.json");
const METHODS = ["get", "post", "put", "patch", "delete"];

let cached; // { raw, operations, info }

export function specInfo() {
  const spec = loadSpec();
  if (!spec) return { loaded: false, file: path.relative(ROOT, SPEC_FILE) };
  return { loaded: true, file: path.relative(ROOT, SPEC_FILE), ...spec.info };
}

export function listOperations() {
  return loadSpec()?.operations || [];
}

export function getOperation(id) {
  return listOperations().find((op) => op.id === id) || null;
}

function loadSpec() {
  if (cached !== undefined) return cached;
  try {
    cached = parseSpec(JSON.parse(fs.readFileSync(SPEC_FILE, "utf8")));
  } catch (err) {
    if (err.code !== "ENOENT") console.warn(`Could not read the API spec: ${err.message}`);
    cached = null;
  }
  return cached;
}

// Save a spec (uploaded or downloaded) after checking that it parses.
export function saveSpec(raw) {
  const doc = typeof raw === "string" ? JSON.parse(raw) : raw;
  const parsed = parseSpec(doc);
  if (!parsed.operations.length) {
    throw new Error("That file has no API operations in it. Is it the OpenAPI/Swagger JSON?");
  }
  fs.mkdirSync(path.dirname(SPEC_FILE), { recursive: true });
  fs.writeFileSync(SPEC_FILE, JSON.stringify(doc, null, 2));
  cached = parsed;
  return specInfo();
}

// Try each configured URL until one returns a usable spec.
export async function downloadSpec(url) {
  const urls = url ? [url] : getConfig().specUrls || [];
  const failures = [];
  for (const candidate of urls) {
    try {
      const response = await fetch(candidate, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const text = await response.text();
      const info = saveSpec(text);
      return { ...info, downloadedFrom: candidate };
    } catch (err) {
      failures.push(`${candidate}: ${err.cause?.message || err.message}`);
    }
  }
  throw new Error(
    `Could not download the spec.\n${failures.join("\n")}\n` +
      "Open the API documentation page in your browser, find the JSON link at the top, " +
      "save that file and upload it here instead."
  );
}

// ---------- parsing ----------

export function parseSpec(doc) {
  if (!doc || typeof doc !== "object" || !doc.paths) {
    throw new Error("Not an OpenAPI/Swagger document (no \"paths\").");
  }
  const isSwagger2 = Boolean(doc.swagger);
  const resolve = makeResolver(doc);

  // Path prefix that comes from the server URL (e.g. /api/v1).
  let serverPath = "";
  let serverUrl = "";
  if (isSwagger2) {
    serverPath = (doc.basePath || "").replace(/\/+$/, "");
    serverUrl = doc.host ? `${(doc.schemes || ["https"])[0]}://${doc.host}${serverPath}` : "";
  } else if (doc.servers?.[0]?.url) {
    serverUrl = doc.servers[0].url;
    try {
      serverPath = new URL(serverUrl, "https://placeholder.invalid").pathname.replace(/\/+$/, "");
    } catch {
      serverPath = "";
    }
  }

  const operations = [];
  const tagOrder = (doc.tags || []).map((t) => t.name);
  const tagDescriptions = Object.fromEntries((doc.tags || []).map((t) => [t.name, t.description || ""]));

  for (const [rawPath, pathItemRaw] of Object.entries(doc.paths)) {
    const pathItem = resolve(pathItemRaw) || {};
    const shared = pathItem.parameters || [];
    for (const method of METHODS) {
      const op = pathItem[method];
      if (!op) continue;
      const params = mergeParams(shared, op.parameters || [], resolve);

      let body = null;
      if (isSwagger2) {
        const bodyParam = params.find((p) => p.in === "body");
        const formParams = params.filter((p) => p.in === "formData");
        if (bodyParam) {
          body = { contentType: "application/json", required: Boolean(bodyParam.required), schema: deref(bodyParam.schema, resolve) };
        } else if (formParams.length) {
          body = {
            contentType: "application/json",
            required: formParams.some((p) => p.required),
            schema: {
              type: "object",
              required: formParams.filter((p) => p.required).map((p) => p.name),
              properties: Object.fromEntries(formParams.map((p) => [p.name, { type: p.type, description: p.description, enum: p.enum, format: p.format }])),
            },
          };
        }
      } else if (op.requestBody) {
        const rb = resolve(op.requestBody);
        const content = rb.content || {};
        const contentType =
          Object.keys(content).find((c) => c.includes("json")) ||
          Object.keys(content).find((c) => c.includes("form")) ||
          Object.keys(content)[0];
        if (contentType) {
          const media = content[contentType] || {};
          body = {
            contentType,
            required: Boolean(rb.required),
            description: rb.description || "",
            schema: deref(media.schema || {}, resolve),
            example: media.example ?? firstExample(media.examples, resolve),
          };
        }
      }

      const fullPath = serverPath + rawPath;
      const responses = Object.entries(op.responses || {}).map(([code, r]) => {
        const resp = resolve(r) || {};
        return { code, description: resp.description || "" };
      });

      operations.push({
        id: op.operationId || `${method}_${rawPath}`.replace(/[^a-zA-Z0-9]+/g, "_").replace(/^_|_$/g, ""),
        operationId: op.operationId || "",
        method: method.toUpperCase(),
        specPath: rawPath,
        fullPath,
        tag: (op.tags && op.tags[0]) || "Other",
        summary: op.summary || "",
        description: op.description || "",
        deprecated: Boolean(op.deprecated),
        parameters: params
          .filter((p) => p.in === "path" || p.in === "query" || p.in === "header")
          .map((p) => ({
            name: p.name,
            in: p.in,
            required: Boolean(p.required) || p.in === "path",
            description: p.description || "",
            type: (p.schema && deref(p.schema, resolve).type) || p.type || "string",
            enum: (p.schema && deref(p.schema, resolve).enum) || p.enum || null,
            example: p.example ?? p.schema?.example ?? null,
          })),
        body: body && {
          ...body,
          fields: describeFields(body.schema),
          template: body.example ?? exampleFor(body.schema),
        },
        responses,
      });
    }
  }

  // Order by the spec's tag list, then path, then method.
  const tagRank = (tag) => {
    const i = tagOrder.indexOf(tag);
    return i === -1 ? tagOrder.length : i;
  };
  operations.sort(
    (a, b) =>
      tagRank(a.tag) - tagRank(b.tag) ||
      a.tag.localeCompare(b.tag) ||
      a.specPath.localeCompare(b.specPath) ||
      METHODS.indexOf(a.method.toLowerCase()) - METHODS.indexOf(b.method.toLowerCase())
  );

  const securitySchemes = isSwagger2 ? doc.securityDefinitions || {} : doc.components?.securitySchemes || {};
  const headerAuth = Object.values(securitySchemes).find((s) => s.type === "apiKey" && s.in === "header");

  return {
    operations,
    info: {
      title: doc.info?.title || "API",
      version: doc.info?.version || "",
      description: doc.info?.description || "",
      serverUrl,
      serverPath,
      authHeader: headerAuth?.name || "",
      tags: [...new Set(operations.map((o) => o.tag))].map((name) => ({
        name,
        description: tagDescriptions[name] || "",
        count: operations.filter((o) => o.tag === name).length,
      })),
      operationCount: operations.length,
    },
  };
}

function makeResolver(doc) {
  return function resolve(node) {
    let current = node;
    const seen = new Set();
    while (current && typeof current === "object" && typeof current.$ref === "string") {
      if (seen.has(current.$ref)) return {};
      seen.add(current.$ref);
      if (!current.$ref.startsWith("#/")) return {}; // external refs not supported
      current = current.$ref
        .slice(2)
        .split("/")
        .map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"))
        .reduce((obj, key) => (obj == null ? undefined : obj[key]), doc);
    }
    return current;
  };
}

function mergeParams(shared, own, resolve) {
  const map = new Map();
  for (const p of [...shared, ...own].map(resolve)) {
    if (p && p.name) map.set(`${p.in}:${p.name}`, p);
  }
  return [...map.values()];
}

function firstExample(examples, resolve) {
  if (!examples || typeof examples !== "object") return undefined;
  const first = Object.values(examples)[0];
  return first ? resolve(first)?.value : undefined;
}

// Fully expand $refs (and allOf) in a schema so the browser gets a plain
// tree. Recursion is cut off after a few levels for self-referencing models.
function deref(schema, resolve, depth = 0) {
  schema = resolve(schema);
  if (!schema || typeof schema !== "object") return {};
  if (depth > 6) return { type: schema.type || "object", description: "(nested too deep to show)" };

  if (Array.isArray(schema.allOf)) {
    const merged = { type: "object", properties: {}, required: [] };
    for (const part of schema.allOf.map((s) => deref(s, resolve, depth + 1))) {
      Object.assign(merged.properties, part.properties || {});
      merged.required.push(...(part.required || []));
      if (part.description && !merged.description) merged.description = part.description;
    }
    const { allOf, ...rest } = schema;
    return { ...deref(rest, resolve, depth + 1), ...merged, properties: { ...merged.properties } };
  }
  const variants = schema.oneOf || schema.anyOf;
  if (Array.isArray(variants) && variants.length) {
    return { ...deref(variants[0], resolve, depth + 1), description: schema.description };
  }

  const out = { ...schema };
  if (schema.properties) {
    out.properties = Object.fromEntries(
      Object.entries(schema.properties).map(([k, v]) => [k, deref(v, resolve, depth + 1)])
    );
  }
  if (schema.items) out.items = deref(schema.items, resolve, depth + 1);
  if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
    out.additionalProperties = deref(schema.additionalProperties, resolve, depth + 1);
  }
  if (!out.type && out.properties) out.type = "object";
  return out;
}

// A flat list of the body's fields for the reference table on each form,
// e.g. "business_hours.from (integer, required)".
function describeFields(schema, prefix = "", parentRequired = true, out = []) {
  if (!schema || out.length > 200) return out;
  if (schema.type === "array" && schema.items?.properties) {
    describeFields(schema.items, `${prefix}[]`, parentRequired, out);
    return out;
  }
  const required = new Set(schema.required || []);
  for (const [name, prop] of Object.entries(schema.properties || {})) {
    const full = prefix ? `${prefix}.${name}` : name;
    const type = prop.type === "array" ? `array of ${prop.items?.type || "object"}` : prop.type || (prop.properties ? "object" : "any");
    out.push({
      name: full,
      type: prop.format ? `${type} (${prop.format})` : type,
      required: required.has(name) && parentRequired,
      description: prop.description || "",
      enum: prop.enum || prop.items?.enum || null,
      example: prop.example ?? null,
      nullable: Boolean(prop.nullable),
    });
    if (prop.properties) describeFields(prop, full, required.has(name) && parentRequired, out);
    else if (prop.type === "array" && prop.items?.properties) describeFields(prop.items, `${full}[]`, false, out);
  }
  return out;
}

// A starting body for the editor, built from examples/defaults in the spec.
export function exampleFor(schema, depth = 0) {
  if (!schema || depth > 6) return null;
  if (schema.example !== undefined) return schema.example;
  if (schema.default !== undefined) return schema.default;
  if (schema.enum?.length) return schema.enum[0];
  switch (schema.type) {
    case "object":
    case undefined:
      if (!schema.properties) return schema.type === "object" ? {} : null;
      return Object.fromEntries(
        Object.entries(schema.properties)
          .filter(([, p]) => !p.readOnly)
          .map(([k, p]) => [k, exampleFor(p, depth + 1)])
      );
    case "array": {
      const item = exampleFor(schema.items, depth + 1);
      return item === null ? [] : [item];
    }
    case "integer":
    case "number":
      return 0;
    case "boolean":
      return false;
    case "string":
      if (schema.format === "email") return "name@example.com";
      if (schema.format === "date") return "2026-01-01";
      if (schema.format === "date-time") return "2026-01-01T09:00:00Z";
      return "";
    default:
      return null;
  }
}

// Path relative to the configured API base URL, e.g. spec path
// /api/v1/users/{user} with base https://leadassist.ai/api/v1 → /users/{user}.
export function relativePath(op) {
  let basePath = "";
  try {
    basePath = new URL(getConfig().apiBaseUrl).pathname.replace(/\/+$/, "");
  } catch {
    basePath = "";
  }
  if (basePath && (op.fullPath === basePath || op.fullPath.startsWith(basePath + "/"))) {
    return op.fullPath.slice(basePath.length) || "/";
  }
  return op.specPath;
}
