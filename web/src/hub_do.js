// SQLite-backed Durable Object holding the single source of truth for the
// panel. The ESP32 hub keeps one hibernatable WebSocket open here:
//   - status frames update the shared state,
//   - ack frames update the last acknowledgement,
//   - commands are pushed to it immediately (with a short-lived HTTP queue
//     as a fallback while the socket is down).
//
// This is a plain class with constructor(ctx, env), so it runs unchanged in
// Cloudflare Workers and can be instantiated directly in Node unit tests
// (no `cloudflare:workers` import, no Workers-only globals beyond the guards
// below).

import { json, randomId } from "./auth.js";

const FRESH_MS = 45000; // allows the 30 s hub heartbeat without false OFFLINE
const CMD_TTL_MS = 60000;
const MAX_QUEUE = 16;
const FAIL_WINDOW_MS = 10 * 60 * 1000;
const MAX_FAILS = 5;

// Workers accepts a 101 response carrying `webSocket`. Node's Response
// constructor rejects status 101, so tests get a minimal compatible object.
function upgradeResponse(client) {
  try {
    return new Response(null, { status: 101, webSocket: client });
  } catch {
    return { status: 101, webSocket: client, headers: new Headers(), ok: true };
  }
}

function isUpgrade(request) {
  return /websocket/i.test(request.headers?.get?.("Upgrade") || "");
}

async function readJson(request) {
  try {
    const body = await request.json();
    return body && typeof body === "object" ? body : {};
  } catch {
    return {};
  }
}

export class HubDO {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.state = null;
    this.ack = null;
    this.queue = [];
    this.loginMap = null;
    this.loaded = false;

