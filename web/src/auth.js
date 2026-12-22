// Auth helpers for the Cloudflare Worker. Everything here uses the Web
// Crypto API / Fetch API available in the Workers runtime -- no node:crypto,
// no Buffer, no process.env. Credentials come from the `env` binding:
//
//   PANEL_PASSWORD + SESSION_SECRET -> signed HttpOnly session cookie
//   ESP_DEVICE_TOKEN                -> device endpoints (Bearer or ?token=)
//   SIRI_TOKEN                      -> Siri shortcuts (Bearer or URL token)
//
// The three secrets are never mixed and the browser never sees the device
// or Siri tokens.

const encoder = new TextEncoder();
const COOKIE_NAME = "rc_session";
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;

const BASE_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

// Compare two strings in constant time. Hashing both sides first makes the
// comparison length-independent as well as content-independent (an attacker
// cannot learn the secret length from timing or from early termination).
export async function safeEqual(a, b) {
  const [da, db] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(String(a ?? ""))),
    crypto.subtle.digest("SHA-256", encoder.encode(String(b ?? ""))),
  ]);
  const left = new Uint8Array(da);
  const right = new Uint8Array(db);
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left[i] ^ right[i];
  return diff === 0;
}

async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  return Array.from(new Uint8Array(signature))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function sessionSecret(env) {
  return env.SESSION_SECRET || env.PANEL_PASSWORD || "";
}

export function passwordConfigured(env) {
  return Boolean(env.PANEL_PASSWORD && sessionSecret(env));
}

export function deviceTokenConfigured(env) {
  return Boolean(env.ESP_DEVICE_TOKEN);
}

export function clientIp(request) {
  const cf = (request.headers?.get?.("cf-connecting-ip") || "").trim();
  if (cf) return cf;
  const forwarded = (request.headers?.get?.("x-forwarded-for") || "").split(",")[0].trim();
  return forwarded || "unknown";
}

// Shortcuts / AI builders vary the Authorization header: "Bearer t",
// "bearer t", "Bearer  t" (double space) or the raw token. All must pass.
function authHeaderToken(request) {
  const header = (request.headers?.get?.("authorization") || "").trim();
  if (!header) return "";
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return (match ? match[1] : header).trim();
}

function queryToken(url) {
  return (
    url.searchParams.get("token") ||
    url.searchParams.get("key") ||
    url.searchParams.get("access_token") ||
    ""
  ).trim();
}

export async function checkPassword(env, candidate) {
  return Boolean(env.PANEL_PASSWORD) && safeEqual(candidate, env.PANEL_PASSWORD);
}

export async function checkDeviceToken(request, env) {
  if (!env.ESP_DEVICE_TOKEN) return false;
  const token = authHeaderToken(request) || new URL(request.url).searchParams.get("token") || "";
  return safeEqual(token.trim(), env.ESP_DEVICE_TOKEN);
}

export async function checkSiriToken(request, env) {
  if (!env.SIRI_TOKEN) return false;
  const token = authHeaderToken(request) || queryToken(new URL(request.url));
  return safeEqual(token, env.SIRI_TOKEN);
}

export async function createSessionCookie(env) {
  const exp = Date.now() + SESSION_MS;
  const signature = await hmacHex(sessionSecret(env), String(exp));
  return `${COOKIE_NAME}=${exp}.${signature}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${Math.trunc(SESSION_MS / 1000)}`;
}

export function clearSessionCookie() {
  return `${COOKIE_NAME}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
}

function cookieValue(request, name) {
  const header = request.headers?.get?.("cookie") || "";
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0 && part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim();
  }
  return "";
}

export async function checkSession(request, env) {
  const raw = cookieValue(request, COOKIE_NAME);
  const [expStr, signature] = raw.split(".");
  const exp = Number(expStr);
  const secret = sessionSecret(env);
  if (!expStr || !signature || !Number.isFinite(exp) || exp < Date.now() || !secret) return false;
  const expected = await hmacHex(secret, expStr);
  return safeEqual(signature, expected);
}

// Fetch API response helpers -- security headers are set everywhere, and
// /api/* responses are never cached.
export function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...BASE_HEADERS, "Content-Type": "application/json; charset=utf-8", ...extra },
  });
}

export function text(body, status = 200, extra = {}) {
  return new Response(body, {
    status,
    headers: { ...BASE_HEADERS, "Content-Type": "text/plain; charset=utf-8", ...extra },
  });
}

export async function readBody(request) {
  try {
    const body = await request.json();
    return body && typeof body === "object" ? body : {};
  } catch {
    return {};
  }
}

export function randomId() {
  return typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}
