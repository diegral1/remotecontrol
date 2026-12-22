import { test } from "node:test";
import assert from "node:assert/strict";
import worker, { HubDO } from "../src/worker.js";

// ---- minimal Workers-compatible mocks (no wrangler / no npm deps) ----

class MockSocket {
  constructor() {
    this.readyState = 1; // OPEN
    this.sent = [];
    this.received = [];
    this.onmessage = null;
    this.onclose = null;
    this.peer = null;
  }
  send(data) {
    const message = String(data);
    this.sent.push(message);
    if (this.peer) {
      this.peer.received.push(message);
      if (typeof this.peer.onmessage === "function") {
        this.peer.onmessage({ data: message });
      }
    }
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    const peer = this.peer;
    if (peer) {
      peer.readyState = 3;
      if (typeof peer.onclose === "function") peer.onclose({});
    }
  }
}

globalThis.WebSocketPair = class {
  constructor() {
    const client = new MockSocket();
    const server = new MockSocket();
    client.peer = server;
    server.peer = client;
    return { client, server };
  }
};

function makeCtx() {
  const data = new Map();
  const sockets = [];
  let autoResponse = null;
  return {
    storage: {
      async get(key) { return data.has(key) ? structuredClone(data.get(key)) : null; },
      async put(key, value) { data.set(key, structuredClone(value)); },
      async delete(key) { data.delete(key); },
    },
    setWebSocketAutoResponse(pair) { autoResponse = pair; },
    acceptWebSocket(ws, tags) {
      ws.tags = tags || [];
      if (!sockets.includes(ws)) sockets.push(ws);
    },
    getWebSockets(tag) {
      return sockets.filter(
        (ws) => ws.readyState === 1 && (!tag || (ws.tags || []).includes(tag)),
      );
    },
    get autoResponse() { return autoResponse; },
  };
}

let hub = null;
const env = {
  PANEL_PASSWORD: "test-password",
  SESSION_SECRET: "test-secret",
  ESP_DEVICE_TOKEN: "test-device-token",
  SIRI_TOKEN: "test-siri-token",
  ASSETS: {
    async fetch() {
      return new Response("<html>remote control</html>", {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    },
  },
  HUB: {
    idFromName() { return "hub"; },
    get() {
      if (!hub) hub = new HubDO(makeCtx(), env);
      return hub;
    },
  },
};

async function call(path, { method = "GET", headers = {}, body } = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.body = typeof body === "string" ? body : JSON.stringify(body);
    if (!init.headers["Content-Type"] && !init.headers["content-type"]) {
      init.headers["Content-Type"] = "application/json";
    }
  }
  return worker.fetch(new Request(`http://localhost${path}`, init), env);
}

async function frame(server, data) {
  await hub.webSocketMessage(server, typeof data === "string" ? data : JSON.stringify(data));
}

let cookie = "";

// ---- tests ----

test("static assets fall through to ASSETS with security headers", async () => {
  const res = await call("/");
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "<html>remote control</html>");
  assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(res.headers.get("Referrer-Policy"), "no-referrer");
});

test("login flow: wrong password 401, right password 200 + signed cookie", async () => {
  let res = await call("/api/auth", { method: "POST", body: { password: "nope" } });
  assert.equal(res.status, 401);

  res = await call("/api/auth", { method: "POST", body: { password: "test-password" } });
  assert.equal(res.status, 200);
  const setCookie = res.headers.get("set-cookie");
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /Secure/);
  assert.match(setCookie, /SameSite=Lax/);
  assert.match(setCookie, /Path=\//);
  cookie = setCookie.split(";")[0];
  assert.match(cookie, /^rc_session=\d+\.[0-9a-f]{64}$/);

  res = await call("/api/auth");
  assert.deepEqual(await res.json(), { authenticated: false });
  res = await call("/api/auth", { headers: { cookie } });
  assert.deepEqual(await res.json(), { authenticated: true });
});

test("login rate limit: 5 fails lock out even the right password; success clears", async () => {
  const badIp = { "cf-connecting-ip": "203.0.113.9" };
  for (let i = 0; i < 5; i++) {
    const res = await call("/api/auth", {
      method: "POST", headers: badIp, body: { password: "wrong" },
    });
    assert.equal(res.status, 401);
  }
  let res = await call("/api/auth", {
    method: "POST", headers: badIp, body: { password: "test-password" },
  });
  assert.equal(res.status, 429);

  // A different IP gets a clean counter, and a success clears it.
  const goodIp = { "cf-connecting-ip": "203.0.113.10" };
  for (let i = 0; i < 2; i++) {
    await call("/api/auth", { method: "POST", headers: goodIp, body: { password: "wrong" } });
  }
  res = await call("/api/auth", {
    method: "POST", headers: goodIp, body: { password: "test-password" },
  });
  assert.equal(res.status, 200);
  res = await call("/api/auth", {
    method: "POST", headers: goodIp, body: { password: "wrong" },
  });
  assert.equal(res.status, 401, "counter was cleared after a successful login");
});

