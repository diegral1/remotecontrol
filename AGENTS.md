# AGENTS.md — short memory for the remotecontrol repo

Read this first. It is the single short-memory file for agents: the facts that
cannot be deduced from the code, the non-negotiable rules, and the checks used
to verify changes. The detailed v2 technical reference is
[`docs/AGENT_CONTEXT.md`](docs/AGENT_CONTEXT.md); the decisions (including the
legacy ones) are in [`docs/DECISIONS.md`](docs/DECISIONS.md).

## Purpose

A single-home remote control panel with three pieces:

- **Public panel** — `web/` is a Cloudflare Worker (`web/wrangler.jsonc`,
  `web/src/worker.js`, `web/src/hub_do.js`, `web/src/auth.js`), with the static
  UI in `web/public/index.html` at `https://remote.gotors.dev`. Browser login
  uses `PANEL_PASSWORD` and a signed HttpOnly session cookie.
- **Home hub** — always-on ESP32-S3 (`esp32_hub/`, firmware `hub-2.0-ws`), local
  LAN API at `http://panel.local`. Runs Wake-on-LAN, Samsung TV IR, and relays
  state and commands to the cloud over a single persistent outbound WebSocket
  (`wss://<cloud>/api/ws`, `Authorization: Bearer <ESP_DEVICE_TOKEN>`). No ports
  opened at home and no Tailscale client.
- **PC agent** — `panel_pc/agent.py` (`systemctl --user`) talks to the hub at
  `http://panel.local`, publishes rich status, and executes desktop commands
  (shutdown, T3 Code, sleep mode).

State, acks, login rate limiting and command delivery live in one SQLite-backed
Durable Object (`HubDO`) on the Cloudflare Workers Free Tier (100k requests/day,
13k GB-s/day, daily reset). There is no Redis, no Upstash and no Vercel, and no
per-instance memory fallback: the DO is the single source of truth.
`panel_celular/` (Android Termux over Tailscale) is the legacy rollback
fallback, not the primary path.

This targets one real device set: fixed IP/MAC and paths under `/home/diegral`.

## Rules for agents (non-negotiable)

1. **Do not break the HTTP/WebSocket contract**: keep the same endpoints, JSON
   fields and commands across `web/src/*` (Worker + DO), the ESP32 hub and the
   PC agent. Command names: `shutdown`, `wake`, `cancelar`, `t3-open`,
   `t3-close`, `sleep-on`, `sleep-off`, plus the hub-local `tv-*` set. The UI
   and the agent are consumers; renaming anything breaks the panel. The device
   WebSocket frames (`status`, `ack`, `cmd`, `ping`/`pong`) are part of this
   contract too.
2. **The PC agent must be a USER service** (`systemctl --user`), never a system
   service. As a system service it gets the `unconfined_service_t` SELinux
   context and T3 Code cannot use `sudo`/`pkexec`. With `--user` it inherits
   `unconfined_u` from the graphical session.
3. **Do not use `sudo` from the agent**: it runs with a service context. Write
   the WoL flag directly (the directory is user-owned), shut down via
   gdbus/logind + polkit, and handle RGB sysfs via udev plus a oneshot chmod.
4. **T3 Code is launched with `APPIMAGE_EXTRACT_AND_RUN=1`** (no FUSE:
   capabilities are missing) in a transient `systemd-run --user --scope` (a
   oneshot --user service kills the cgroup when `gtk-launch` finishes). Clone
   the full graphical session environment.
5. **Do not reintroduce forks in the hot path** (`sensors`, `pgrep`,
   `hostname -I`, `nvidia-smi` per sample). CPU comes from `/proc/stat` deltas,
   temps from sysfs, GPUs from long-lived processes, IP from a cached ioctl.
   Current cost is ~3 ms per collection, ~1.2% CPU.
6. **Security**: keep the three credentials separate — the browser password
   (`PANEL_PASSWORD` → signed HttpOnly cookie), the device token
   (`ESP_DEVICE_TOKEN`, Bearer, device endpoints and the device WebSocket only,
   never in the browser) and `SIRI_TOKEN`. Keep login rate limiting (5 fails/IP
   in 10 min → 429) in the Durable Object. The hub's LAN API is unauthenticated
   by design: never expose it beyond the LAN. Keep `_guard` in the legacy
   `panel_celular/` server (Host + Origin + optional token on POST).
7. **Respect the Cloudflare Workers Free Tier budget**: 100k requests/day and
   13k GB-s/day, with a daily reset. Command delivery is an instant push
   (<100 ms) over one hibernatable WebSocket, and keepalives use text `ping`
   answered by `setWebSocketAutoResponse("ping", "pong")` without waking the DO
   (0 compute billed). Never disable `WIFI_PS_MIN_MODEM` on the ESP32 (it
   replaces `WIFI_PS_NONE`, which drew ~140 mA and overheated the board) and
   never reintroduce polling loops or per-request DO loops. The old Redis quota
   incident is documented in ADR-017, superseded by ADR-018.
