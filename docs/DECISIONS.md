# Architecture decisions (simple ADRs)

Short format: **Context → Decision → Consequences**. When you make a new decision,
add an entry. This prevents a future agent from "fixing" something that was already
tested and rejected. Commit numbers refer to the real history of `main`.

---

## ADR-001 — PC agent as a USER service, not a system service
(`b8d99e8`, confirmed in `panel-agent.service`)

- **Context:** T3 Code is launched from the agent. As a system service the SELinux
  context is `unconfined_service_t`, which the app inherits ⇒ `sudo`/`pkexec`
  fail inside T3 Code even though the app opens.
- **Decision:** install `panel-agent.service` in `~/.config/systemd/user/` and
  enable it with `systemctl --user`. `WantedBy=default.target`.
- **Consequences:** the agent inherits `unconfined_u` from the desktop session;
  a graphical user session must exist. No `CAP_PERFMON` is needed:
  `perf_event_paranoid=2` allows `intel_gpu_top` without privileges.

## ADR-002 — T3 Code via AppImage extract-and-run + transient scope
(`ce9b663`, `e6f1c24`, `128a556`, `fe119fb`)

- **Context:** the service restricts capabilities (no `CAP_SYS_ADMIN`) ⇒ the
  AppImage FUSE mount fails with "Permission denied". Also, a `--user` oneshot
  service dies as soon as `gtk-launch` ends (systemd tears down the cgroup).
- **Decision:** `APPIMAGE_EXTRACT_AND_RUN=1` and launch with
  `systemd-run --user --scope --collect --unit=t3code-panel /usr/bin/gtk-launch com.t3tools.T3Code`,
  passing the full session environment via `--setenv=...`.
- **Consequences:** the app survives agent restarts and keeps the session context;
  the process comm is `t3code` (used for detection and shutdown via `/proc/*/comm`).

## ADR-003 — Auto-deploy via Atom feed with ETag, not the REST API  [Legacy v1]
(`e5606b7`)

- **Context:** the phone checks GitHub every 10 s; the REST API has a rate limit
  (60 req/h unauthenticated) and every response consumes quota.
- **Decision:** read `commits/main.atom` with `If-None-Match`. A 304 costs 0 bytes
  and 0 quota units. REST remains only as a fallback if the feed fails.
- **Consequences:** deployment in ~10 s without a token; requires `REPO_URL` to
  be set (done by `boot_panel`). The ETag is stored in `version.json`.

## ADR-004 — Restart only if `server.py` changed  [Legacy v1]
(`panel_celular/server.py::check_and_deploy`)

- **Context:** restarting the server interrupts agent long-polls and can lose
  in-memory state unless it is flushed.
- **Decision:** compare bytes of the three deployable files; `index.html` and
  `wol.py` are replaced hot; `server.py` is flushed (`_flush_state`) and the
  process is restarted with `os.execv`.
- **Consequences:** UI changes arrive without interruption; server changes are
  atomic but restart the process.

## ADR-005 — In-memory state + deferred 5 s disk writes  [Legacy v1]
(`store_status`)

- **Context:** the agent publishes every 1 s; writing `status.json` on every POST
  wears the phone's flash and opens a window for partial reads.
- **Decision:** in-memory cache with `threading.Lock`, atomic `write_json()`
  (tmp + `os.replace`) and a disk write at most every 5 s. State is flushed on
  restart (`_flush_state`).
- **Consequences:** `status.json` can lag up to 5 s behind memory; the browser
  always sees fresh data via `/status`.

## ADR-006 — Long-poll + two keep-alive connections in the agent
(`e5606b7`)

- **Context:** with plain polling, a command took up to one interval to arrive
  (6.4 s measured), and a `GET /cmd?wait=10` blocked status publishing.
- **Decision:** the panel supports `GET /cmd?wait=N` with `threading.Condition`;
  the agent uses one `Client` for publishing and another for commands, both
  HTTP/1.1 keep-alive, with `TCP_NODELAY` on the server and a socket timeout to
  avoid thread leaks.
- **Consequences:** commands arrive in ~2 ms; publishing never stops; if the
  long-poll fails, the agent falls back to short polling and retries.

## ADR-007 — Battery and wake outside the HTTP handler  [Legacy v1]
(`833757e`, `fca7d4c`, `441aa05`, `2dc3cd5`)

