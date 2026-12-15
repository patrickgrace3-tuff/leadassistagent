// Sign-in, users and roles, secrets from the environment, and backups,
// against the real server (its own process, so the other tests stay
// without users).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "la-auth-"));
let app;
let base;

before(async () => {
  fs.writeFileSync(path.join(tmp, "config.json"), JSON.stringify({ identityToken: "file-token" }));
  Object.assign(process.env, {
    LEADASSIST_CONFIG: path.join(tmp, "config.json"),
    LEADASSIST_DATA_DIR: path.join(tmp, "data"),
    LEADASSIST_SPEC: path.join(tmp, "openapi.json"),
    LEADASSIST_TOKEN: "env-token",
    ADMIN_EMAIL: "Boss@Example.test",
    ADMIN_PASSWORD: "correct horse battery",
    TRUST_PROXY: "1",
    PUBLIC_URL: "https://setup.example.test/",
    PORT: "0",
    HOST: "127.0.0.1",
  });
  app = (await import("../server/index.js")).default;
  if (!app.listening) await new Promise((r) => app.once("listening", r));
  base = `http://127.0.0.1:${app.address().port}`;
});

after(() => app?.close());

async function call(method, url, { body, cookie, headers = {} } = {}) {
  const res = await fetch(base + url, {
    method,
    redirect: "manual",
    headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, headers: res.headers };
}

async function signIn(email, password, headers = {}) {
  const r = await call("POST", "/auth/login", { body: { email, password }, headers });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const setCookie = r.headers.get("set-cookie");
  return { cookie: setCookie.split(";")[0], setCookie, user: r.data.user };
}

test("signed out: the dashboard redirects to sign-in; the form, webhook and health check stay public", async () => {
  const api = await call("GET", "/api/status");
  assert.equal(api.status, 401);
  assert.equal(api.data.signIn, true);
  const page = await call("GET", "/setups/abc");
  assert.equal(page.status, 302);
  assert.equal(page.headers.get("location"), "/login?next=%2Fsetups%2Fabc");
  assert.equal((await call("GET", "/login")).status, 200);
  assert.equal((await call("GET", "/login.js")).status, 200);
  assert.equal((await call("GET", "/healthz")).status, 200);
  assert.equal((await call("GET", "/form")).status, 200);
  assert.equal((await call("POST", "/webhooks/n8n", { body: {} })).status !== 401, true);
  const state = await call("GET", "/auth/state");
  assert.deepEqual(state.data, { authEnabled: true, local: true, signedIn: false });
});

test("the admin from ADMIN_EMAIL signs in; the cookie is HttpOnly, and Secure over https", async () => {
  const wrong = await call("POST", "/auth/login", { body: { email: "boss@example.test", password: "nope nope nope" } });
  assert.equal(wrong.status, 401);
  const { cookie, setCookie, user } = await signIn("boss@example.test", "correct horse battery", { "X-Forwarded-Proto": "https" });
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
  assert.match(setCookie, /Secure/);
  assert.equal(user.role, "admin");
  assert.equal(user.passwordHash, undefined);
  const me = await call("GET", "/api/me", { cookie });
  assert.equal(me.data.user.email, "boss@example.test");
  // Signed in, it works through any host name (e.g. Render's).
  const remote = await call("GET", "/api/status", { cookie, headers: { Host: "leadassist.onrender.com" } });
  assert.equal(remote.status, 200);
  assert.equal(remote.data.publicUrl, "https://setup.example.test");
});

test("the token from LEADASSIST_TOKEN wins, can't be changed in Settings, and isn't written to the file", async () => {
  const { cookie } = await signIn("boss@example.test", "correct horse battery");
  const settings = await call("GET", "/api/settings", { cookie });
  assert.equal(settings.data.identityToken, "");
  assert.equal(settings.data.identityTokenFromEnv, true);
  await call("PUT", "/api/settings", { cookie, body: { identityToken: "typed-token", jiraBrowseUrl: "https://jira.example.test/browse/" } });
  const file = JSON.parse(fs.readFileSync(path.join(tmp, "config.json"), "utf8"));
  assert.equal(file.identityToken, "file-token"); // untouched
  assert.equal(file.jiraBrowseUrl, "https://jira.example.test/browse/");
  assert.ok(!JSON.stringify(file).includes("env-token"));
  const { getConfig } = await import("../server/config.js");
  assert.equal(getConfig().identityToken, "env-token");
});

test("admins manage users; members can't manage users or settings", async () => {
  const { cookie: admin, user: boss } = await signIn("boss@example.test", "correct horse battery");
  const short = await call("POST", "/api/users", { cookie: admin, body: { name: "Mo", email: "mo@example.test", password: "short" } });
  assert.equal(short.status, 400);
  const added = await call("POST", "/api/users", { cookie: admin, body: { name: "Mo", email: "Mo@Example.test", password: "member password 1", role: "member" } });
  assert.equal(added.status, 200, JSON.stringify(added.data));
  assert.equal(added.data.user.email, "mo@example.test");
  const dupe = await call("POST", "/api/users", { cookie: admin, body: { email: "mo@example.test", password: "member password 1" } });
  assert.equal(dupe.status, 409);
  const list = await call("GET", "/api/users", { cookie: admin });
  assert.equal(list.data.length, 2);
  assert.ok(list.data.every((u) => !("passwordHash" in u)));

  const { cookie: member } = await signIn("mo@example.test", "member password 1");
  assert.equal((await call("GET", "/api/users", { cookie: member })).status, 403);
  assert.equal((await call("PUT", "/api/settings", { cookie: member, body: { autoRun: true } })).status, 403);
  assert.equal((await call("GET", "/api/backup", { cookie: member })).status, 403);
  assert.equal((await call("GET", "/api/setups", { cookie: member })).status, 200);
  assert.equal((await call("POST", "/api/setups", { cookie: member, body: { title: "By a member" } })).status, 200);

  // The last admin can't be removed or demoted, and no one deletes themself.
  assert.equal((await call("DELETE", `/api/users/${boss.id}`, { cookie: admin, body: {} })).status, 400);
  assert.equal((await call("PUT", `/api/users/${boss.id}`, { cookie: admin, body: { role: "member" } })).status, 400);

  // A new password from an admin signs the member out.
  const reset = await call("PUT", `/api/users/${added.data.user.id}`, { cookie: admin, body: { password: "a brand new one 2" } });
  assert.equal(reset.status, 200);
  assert.equal((await call("GET", "/api/me", { cookie: member })).status, 401);
  await signIn("mo@example.test", "a brand new one 2");

  // Removing a user ends their sessions too.
  assert.equal((await call("DELETE", `/api/users/${added.data.user.id}`, { cookie: admin, body: {} })).status, 200);
  const gone = await call("POST", "/auth/login", { body: { email: "mo@example.test", password: "a brand new one 2" } });
  assert.equal(gone.status, 401);
});

test("changing your own password needs the current one and keeps you signed in", async () => {
  const { cookie } = await signIn("boss@example.test", "correct horse battery");
  const { cookie: other } = await signIn("boss@example.test", "correct horse battery");
  const bad = await call("PUT", "/api/me", { cookie, body: { currentPassword: "wrong", password: "another long one" } });
  assert.equal(bad.status, 400);
  const ok = await call("PUT", "/api/me", { cookie, body: { currentPassword: "correct horse battery", password: "another long one" } });
  assert.equal(ok.status, 200);
  assert.equal((await call("GET", "/api/me", { cookie })).status, 200);
  assert.equal((await call("GET", "/api/me", { cookie: other })).status, 401);
  await call("PUT", "/api/me", { cookie, body: { currentPassword: "another long one", password: "correct horse battery" } });
});

test("signing out ends the session", async () => {
  const { cookie } = await signIn("boss@example.test", "correct horse battery");
  const out = await call("POST", "/auth/logout", { cookie, body: {} });
  assert.match(out.headers.get("set-cookie"), /Max-Age=0/);
  assert.equal((await call("GET", "/api/me", { cookie })).status, 401);
});

test("a backup restores setups and templates, not users", async () => {
  const { cookie } = await signIn("boss@example.test", "correct horse battery");
  const created = await call("POST", "/api/setups", { cookie, body: { title: "Keep me" } });
  const backup = (await call("GET", "/api/backup", { cookie })).data;
  assert.ok(backup.setups.some((s) => s.title === "Keep me"));
  assert.ok(!("users" in backup) && !("sessions" in backup));
  await call("DELETE", `/api/setups/${created.data.id}`, { cookie, body: {} });
  const restored = await call("POST", "/api/backup/restore", { cookie, body: { data: backup } });
  assert.equal(restored.status, 200, JSON.stringify(restored.data));
  const setups = (await call("GET", "/api/setups", { cookie })).data;
  assert.ok(setups.some((s) => s.title === "Keep me"));
  assert.equal((await call("GET", "/api/me", { cookie })).status, 200); // still signed in
  const junk = await call("POST", "/api/backup/restore", { cookie, body: { data: { hello: 1 } } });
  assert.equal(junk.status, 400);
});

test("too many wrong passwords are refused for a while", async () => {
  const headers = { "X-Forwarded-For": "203.0.113.9" };
  for (let i = 0; i < 10; i++) {
    const r = await call("POST", "/auth/login", { headers, body: { email: "nobody@example.test", password: "guess guess " + i } });
    assert.equal(r.status, 401);
  }
  const blocked = await call("POST", "/auth/login", { headers, body: { email: "boss@example.test", password: "correct horse battery" } });
  assert.equal(blocked.status, 429);
  // Another address can still sign in.
  await signIn("boss@example.test", "correct horse battery", { "X-Forwarded-For": "203.0.113.10" });
});
