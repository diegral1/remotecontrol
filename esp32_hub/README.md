# ESP32 hub firmware (remotecontrol v2, `hub-2.0-ws`)

Always-on ESP32-S3 (N16R8) hub that replaces the old Android Termux panel
server. It runs 24/7 next to the TV and:

- Serves the panel HTTP API on your LAN (`http://panel.local`, same
  contract as the legacy `panel_celular/server.py`): the PC agent posts
  status to it every second, long-polls `/cmd`, and acks results.
- Executes `wake` itself (Wake-on-LAN UDP broadcast) — the PC is often off.
- Executes `tv-*` commands over IR (Samsung protocol, RMT peripheral,
  38 kHz carrier @ 33% duty — duty is a **fraction** 0.33 in ESP-IDF,
  not percent).
- Relays state + commands to the Cloudflare Worker over **one persistent
  outbound WebSocket**, `wss://<cloud>/api/ws` (default
  `wss://remote.gotors.dev/api/ws`), with
  `Authorization: Bearer <ESP_DEVICE_TOKEN>`. The `espressif/esp_websocket_client`
  component owns the connection; nothing polls the cloud:
  - commands are pushed **instantly** (<100 ms) from the `HubDO` Durable Object;
    while the hub is offline they wait in its 60 s SQLite queue and are flushed
    on reconnect;
  - status is sent over the socket on a meaningful transition (PC
    online/offline, `t3_open`, `sleep_active`) or a 30 s heartbeat, with a 45 s
    cloud freshness window; acks are sent by sequence from the upload task;
  - keepalive is a text `"ping"` every 45 s, answered by Cloudflare's
    `setWebSocketAutoResponse("ping", "pong")` without waking the Durable
    Object (0 compute billed).
- Forwards PC commands (`shutdown`, `t3-open/close`, `sleep-on/off`,
  `cancelar`) to the PC agent's local long-poll queue.

## Thermal configuration

The board overheated with the old HTTP-poll firmware. `hub-2.0-ws` keeps it
cool with four changes — do not revert them:

- `WIFI_PS_MIN_MODEM` replaces `WIFI_PS_NONE` (`esp_wifi_set_ps()` in
  `wifi_sta_start()`). `WIFI_PS_NONE` held the RF frontend on ~100% of the time
  (~140 mA); MIN_MODEM wakes on each DTIM beacon (~100 ms) and cuts average
  draw to ~30 mA while keeping WebSocket and LAN replies snappy.
- TX power capped at 15 dBm with `esp_wifi_set_max_tx_power(60)` (units of
  0.25 dBm); ample for home Wi-Fi (~-45 dBm RSSI) and less RF heat.
- CPU at 160 MHz (`CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ_160=y` in
  `sdkconfig.defaults`); enough for TLS/WebSocket + httpd + RMT IR, much cooler
  than 240 MHz.
- One persistent WebSocket instead of a new TLS handshake per update.

There is no Redis/Upstash quota to protect any more: the Cloudflare Workers
Free Tier allows 100k requests/day and 13k GB-s/day (daily reset). See ADR-018
in `docs/DECISIONS.md` (which supersedes ADR-017).

Rules learned the hard way (all bit us once):

- **Never** leave a crashed firmware loop without logs: use the **UART
  USB-C port** (CH343 bridge on this board) for logs/boot. The native USB
  port is for flashing/JTAG; after esptool hard-resets the chip can sit in
  DOWNLOAD mode, and modem-line toggles on MicroPython CDC raise EPROTO.
  To recover: hold `BOOT`, pulse `EN`, release both.
- `CONFIG_HUB_IR_GPIO` must avoid straps (0, 3, 45, 46), native USB
  (19/20) and octal PSRAM pins (33–37). Default is GPIO17 via a transistor
  (1 kΩ base resistor); IR LED through ~47 Ω from 3V3.

## Build & flash

```bash
source ~/esp/esp-idf-v6.1.1/export.sh
cd esp32_hub
idf.py build
idf.py -p /dev/ttyACM0 flash monitor   # UART port for logs
```

First boot with an empty `hub` NVS namespace starts an open AP
`RemoteHub-Setup` with a provisioning form (Wi-Fi SSID/password, cloud
URL, device token); saving restarts into STA mode. The token is
`ESP_DEVICE_TOKEN`, a Cloudflare Worker secret set with `wrangler secret put`
(the source of truth). The repo-root `.secrets/production.env` is only an
optional, gitignored local copy used by provisioning scripts; never commit it.

To pre-provision from this PC instead (uses the active NetworkManager
Wi-Fi connection, password never printed):

```bash
python3 provision_nvs.py
esptool --chip esp32s3 -p /dev/ttyACM0 write-flash 0x9000 build/hub-nvs.bin
```

## Local API (same contract as the legacy panel)

| Method | Path | Effect |
|---|---|---|
| GET/POST | `/status` | last PC status (POST) / flattened status + `esp` + `ack` (GET) |
| GET | `/cmd?wait=N` | PC agent long-poll |
| POST | `/cmd` | queue/execute `{comando, ts}` |
| POST | `/cmd/ack` | PC agent result |
| GET | `/siri` | Plain-text status sentence for Siri Shortcuts |
| POST | `/cmd?spoken=1` | Same routing, plain-text spoken reply |

`/api/...` aliases are registered too. `recibido_ts` on the hub is
seconds since boot (no SNTP yet); freshness for the web UI is computed
by the Durable Object from its own receipt time. The local API is
unauthenticated by design — never expose it beyond the LAN. See
[`../docs/AGENT_CONTEXT.md`](../docs/AGENT_CONTEXT.md) §2 for the WebSocket
frame contract (`status`, `ack`, `cmd`, `ping`/`pong`).