- **Context:** calling `termux-battery-status` (or `dumpsys`) inside the handler
  blocked/crashed the connection; connecting to the listener with the PC off
  hung the response until the socket timeout.
- **Decision:** a daemon thread updates `_battery_cache` every 30 s and `/battery`
  only reads the cache; `wake_pc_async()` sends the magic packet and notifies the
  listener in a daemon thread. `termux-wake-lock` prevents Android from
  suspending the server.
- **Consequences:** the battery endpoint is free per request; the UI can poll it
  every 1 s at no cost; the `wake` response is immediate.
  **Any future battery optimization must preserve this pattern.**

## ADR-008 — Shutdown without sudo: gdbus/logind + polkit rule
(`898fdbb`, `b59313b`)

- **Context:** the agent runs with a service context and its `sudo` does not work.
- **Decision:** shut down with `gdbus call --system ... Manager.PowerOff false` and
  allow the action for `diegral` via `polkit-poweroff.rules`. The autologin flag
  is written directly to `/var/lib/wol-autologin/pending` (without sudo).
- **Consequences:** immediate shutdown with no countdown; requires the polkit
  rule installed in `/etc/polkit-1/rules.d/`.

## ADR-009 — The WoL flag is written at shutdown, not by the listener
(`45503da`)

- **Context:** the phone notifies the listener just before the magic packet, but
  by then the PC has **already booted** and `wol-autologin.sh` has already
  consumed/deleted the flag. Writing it in the listener leaves it for the next
  manual boot.
- **Decision:** `run_command("shutdown")` writes the flag before powering off;
  `wol-listener.py::do_POST` only replies `ok` and touches no disk.
- **Consequences:** autologin only after a shutdown initiated from the panel;
  manual boots still ask for a password.

## ADR-010 — RGB permissions via udev, not sudo
(`e24ac32`, `fe73ae6`, `panel_pc/99-panel-rgb.rules`, `panel-rgb-perms.service`)

- **Context:** `sleep-mode.sh` needs to write LED sysfs nodes; `sudo` is not
  available from the agent.
- **Decision:** udev rule `MODE=0666, TAG+=uaccess` plus a oneshot service that
  runs `chmod 666` at boot in case udev did not apply it.
- **Consequences:** sleep mode works without elevated credentials.

## ADR-011 — Stable contract, changing style
(`16195f8`, `README.md`)

- **Context:** performance improvements and a visual redesign took place
  (monochrome, black/white with cyan accents).
- **Decision:** keep every endpoint, JSON field and command; change only styles
  and internal organization.
- **Consequences:** panel and agent can evolve independently as long as the
  contract is respected. Tests/verification focus on that contract.

---

## ADR-012 — Spaced deploy checks and visibility-aware UI polling  [Legacy v1]
(`panel_celular/boot_panel`, `panel_celular/server.py`, `panel_celular/index.html`,
`panel_pc/agent.py`)

