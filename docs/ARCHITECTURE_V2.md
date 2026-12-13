# Architecture v2 — ESP32 hub + Vercel panel

Supersedes the Android Termux server as the home hub. The legacy
`panel_celular/` server is kept only as a rollback fallback.

```
📱 Browser (anywhere, password login)
   │  POST /api/cmd {comando}        GET /api/status
   ▼                                  ▲
🌐 remote.gotors.dev (Vercel: static UI + Node API functions)
   · PANEL_PASSWORD -> signed HttpOnly session cookie
   · ESP_DEVICE_TOKEN -> device endpoints only (never in the browser)
   · State + command queue: Upstash Redis (KV_REST_API_* env names,
     UPSTASH_REDIS_REST_* also accepted). Without it, functions fall
     back to per-instance memory — demo only, instances do not share it.
   ▲   │  POST /api/status (aggregated, every ~8 s)
   └───┘  GET  /api/cmd?wait=8 (long-poll, device token)
        HTTPS, outbound only — no ports opened at home, no Tailscale
        needed for the ESP32 (it cannot run a Tailscale client).
        ┌──────────────────────────────┐
        │ ESP32-S3 hub 24/7 (ESP-IDF)  │  panel.local on the LAN
        │ · local API for the PC agent │
        │ · wake   -> WoL UDP          │──► PC NIC
        │ · tv-*   -> IR Samsung RMT   │──► Samsung TV (LED+transistor)
        │ · pc cmds-> local queue      │◄── long-poll ── PC agent.py
        └──────────────────────────────┘
```

## Flow examples

- **Wake (PC off):** browser → Vercel queue → ESP32 poll → WoL broadcast
  on the LAN → PC boots → agent posts status to the ESP32 → ESP32 uploads
  aggregated state → UI shows PC online.
- **Open T3:** browser → Vercel queue → ESP32 poll → ESP32 queues locally
  → PC agent long-poll executes (user service, transient scope, as before)
  → ack returns PC → ESP32 → Vercel ack slot → UI shows the result.
- **TV power:** browser → Vercel queue → ESP32 poll → RMT IR frame → ack.

Commands expire after 60 s in the cloud queue (the hub also drops expired
items); execution is idempotent by `ts` on the PC agent as before.

## Roles

| Piece | Job |
|---|---|
| Vercel (`remote`) | Public UI + login + queue/state API. Never touches the LAN. Project `rootDirectory` must stay `web`. |
| Upstash Redis | Shared state + queue across serverless instances. Provision via the Vercel marketplace integration (requires accepting Upstash terms in the browser once). |
| ESP32-S3 hub | Home hands/eyes: WoL, IR, local API for the PC agent, cloud relay. Physical placement: line-of-sight to the TV. |
| PC agent (`panel_pc/agent.py`, user service) | Desktop-only execution + rich status (CPU/GPU/RAM/temps/T3), unchanged except `PANEL_URL=http://panel.local`. |
| Old Android | No longer a server. Optional PhoneBox desk panel (screen/touch, AI-session approvals, macros) or a camera/clock sensor at the TV. Its battery-as-UPS helped nothing when the router and PC also lose power. |

## Security notes

- Two credentials, never mixed: user password (browser session cookie)
  vs device token (ESP32 only, Bearer header).
- No inbound ports, no DDNS tricks. The ESP32 only initiates TLS.
- Local LAN API has no auth (same trust level as the old tailnet panel):
  anyone on the home LAN can call it. Do not expose it beyond the LAN.
- Secrets live in the repo `.secrets/production.env` (gitignored) and in
  Vercel env vars; the ESP32 token also lives in its NVS partition.

## Rollback

Point `panel-agent.service` back to `PANEL_URL=http://100.113.245.28:8080`
and restart the user service: the Android Termux server (unchanged in
`panel_celular/`) resumes as panel backend. The Vercel site keeps working
as a read-only shell until the ESP32 relay is reprovisioned.
