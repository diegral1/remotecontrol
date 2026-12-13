import { json, readBody, requireDevice, requireUser } from "./_auth.js";
import { stateGet, stateSet, storeConfigured } from "./_store.js";

// GET  (browser session) -> aggregated state, flattened for the original UI:
//        {...pc fields, pc, esp, recibido_ts (epoch s), recibido_en_celular, ack}
// POST (device token)    -> ESP32 hub uploads:
        //   {pc: {...agent status...} | null, esp: {...hub status...}}
        // A flat PC status body (no wrapper) is also accepted for tests.

const FRESH_MS = 15000; // same 15 s freshness rule as the original panel

export default async function handler(req, res) {
  if (req.method === "GET") {
    if (!requireUser(req, res)) return;
    const state = await stateGet();
    if (!state) {
      return json(res, 200, {
        pc: null, esp: null, ack: null,
        recibido_ts: 0, recibido_en_celular: false,
      });
    }
    const pcAge = state.pc_received_ms ? Date.now() - state.pc_received_ms : Infinity;
    return json(res, 200, {
      ...(state.pc || {}),
      pc: state.pc || null,
      esp: state.esp || null,
      ack: state.ack || null,
      recibido_ts: state.pc_received_ms ? Math.floor(state.pc_received_ms / 1000) : 0,
      recibido_en_celular: Boolean(state.pc) && pcAge < FRESH_MS,
      store: storeConfigured() ? "upstash" : "memory",
    });
  }

  if (req.method === "POST") {
    if (!requireDevice(req, res)) return;
    const body = await readBody(req);
    const isWrapped = body && ("pc" in body || "esp" in body);
    const prev = (await stateGet()) || {};
    const now = Date.now();
    const next = {
      pc: isWrapped ? body.pc ?? prev.pc ?? null : body || null,
      esp: isWrapped ? body.esp ?? prev.esp ?? null : prev.esp ?? null,
      ack: prev.ack ?? null,
      pc_received_ms: isWrapped
        ? (body.pc ? now : prev.pc_received_ms || 0)
        : now,
      esp_received_ms: body.esp ? now : prev.esp_received_ms || 0,
    };
    await stateSet(next);
    return json(res, 200, { ok: true, store: storeConfigured() ? "upstash" : "memory" });
  }

  return json(res, 405, { error: "method not allowed" });
}
