import { json, requireUser } from "./_auth.js";
import { ackGet } from "./_store.js";

export default async function handler(req, res) {
  if (req.method !== "GET") return json(res, 405, { error: "method not allowed" });
  if (!requireUser(req, res)) return;
  return json(res, 200, (await ackGet()) || {});
}
