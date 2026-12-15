// Sign-in for the dashboard.
//
// - With no users yet, the dashboard works as before: only on this computer
//   (localhost), no password. Add a user (Users page), or set ADMIN_EMAIL and
//   ADMIN_PASSWORD, and from then on everyone signs in, from anywhere.
// - Passwords are kept as scrypt hashes. Sessions are random tokens in an
//   HttpOnly cookie; only their SHA-256 hash is stored.

import crypto from "node:crypto";
import * as store from "./store.js";

export const COOKIE = "la_session";
const SESSION_DAYS = 14;
const MIN_PASSWORD = 10;
const ROLES = ["admin", "member"];
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export class AuthError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ---------- passwords ----------

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(String(password), salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64")}$${key.toString("base64")}`;
}

export function verifyPassword(password, stored) {
  const [kind, N, r, p, salt, key] = String(stored || "").split("$");
  if (kind !== "scrypt" || !salt || !key) return false;
  const expected = Buffer.from(key, "base64");
  const actual = crypto.scryptSync(String(password), Buffer.from(salt, "base64"), expected.length, { N: Number(N), r: Number(r), p: Number(p) });
  return crypto.timingSafeEqual(actual, expected);
}

// A hash to check against when the email is unknown, so a wrong email takes
// as long as a wrong password.
let dummyHash;
const dummy = () => (dummyHash ||= hashPassword(crypto.randomBytes(16).toString("hex")));

export function passwordProblem(password) {
  if (typeof password !== "string" || password.length < MIN_PASSWORD) return `Passwords need at least ${MIN_PASSWORD} characters.`;
  if (password.length > 200) return "That password is too long.";
  return null;
}

// ---------- users ----------

export const authEnabled = () => store.listUsers().length > 0;

export function userView(user) {
  if (!user) return null;
  const { passwordHash, ...rest } = user;
  return rest;
}

const cleanEmail = (email) => String(email || "").trim().toLowerCase();

export function addUser({ name, email, password, role = "member" }) {
  const address = cleanEmail(email);
  if (!EMAIL.test(address)) throw new AuthError(400, "Enter a valid email address.");
  if (store.findUserByEmail(address)) throw new AuthError(409, "There is already a user with that email.");
  if (!ROLES.includes(role)) throw new AuthError(400, "Role must be admin or member.");
  const problem = passwordProblem(password);
  if (problem) throw new AuthError(400, problem);
  return store.createUser({ name: String(name || "").trim() || address, email: address, role, passwordHash: hashPassword(password) });
}

const adminCount = () => store.listUsers().filter((u) => u.role === "admin").length;

export function changeUser(id, { name, email, role, password }, actor) {
  const user = store.getUser(id);
  if (!user) throw new AuthError(404, "User not found.");
  const patch = {};
  if (name !== undefined) patch.name = String(name).trim() || user.email;
  if (email !== undefined && cleanEmail(email) !== user.email) {
    const address = cleanEmail(email);
    if (!EMAIL.test(address)) throw new AuthError(400, "Enter a valid email address.");
    if (store.findUserByEmail(address)) throw new AuthError(409, "There is already a user with that email.");
    patch.email = address;
  }
  if (role !== undefined && role !== user.role) {
    if (!ROLES.includes(role)) throw new AuthError(400, "Role must be admin or member.");
    if (user.role === "admin" && adminCount() === 1) throw new AuthError(400, "There must always be at least one admin.");
    patch.role = role;
  }
  if (password) {
    const problem = passwordProblem(password);
    if (problem) throw new AuthError(400, problem);
    patch.passwordHash = hashPassword(password);
  }
  const updated = store.updateUser(id, patch);
  // A new password signs that user out everywhere else.
  if (password) store.deleteUserSessions(id, actor?.id === id ? actor.sessionHash : undefined);
  return updated;
}

export function removeUser(id, actor) {
  const user = store.getUser(id);
  if (!user) throw new AuthError(404, "User not found.");
  if (actor?.id === id) throw new AuthError(400, "You can't delete your own account.");
  if (user.role === "admin" && adminCount() === 1) throw new AuthError(400, "There must always be at least one admin.");
  store.deleteUser(id);
  return user;
}

// ADMIN_EMAIL / ADMIN_PASSWORD (e.g. on Render): if that user doesn't exist
// yet, it's created as an admin at startup. Also a way back in if every admin
// forgets their password: set ADMIN_EMAIL to a new address and restart.
export function ensureEnvAdmin(env = process.env) {
  const email = cleanEmail(env.ADMIN_EMAIL);
  const password = env.ADMIN_PASSWORD || "";
  if (!email && !password) return null;
  if (!email || !password) {
    console.warn("Set both ADMIN_EMAIL and ADMIN_PASSWORD to create the first admin.");
    return null;
  }
  if (store.findUserByEmail(email)) return null;
  try {
    const user = addUser({ name: env.ADMIN_NAME || "Admin", email, password, role: "admin" });
    store.logActivity(`Admin user ${email} created from ADMIN_EMAIL.`);
    return user;
  } catch (err) {
    console.warn(`Could not create the admin from ADMIN_EMAIL: ${err.message}`);
    return null;
  }
}

// ---------- sign-in limits ----------
// 10 failed attempts per address, and per email, every 15 minutes.

const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILURES = 10;
const failures = new Map(); // key -> [timestamps]

function recentFailures(key) {
  const at = Date.now();
  const list = (failures.get(key) || []).filter((t) => at - t < WINDOW_MS);
  failures.set(key, list);
  return list;
}

export function resetLimits() {
  failures.clear();
}

// ---------- sessions ----------

const sha256 = (value) => crypto.createHash("sha256").update(String(value)).digest("hex");

export function login({ email, password }, address = "") {
  const keys = [`ip:${address}`, `email:${cleanEmail(email)}`];
  if (keys.some((k) => recentFailures(k).length >= MAX_FAILURES)) {
    throw new AuthError(429, "Too many failed sign-ins. Wait 15 minutes and try again.");
  }
  const user = store.findUserByEmail(email);
  const ok = verifyPassword(password || "", user?.passwordHash || dummy()) && Boolean(user);
  if (!ok) {
    keys.forEach((k) => recentFailures(k).push(Date.now()));
    throw new AuthError(401, "Wrong email or password.");
  }
  keys.forEach((k) => failures.delete(k));
  const token = crypto.randomBytes(32).toString("base64url");
  const expiresAt = Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000;
  store.addSession({ hash: sha256(token), userId: user.id, createdAt: new Date().toISOString(), expiresAt });
  store.updateUser(user.id, { lastLoginAt: new Date().toISOString() });
  store.logActivity(`${user.name || user.email} signed in.`);
  return { token, user, maxAge: SESSION_DAYS * 24 * 60 * 60 };
}

export function parseCookies(header = "") {
  const out = {};
  for (const part of String(header).split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const key = part.slice(0, i).trim();
    if (key) out[key] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

// The signed-in user for a request (with sessionHash), or null.
export function sessionUser(req) {
  const token = parseCookies(req.headers.cookie)[COOKIE];
  if (!token) return null;
  const hash = sha256(token);
  const session = store.findSession(hash);
  const user = session && store.getUser(session.userId);
  return user ? { ...user, sessionHash: hash } : null;
}

export function logout(req) {
  const token = parseCookies(req.headers.cookie)[COOKIE];
  if (token) store.deleteSession(sha256(token));
}

export function sessionCookie(token, { maxAge, secure }) {
  return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}

export const clearCookie = (secure) => `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`;
