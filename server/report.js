// A plain-text summary of what a setup did, for a Jira comment: the client's
// IDs, then one line per step in words ("Created 4 client statuses: …"),
// from what was actually sent. Sent to n8n as `summary`.

const val = (v) => (v === undefined || v === null || String(v).trim() === "" ? "" : String(v).trim());
const list = (items) => items.filter(Boolean).join(", ");
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// The body a step sent (or, if it hasn't run, the one it would send).
const sentBody = (step) => step.request?.body ?? step.body ?? {};

function describe(step, setup) {
  const body = sentBody(step);
  const path = step.request?.path || step.path || "";
  const end = path.replace(/\?.*$/, "");
  if (step.method === "GET" && /\/clients\/verify$/.test(end)) return "Verified the client exists";
  if (step.method === "PUT" && /\/settings$/.test(end)) {
    const pkg = body?.scheduled_messages?.message_package;
    return `Updated client settings${pkg ? ` (messaging package: ${Number(pkg).toLocaleString("en-US")} messages)` : ""}`;
  }
  if (/\/email$/.test(end)) return "Created the client email address";
  if (/\/phone$/.test(end)) return `Connected the phone number${val(body?.number) ? ` ${body.number}` : ""}`;
  if (/\/statuses$/.test(end)) {
    const statuses = Array.isArray(body?.statuses) ? body.statuses : body?.name ? [body] : [];
    return statuses.length ? `Created ${plural(statuses.length, "client status", "client statuses")}: ${list(statuses.map((s) => s.name))}` : "Created client statuses";
  }
  if (/\/jobs\/load$/.test(end)) return "Loaded the client's jobs";
  if (/\/(scheduled-messages|auto-triggered-messages)$/.test(end)) {
    const kind = /auto/.test(end) ? "auto-triggered message" : "scheduled message";
    const campaigns = Array.isArray(body?.campaigns) ? body.campaigns : [];
    return campaigns.length ? `Created ${plural(campaigns.length, kind)}: ${list(campaigns.map((c) => val(c.title) || c.message_platform))}` : `Created ${kind}s`;
  }
  if (step.method === "POST" && end === "/users") {
    const name = val(body?.name);
    const email = val(body?.email);
    const who = name && email ? `${name} (${email})` : name || email;
    return `Created user${who ? ` ${who}` : ""}`;
  }
  if (/\/clients\/[^/]+\/users$/.test(end)) return null; // shown with the user it attaches
  return step.label;
}

export function setupReport(setup) {
  const v = setup.variables || {};
  const steps = setup.steps || [];
  const company = val(v.company_name) || setup.sheet?.companyName || "";
  const done = steps.filter((s) => s.state === "succeeded");
  const failed = steps.filter((s) => s.state === "failed" && !s.disabled);
  const skipped = steps.filter((s) => s.disabled);
  const waiting = steps.filter((s) => !s.disabled && !["succeeded", "failed"].includes(s.state));

  const head =
    setup.status === "completed"
      ? `Lead Assist setup completed${company ? ` for ${company}` : ""}.`
      : `Lead Assist setup${company ? ` for ${company}` : ""}: ${setup.status}.`;

  const account = [
    val(v.client_id) && `Lead Assist client ID: ${v.client_id}`,
    val(v.identity_client_id) && `Identity server client ID: ${v.identity_client_id}`,
    val(v.twilio_number) && `Connected Twilio number: ${v.twilio_number}`,
    val(v.message_package) && `Messaging package: ${Number(v.message_package).toLocaleString("en-US")} messages`,
  ].filter(Boolean);

  // Users are created then attached: one line each, marked if not attached.
  const attached = new Set(
    steps.filter((s) => s.state === "succeeded" && /\/clients\/[^/]+\/users$/.test(s.request?.path || s.path)).map((s) => JSON.stringify(sentBody(s)?.user_id))
  );
  const doneLines = done
    .map((s) => {
      const line = describe(s, setup);
      if (line && s.method === "POST" && (s.request?.path || s.path) === "/users") {
        const id = s.result?.data?.data?.id;
        return id !== undefined && !attached.has(JSON.stringify(id)) ? `${line} (not attached to the client yet)` : line;
      }
      return line;
    })
    .filter(Boolean);

  const section = (title, lines) => (lines.length ? [``, title, ...lines.map((l) => `- ${l}`)] : []);
  return [
    head,
    ...section("Account", account),
    ...section("Done", doneLines),
    ...section("Failed", failed.map((s) => `${s.label}${s.error ? `: ${s.error.split("\n")[0].slice(0, 300)}` : ""}`)),
    ...section("Not run yet", waiting.map((s) => s.label)),
    ...section("Skipped", skipped.map((s) => s.label)),
  ].join("\n");
}
