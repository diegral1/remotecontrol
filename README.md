# Remote Control

A single-home remote control panel with three pieces:

- **Public panel** at [https://remote.gotors.dev](https://remote.gotors.dev) —
  a Cloudflare Worker (`web/`) with password login. Open it from anywhere, with
  no Tailscale and no ports opened at home.
- **ESP32-S3 hub** (`esp32_hub/`, firmware `hub-2.0-ws`) — always-on at home,
  serves the panel API on the LAN at `http://panel.local`, sends Wake-on-LAN and
  Samsung TV IR, and relays state and commands to the public panel over a
  single persistent outbound WebSocket.
- **PC agent** (`panel_pc/agent.py`) — runs as a `systemctl --user` service,
  publishes CPU/RAM/GPU/temps and T3 Code state to the hub, and executes
  desktop commands (shutdown, T3 Code, sleep mode).

State, acks, login rate limiting and the command queue live in a single
SQLite-backed Durable Object (`HubDO`) on Cloudflare Workers. There is no Redis,
no Upstash and no Vercel. See [docs/AGENT_CONTEXT.md](docs/AGENT_CONTEXT.md)
for the system map, HTTP/WebSocket contracts, environment variables and
operational gotchas.

## Structure

- `web/` — Cloudflare Worker for remote.gotors.dev: static UI in
  `web/public/index.html`, HTTP routes in `web/src/worker.js`, the SQLite Durable
  Object in `web/src/hub_do.js`, auth helpers in `web/src/auth.js`, config in
  `web/wrangler.jsonc`, and unit tests in `web/tests/worker.test.js`.
- `esp32_hub/` — ESP32-S3 ESP-IDF firmware (`hub-2.0-ws`): local panel API, WoL,
  Samsung IR (RMT), and a WebSocket cloud relay using
  `espressif/esp_websocket_client`. See [esp32_hub/README.md](esp32_hub/README.md).
- `panel_pc/` — PC agent and its systemd/udev/polkit units. The agent's
  `PANEL_URL` defaults to `http://panel.local`.
- `panel_celular/` — legacy Android Termux server over Tailscale, kept only as
  a rollback fallback. Do not add new features here.
- `tests/` — Python tests for the legacy server.

## Getting started

1. Create the Cloudflare Worker with `web/wrangler.jsonc` (assets directory
   `web/public`, binding `ASSETS`, and the `HUB` Durable Object binding) and set
   the four secrets with `wrangler secret put`:

   ```bash
   cd web
   npx wrangler secret put PANEL_PASSWORD
   npx wrangler secret put SESSION_SECRET
   npx wrangler secret put ESP_DEVICE_TOKEN
   npx wrangler secret put SIRI_TOKEN
   npx wrangler deploy
   ```

   No Redis/Upstash credentials or Vercel env vars are needed. The gitignored
   `.secrets/production.env` is only an optional local copy; the Worker secrets
   are the source of truth.
2. Build and flash the hub (`cd esp32_hub && idf.py build && idf.py -p
   /dev/ttyACM0 flash monitor`), then provision Wi-Fi, the cloud URL and the
   device token on first boot. Use the **UART USB-C port** for logs.
3. Install the agent as a **user** service:

   ```bash
   mkdir -p ~/.config/systemd/user
   cp panel_pc/panel-agent.service ~/.config/systemd/user/
   systemctl --user daemon-reload
   systemctl --user enable --now panel-agent.service
   ```

   A user service is required: as a system service it gets the
   `unconfined_service_t` SELinux context, which T3 Code inherits, breaking
   `sudo`/`pkexec` inside the app. With `--user` it inherits `unconfined_u`
   from the graphical session. `t3-open` also sets
   `APPIMAGE_EXTRACT_AND_RUN=1` (no FUSE) and launches the app in a transient
   `systemd-run --user --scope` so it survives agent restarts.

4. Open [https://remote.gotors.dev](https://remote.gotors.dev) and log in with
   the configured `PANEL_PASSWORD` / 4-digit PIN. On the LAN, the hub is at
   `http://panel.local`.

## Tests and verification

```bash
cd web && npm test && npm run check          # Worker/DO tests + syntax check
python3 -m unittest discover -s tests -v     # legacy server tests
python3 -m py_compile panel_pc/agent.py panel_celular/server.py \
  panel_celular/wol.py panel_pc/wol-listener.py
bash -n panel_celular/boot_panel panel_pc/*.sh
git diff --check
```

Do not add polling loops: commands are pushed instantly over the hub's
hibernatable WebSocket and the Cloudflare Workers Free Tier allows 100k
requests/day and 13k GB-s/day (daily reset). The migration and its rationale
are documented in `docs/DECISIONS.md` (ADR-018, superseding ADR-017).

## iPhone: Siri voice control

Control the panel by voice with Siri Shortcuts against `GET /api/siri` and
`POST /api/cmd?spoken=1`, using a dedicated `SIRI_TOKEN`. This needs no changes
to the PC agent. See [docs/SIRI-SHORTCUTS.md](docs/SIRI-SHORTCUTS.md) for the
Shortcut recipes and verification steps.

## Legacy rollback (v1)

`panel_celular/` is the old Android Termux panel served over Tailscale at
`http://100.113.245.28:8080`, kept unchanged as a fallback. To roll back, point
`panel-agent.service` back to that URL and restart the user service. The
Cloudflare Worker keeps its last state in the Durable Object but receives no
further hub status until the WebSocket is reconnected. The v1-only decisions
are marked `[Legacy v1]` in
[docs/DECISIONS.md](docs/DECISIONS.md).

## Documentation / for agents

If you are an agent (or about to hand work to one), start with
**[AGENTS.md](AGENTS.md)**: short memory with the non-negotiable rules, useful
commands and how to verify changes. Then consult:

- [docs/AGENT_CONTEXT.md](docs/AGENT_CONTEXT.md) — single v2 technical
  reference: system map, HTTP/WebSocket contracts, environment variables,
  services, Cloudflare Workers/Durable Object budgets, gotchas and verification
  checklist.
- [docs/DECISIONS.md](docs/DECISIONS.md) — decisions already made (simple
  ADRs), including the v1-only ones marked `[Legacy v1]`. Do not revert them
  without a new decision.
- [docs/SIRI-SHORTCUTS.md](docs/SIRI-SHORTCUTS.md) — voice-control setup.
- [.github/ISSUE_TEMPLATE/](.github/ISSUE_TEMPLATE/) — bug, feature and
  research/optimization templates.
- [.github/PULL_REQUEST_TEMPLATE.md](.github/PULL_REQUEST_TEMPLATE.md) —
  summary, tests, impact, risk/rollback and checklist.
