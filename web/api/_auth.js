// Auth helpers for the Vercel functions.
//
// Two different credentials, never mixed:
//  - User: PANEL_PASSWORD (typed in the browser). Verified server-side,
//    then a signed, HttpOnly session cookie is issued.
//  - Device: ESP_DEVICE_TOKEN (provisioned in the ESP32). Sent as
//    "Authorization: Bearer ..." on device endpoints only. The browser
//    never sees it.

import { createHmac, timingSafeEqual } from "node:crypto";

function secret() {
  return process.env.SESSION_SECRET || process.env.PANEL_PASSWORD || "";
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ""));
  const bb = Buffer.from(String(b || ""));
  if (ba.length !== bb.length || ba.length === 0) return false;
  return timingSafeEqual(ba, bb);
}

export function passwordConfigured() {
  return Boolean(process.env.PANEL_PASSWORD && secret());
}

export function checkPassword(candidate) {
  return safeEqual(candidate, process.env.PANEL_PASSWORD);
}

export function deviceTokenConfigured() {
  return Boolean(process.env.ESP_DEVICE_TOKEN);
}

// Siri shortcuts carry their own bearer token (SIRI_TOKEN), kept separate
// from both the browser password and the ESP32 device token.
export function checkSiriToken(req) {
  return safeEqual(bearerToken(req), process.env.SIRI_TOKEN);
}

export function clientIp(req) {
  const fwd = ((req.headers || {})["x-forwarded-for"] || "").split(",")[0].trim();
  if (fwd) return fwd;
  return (req.socket && req.socket.remoteAddress) || "unknown";
}

export function text(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.end(body);
}

// Tolerant Bearer parsing: Shortcuts/AI builders variously send
// "bearer <t>", "Bearer  <t>" (double space) or the raw token — all
// must authenticate the same as the canonical "Bearer <t>".
function bearerToken(req) {
  const header = ((req.headers || {}).authorization || "").trim();
  const m = /^Bearer\s+(.+)$/i.exec(header);
  if (m) return m[1].trim();
  if (header) return header;
  // Shortcuts' AI builder reliably writes URLs but often drops custom
  // headers, so Siri endpoints also accept the token in the query
  // (?token=... / ?key=... / ?access_token=...). Same secret, no header.
  const q = req.query || {};
  return String(q.token || q.key || q.access_token || "").trim();
}

export function checkDeviceToken(req) {
  return safeEqual(bearerToken(req), process.env.ESP_DEVICE_TOKEN);
}

const COOKIE_NAME = "rc_session";
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;

export function createSessionCookie() {
  const exp = Date.now() + SESSION_MS;
  const sig = createHmac("sha256", secret()).update(String(exp)).digest("hex");
  return `${COOKIE_NAME}=${exp}.${sig}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${Math.trunc(SESSION_MS / 1000)}`;
}

export function clearSessionCookie() {
  return `${COOKIE_NAME}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
}

function parseCookies(req) {
  const header = (req.headers || {}).cookie || "";
  const out = {};
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0) out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  return out;
}

export function checkSession(req) {
  const raw = parseCookies(req)[COOKIE_NAME] || "";
  const [expStr, sig] = raw.split(".");
  const exp = Number(expStr);
  if (!exp || !sig || exp < Date.now() || !secret()) return false;
  const expected = createHmac("sha256", secret()).update(expStr).digest("hex");
  return safeEqual(sig, expected);
}

export function json(res, status, obj) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(obj));
}

// Returns true when the (browser) session is valid.
export function requireUser(req, res) {
  if (!checkSession(req)) {
    json(res, 401, { error: "unauthorized" });
    return false;
  }
  return true;
}

// Returns true when the (device) token is valid. 503 when the deployment
// has no device token configured yet, instead of silently accepting.
export function requireDevice(req, res) {
  if (!deviceTokenConfigured()) {
    json(res, 503, { error: "device token not configured" });
    return false;
  }
  if (!checkDeviceToken(req)) {
    json(res, 401, { error: "invalid device token" });
    return false;
  }
  return true;
}

export async function readBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string" && req.body) {
    try { return JSON.parse(req.body); } catch { return {}; }
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return {};
  try { return JSON.parse(text); } catch { return {}; }
}
