---
name: Feature / enhancement
about: Propose a new capability or improve an existing one without breaking the contract
title: "[Feature]: "
labels: enhancement, triage
---

## Context

<!-- What problem does it solve? What are today's limitations of the panel? -->

- Component(s) involved: [ ] `web/`  [ ] `esp32_hub/`  [ ] `panel_pc/`  [ ] UI
- Is there anything similar already in the repo?

## Motivation

<!-- A concrete use case. E.g.: "I want to see X without opening the PC". -->

## Proposal

<!-- High-level design: new endpoints/fields/commands, UI changes, relay changes, etc. -->

## Contract compatibility

- [ ] Does not change names of existing endpoints, JSON fields or commands.
      (If it does, explain the migration plan under "Impact".)
- [ ] Follows the rules in `../AGENTS.md` (user service, no sudo from the
      agent, no forks in the hot path, separate credentials, idempotency).
- [ ] Does not add a tight Redis loop or long-lived serverless poll (ADR-017).
- [ ] Does it require a new decision in `docs/DECISIONS.md`? Justify.

## Alternatives considered

<!-- What was rejected and why (so a future agent does not retry it). -->

## Impact

- Performance: does it add forks, polling or traffic? How much?
- Redis/Vercel budget: expected commands/day and function duration change.
- Security: new endpoint, token or exposed surface (LAN or public)?

## Acceptance criteria

- [ ] Implemented on a feature branch and delivered through a PR (never a
      direct commit to `main`).
- [ ] `cd web && npm test && npm run check`, `py_compile` / `bash -n` pass.
- [ ] Manual verification documented (curl against the cloud/LAN hub,
      `journalctl`, ESP32 UART log, screenshot).
- [ ] `docs/DECISIONS.md` updated if applicable.

## Risk / rollback

<!-- Explain how to revert: Vercel redeploy, ESP32 reflash, or point PANEL_URL
     at the legacy panel_celular/ server. -->
