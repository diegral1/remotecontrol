import { json, readBody, requireDevice, requireUser } from "./_auth.js";
import { stateGet, stateSet, storeConfigured } from "./_store.js";

// GET  (browser session) -> aggregated state, flattened for the UI:
//        {...pc fields, pc, esp, ack, v, recibido_ts (epoch s),
//         recibido_en_celular}
//        Supports event-driven long-poll: ?wait=N&v=<lastV> holds the
//        response (max 25s) until the state version changes.
// POST (device token)    -> ESP32 hub uploads:
//        {pc: {...agent status...} | null, esp: {...hub status...}}
//        A flat PC status body (no wrapper) is also accepted for tests.
//        Every POST bumps the state version `v`.

const FRESH_MS = 15000; // same 15 s freshness rule as the original panel
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function flatten(state) {
  if (!state) {
    return { pc: null, esp: null, ack: null, v: 0, recibido_ts: 0, recibido_en_celular: false };
  }
  const pcAge = state.pc_received_ms ? Date.now() - state.pc_received_ms : Infinity;
  return {
    ...(state.pc || {}),
    pc: state.pc || null,
    esp: state.esp || null,
    ack: state.ack || null,
    v: state.v || 0,
    recibido_ts: state.pc_received_ms ? Math.floor(state.pc_received_ms / 1000) : 0,
    recibido_en_celular: Boolean(state.pc) && pcAge < FRESH_MS,
    store: storeConfigured() ? "upstash" : "memory",
  };
}

export default async function handler(req, res) {
  if (req.method === "GET") {
    if (!requireUser(req, res)) return;
    const waitRaw = Number((req.query || {}).wait);
    const wait = Number.isFinite(waitRaw) ? Math.min(25, Math.max(0, Math.trunc(waitRaw))) : 0;
    const clientV = Number((req.query || {}).v) || 0;

    let state = await stateGet();
    const deadline = Date.now() + wait * 1000;
    while (wait > 0 && state && (state.v || 0) === clientV && Date.now() < deadline) {
      await sleep(250);
      state = await stateGet();
    }
    return json(res, 200, flatten(state));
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
      v: (prev.v || 0) + 1,
      pc_received_ms: isWrapped
        ? (body.pc ? now : prev.pc_received_ms || 0)
        : now,
      esp_received_ms: body.esp ? now : prev.esp_received_ms || 0,
    };
    await stateSet(next);
    return json(res, 200, { ok: true, v: next.v, store: storeConfigured() ? "upstash" : "memory" });
  }

  return json(res, 405, { error: "method not allowed" });
}
