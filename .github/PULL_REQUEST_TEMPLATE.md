## Summary

<!-- 1–3 sentences: what changes and why. -->

## Motivation / context

<!-- Related issue, observed problem or decision being applied. -->
Closes #

## Change

<!-- Which files and why. One bullet per relevant area. -->

- `web/` (Cloudflare Worker / SQLite Durable Object):
- `esp32_hub/` (firmware `hub-2.0-ws`, WebSocket relay / thermal settings):
- `panel_pc/` (PC agent / services):
- Documentation (`AGENTS.md` / `docs/`):

## Contract compatibility

- [ ] HTTP/WebSocket contract intact across `web/src/*`, the ESP32 local API,
      the `/api/ws` device frames and the PC agent (endpoints, JSON fields,
      commands; see `docs/AGENT_CONTEXT.md` §2).
- [ ] Rules in `AGENTS.md` respected: agent as `--user` service, no sudo from
      the agent, no forks in the hot path, separate credentials, idempotency.
- [ ] Cloudflare Workers Free Tier respected (100k req/day, 13k GB-s/day; no
      polling loops, ping/pong stays runtime-answered; ADR-018).
- [ ] If applicable, `docs/DECISIONS.md` has a new entry.

## Tests

<!-- Real evidence: commands run and their output. "It works" is not enough. -->

```bash
cd web && npm test && npm run check
python3 -m unittest discover -s tests -v
python3 -m py_compile panel_pc/agent.py panel_celular/server.py \
  panel_celular/wol.py panel_pc/wol-listener.py
bash -n panel_celular/boot_panel panel_pc/*.sh
git diff --check
```

Manual verification (curl against `remote.gotors.dev` / `panel.local`,
`journalctl --user -u panel-agent.service`, ESP32 UART log and WebSocket
frames, before/after):

```text

```

## Impact

- Command latency (instant WebSocket push <100 ms; 60 s offline queue):
- Cloudflare Worker requests/day and CPU GB-s/day (100k / 13k daily limits):
- ESP32 thermal (WIFI_PS_MIN_MODEM, 15 dBm TX, 160 MHz CPU, one WebSocket):
- Security (session cookie, device token, SIRI token, exposed LAN surface):
- Deploy: `npx wrangler deploy` needed? ESP32 reflash (`hub-2.0-ws`) needed?
  Agent service restart?

## Risk / rollback

<!-- What can go wrong after deploy, and how to revert: Worker redeploy
     (`npx wrangler deploy`), reflash the previous firmware, or point
     PANEL_URL at the legacy panel_celular/ server. -->

## Checklist

- [ ] `npm test` / `npm run check`, `unittest`, `py_compile` and `bash -n` pass.
- [ ] `git diff --check` clean.
- [ ] No credentials or literal PINs in docs/code; no new personal paths
      without justification.
- [ ] Documentation updated if operational behavior changed; thermal settings
      and the zero-wake keepalive preserved if ESP32 firmware changed.
- [ ] Changes are committed on a feature branch, not directly on `main`; the
      PR is the only path to `main`.
