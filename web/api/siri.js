import { checkSession, checkSiriToken, json, text } from "./_auth.js";
import { stateGet } from "./_store.js";

// GET /api/siri -> one plain-text sentence for Siri Shortcuts "Speak Text".
// Auth: browser session cookie (panel UI) OR Bearer SIRI_TOKEN (shortcut).
// The sentence deliberately contains "Sleep mode is on." /
// "Sleep mode is off." so the existing Modo dormir shortcut logic
// (If reply contains "Sleep mode is off.") keeps working unchanged.

const FRESH_MS = 15000;

export default async function handler(req, res) {
  if (req.method !== "GET") return json(res, 405, { error: "method not allowed" });
  if (!checkSession(req) && !checkSiriToken(req)) {
    return text(res, 401, "Unauthorized.");
  }
  const state = await stateGet();
  const pc = state && state.pc;
  if (!pc || !state.pc_received_ms || Date.now() - state.pc_received_ms >= FRESH_MS) {
    return text(res, 200, "PC is off.");
  }
  const ram = pc.ram && pc.ram.percent != null ? Math.round(pc.ram.percent) : "?";
  const cpu = pc.cpu_percent != null ? Math.round(pc.cpu_percent) : "?";
  const t3 = pc.t3_open ? "T3 Code is open." : "T3 Code is closed.";
  const sleep = pc.sleep_active ? "Sleep mode is on." : "Sleep mode is off.";
  return text(res, 200, `PC is on. RAM ${ram} percent. CPU ${cpu} percent. ${t3} ${sleep}`);
}
