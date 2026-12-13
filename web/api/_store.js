// State + command queue store.
//
// Production: Upstash Redis over its REST API (no npm dependency; the
// functions use global fetch). Keys:
//   rc:state   -> JSON {pc, esp, pc_received_ms, esp_received_ms, ack}
//   rc:cmd     -> list of JSON commands (LPUSH enqueue, RPOP/LPOP dequeue)
//   rc:ack     -> last ack JSON
//
// Without Upstash credentials (local tests only) an in-memory fallback is
// used. That fallback is per-process: on Vercel each instance has its own,
// so it is NOT a production configuration.

// Accept both the direct Upstash names and the Vercel marketplace
// integration names (KV_REST_API_URL / KV_REST_API_TOKEN).
const REDIS_URL = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || "";
const REDIS_TOKEN =
  process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || "";

export function storeConfigured() {
  return Boolean(REDIS_URL && REDIS_TOKEN);
}

function mem() {
  if (!globalThis.__rcMem) globalThis.__rcMem = { state: null, cmd: [], ack: null, counters: {} };
  return globalThis.__rcMem;
}

// Login-attempt counters (rate limiting). Redis: INCR + EXPIRE on first
// hit. Memory fallback mirrors the same semantics per instance.
export async function counterGet(key) {
  if (storeConfigured()) {
    const raw = await redis(["GET", key]);
    return raw ? Number(raw) || 0 : 0;
  }
  const c = mem().counters[key];
  if (!c || c.exp < Date.now()) {
    delete mem().counters[key];
    return 0;
  }
  return c.v;
}

export async function counterIncr(key, ttlSec) {
  if (storeConfigured()) {
    const n = await redis(["INCR", key]);
    if (n === 1) await redis(["EXPIRE", key, String(ttlSec)]);
    return n;
  }
  const now = Date.now();
  let c = mem().counters[key];
  if (!c || c.exp < now) c = mem().counters[key] = { v: 0, exp: now + ttlSec * 1000 };
  c.v += 1;
  return c.v;
}

export async function counterDel(key) {
  if (storeConfigured()) await redis(["DEL", key]);
  else delete mem().counters[key];
}

async function redis(command) {
  // Path-style REST (documented for all commands). The generic JSON-body
  // POST silently misbehaved for list commands in production (LPUSH/RPOP
  // appeared to succeed but nothing was ever popped), while GET/SET
  // worked -- so every command goes through the path form now, and an
  // Upstash `error` field in a 200 response is fatal instead of ignored.
  const path = command.map((c) => encodeURIComponent(String(c))).join("/");
  const res = await fetch(`${REDIS_URL}/${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${REDIS_TOKEN}` },
  });
  if (!res.ok) throw new Error(`redis ${res.status}: ${await res.text()}`);
  const data = await res.json();
  if (data && typeof data === "object" && "error" in data) {
    throw new Error(`redis error: ${data.error}`);
  }
  return data && typeof data === "object" && "result" in data ? data.result : data;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function stateSet(state) {
  if (storeConfigured()) {
    await redis(["SET", "rc:state", JSON.stringify(state), "EX", "180"]);
  } else {
    mem().state = state;
  }
}

export async function stateGet() {
  if (storeConfigured()) {
    const raw = await redis(["GET", "rc:state"]);
    return raw ? JSON.parse(raw) : null;
  }
  return mem().state;
}

export async function cmdPush(item) {
  if (storeConfigured()) {
    await redis(["LPUSH", "rc:cmd", JSON.stringify(item)]);
    await redis(["EXPIRE", "rc:cmd", "300"]);
  } else {
    mem().cmd.push(item);
  }
}

// Pop the oldest queued command, optionally waiting up to `waitSec` for one
// (long-poll, mirroring the original panel's GET /cmd?wait=N contract).
// NOTE: BRPOP over the generic Upstash REST command endpoint silently
// returned null in production (verified 2026-12-13), so long-polling is
// implemented as an RPOP loop inside the function (maxDuration 15s in
// vercel.json; the hub asks for wait<=8).
export async function cmdPopWait(waitSec = 0) {
  const deadline = Date.now() + Math.max(0, waitSec) * 1000;
  for (;;) {
    if (storeConfigured()) {
      const raw = await redis(["RPOP", "rc:cmd"]);
      if (raw) return JSON.parse(raw);
    } else {
      const item = mem().cmd.shift() || null;
      if (item) return item;
    }
    if (Date.now() >= deadline) return null;
    await sleep(250);
  }
}

// Diagnostic snapshot of the command queue (device-token endpoint).
export async function cmdDebug() {
  if (storeConfigured()) {
    const llen = await redis(["LLEN", "rc:cmd"]);
    const items = await redis(["LRANGE", "rc:cmd", "0", "-1"]);
    return { configured: true, llen, items };
  }
  return { configured: false, llen: mem().cmd.length, items: mem().cmd.map(String) };
}

export async function ackSet(ack) {
  if (storeConfigured()) await redis(["SET", "rc:ack", JSON.stringify(ack), "EX", "600"]);
  else mem().ack = ack;
}

export async function ackGet() {
  if (storeConfigured()) {
    const raw = await redis(["GET", "rc:ack"]);
    return raw ? JSON.parse(raw) : null;
  }
  return mem().ack;
}