    // Let "ping"/"pong" keepalives be answered by the runtime without ever
    // waking this DO (the guard keeps Node tests happy).
    if (typeof WebSocketRequestResponsePair !== "undefined") {
      this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    }
  }

  // Cold wakes load persisted state once; afterwards everything is cached
  // in memory and written through with storage.put().
  async ensureLoaded() {
    if (this.loaded) return;
    this.loaded = true;
    const [state, ack, queue, loginMap] = await Promise.all([
      this.ctx.storage.get("state"),
      this.ctx.storage.get("ack"),
      this.ctx.storage.get("queue"),
      this.ctx.storage.get("login"),
    ]);
    this.state = state || null;
    this.ack = ack || null;
    this.queue = Array.isArray(queue) ? queue : [];
    this.loginMap = loginMap || {};
  }

  hubSockets() {
    return typeof this.ctx.getWebSockets === "function" ? this.ctx.getWebSockets("esp32") : [];
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;

    if ((path === "/do/ws" || path === "/api/ws") && isUpgrade(request)) {
      return this.handleUpgrade();
    }

    await this.ensureLoaded();

    if (request.method === "POST" && path === "/do/login-check") {
      const { ip } = await readJson(request);
      const rec = this.loginMap[String(ip)];
      const blocked = Boolean(rec && rec.exp > Date.now() && rec.v >= MAX_FAILS);
      return json({ blocked });
    }
    if (request.method === "POST" && path === "/do/login-fail") {
      const { ip } = await readJson(request);
      const key = String(ip);
      const now = Date.now();
      let rec = this.loginMap[key];
      if (!rec || rec.exp <= now) rec = this.loginMap[key] = { v: 0, exp: now + FAIL_WINDOW_MS };
      rec.v += 1;
      await this.ctx.storage.put("login", this.loginMap);
      return json({ ok: true, fails: rec.v });
    }
    if (request.method === "POST" && path === "/do/login-clear") {
      const { ip } = await readJson(request);
      delete this.loginMap[String(ip)];
      await this.ctx.storage.put("login", this.loginMap);
      return json({ ok: true });
    }

    if (request.method === "GET" && path === "/do/status") {
      return json(this.flatten());
    }
    if (request.method === "POST" && path === "/do/status") {
      const body = await readJson(request);
      const wrapped = "pc" in body || "esp" in body;
      const pc = wrapped ? body.pc ?? null : Object.keys(body).length ? body : null;
      const esp = wrapped ? body.esp ?? null : null;
      this.updateStatus(pc, esp);
      await this.persistState();
      await this.flushQueue();
      return json({ ok: true, v: this.state.v, store: "cloudflare-do" });
    }

    if (request.method === "POST" && path === "/do/cmd") {
      const body = await readJson(request);
      if (!body.comando) return json({ error: "missing comando" }, 400);
      const item = {
        comando: body.comando,
        ts: Number(body.ts) || Date.now(),
        id: body.id || randomId(),
        exp: Number(body.exp) || Date.now() + CMD_TTL_MS,
      };
      const delivered = this.deliver(item);
      if (!delivered) await this.enqueue(item);
      return json({ ok: true, delivered, item });
    }
    if (request.method === "GET" && path === "/do/cmd") {
      return json(await this.dequeue());
    }

    if (request.method === "POST" && path === "/do/ack") {
      const body = await readJson(request);
      await this.storeAck(body.comando, body.resultado);
      return json({ ok: true });
    }
    if (request.method === "GET" && path === "/do/ack") {
      return json(this.ack || {});
    }

    return json({ error: "not found" }, 404);
  }

  // ----- hibernatable WebSocket lifecycle -----

  async handleUpgrade() {
    await this.ensureLoaded();
    let client;
    let server;
    if (typeof WebSocketPair !== "undefined") {
      const pair = new WebSocketPair();
      client = pair[0] || pair.client;
      server = pair[1] || pair.server;
    } else {
      client = { send() {}, close() {} };
      server = { send() {}, close() {} };
    }

    // Exactly one hub socket: replace any stale connection.
    for (const old of this.hubSockets()) this.closeSocket(old);
    this.ctx.acceptWebSocket(server, ["esp32"]);

    // Commands that arrived while the hub was offline go out immediately.
    await this.flushQueue(server);
    return upgradeResponse(client);
  }

  async webSocketMessage(ws, message) {
    let data;
    try {
      data = typeof message === "string"
        ? JSON.parse(message)
        : JSON.parse(new TextDecoder().decode(message));
    } catch {
      return;
    }
    if (!data || typeof data !== "object") return;

    if (data.type === "status") {
      await this.ensureLoaded();
      this.updateStatus(data.pc ?? null, data.esp ?? null);
      await this.persistState();
      await this.flushQueue(ws);
    } else if (data.type === "ack") {
      await this.ensureLoaded();
      await this.storeAck(data.comando, data.resultado);
    }
    // "ping" frames are answered by setWebSocketAutoResponse without waking
    // the DO, so there is deliberately no handler for them here.
  }

  webSocketClose(ws) {
    this.closeSocket(ws);
  }

  webSocketError(ws) {
    this.closeSocket(ws);
  }

  closeSocket(ws) {
    try {
      if (ws && typeof ws.close === "function" && ws.readyState !== 3) ws.close();
    } catch {
      // Already gone -- nothing to do.
    }
  }

  // ----- state / ack / queue helpers -----

  updateStatus(pc, esp) {
    const now = Date.now();
    this.state = {
      pc: pc || null,
      esp: esp || null,
      ack: this.state?.ack ?? this.ack ?? null,
      v: (this.state?.v || 0) + 1,
      pc_received_ms: pc ? now : 0,
      esp_received_ms: esp ? now : 0,
    };
  }

  async persistState() {
    if (this.state) await this.ctx.storage.put("state", this.state);
  }

  async storeAck(comando, resultado) {
    this.ack = { comando: comando ?? null, resultado: resultado ?? "", ts: Date.now() };
    await this.ctx.storage.put("ack", this.ack);
    if (this.state) {
      this.state = { ...this.state, ack: this.ack, v: (this.state.v || 0) + 1 };
      await this.persistState();
    }
  }

  flatten() {
    const state = this.state;
    const hub_connected = this.hubSockets().length > 0;
    if (!state) {
      return {
        pc: null,
        esp: null,
        ack: this.ack || null,
        v: 0,
        recibido_ts: 0,
        recibido_en_celular: false,
        store: "cloudflare-do",
        hub_connected,
      };
    }
    const age = state.pc_received_ms ? Date.now() - state.pc_received_ms : Infinity;
    return {
      ...(state.pc || {}),
      pc: state.pc || null,
      esp: state.esp || null,
      ack: state.ack || this.ack || null,
      v: state.v || 0,
      recibido_ts: state.pc_received_ms ? Math.floor(state.pc_received_ms / 1000) : 0,
      recibido_en_celular: Boolean(state.pc) && age < FRESH_MS,
      store: "cloudflare-do",
      hub_connected,
    };
  }

  deliver(item) {
    const sockets = this.hubSockets();
    if (!sockets.length) return false;
    const frame = JSON.stringify({ type: "cmd", comando: item.comando, ts: item.ts, id: item.id });
    for (const ws of sockets) {
      try {
        ws.send(frame);
        return true;
      } catch {
        // Try any other live socket, then fall back to the queue.
      }
    }
    return false;
  }

  async enqueue(item) {
    this.queue.push(item);
    if (this.queue.length > MAX_QUEUE) this.queue.splice(0, this.queue.length - MAX_QUEUE);
    await this.ctx.storage.put("queue", this.queue);
  }

  async flushQueue(ws) {
    if (!this.queue.length) return;
    const now = Date.now();
    const pending = this.queue.filter((item) => !item.exp || item.exp >= now);
    this.queue = [];
    const target = ws || this.hubSockets()[0];
    if (target) {
      for (const item of pending) {
        try {
          target.send(JSON.stringify({ type: "cmd", comando: item.comando, ts: item.ts, id: item.id }));
        } catch {
          this.queue.push(item); // re-queue only what could not be delivered
        }
      }
    } else {
      this.queue = pending;
    }
    await this.ctx.storage.put("queue", this.queue);
  }

  async dequeue() {
    const now = Date.now();
    let expired = null;
    while (this.queue.length) {
      const item = this.queue.shift();
      if (!item.exp || item.exp >= now) {
        await this.ctx.storage.put("queue", this.queue);
        return item;
      }
      expired = item.comando;
    }
    await this.ctx.storage.put("queue", this.queue);
    return expired ? { comando: null, expired } : { comando: null };
  }
}
