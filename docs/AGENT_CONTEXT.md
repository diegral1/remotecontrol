# Detailed agent context — remotecontrol (v2)

This is the single v2 technical reference. For the short memory (rules and
checks) see [`../AGENTS.md`](../AGENTS.md). For the *why* behind decisions see
[`DECISIONS.md`](DECISIONS.md).

## 1. System map

```
  Browser (anywhere) ── password login ──> https://remote.gotors.dev
     GET /api/status   POST /api/cmd {comando}   POST /api/auth
                   │                              ▲
                   ▼                              │
  ┌───────────────────────────────────────────────────────────┐
  │ Cloudflare Worker (web/wrangler.jsonc, web/src/worker.js) │
  │  · static UI: web/public/index.html via ASSETS binding    │
  │  · PANEL_PASSWORD -> signed HttpOnly session cookie       │
  │  · ESP_DEVICE_TOKEN -> device HTTP + WS only (Bearer)      │
  │  · HubDO (web/src/hub_do.js): SQLite-backed Durable Object│
  │    state + ack + login limits + 60 s offline cmd queue    │
  └───────────────┬──────────────────────────────┬────────────┘
                  │ ONE outbound wss://<cloud>/api/ws (bearer),
                  │ hibernatable: cmd pushed <100 ms, ping/pong
                  │ no ports opened at home, no Tailscale client
                  ▼                              │
  ┌───────────────────────────────────────────────────────────┐
  │ ESP32-S3 hub (esp32_hub/, firmware hub-2.0-ws), 24/7      │
  │  · esp_websocket_client: status/ack frames + instant cmd  │
  │  · LAN panel API at http://panel.local for the PC agent   │
  │  · wake -> WoL UDP; tv-* -> Samsung IR (RMT, 38 kHz)      │
  │  · WIFI_PS_MIN_MODEM, 15 dBm TX, 160 MHz CPU (cool/quiet)  │
  └───────┬──────────────────────────────┬────────────────────┘
          │ local /status, /cmd?wait=N   │ magic packet / IR
          ▼                              ▼
  ┌───────────────────────────────┐   PC NIC / Samsung TV
  │ PC (Fedora, user diegral)     │
  │ panel_pc/agent.py (--user)    │
  │ publishes every 1 s,          │
  │ long-polls /cmd, acks results │
  │ gdbus -> logind -> poweroff   │
  └───────────────────────────────┘
```

The ESP32 only initiates TLS: no inbound ports, no DDNS and no Tailscale
client. The LAN API has no auth (same trust level as the old tailnet panel);
do not expose it beyond the LAN. There is no Redis, no Upstash and no Vercel:
the Durable Object is the single source of truth.

### Roles

| Piece | Job |
|---|---|
| Cloudflare Worker (`web/`) | Public UI, login and HTTP/WS API. `web/wrangler.jsonc` binds static `ASSETS` and the `HUB` Durable Object; never touches the LAN. |
| `HubDO` (SQLite Durable Object) | Shared state, last ack, login rate limits and the 60 s offline command queue. One object (`idFromName("hub")`) serves all requests. |
| ESP32-S3 hub (`hub-2.0-ws`) | Home hands/eyes: WoL, IR, local API for the PC agent, and one persistent WebSocket to the DO. Placement needs line-of-sight to the TV. |
| PC agent (`panel_pc/agent.py`, user service) | Desktop-only execution plus rich status (CPU/GPU/RAM/temps/T3); unchanged except `PANEL_URL=http://panel.local`. |
| Old Android (`panel_celular/`) | No longer a server; kept only as rollback. Optional desk panel / sensor role. |

### Flow examples

- **Wake (PC off):** browser → Worker → DO pushes `cmd` over the WebSocket →
  ESP32 WoL broadcast on the LAN → PC boots → agent posts status to the hub →
  hub sends a `status` frame → UI shows PC online.
- **Open T3:** browser → Worker → DO pushes `cmd` → hub queues it locally → PC
  agent long-poll executes (user service, transient scope) → PC acks to the
  hub → hub sends an `ack` frame → UI shows the result.
- **TV power:** browser → Worker → DO pushes `cmd` → RMT IR frame → ack.
- **Hub offline:** the DO stores the command in SQLite for up to 60 s and
  flushes it on reconnect; the legacy `GET /api/cmd?wait=N` device route also
  reads that same queue.

Commands expire after 60 s in the DO queue (`CMD_TTL_MS`), and the hub also
drops expired items. Execution is idempotent by `ts` on the PC agent.

## 2. Contracts (do not rename)

### 2.1 Worker HTTP API (`web/src/worker.js`)

