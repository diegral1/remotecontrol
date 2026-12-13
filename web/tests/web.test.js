import { test } from "node:test";
import assert from "node:assert/strict";

process.env.PANEL_PASSWORD = "test-password";
process.env.SESSION_SECRET = "test-secret";
process.env.ESP_DEVICE_TOKEN = "test-device-token";
process.env.SIRI_TOKEN = "test-siri-token";
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;

const auth = (await import("../api/auth.js")).default;
const status = (await import("../api/status.js")).default;
const cmd = (await import("../api/cmd.js")).default;
const ack = (await import("../api/ack.js")).default;
const siri = (await import("../api/siri.js")).default;

function mockRes() {
  return {
    statusCode: 0,
    headers: {},
    body: "",
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    end(data) { this.body = data || ""; },
    json() { return this.body ? JSON.parse(this.body) : {}; },
  };
}

function req({ method = "GET", headers = {}, query = {}, body } = {}) {
  return { method, headers, query, body };
}

let cookie = "";

test("login flow: wrong password rejected, right password issues cookie", async () => {
  let res = mockRes();
  await auth(req({ method: "POST", body: { password: "nope" } }), res);
  assert.equal(res.statusCode, 401);

  res = mockRes();
  await auth(req({ method: "POST", body: { password: "test-password" } }), res);
  assert.equal(res.statusCode, 200);
  cookie = res.headers["set-cookie"].split(";")[0];
  assert.ok(cookie.startsWith("rc_session="));
});

test("browser endpoints require the session cookie", async () => {
  const res = mockRes();
  await status(req({ method: "GET" }), res);
  assert.equal(res.statusCode, 401);
});

test("device token gates status upload; browser sees flattened state", async () => {
  let res = mockRes();
  await status(req({ method: "POST", body: { pc: { hostname: "cachyos" } } }), res);
  assert.equal(res.statusCode, 401);

  res = mockRes();
  await status(req({
    method: "POST",
    headers: { authorization: "Bearer test-device-token" },
    body: {
      pc: { hostname: "cachyos", ip: "192.168.1.44", ram: { percent: 42 } },
      esp: { ip: "192.168.1.50", rssi: -55, uptime_s: 3600 },
    },
  }), res);
  assert.equal(res.statusCode, 200);

  res = mockRes();
  await status(req({ method: "GET", headers: { cookie } }), res);
  assert.equal(res.statusCode, 200);
  const data = res.json();
  assert.equal(data.hostname, "cachyos");
  assert.equal(data.recibido_en_celular, true);
  assert.equal(data.esp.ip, "192.168.1.50");
  assert.equal(data.store, "memory");
});

test("command queue: browser enqueues, device pops, ack round-trips", async () => {
  let res = mockRes();
  await cmd(req({
    method: "POST",
    headers: { cookie },
    body: { comando: "tv-power", ts: 123 },
  }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().item.comando, "tv-power");

  res = mockRes();
  await cmd(req({
    method: "GET",
    headers: { authorization: "Bearer test-device-token" },
    query: { wait: "0" },
  }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().comando, "tv-power");

  res = mockRes();
  await cmd(req({
    method: "POST",
    headers: { authorization: "Bearer test-device-token" },
    body: { comando: "tv-power", resultado: "sent" },
  }), res);
  assert.equal(res.statusCode, 200);

  res = mockRes();
  await ack(req({ method: "GET", headers: { cookie } }), res);
  assert.deepEqual(res.json().resultado, "sent");
});

test("status long-poll: holds while version unchanged, returns at once when stale", async () => {
  let res = mockRes();
  await status(req({ method: "GET", headers: { cookie } }), res);
  const curV = res.json().v;

  res = mockRes();
  const t0 = Date.now();
  await status(req({ method: "GET", headers: { cookie }, query: { v: String(curV), wait: "1" } }), res);
  assert.ok(Date.now() - t0 >= 900, "should hold for the wait window");
  assert.equal(res.json().v, curV);

  res = mockRes();
  await status(req({
    method: "POST",
    headers: { authorization: "Bearer test-device-token" },
    body: { pc: { hostname: "cachyos", ram: { percent: 43 } }, esp: { ip: "192.168.1.71" } },
  }), res);
  assert.equal(res.json().v, curV + 1);

  res = mockRes();
  const t1 = Date.now();
  await status(req({ method: "GET", headers: { cookie }, query: { v: String(curV), wait: "5" } }), res);
  assert.ok(Date.now() - t1 < 2000, "stale version returns immediately");
  assert.equal(res.json().v, curV + 1);
});

test("siri: bearer token reads a plain-text sentence; spoken POST enqueues", async () => {
  let res = mockRes();
  await siri(req({ method: "GET", headers: { authorization: "Bearer test-siri-token" } }), res);
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /PC is on\. RAM 43 percent\. CPU \? percent\./);
  assert.match(res.body, /Black mode is off\./);

  res = mockRes();
  await siri(req({ method: "GET" }), res);
  assert.equal(res.statusCode, 401);

  // Token in the URL query works too (AI builders drop custom headers
  // but get URLs right), while wrong/missing tokens still 401.
  res = mockRes();
  await siri(req({ method: "GET", query: { token: "test-siri-token" } }), res);
  assert.equal(res.statusCode, 200);

  res = mockRes();
  await siri(req({ method: "GET", query: { token: "wrong" } }), res);
  assert.equal(res.statusCode, 401);

  // Tolerant Bearer parsing (Shortcuts/AI builders vary the format).
  for (const authorization of ["bearer test-siri-token", "Bearer  test-siri-token", "test-siri-token"]) {
    res = mockRes();
    await siri(req({ method: "GET", headers: { authorization } }), res);
    assert.equal(res.statusCode, 200, `variant should pass: ${authorization.split(" ")[0]}...`);
  }

  res = mockRes();
  await cmd(req({
    method: "POST",
    headers: { authorization: "Bearer test-siri-token" },
    query: { spoken: "1" },
    body: { comando: "cancelar" },
  }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body, "Shutdown canceled.");
});

test("login rate limit: 5 failures from one IP lock out even the right password", async () => {
  const ip = { "x-forwarded-for": "203.0.113.9" };
  for (let i = 0; i < 5; i++) {
    const res = mockRes();
    await auth(req({ method: "POST", headers: ip, body: { password: "wrong" } }), res);
    assert.equal(res.statusCode, 401);
  }
  const res = mockRes();
  await auth(req({ method: "POST", headers: ip, body: { password: "test-password" } }), res);
  assert.equal(res.statusCode, 429);
});

test("unknown commands are rejected", async () => {
  const res = mockRes();
  await cmd(req({
    method: "POST",
    headers: { cookie },
    body: { comando: "rm-rf" },
  }), res);
  assert.equal(res.statusCode, 400);
});
