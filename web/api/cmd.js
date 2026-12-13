import { randomUUID } from "node:crypto";
import { checkDeviceToken, checkSession, checkSiriToken, json, readBody, requireDevice, requireUser, text } from "./_auth.js";
import { ackSet, cmdPopWait, cmdPush, stateGet, stateSet } from "./_store.js";

// Browser:  POST {comando, ts?}  -> enqueue (session required)
// Device:   GET  ?wait=N         -> long-poll oldest command (device token)
// Device:   POST {comando, resultado} -> store ack inline with state
//           (the ESP32 hub may also POST acks for commands it executed
//            itself -- wake/IR -- they land in the same ack slot.)

export const CMD_VALUES = [
  // PC agent commands (original contract)
  "shutdown", "wake", "cancelar", "t3-open", "t3-close", "sleep-on", "sleep-off",
  // ESP32 hub local commands
  "tv-power", "tv-vol-up", "tv-vol-down", "tv-mute", "tv-source", "tv-ch-up", "tv-ch-down",
];

const COMMAND_TTL_MS = 60000; // stale commands are dropped by the hub

export default async function handler(req, res) {
  if (req.method === "POST" && checkDeviceToken(req)) {
    const body = await readBody(req);
    const ack = {
      comando: body.comando || null,
      resultado: body.resultado || "",
      ts: Date.now(),
    };
    await ackSet(ack);
    const state = await stateGet();
    if (state) await stateSet({ ...state, ack, v: (state.v || 0) + 1 });
    return json(res, 200, { ok: true });
  }

  if (req.method === "POST") {
    // Siri mode (?spoken=1): session cookie OR Siri bearer token, and a
    // plain-text reply sentence instead of JSON (what "Speak Text" wants).
    const spoken = ((req.query || {}).spoken || "") === "1";
    if (spoken) {
      if (!checkSession(req) && !checkSiriToken(req)) return text(res, 401, "Unauthorized.");
    } else if (!requireUser(req, res)) {
      return;
    }
    const body = await readBody(req);
    if (!CMD_VALUES.includes(body.comando)) {
      return spoken
        ? text(res, 400, "Unknown command.")
        : json(res, 400, { error: "unknown command", valid: CMD_VALUES });
    }
    const item = {
      comando: body.comando,
      ts: Number(body.ts) || Date.now(),
      id: randomUUID(),
      exp: Date.now() + COMMAND_TTL_MS,
    };
    await cmdPush(item);
    if (spoken) {
      const replies = {
        wake: "Wake command queued.",
        shutdown: "Shutdown command queued.",
        cancelar: "Shutdown canceled.",
        "t3-open": "Opening T3 Code.",
        "t3-close": "Closing T3 Code.",
        "sleep-on": "Sleep mode on.",
        "sleep-off": "Sleep mode off.",
      };
      return text(res, 200, replies[body.comando] || "Command queued.");
    }
    return json(res, 200, { ok: true, item });
  }

  if (req.method === "GET") {
    if (!requireDevice(req, res)) return;
    const waitRaw = Number((req.query || {}).wait);
    const wait = Number.isFinite(waitRaw) ? Math.min(25, Math.max(0, Math.trunc(waitRaw))) : 0;
    const item = await cmdPopWait(wait);
    if (!item) return json(res, 200, { comando: null });
    if (item.exp && item.exp < Date.now()) return json(res, 200, { comando: null, expired: item.comando });
    return json(res, 200, item);
  }

  return json(res, 405, { error: "method not allowed" });
}
