# ESP32 hub firmware (remotecontrol v2)

Always-on ESP32-S3 (N16R8) hub that replaces the old Android Termux panel
server. It runs 24/7 next to the TV and:

- Serves the panel HTTP API on your LAN (`http://panel.local`, same
  contract as the legacy `panel_celular/server.py`): the PC agent posts
  status to it every second, long-polls `/cmd`, and acks results.
- Executes `wake` itself (Wake-on-LAN UDP broadcast) — the PC is often off.
- Executes `tv-*` commands over IR (Samsung protocol, RMT peripheral,
  38 kHz carrier @ 33% duty — duty is a **fraction** 0.33 in ESP-IDF,
  not percent).
- Relays state + commands to the cloud panel at
  https://remote.gotors.dev over HTTPS with a per-device token: it polls
  `GET /api/cmd?wait=8`, uploads aggregated state to `POST /api/status`
  every cycle, and posts acks back.
- Forwards PC commands (`shutdown`, `t3-open/close`, `sleep-on/off`,
  `cancelar`) to the PC agent's local long-poll queue.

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
`ESP_DEVICE_TOKEN` in the repo-root `.secrets/production.env` (never
committed), generated together with the Vercel env vars.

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
by the cloud relay from its own receipt time.
