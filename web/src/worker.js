// Cloudflare Worker: public HTTP contract (same endpoints and commands as
// the previous Vercel functions) plus the device-authenticated WebSocket
// route. All persistent state lives in the HubDO Durable Object.

import {
  checkDeviceToken,
  checkPassword,
  checkSession,
  checkSiriToken,
  clearSessionCookie,
  clientIp,
  createSessionCookie,
  deviceTokenConfigured,
  json,
  passwordConfigured,
  randomId,
  readBody,
  text,
} from "./auth.js";

export { HubDO } from "./hub_do.js";

export const CMD_VALUES = [
  // PC agent commands (original contract)
  "shutdown", "wake", "cancelar", "t3-open", "t3-close", "sleep-on", "sleep-off",
  // ESP32 hub local commands
  "tv-power", "tv-vol-up", "tv-vol-down", "tv-mute", "tv-source", "tv-ch-up", "tv-ch-down",
];

const COMMAND_TTL_MS = 60000;

const SPOKEN_REPLIES = {
  wake: "Wake command queued.",
  shutdown: "Shutdown command queued.",
  cancelar: "Shutdown canceled.",
  "t3-open": "Opening T3 Code.",
  "t3-close": "Closing T3 Code.",
  "sleep-on": "Black mode on.",
  "sleep-off": "Black mode off.",
};

function hubStub(env) {
  return env.HUB.get(env.HUB.idFromName("hub"));
}

function post(body) {
  return {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

function doFetch(env, path, options) {
  return hubStub(env).fetch(new Request(`http://durable${path}`, options));
}

// ----- routes -----

async function authRoute(request, env) {
  if (request.method === "GET") {
    return json({ authenticated: await checkSession(request, env) });
  }
  if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
  if (!passwordConfigured(env)) return json({ error: "panel password not configured" }, 503);

  // Rate limiting lives in the DO: 5 failures per IP in 10 minutes -> 429.
  const ip = clientIp(request);
  const guard = await (await doFetch(env, "/do/login-check", post({ ip }))).json();
  if (guard.blocked) {
    return json({ error: "too many attempts, try again in a few minutes" }, 429);
  }

  const body = await readBody(request);
  if (!(await checkPassword(env, body.password))) {
    await doFetch(env, "/do/login-fail", post({ ip }));
    return json({ error: "wrong password" }, 401);
  }
  await doFetch(env, "/do/login-clear", post({ ip }));
  return json({ ok: true }, 200, { "Set-Cookie": await createSessionCookie(env) });
}

function logoutRoute(request) {
  if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
  return json({ ok: true }, 200, { "Set-Cookie": clearSessionCookie() });
}

async function statusRoute(request, env) {
  if (request.method === "GET") {
    if (!(await checkSession(request, env))) return json({ error: "unauthorized" }, 401);
    return doFetch(env, "/do/status");
  }
  if (request.method === "POST") {
    if (!deviceTokenConfigured(env)) {
      return json({ error: "device token not configured" }, 503);
    }
    if (!(await checkDeviceToken(request, env))) {
      return json({ error: "invalid device token" }, 401);
    }
    await doFetch(env, "/do/status", post(await readBody(request)));
    return json({ ok: true, store: "cloudflare-do" });
  }
  return json({ error: "method not allowed" }, 405);
}

async function cmdRoute(request, env, url) {
  if (request.method === "POST") {
    // A device POST with a body is the ack path from the legacy contract;
    // the new hub normally reports acks over its WebSocket instead.
    if (await checkDeviceToken(request, env)) {
      const body = await readBody(request);
      await doFetch(env, "/do/ack", post({ comando: body.comando, resultado: body.resultado }));
      return json({ ok: true });
    }

    const spoken = url.searchParams.get("spoken") === "1";
    if (!spoken) {
      if (!(await checkSession(request, env))) return json({ error: "unauthorized" }, 401);
    } else if (!(await checkSession(request, env)) && !(await checkSiriToken(request, env))) {
      return text("Unauthorized.", 401);
    }

    const body = await readBody(request);
    if (!CMD_VALUES.includes(body.comando)) {
      return spoken
        ? text("Unknown command.", 400)
        : json({ error: "unknown command", valid: CMD_VALUES }, 400);
    }

    const item = {
      comando: body.comando,
      ts: Number(body.ts) || Date.now(),
      id: randomId(),
      exp: Date.now() + COMMAND_TTL_MS,
    };
    const result = await (await doFetch(env, "/do/cmd", post(item))).json();
    if (spoken) return text(SPOKEN_REPLIES[item.comando] || "Command queued.", 200);
    return json({ ok: true, item: result.item || item, delivered: Boolean(result.delivered) });
  }

  if (request.method === "GET") {
    if (!deviceTokenConfigured(env)) {
      return json({ error: "device token not configured" }, 503);
    }
    if (!(await checkDeviceToken(request, env))) {
      return json({ error: "invalid device token" }, 401);
    }
    return doFetch(env, "/do/cmd");
  }

  return json({ error: "method not allowed" }, 405);
}

async function ackRoute(request, env) {
  if (request.method !== "GET") return json({ error: "method not allowed" }, 405);
  if (!(await checkSession(request, env))) return json({ error: "unauthorized" }, 401);
  return doFetch(env, "/do/ack");
}

function siriSentence(state) {
  const pc = state && state.pc;
  if (!pc || !state.recibido_en_celular) return "PC is off.";
  const ram = pc.ram && pc.ram.percent != null ? Math.round(pc.ram.percent) : "?";
  const cpu = pc.cpu_percent != null ? Math.round(pc.cpu_percent) : "?";
  const t3 = pc.t3_open ? "T3 Code is open." : "T3 Code is closed.";
  const sleep = pc.sleep_active ? "Black mode is on." : "Black mode is off.";
  return `PC is on. RAM ${ram} percent. CPU ${cpu} percent. ${t3} ${sleep}`;
}

async function siriRoute(request, env) {
  if (request.method !== "GET") return json({ error: "method not allowed" }, 405);
  if (!(await checkSession(request, env)) && !(await checkSiriToken(request, env))) {
    return text("Unauthorized.", 401);
  }
  const state = await (await doFetch(env, "/do/status")).json();
  return text(siriSentence(state), 200);
}

async function wsRoute(request, env) {
  if (request.method !== "GET") return json({ error: "method not allowed" }, 405);
  if (!deviceTokenConfigured(env)) {
    return json({ error: "device token not configured" }, 503);
  }
  if (!(await checkDeviceToken(request, env))) {
    return json({ error: "invalid device token" }, 401);
  }
  // The DO owns the WebSocket: forward the upgrade with its original headers
  // (Upgrade / Connection / Sec-WebSocket-Key) so the 101 comes back through.
  return hubStub(env).fetch(new Request("http://durable/do/ws", { headers: request.headers }));
}

function staticResponse(response) {
  const headers = new Headers(response.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  return new Response(response.body, { status: response.status, headers });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (!path.startsWith("/api/")) {
      return staticResponse(await env.ASSETS.fetch(request));
    }

    try {
      if (path === "/api/auth") return await authRoute(request, env);
      if (path === "/api/logout") return logoutRoute(request);
      if (path === "/api/status") return await statusRoute(request, env);
      if (path === "/api/cmd") return await cmdRoute(request, env, url);
      if (path === "/api/ack") return await ackRoute(request, env);
      if (path === "/api/siri") return await siriRoute(request, env);
      if (path === "/api/ws") return await wsRoute(request, env);
      return json({ error: "not found" }, 404);
    } catch (error) {
      console.error("worker error", error);
      return json({ error: "internal error" }, 500);
    }
  },
};