8. **Command idempotency**: the agent stores `(comando, ts)` in `last_key` and
   skips duplicates if an ack was lost. Do not remove this mechanism.
9. Commit changes on a feature branch and open a PR; never commit or push
   directly to `main`. Leave `main` untouched — all changes reach it through
   reviewed PRs.
10. **Write all documentation, issues, comments and responses in English.**
    Existing code mixes English and Spanish; match the file you are editing,
    but all new prose must be in English.
11. **Subagent and subtask model**: when orchestrating with Gemini, all
    subagents, delegates, and subtasks launched must use OpenCode's
    **Hy4 flash Free** model (`providerInstanceId: "opencode"`,
    `model: "opencode/hy4-flash-free"`).

## Useful commands

```bash
# Cloud: unit tests + syntax check (Node >= 20)
cd web && npm test && npm run check

# Cloud: deploy the Worker + Durable Object
cd web && npx wrangler deploy

# Legacy server tests (kept as rollback; Python)
python3 -m unittest discover -s tests -v

# Python / shell syntax
python3 -m py_compile panel_pc/agent.py panel_celular/server.py \
  panel_celular/wol.py panel_pc/wol-listener.py
bash -n panel_celular/boot_panel panel_pc/*.sh

git diff --check
```

## How to verify changes

1. Run the narrowest relevant check: `cd web && npm test && npm run check` for
   `web/`, `python3 -m unittest discover -s tests -v` for the legacy server,
   `py_compile` / `bash -n` for Python and shell files.
2. `git diff --check` clean.
3. HTTP/WebSocket contract intact and state JSON keys intact: `hostname, ip,
   ram, cpu_percent, cpu_temp, gpus, t3_open, sleep_active, timestamp`.
4. If you touch the cloud store or delivery, recompute the Worker request rate
   and CPU duration (requests/day and GB-s/day) before and after; never exceed
   100k requests/day or 13k GB-s/day (rule 7, ADR-018). There is no Redis rate
   to compute any more.
5. If you touch the agent, verify no synchronous `subprocess` was added to the
   status collection or publish loop.
6. Record every new architectural decision in `docs/DECISIONS.md`.

## Gotchas

- The Cloudflare Workers Free Tier allows 100k requests/day and 13k GB-s/day
  with a daily reset; the old Upstash 500k/month quota was exhausted in ~1.5
  days by tight polling. Keep the single hibernatable WebSocket and instant
  push — never add a per-request DO loop or an ESP32 polling loop (ADR-018
  supersedes ADR-017).
- Commands are pushed instantly over the WebSocket and queued in SQLite for up
  to 60 s while the hub is offline; keep the queue flush on reconnect and the
  45 s cloud freshness window (30 s heartbeat or immediate online/t3/sleep
  transition).
- On the ESP32, use the **UART USB-C port** (CH343 bridge) for logs and monitor.
  The native USB port resets into DOWNLOAD mode under esptool/monitor toggles
  (EPROTO on MicroPython CDC). Recover by holding `BOOT`, pulsing `EN`, then
  releasing both.
- The hub's `recibido_ts` is seconds since boot (no SNTP yet); cloud freshness
  is computed by the Durable Object from its own receipt time, not from that
  value.
- Deployments are `cd web && npx wrangler deploy` (or the connected Git
  integration), plus reflashing the ESP32 when `hub-2.0-ws` changes. A `git
  push` to `main` is not an automatic panel deploy.
- `panel_celular/` is kept only as rollback: point `PANEL_URL` back to
  `http://100.113.245.28:8080` and restart the user service. Do not add new
  features there.
- `wol.py` exists twice (`./wol.py` and `panel_celular/wol.py`); keep both in
  sync if the legacy WoL protocol changes.
- The IP `100.113.245.28` (phone) and MAC `d8:bb:c1:22:1a:d1` are real
  environment data, not examples. Never put a production PIN or token in
  documentation; refer to "the configured `PANEL_PASSWORD` / 4-digit PIN".

## Documentation index

- `README.md` — user summary and getting started.
- `docs/AGENT_CONTEXT.md` — single v2 technical reference: system map, HTTP/WebSocket
  contracts, env vars, services, operational gotchas and verification.
- `docs/DECISIONS.md` — ADRs; v1-only ones are marked `[Legacy v1]`.
- `docs/SIRI-SHORTCUTS.md` — voice-control setup.
- `esp32_hub/README.md` — firmware build, provisioning and local API.
- `.github/ISSUE_TEMPLATE/` and `.github/PULL_REQUEST_TEMPLATE.md` — templates.