| Method | Path | Auth | Effect |
|---|---|---|---|
| POST | `/api/auth` | — | `{password}` → 200 + signed HttpOnly `rc_session` cookie, or 401. 5 fails/IP/10 min → 429 (counters in the DO). |
| GET | `/api/auth` | — | `{authenticated: bool}` |
| POST | `/api/logout` | cookie | clears the session cookie |
| GET | `/api/status` | cookie | aggregated state from the DO, flattened for the UI (`store: "cloudflare-do"`, `hub_connected`). |
| POST | `/api/status` | device | `{pc, esp}` (or flat PC status for tests) → DO state update, monotonic version `v`, reply `{ok, v, store}`. The hub normally sends this as a WebSocket `status` frame instead. |
| POST | `/api/cmd` | cookie | `{comando, ts?}` → DO enqueue/push; reply `{ok, item, delivered}`. `?spoken=1` accepts a Siri token and replies with plain text. |
| GET | `/api/cmd` | device | legacy queue read from the DO (`{comando, ...}`); the hub does **not** poll this. |
| POST | `/api/cmd` | device | `{comando, resultado}` → store ack in the DO (legacy ack path). |
| GET | `/api/ack` | cookie | last ack from the DO. |
| GET | `/api/siri` | cookie or Siri token | one plain-text sentence for "Speak Text"; `PC is off.` when the DO's receipt is older than 45 s. |
| GET | `/api/ws` | device | WebSocket upgrade (`Authorization: Bearer <ESP_DEVICE_TOKEN>`), forwarded to the DO, which owns the socket. |

Auth helpers live in `web/src/auth.js`: browser session cookie, device Bearer
token and `SIRI_TOKEN` are separate; Bearer parsing tolerates Shortcuts'
header quirks and also accepts `?token=` / `?key=` / `?access_token=`.

Valid commands (`CMD_VALUES`): `shutdown`, `wake`, `cancelar`, `t3-open`,
`t3-close`, `sleep-on`, `sleep-off`, plus the hub-local `tv-power`,
`tv-vol-up`, `tv-vol-down`, `tv-mute`, `tv-source`, `tv-ch-up`, `tv-ch-down`.

State JSON published by the agent (keep every key): `hostname`, `ip`, `ram`
(total_mb/used_mb/free_mb/percent), `cpu_percent`, `cpu_temp` (max/source),
`gpus` (name/usage/temp/type), `t3_open`, `sleep_active`, `timestamp`.

### 2.2 Device WebSocket contract (`/api/ws` ↔ `HubDO`)

One hibernatable socket, tagged `esp32` in the DO; a new upgrade replaces any
stale connection.

| Direction | Frame | Effect |
|---|---|---|
| hub → DO | `{"type":"status","pc":{...}\|null,"esp":{...}}` | update DO state, bump `v`, store receipt time, flush pending commands |
| hub → DO | `{"type":"ack","comando":...,"resultado":...}` | store last ack |
| hub → DO | text `"ping"` (every 45 s) | answered by `setWebSocketAutoResponse("ping", "pong")` **without waking the DO** (0 compute billed) |
| DO → hub | `{"type":"cmd","comando":...,"ts":...,"id":...}` | instant command push (<100 ms), with a 60 s SQLite queue while offline |
| DO → hub | text `"pong"` | keepalive reply from the runtime |

Status is pushed on a meaningful transition (`online/offline`, `t3_open`,
`sleep_active`) or a 30 s heartbeat; the UI uses a 45 s freshness window.

### 2.3 ESP32 hub local API (`esp32_hub/`)

