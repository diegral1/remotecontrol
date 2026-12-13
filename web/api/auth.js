import { checkPassword, checkSession, createSessionCookie, json, passwordConfigured, readBody } from "./_auth.js";

// POST {password} -> 200 + signed session cookie, or 401.
// GET -> {authenticated: bool}
export default async function handler(req, res) {
  if (req.method === "GET") {
    return json(res, 200, { authenticated: checkSession(req) });
  }
  if (req.method !== "POST") return json(res, 405, { error: "method not allowed" });
  if (!passwordConfigured()) return json(res, 503, { error: "panel password not configured" });
  const body = await readBody(req);
  if (!checkPassword(body.password)) return json(res, 401, { error: "wrong password" });
  res.setHeader("Set-Cookie", createSessionCookie());
  return json(res, 200, { ok: true });
}
