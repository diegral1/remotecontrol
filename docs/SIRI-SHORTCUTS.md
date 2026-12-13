# iPhone: Siri voice control

Six Siri Shortcuts speak the PC status and send every command by voice.
v2 endpoints (the old tailnet phone URLs are deprecated: the Android
Termux server no longer receives PC-agent status since the ESP32 hub
took over, so `http://100.113.245.28:8080/siri` now always says the PC
is off and its command queue goes nowhere).

## Cloud endpoints (work from anywhere)

Base: `https://remote.gotors.dev`. Auth: append `?token=<SIRI_TOKEN>`
(or `&token=<SIRI_TOKEN>` on spoken POSTs) to the URL — value in the
repo-root `.secrets/production.env` on the PC, gitignored, never commit
it. (The `Authorization: Bearer <SIRI_TOKEN>` header also works, but
Shortcuts' AI builder tends to drop custom headers, hence the URL
form.) Your panel PIN (`3110`) is **not** the Siri credential.

- `GET /api/siri` → one plain-text sentence, e.g.
  `PC is on. RAM 50 percent. CPU 9 percent. T3 Code is open. Sleep mode is off.`
  (or `PC is off.` when the last upload is stale).
- `POST /api/cmd?spoken=1`, JSON body `{"comando":"wake"}` → plain-text
  reply (`Wake command queued.`, `Opening T3 Code.`, …). The server
  fills `ts` itself; no Random Number action needed.

The flow is browser-independent: Vercel enqueues the command, the
ESP32 hub polls it within seconds, executes `wake` itself, and forwards
desktop commands to the PC agent. `sleep-on`/`sleep-off` are the
blackout theme (Super+W: brightness/volume/RGB to zero) — the sentence
still says "Sleep mode is on/off." so the toggle shortcut below works.

## Local endpoints (at home, no token)

The ESP32 hub serves the same sentences on the LAN:
`GET http://panel.local/siri` and `POST http://panel.local/cmd?spoken=1`.

## Shortcuts

For each row, create a shortcut in the **Shortcuts** app:

1. **Get Contents of URL** with the URL/method below (token already in
   the URL). POSTs also need header `Content-Type: application/json`
   and a **JSON** body with the exact key/value.
2. Final action **Speak Text** on the output (already a plain sentence).
3. Open details → **Add to Siri** and record the Spanish phrase.

| Phrase | Request (replace `<TOKEN>`) |
|---|---|
| `Enciende mi PC` | `POST https://remote.gotors.dev/api/cmd?spoken=1&token=<TOKEN>`, body `{"comando":"wake"}` |
| `Apaga mi PC` | same URL, body `{"comando":"shutdown"}`; add a **Choose from Menu** first (`cancelar` / `confirmar`), continue only on `confirmar` |
| `Abre T3 Code` | same URL, body `{"comando":"t3-open"}` |
| `Cierra T3 Code` | same URL, body `{"comando":"t3-close"}` |
| `Modo dormir` | `GET https://remote.gotors.dev/api/siri?token=<TOKEN>`; **If** reply contains `Sleep mode is off.` → POST `{"comando":"sleep-on"}`, otherwise `{"comando":"sleep-off"}` |
| `Estado del PC` | `GET https://remote.gotors.dev/api/siri?token=<TOKEN>` → **Speak Text** |

## Notes

- If Siri picks the wrong action, record a more distinctive phrase.
- The shortcut token is a personal credential: keep it in the shortcut
  only on your own iPhone. Rotate it by regenerating `SIRI_TOKEN` in
  `.secrets/production.env` + Vercel env and updating the header.

## Verify

```bash
journalctl --user -u panel-agent.service -f   # on the PC
```

Each spoken command appears as a normal queued command. Tests:
`python3 -m unittest discover -s tests -v` (legacy server) and
`cd web && npm test` (cloud API incl. Siri + login rate limit).