| Method | Path | Effect |
|---|---|---|
| GET/POST | `/status` | POST stores last PC status; GET returns flattened status plus `esp` and `ack`. |
| GET | `/cmd?wait=N` | PC agent long-poll (the agent's second keep-alive connection). |
| POST | `/cmd` | queue/execute `{comando, ts}`. |
| POST | `/cmd/ack` | PC agent result. |
| GET | `/siri` | plain-text status sentence (same 45 s cloud rule via the DO). |
| POST | `/cmd?spoken=1` | same routing, plain-text spoken reply. |

`/api/...` aliases are registered too. The hub's `recibido_ts` is seconds since
boot (no SNTP yet); cloud freshness is computed by the DO from its own receipt
time. Waking is executed by the hub itself, so it works with the PC off.

### 2.4 PC agent (`panel_pc/agent.py`)

Publishes the state JSON above to `PANEL_URL` (default `http://panel.local`)
every `PANEL_INTERVAL` (1 s) and long-polls `GET /cmd?wait=N` on a second
keep-alive connection so a pending command never blocks publishing. Two
separate connections, HTTP/1.1 keep-alive and `TCP_NODELAY` are load-bearing.
Sampling has no per-sample forks: CPU from `/proc/stat` deltas, temps from
sysfs, GPUs from persistent `nvidia-smi -lms` / `intel_gpu_top`, IP from a
cached ioctl. Shutdown uses gdbus/logind + polkit; `t3-open` uses
`APPIMAGE_EXTRACT_AND_RUN=1` in a transient `systemd-run --user --scope`.

## 3. Environment variables and config

### Worker secrets (set with `wrangler secret put`, never committed)

| Var | Purpose |
|---|---|
| `PANEL_PASSWORD` | browser login password; refer to it as "the configured `PANEL_PASSWORD` / 4-digit PIN" in docs. |
| `SESSION_SECRET` | HMAC key for the signed session cookie (falls back to `PANEL_PASSWORD`). |
| `ESP_DEVICE_TOKEN` | Bearer token for device HTTP endpoints and `/api/ws`; provisioned into the ESP32 NVS. |
| `SIRI_TOKEN` | separate Bearer token for the Siri endpoints. |

`web/wrangler.jsonc` declares the `ASSETS` static binding and the `HUB`
Durable Object binding with a SQLite migration (`new_sqlite_classes:
["HubDO"]`). There are no Redis/Upstash or Vercel variables. The repo-root
`.secrets/production.env` is an optional, gitignored local copy used by
provisioning scripts — the Worker secrets are the source of truth.

### ESP32 hub

Provisioned into the `hub` NVS namespace (open AP `RemoteHub-Setup` on first
boot, or `python3 provision_nvs.py` from this PC): Wi-Fi SSID/password, cloud
base URL (default `https://remote.gotors.dev` → `wss://remote.gotors.dev/api/ws`)
and `ESP_DEVICE_TOKEN`. Build flags include `CONFIG_HUB_IR_GPIO` (default GPIO17
via a 1 kΩ base resistor; avoid straps 0/3/45/46, native USB 19/20 and octal
PSRAM 33–37) and `CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ_160=y`. Thermal settings are
applied in firmware: `WIFI_PS_MIN_MODEM`, `esp_wifi_set_max_tx_power(60)` (=15
dBm), 160 MHz CPU, and a single persistent WebSocket instead of continuous TLS
handshakes.

### PC agent

| Var | Default | Purpose |
|---|---|---|
| `PANEL_URL` | `http://panel.local` | hub endpoint; override for legacy rollback. |
| `PANEL_INTERVAL` | `1` | seconds between status publishes. |
| `PC_MAC` | `d8:bb:c1:22:1a:d1` | used by `wake`. |
| `T3_APPIMAGE` | path in `~/Downloads` | AppImage to launch. |
| `GPU_SAMPLE_PERIOD` | `2` | GPU sampling window. |
| `PANEL_TOKEN` | `""` | legacy token for POSTs (fallback server). |
| `PANEL_DEBUG` | `""` | `1` enables command logs. |

`panel-agent.service` pins `PANEL_URL` and `PC_MAC` in its `Environment=`.

## 4. Services and deployment

| Unit | Type / context | Function |
|---|---|---|
| `panel-agent.service` | **--user**, `WantedBy=default.target` | PC agent; see the SELinux rule in `AGENTS.md`. |
| `wol-listener.service` | system (root), port 8091 | legacy wake listener used by the rollback server. |
| `wol-autologin.service` | system, `Before=sddm.service` | conditional autologin setup. |
| `panel-rgb-perms.service` | system, oneshot | `chmod 666` RGB LED sysfs at boot. |
| `panel-sleep.service` | oneshot template (`%i` = on/off) | brightness/volume/RGB; invoked by `sleep-mode.sh` via `systemd-run --user --scope`. |

Auxiliary rules: `99-panel-rgb.rules` (udev LED permissions),
`polkit-poweroff.rules` (poweroff/reboot for user `diegral`). The WoL flag
(`/var/lib/wol-autologin/pending`) is written by the agent **at shutdown**, never
by the listener (writing it in the listener dirties the next manual boot).

Deployment is `cd web && npx wrangler deploy` (or the connected Git
integration), plus reflashing the ESP32 when `hub-2.0-ws` changes. There is no
phone auto-deploy in v2.

## 5. Cloudflare Workers budget (ADR-018, supersedes ADR-017)

The Workers Free Tier allows **100k requests/day** and **13k GB-s/day**, with a
daily reset. The earlier Upstash/Vercel quota incident (500k Redis commands
/month exhausted in ~1.5 days, ADR-017) is historical: WebSocket push removes
the polling loops entirely.

Current rules — do not regress them:

- The DO pushes commands to the hub over one hibernatable WebSocket in <100 ms
  and keeps a bounded 60 s SQLite queue (`MAX_QUEUE = 16`) for offline delivery.
  No `GET /api/cmd?wait=N` polling by the hub; no per-request DO loops.
- Status is sent over the WebSocket on a 30 s heartbeat or immediately on a
  meaningful transition (PC online/offline, `t3_open`, `sleep_active`); the UI
  uses a 45 s freshness window so a missed heartbeat does not flip to OFFLINE.
- `"ping"` every 45 s is answered by `setWebSocketAutoResponse("ping", "pong")`
  without waking the DO, so keepalives cost 0 compute.
- Login rate limiting (5 fails/IP/10 min → 429) lives in the DO, not in a
  serverless instance's memory.
- The ESP32 keeps Wi-Fi in `WIFI_PS_MIN_MODEM`, TX at 15 dBm and CPU at 160 MHz;
  never restore `WIFI_PS_NONE`, higher TX power or polling loops.

Any new endpoint must state its expected requests/day and CPU duration before
it is merged, and stay within both daily limits.

## 6. Operational gotchas (found the hard way)

- **Thermal:** `WIFI_PS_NONE` kept the RF frontend on (~140 mA) and overheated
  the board; `WIFI_PS_MIN_MODEM` (~30 mA average) plus 15 dBm TX and 160 MHz CPU
  fixed it. One persistent WebSocket also removed continuous TLS handshakes.
- **Hibernation:** `ping` frames must stay unanswered by DO code — the runtime's
  auto-response handles them without waking the object; adding a handler would
  bill compute on every keepalive.
- **Stale relay:** uploading a cached PC object after the agent died refreshed
  the receipt timestamp forever, so the UI/Siri showed ONLINE with the PC off
  and "PC Power" took the shutdown branch instead of wake. Stale status must
  omit `pc` and let the DO keep its last receipt time.
- **Ack race:** the hub must not upload a "queued" ack inline in the command
  path; the upload task owns ack delivery by sequence, otherwise the PC's real
  ack is marked as already sent.
- **UART vs native USB:** use the UART USB-C port (CH343) for logs/monitor.
  The native USB port resets into DOWNLOAD mode under esptool/monitor toggles
  (EPROTO on MicroPython CDC). Recover: hold `BOOT`, pulse `EN`, release both.
- **IR GPIO:** avoid straps, native USB and octal PSRAM pins; duty is a
  *fraction* 0.33 in ESP-IDF, not 33 percent.
- **SELinux / T3 Code:** user service, no sudo, extract-and-run, transient
  scope, full session environment — see rules 2–4 in `AGENTS.md`.
- **Idempotency:** the agent's `(comando, ts)` dedupe key and the spoken
  strictly-increasing `ts` must stay intact.
- **Secrets:** never put a production PIN or token in documentation; refer to
  "the configured `PANEL_PASSWORD` / 4-digit PIN".

## 7. Checklist before calling a change done

1. `cd web && npm test && npm run check` for web changes;
   `python3 -m unittest discover -s tests -v` for the legacy server;
   `python3 -m py_compile` / `bash -n` for Python and shell files.
2. `git diff --check` clean.
3. HTTP and WebSocket contracts (section 2) and state JSON keys intact.
4. Worker requests/day and CPU duration recomputed if routing or delivery
   changed; stays within 100k req/day and 13k GB-s/day (section 5, ADR-018).
5. No synchronous `subprocess` in the agent's status/publish path; session
   environment and transient scope preserved for `t3-open`.
6. `WIFI_PS_MIN_MODEM`, 15 dBm TX, 160 MHz CPU and the zero-wake `ping`/`pong`
   keepalive preserved if ESP32 firmware changed.
7. New architectural decisions recorded in `DECISIONS.md`.

## 8. Legacy rollback (`panel_celular/`)

The Android Termux server over Tailscale is kept unchanged as a fallback. To
roll back, point `panel-agent.service` back to
`PANEL_URL=http://100.113.245.28:8080` and restart the user service; the
Termux server resumes as the panel backend. The Worker keeps its last state in
the Durable Object but receives no further hub status until the WebSocket is
reconnected. The rollback server's own contract (`/status`, `/cmd?wait=N`,
`/cmd/ack`, `/battery`, `/siri`, `POST /cmd?spoken=1`), its `_guard()`
Host/Origin/token checks and its 30 s battery cache are documented in
`DECISIONS.md` (entries marked `[Legacy v1]`). Do not add new features to
`panel_celular/`.

Siri recipes and verification are in
[`SIRI-SHORTCUTS.md`](SIRI-SHORTCUTS.md); the design rationale is ADR-013
(legacy), ADR-016 (v2) and ADR-018 (current cloud/transport).