test("auth gating: browser endpoints need the cookie, device endpoints the token", async () => {
  let res = await call("/api/status");
  assert.equal(res.status, 401);
  res = await call("/api/ack");
  assert.equal(res.status, 401);
  res = await call("/api/siri");
  assert.equal(res.status, 401);
  assert.equal(await res.text(), "Unauthorized.");

  res = await call("/api/status", { method: "POST", body: { pc: { hostname: "x" } } });
  assert.equal(res.status, 401);
  res = await call("/api/cmd", { method: "GET" });
  assert.equal(res.status, 401);
  res = await call("/api/ws", { headers: { Upgrade: "websocket" } });
  assert.equal(res.status, 401);

  res = await call("/api/status", { headers: { cookie } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Cache-Control"), "no-store");
});

test("device HTTP status upload still works (legacy fallback)", async () => {
  let res = await call("/api/status", {
    method: "POST",
    headers: { Authorization: "Bearer test-device-token" },
    body: {
      pc: { hostname: "cachyos", ip: "192.168.1.44", ram: { percent: 42 }, t3_open: false, sleep_active: false },
      esp: { ip: "192.168.1.50", rssi: -55 },
    },
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).store, "cloudflare-do");

  res = await call("/api/status", { headers: { cookie } });
  const state = await res.json();
  assert.equal(state.hostname, "cachyos");
  assert.equal(state.recibido_en_celular, true);
  assert.equal(state.esp.ip, "192.168.1.50");
  assert.equal(state.store, "cloudflare-do");
});

test("WebSocket hub: status frame updates /api/status and /api/siri", async () => {
  const res = await call("/api/ws", {
    headers: { Upgrade: "websocket", Authorization: "Bearer test-device-token" },
  });
  assert.equal(res.status, 101);
  assert.ok(res.webSocket, "upgrade response carries the client socket");
  const server = hub.ctx.getWebSockets("esp32")[0];
  assert.ok(server, "hub socket is tagged esp32");

  await frame(server, {
    type: "status",
    pc: {
      hostname: "cachyos", ram: { percent: 42 }, cpu_percent: 50,
      t3_open: false, sleep_active: false,
    },
    esp: { ip: "192.168.1.50" },
  });

  const state = await (await call("/api/status", { headers: { cookie } })).json();
  assert.equal(state.hostname, "cachyos");
  assert.equal(state.ram.percent, 42);
  assert.equal(state.recibido_en_celular, true);
  assert.equal(state.hub_connected, true);
  assert.ok(state.recibido_ts > 0);

  const siri = await call("/api/siri", { headers: { Authorization: "Bearer test-siri-token" } });
  assert.equal(siri.status, 200);
  assert.match(await siri.text(), /PC is on\. RAM 42 percent\. CPU 50 percent\./);
  assert.match(siri.headers.get("Content-Type"), /text\/plain/);
});

test("commands are pushed immediately over the live WebSocket; acks round-trip", async () => {
  const client = (await call("/api/ws", {
    headers: { Upgrade: "websocket", Authorization: "Bearer test-device-token" },
  })).webSocket;
  const server = hub.ctx.getWebSockets("esp32")[0];

  const res = await call("/api/cmd", {
    method: "POST", headers: { cookie }, body: { comando: "tv-power" },
  });
  assert.equal(res.status, 200);
  const pushed = client.received.map((m) => JSON.parse(m));
  assert.ok(pushed.some((m) => m.type === "cmd" && m.comando === "tv-power"));
  assert.ok(pushed.some((m) => m.id), "command carries an id");

  await frame(server, { type: "ack", comando: "tv-power", resultado: "sent" });
  const ack = await (await call("/api/ack", { headers: { cookie } })).json();
  assert.equal(ack.comando, "tv-power");
  assert.equal(ack.resultado, "sent");

  const state = await (await call("/api/status", { headers: { cookie } })).json();
  assert.equal(state.ack.resultado, "sent");
});

test("offline queue: commands wait, drain over HTTP, and flush on reconnect", async () => {
  // Drop the hub socket.
  hub.ctx.getWebSockets("esp32")[0].close();
  assert.equal(hub.ctx.getWebSockets("esp32").length, 0);

  let res = await call("/api/cmd", {
    method: "POST", headers: { cookie }, body: { comando: "wake" },
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).delivered, false);

  res = await call("/api/cmd", {
    method: "GET", headers: { Authorization: "Bearer test-device-token" },
  });
  assert.equal((await res.json()).comando, "wake");

  // Two more commands queued offline, then the hub reconnects.
  for (const comando of ["shutdown", "sleep-on"]) {
    await call("/api/cmd", { method: "POST", headers: { cookie }, body: { comando } });
  }
  const client = (await call("/api/ws", {
    headers: { Upgrade: "websocket", Authorization: "Bearer test-device-token" },
  })).webSocket;
  const flushed = client.received.map((m) => JSON.parse(m)).filter((m) => m.type === "cmd");
  assert.deepEqual(flushed.map((m) => m.comando), ["shutdown", "sleep-on"]);

  res = await call("/api/cmd", {
    method: "GET", headers: { Authorization: "Bearer test-device-token" },
  });
  assert.equal((await res.json()).comando, null, "queue is empty after flushing");
});

test("Siri endpoints accept tolerant Bearer variants and URL tokens", async () => {
  const variants = [
    { Authorization: "Bearer test-siri-token" },
    { Authorization: "bearer test-siri-token" },
    { Authorization: "Bearer  test-siri-token" },
    { Authorization: "test-siri-token" },
  ];
  for (const headers of variants) {
    const res = await call("/api/siri", { headers });
    assert.equal(res.status, 200, `header variant should pass: ${Object.values(headers)[0]}`);
  }
  for (const query of ["token", "key", "access_token"]) {
    const res = await call(`/api/siri?${query}=test-siri-token`);
    assert.equal(res.status, 200, `${query} query param should pass`);
  }
  let res = await call("/api/siri?token=wrong");
  assert.equal(res.status, 401);

  // Spoken command with a Siri token returns plain text, not JSON.
  res = await call("/api/cmd?spoken=1", {
    method: "POST",
    headers: { Authorization: "Bearer test-siri-token" },
    body: { comando: "cancelar" },
  });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "Shutdown canceled.");

  res = await call("/api/cmd?spoken=1&token=test-siri-token", {
    method: "POST", body: { comando: "sleep-on" },
  });
  assert.equal(await res.text(), "Black mode on.");

  // Device token via query works for the device HTTP endpoint too.
  res = await call("/api/cmd?token=test-device-token", { method: "GET" });
  assert.equal(res.status, 200);
});

test("PC-off Siri reply and unknown command rejection", async () => {
  await frame(hub.ctx.getWebSockets("esp32")[0], { type: "status", pc: null, esp: {} });
  const res = await call("/api/siri", { headers: { Authorization: "Bearer test-siri-token" } });
  assert.equal(await res.text(), "PC is off.");

  let bad = await call("/api/cmd", {
    method: "POST", headers: { cookie }, body: { comando: "rm-rf" },
  });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error, "unknown command");

  bad = await call("/api/cmd?spoken=1", {
    method: "POST",
    headers: { Authorization: "Bearer test-siri-token" },
    body: { comando: "rm-rf" },
  });
  assert.equal(bad.status, 400);
  assert.equal(await bad.text(), "Unknown command.");
});

test("expired queued commands are dropped on HTTP pop", async () => {
  hub.ctx.getWebSockets("esp32")[0].close();
  await call("/api/cmd", { method: "POST", headers: { cookie }, body: { comando: "wake" } });
  hub.queue[hub.queue.length - 1].exp = Date.now() - 1;
  const res = await call("/api/cmd", {
    method: "GET", headers: { Authorization: "Bearer test-device-token" },
  });
  const data = await res.json();
  assert.equal(data.comando, null);
  assert.equal(data.expired, "wake");
});

test("ping/pong auto-response is registered when the Workers API exists", () => {
  const ctx = makeCtx();
  globalThis.WebSocketRequestResponsePair = class {
    constructor(request, response) { this.request = request; this.response = response; }
  };
  try {
    new HubDO(ctx, env);
    assert.equal(ctx.autoResponse.request, "ping");
    assert.equal(ctx.autoResponse.response, "pong");
  } finally {
    delete globalThis.WebSocketRequestResponsePair;
  }
});
