---
name: Bug report
about: Report incorrect behavior of the cloud panel, the ESP32 hub, the PC agent or the queue
title: "[Bug]: "
labels: bug, triage
---

## Context

<!-- Where does it happen? Vercel API/UI, ESP32 hub, PC agent, Redis queue, deploy? -->

- Affected component: [ ] `web/` (Vercel/API)  [ ] `esp32_hub/`  [ ] `panel_pc/`  [ ] legacy `panel_celular/`
- Deployed commit / Vercel deployment:
- Did it start after a change, redeploy or reflash? When?

## Steps to reproduce

1.
2.
3.

## Expected behavior

## Observed behavior (evidence)

<!-- Paste logs, journalctl output, ESP32 UART log, screenshots or curl responses. -->

```text

```

## Environment

- Side: [ ] cloud (`remote.gotors.dev`)  [ ] ESP32 LAN (`panel.local`)  [ ] PC agent  [ ] both
- Which store is active (`store` field in `/api/status`): [ ] upstash  [ ] memory
- Node / Python / ESP-IDF version:
- Service status (if applicable):
  - `systemctl --user status panel-agent.service`
- Tailscale active (legacy fallback only): [ ] yes [ ] no

## Impact

- Does it affect status, commands, shutdown/WoL, TV IR, only the UI, or login?
- How often does it happen?
- Is there a risk of losing remote control of the PC?
- Does it increase Redis command usage or Vercel function time (quota risk)?

## Acceptance criteria

- [ ] The issue reproduces deterministically (or its intermittency is documented).
- [ ] The root cause is identified in a specific file/line.
- [ ] A verification exists that passes with the fix and fails without it.
- [ ] The HTTP contract (`docs/AGENT_CONTEXT.md` §2) is still intact.

## Proposal (optional)

<!-- If you already have an idea for the fix, describe it and note the risk/rollback. -->
