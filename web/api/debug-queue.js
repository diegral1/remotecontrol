import { json, requireDevice } from "./_auth.js";
import { cmdDebug } from "./_store.js";

// Temporary diagnostic: queue snapshot for the ESP32 device token.
export default async function handler(req, res) {
  if (req.method !== "GET") return json(res, 405, { error: "method not allowed" });
  if (!requireDevice(req, res)) return;
  try {
    return json(res, 200, await cmdDebug());
  } catch (e) {
    return json(res, 500, { error: String(e && e.message || e) });
  }
}
