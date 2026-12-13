import { clearSessionCookie, json } from "./_auth.js";

export default async function handler(req, res) {
  if (req.method !== "POST") return json(res, 405, { error: "method not allowed" });
  res.setHeader("Set-Cookie", clearSessionCookie());
  return json(res, 200, { ok: true });
}
