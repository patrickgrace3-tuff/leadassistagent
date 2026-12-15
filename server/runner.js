// Runs a setup: sends its steps to the Lead Assist API in order, records
// what happened to each, and tells n8n how it went.

import { campaignProblems } from "./campaigns.js";
import * as store from "./store.js";
import { callApi } from "./leadassist.js";
import { fill, fillString } from "./template.js";
import { getConfig } from "./config.js";

const running = new Set();

export function isRunning(id) {
  return running.has(id);
}

// Work out the exact request a step would send, without sending it.
export function previewStep(setup, step) {
  const ctx = { variables: setup.variables, jira: setup.jira, steps: setup.steps };
  return {
    method: step.method,
    path: fillString(step.path, ctx, { encode: true }),
    query: fill(step.query || {}, ctx),
    body: step.body == null ? null : fill(step.body, ctx),
  };
}

// options.only: run just these step ids. options.retryFailed: rerun steps
// that failed and leave succeeded ones alone. By default, every step that
// hasn't succeeded yet runs, so running twice never repeats a create.
export async function runSetup(id, { only = null, rerunSucceeded = false } = {}) {
  if (running.has(id)) throw new Error("This setup is already running.");
  const setup = store.getSetup(id);
  if (!setup) throw new Error("Setup not found.");
  if (setup.status === "cancelled") throw new Error("This setup was cancelled. Reopen it first.");

  running.add(id);
  setup.status = "running";
  store.touchSetup(setup);
  store.addHistory(id, only ? `Running ${only.length} step(s).` : "Run started.");

  let failed = 0;
  let ran = 0;
  try {
    for (const step of setup.steps) {
      if (only && !only.includes(step.id)) continue;
      if (step.disabled) {
        if (!only) step.state = "skipped";
        continue;
      }
      if (step.state === "succeeded" && !rerunSucceeded && !only) continue;

      ran++;
      step.state = "running";
      step.error = "";
      store.touchSetup(setup);

      let request;
      try {
        if (step.needsReview) {
          throw new Error("This step is marked “needs review”, so it wasn't sent. Open it, check the body (“Fill body from spec” helps), and press Save step — or tick “Skip this step”.");
        }
        request = previewStep(setup, step);
        const problems = /\/(scheduled-messages|auto-triggered-messages)$/.test(request.path || step.path) ? campaignProblems(request.body) : [];
        if (problems.length) {
          throw new Error(
            `Not sent: ${problems.length} campaign${problems.length === 1 ? " is" : "s are"} incomplete — ${problems.join("; ")}. ` +
              "Open the step, fill these in or delete those campaigns from the body, then press Save step."
          );
        }
      } catch (err) {
        Object.assign(step, { state: "failed", error: err.message, result: null, request: null, ranAt: new Date().toISOString() });
        failed++;
        store.touchSetup(setup);
        break; // later steps may depend on this one
      }

      const response = await callApi(request);
      Object.assign(step, {
        request: { ...request, url: response.url },
        state: response.ok ? "succeeded" : "failed",
        result: { status: response.status, durationMs: response.durationMs, data: response.data },
        error: response.ok ? "" : response.error,
        ranAt: new Date().toISOString(),
      });
      store.touchSetup(setup);
      if (!response.ok) {
        failed++;
        break; // stop at the first failure so nothing runs out of order
      }
    }
  } finally {
    running.delete(id);
  }

  const active = setup.steps.filter((s) => !s.disabled);
  const allDone = active.every((s) => s.state === "succeeded");
  setup.status = failed ? "failed" : allDone ? "completed" : "pending";
  store.touchSetup(setup);

  const failedStep = setup.steps.find((s) => s.state === "failed");
  const summary = ran === 0 && !failed
    ? "Nothing to run: every step has already succeeded or is skipped."
    : failed
    ? `Run stopped: "${failedStep?.label}" failed. ${failedStep?.error || ""}`.trim()
    : allDone
      ? `Setup completed (${active.length} step${active.length === 1 ? "" : "s"}).`
      : `Ran ${ran} step(s); others are still pending.`;
  store.addHistory(id, summary);
  store.logActivity(`${setup.title}: ${summary}`, { setupId: id, level: failed ? "error" : "info" });

  // Only report runs that actually did something, so a repeat click on a
  // finished setup doesn't post a second result to Jira.
  if (ran > 0 && (setup.status === "completed" || setup.status === "failed")) {
    await notifyN8n(setup, summary);
  }
  return store.getSetup(id);
}

// Tell n8n the outcome so it can comment on / move the Jira ticket.
export async function notifyN8n(setup, summary) {
  const url = setup.callbackUrl || getConfig().n8nCallbackUrl;
  if (!url) return;
  const payload = {
    event: setup.status === "completed" ? "setup.completed" : "setup.failed",
    setupId: setup.id,
    title: setup.title,
    status: setup.status,
    summary,
    jira: setup.jira,
    variables: setup.variables,
    steps: setup.steps.map((s) => ({
      label: s.label,
      method: s.method,
      path: s.request?.path || s.path,
      state: s.state,
      status: s.result?.status ?? null,
      error: s.error || null,
      response: s.result?.data ?? null,
    })),
  };
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(20_000),
    });
    store.addHistory(setup.id, `Sent result to n8n (HTTP ${response.status}).`);
  } catch (err) {
    store.addHistory(setup.id, `Could not send the result to n8n: ${err.cause?.message || err.message}`);
  }
}
