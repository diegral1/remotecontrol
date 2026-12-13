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
  if (!globalThis.__rcMem) globalThis.__rcMem = { state: null, cmd: [], ack: null };
  return globalThis.__rcMem;
}

async function redis(command) {
  const res = await fetch(REDIS_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${REDIS_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(command),
  });
  if (!res.ok) throw new Error(`redis ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return data.result;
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
export async function cmdPopWait(waitSec = 0) {
  if (storeConfigured()) {
    if (waitSec > 0) {
      const popped = await redis(["BRPOP", "rc:cmd", String(Math.trunc(waitSec))]);
      return popped ? JSON.parse(popped[1]) : null;
    }
    const raw = await redis(["RPOP", "rc:cmd"]);
    return raw ? JSON.parse(raw) : null;
  }
  const deadline = Date.now() + waitSec * 1000;
  for (;;) {
    const item = mem().cmd.shift() || null;
    if (item) return item;
    if (Date.now() >= deadline) return null;
    await sleep(200);
  }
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
