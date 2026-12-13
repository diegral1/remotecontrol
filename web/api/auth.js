import { checkPassword, checkSession, clientIp, createSessionCookie, json, passwordConfigured, readBody } from "./_auth.js";
import { counterDel, counterGet, counterIncr } from "./_store.js";

// POST {password} -> 200 + signed session cookie, or 401.
// GET -> {authenticated: bool}
//
// Brute-force guard: 5 failed passwords from one IP -> 429 for 10 minutes
// (counters in the shared store, so it holds across function instances).
// This matters because a short PIN like 3110 is otherwise enumerable in
// ~1 minute against a public URL.

const MAX_FAILS = 5;
const FAIL_TTL_SEC = 600;

export default async function handler(req, res) {
  if (req.method === "GET") {
    return json(res, 200, { authenticated: checkSession(req) });
  }
  if (req.method !== "POST") return json(res, 405, { error: "method not allowed" });
  if (!passwordConfigured()) return json(res, 503, { error: "panel password not configured" });

  const failKey = `rc:login:${clientIp(req)}`;
  if ((await counterGet(failKey)) >= MAX_FAILS) {
    return json(res, 429, { error: "too many attempts, try again in a few minutes" });
  }

  const body = await readBody(req);
  if (!checkPassword(body.password)) {
    await counterIncr(failKey, FAIL_TTL_SEC);
    return json(res, 401, { error: "wrong password" });
  }
  await counterDel(failKey);
  res.setHeader("Set-Cookie", createSessionCookie());
  return json(res, 200, { ok: true });
}