- **Context:** the phone is a dedicated always-on server. The deploy loop woke
  the radio and ran a DNS + TLS request every 10 s (~8640/day), the UI polled
  `/battery` every second even though the server cache only changes every
  30 s, and a hidden tab kept issuing both requests. The agent retried a
  long-poll every 0.2 s while the phone was unreachable. No in-repo
  measurement of `%/h` exists yet (issue #2, proposal P1); the wake lock (P2)
  is deliberately untouched because removing it needs on-device validation.
- **Decision:** `boot_panel` exports `DEPLOY_POLL=300` (the server default of
  10 s is kept for local use); `POST /version?check=1` schedules an immediate
  check in a daemon thread, with `GET /version` unchanged and a non-blocking
  lock preventing overlapping checks. The UI stops all polling when the tab is
  hidden, refreshes immediately on refocus, and polls `/battery` every 30 s
  while visible (`/status` stays at 1 s). The agent backs off failed publish
  and command requests (capped at 3 s / 5 s) and restores the long-poll after
  three successful short polls.
- **Consequences:** ~96% fewer feed connections/day, no HTTP from hidden tabs,
  no redundant battery reads, and no reconnect storm during outages. Deploys
  arrive within 5 minutes automatically, or on demand via the POST trigger.
  Command latency (~2 ms) and the 15 s freshness timeout are unchanged.
  Rollback: remove the `DEPLOY_POLL` export in `boot_panel` and revert the
  polling/backoff changes; no service or OS change is involved.

---

## ADR-013 — Additive Siri shortcuts, no HTTP contract change

(`panel_celular/server.py`, `tests/test_server.py`, `docs/SIRI-SHORTCUTS.md`)

- **Context:** the user wants to control the panel from the iPhone by voice with
  Siri. The existing HTTP contract is already used by the panel UI and the PC
  agent, so it must stay byte-for-byte compatible.
- **Decision:** add `GET /siri` (plain-text status sentence) and `POST
  /cmd?spoken=1` (same seven commands, plain-text reply). Both reuse the existing
  `_guard()` and the live status cache. A missing/invalid `ts` is auto-filled with
  a strictly increasing millisecond value to protect the agent's dedupe key.
- **Consequences:** no new background threads, files or deploy targets, no changes
  to existing endpoints or JSON fields, and Siri works over the plain tailnet
  HTTP address. Web Push / Dynamic Island were evaluated and deliberately
  excluded: they need a secure origin, extra crypto and a proxy that would fail
  exactly when the PC is off, so they are not worth the complexity here.

---

## ADR-014 — ESP32-S3 hub replaces the Android Termux server

(`esp32_hub/`, `panel_pc/agent.py` default `PANEL_URL=http://panel.local`)

- **Context:** the phone-as-server needed `termux-wake-lock`, fought
  Android background kills, had a swelling-prone battery on 24/7 charge,
  and its battery-as-UPS argument was void (router + PC lose power in the
  same outage, so no WoL path exists anyway). It also sat next to the PC,
  useless for IR line-of-sight to the TV.
- **Decision:** an ESP32-S3 (ESP-IDF) always-on hub next to the TV becomes
  the panel server: same HTTP contract for the PC agent (`/status`,
  `/cmd?wait=`, `/cmd/ack`), executes `wake` itself (WoL UDP) and `tv-*`
  (Samsung IR via RMT, 38 kHz, duty fraction 0.33), forwards desktop
  commands to the PC agent's local long-poll. The Android is retired from
  server duty (optional PhoneBox desk panel / sensor role). Legacy
  `panel_celular/` stays untouched as rollback (repoint `PANEL_URL` to
  the phone IP and restart the user service).
- **Consequences:** ~0.4 W server that reboots in seconds after an outage
  and reconnects Wi-Fi by itself; no Tailscale client on the ESP32, so
  remote access moves to the ADR-015 relay. UART USB-C port (CH343) is
  the debug path of record — the native USB resets into DOWNLOAD mode
  under esptool/monitor toggles (EPROTO on MicroPython CDC).

## ADR-015 — Vercel panel with device-token relay + Upstash queue  [Superseded by ADR-018]

> Superseded by ADR-018: Vercel and Upstash Redis are gone; the panel is a
> Cloudflare Worker backed by a SQLite Durable Object. Kept for history only.

(`web/`, project `remote`, domain `remote.gotors.dev`, `rootDirectory=web`)

- **Context:** a public panel should be reachable from anywhere, but
  Vercel functions cannot reach a device behind home NAT, and cannot send
  WoL/IR on the LAN. Serverless functions also share no memory between
  instances, so a Termux-style in-memory server does not port.
- **Decision:** static UI + Node API functions on Vercel. Browser login
  uses `PANEL_PASSWORD` (server-side check, signed HttpOnly cookie). The
  ESP32 hub uses a separate `ESP_DEVICE_TOKEN` (Bearer) to poll
  `GET /api/cmd?wait=0` every 10 s (a 24/7 long-poll was later found to
  exhaust the Redis quota — see ADR-017), upload aggregated status to
  `POST /api/status` on a heartbeat/state transition, and post acks —
  outbound TLS only, no opened ports. State/queue live in
  Upstash Redis (`UPSTASH_REDIS_REST_*` or marketplace `KV_REST_API_*`
  names both accepted); without credentials the functions fall back to
  per-instance memory (demo-only; verified: cloud status works, queued
  commands can land on a different instance and vanish until Redis is
  provisioned). Commands expire after 60 s.
- **Consequences:** `remote.gotors.dev` works with the PC off (hub is
  always on); the phone/Tailscale path becomes the fallback, not the
  primary. Provisioning Upstash requires the account owner to accept
  marketplace terms once in the browser, then `vercel integration add
  upstash/upstash-kv` + redeploy. (Done 2026-12-13; store confirmed
  `upstash` in production. The REST transport is path-style: the
  generic JSON-body POST silently dropped list commands and
  `esp_http_client_perform()` discarded GET response bodies on the
  ESP32 — both found by end-to-end tests, see esp32_hub/README.)

---

## ADR-016 — Siri moves to token-authenticated cloud/local endpoints; login PIN rate-limited

(`web/api/siri.js`, `web/api/cmd.js?spoken=1`, `web/api/auth.js`,
`esp32_hub` `/siri` + `/cmd?spoken=1`, env `SIRI_TOKEN`)

- **Context:** after ADR-014 the old shortcuts pointed at the Android
  server, which no longer receives agent status — `/siri` would always
  say the PC is off and spoken commands queued into the void. The user
  also asked for a short 4-digit panel PIN, which is enumerable
  against a public URL in about a minute.
- **Decision:** keep the spoken contract (plain-text sentences, the
  exact `Black mode is on./off.` wording so the toggle shortcut's If
  condition survives) but serve it from both new homes: cloud
  `GET /api/siri` + `POST /api/cmd?spoken=1` behind a dedicated
  `SIRI_TOKEN` bearer (separate from browser password and device
  token), and the same routes on the ESP32 hub for the LAN. Browser
  login gets a shared-store rate limit: 5 failed passwords per IP per
  10 minutes → 429, counter cleared on success.
- **Consequences:** shortcuts need a one-time URL+header update on the
  iPhone (documented in `docs/SIRI-SHORTCUTS.md`); anywhere access no
  longer depends on Tailscale or the phone. A short PIN is tolerable
  only because of the lockout — a longer passphrase is still advised.
  Never record the PIN value in documentation: refer to it as "the
  configured `PANEL_PASSWORD` / 4-digit PIN".

---

## ADR-017 — Quota-aware polling: stay within Upstash 500k/month and Vercel GB-hours  [Superseded by ADR-018]

> Superseded by ADR-018: the polling loops and their quota no longer exist —
> commands are pushed over a hibernatable WebSocket and state lives in SQLite.
> Kept for history only.

(`web/api/_store.js`, `web/api/status.js`, `web/api/auth.js`,
`esp32_hub/main/main.c`)

- **Context:** the Upstash Free Tier allows 500k commands/month (~16.6k/day),
  but the quota was exhausted in about 1.5 days. Four sources compounded:
  `cmdPopWait()` polled `RPOP` every 250 ms (≈345k/day) while the ESP32
  long-polled `GET /api/cmd?wait=20` 24/7; `status.js` also looped `GET`
  every 250 ms and did `GET` + `SET` per upload; and the ESP32 uploaded every
  3 s on CPU/RAM jitter (≈57k/day). The always-held long-polls also consumed
  Vercel Hobby function GB-hours. With the store unavailable, login rate
  limiting returned 500s as well.
- **Decision:** poll Redis no more often than every 10 s from a serverless
  function (`REDIS_CMD_POLL_MS`), keep the 250 ms cadence only for the
  in-memory test fallback, and have the ESP32 use short non-blocking
  `GET /api/cmd?wait=0` polls every 10 s. `status.js` performs a single `SET`
  per POST keyed by a monotonic millisecond version, and its browser waits
  poll at 2.5 s (`REDIS_STATUS_POLL_MS`). The hub uploads state on a 30 s
  heartbeat or immediately on a meaningful transition (PC online/offline,
  `t3_open`, `sleep_active`), and the cloud keeps a 45 s freshness window so
  a missed heartbeat does not show OFFLINE. Login counters in `auth.js` fall
  back to per-instance memory when Redis errors, including quota exhaustion.
- **Consequences:** command delivery moves from "instant" to at most ~10 s,
  which is acceptable for this panel; Redis traffic drops from ~345k `RPOP`s
  per day to ~8.6k command polls/day (~259k/month with the hub's 10 s checks)
  plus ~2.8k status uploads/day, and Vercel function duration falls by ~98%.
  Any new endpoint must state
  its expected Redis commands/day and function duration before merging; never
  tight-loop Redis from a serverless function. Rollback: restore the old
  cadence only together with a paid Upstash/Vercel plan.

---

## ADR-018 — Cloudflare Workers + SQLite Durable Object (Hibernatable WebSocket) replaces Vercel + Upstash Redis; ESP32 thermal fixes

(`web/wrangler.jsonc`, `web/src/worker.js`, `web/src/hub_do.js`,
`web/src/auth.js`, `web/public/index.html`, `web/tests/worker.test.js`,
`esp32_hub/main/main.c`, `esp32_hub/sdkconfig.defaults`)

- **Context:** ADR-015 put the panel on Vercel with an Upstash Redis state and
  command queue, and ADR-017 capped polling to survive the 500k/month quota.
  Even at the safe cadence, command delivery took up to ~10 s and the hub kept
  a cloud poll loop plus repeated TLS handshakes. Two failures forced the
  change: the Redis quota was exhausted in ~1.5 days by tight `RPOP`/`GET`
  loops, and the ESP32-S3 board overheated because `WIFI_PS_NONE` held the RF
  frontend on (~140 mA) and the firmware opened a new TLS connection for every
  update. A shared store with in-memory fallback also meant a queued command
  could land on a different serverless instance and vanish.
- **Decision:** replace Vercel + Upstash with a Cloudflare Worker. One
  SQLite-backed Durable Object (`HubDO`; `HUB` binding and
  `new_sqlite_classes: ["HubDO"]` in `web/wrangler.jsonc`) holds state, the last
  ack, login rate limits (5 fails/IP/10 min → 429) and the command queue —
  zero Redis, zero Upstash, zero Vercel, no per-instance fallback. Static UI
  lives in `web/public/index.html` behind the `ASSETS` binding; HTTP routes in
  `web/src/worker.js` and auth helpers in `web/src/auth.js` use only Web Crypto
  / Fetch APIs. Worker secrets (`wrangler secret put`): `PANEL_PASSWORD`,
  `SESSION_SECRET`, `ESP_DEVICE_TOKEN`, `SIRI_TOKEN`. The ESP32-S3 hub
  (`hub-2.0-ws`) opens ONE outbound `wss://<cloud>/api/ws` with
  `Authorization: Bearer <ESP_DEVICE_TOKEN>` using
  `espressif/esp_websocket_client`. Commands are pushed from `HubDO` to the hub
  instantly (<100 ms) over a hibernatable WebSocket, with a bounded 60 s
  SQLite queue (max 16 items) flushed on reconnect. Status/ack frames flow
  hub → DO on meaningful transitions (`online/offline`, `t3_open`,
  `sleep_active`) or a 30 s heartbeat; a 45 s freshness window covers a missed
  heartbeat. Keepalive is text `"ping"` every 45 s answered by
  `setWebSocketAutoResponse("ping", "pong")` without waking the DO (0 compute
  billed). Thermal fixes on the hub: `WIFI_PS_MIN_MODEM` replaces
  `WIFI_PS_NONE`, `esp_wifi_set_max_tx_power(60)` caps TX at 15 dBm,
  `CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ_160=y` runs the CPU at 160 MHz, and the
  single persistent WebSocket replaces continuous TLS handshakes.
- **Consequences:** command latency drops from ~10 s to <100 ms, and the
  Upstash marketplace/Vercel GB-hour budgets are replaced by the Cloudflare
  Workers Free Tier (100k requests/day, 13k GB-s/day, daily reset). One DO is
  the single source of truth; no instance-local state can lose a command. Idle
  sockets cost no compute, so keepalives must stay runtime-answered — adding a
  `"ping"` handler in `HubDO.webSocketMessage` would wake the DO on every
  keepalive and reintroduce billing. The legacy HTTP routes (`/api/status`,
  `/api/cmd`, `/api/ack`, `/api/siri`, `/api/auth`, `/api/logout`) remain
  unchanged for the browser, PC agent and Siri; `/api/cmd` GET still reads the
  same queue and POST with a device token still stores an ack. The board now
  runs at ~30 mA average instead of ~140 mA, with 15 dBm ample for home Wi-Fi
  (~-45 dBm RSSI) and 160 MHz enough for TLS/WebSocket + httpd + RMT IR.
  Rollback: restore the ADR-015/017 Vercel + Upstash implementation or point
  the PC agent at the legacy `panel_celular/` server, and reflash the ESP32
  with the older HTTP-poll firmware. ADR-015 and ADR-017 are retained for
  history but marked superseded by this decision.
