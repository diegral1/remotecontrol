---
name: Research / optimization
about: Analyze latency, Redis/Vercel quota or performance and propose evidence-based improvements
title: "[Research]: "
labels: research, optimization, triage
---

## Context

<!-- What is to be investigated. E.g.: Redis quota exhaustion, command latency. -->

- Component / layer under study: [ ] `web/`  [ ] Upstash/Vercel  [ ] `esp32_hub/`  [ ] `panel_pc/`
- Measurable symptom (e.g.: "Upstash quota exhausted in 1.5 days"):
- Commit / deployment since which it has been observed:

## Research question

<!-- One concrete sentence the investigation must answer with data. -->

## Baseline evidence (before)

<!-- Real measurements of the current state: commands, counters, logs, perf. -->

| Metric | Current value | How measured |
|---|---|---|
| | | |

```text
<!-- Vercel function logs, Upstash command counters, journalctl, top, /proc,
     curl -w time_total, ESP32 UART log ... -->

```

## Hypotheses

<!-- Candidate causes, ordered by probability. Point to a file/function. -->

1.
2.
3.

## Constraints (do not break)

- The HTTP contract and state JSON (`docs/AGENT_CONTEXT.md` §2) are sacred.
- `AGENTS.md` rules 1–11: user service, no sudo from the agent, no forks in
  the hot path, separate credentials, command idempotency.
- Budget: Upstash Free Tier 500k commands/month and Vercel Hobby GB-hours;
  never tight-loop Redis from a serverless function (ADR-017). Current
  cadences: `cmdPopWait` ≥10 s, browser status waits 2.5 s, hub command poll
  10 s with `wait=0`, status upload on 30 s heartbeat/state transition.
- Do not shorten the 45 s cloud freshness window without rechecking quota.

## Proposed optimization

<!-- Concrete changes, per file. Prioritize highest impact and lowest risk. -->

1.
2.
3.

## Expected impact and "after" measurement

| Metric | Before | After | Δ | How verified |
|---|---|---|---|---|

## Acceptance criteria

- [ ] Hypothesis confirmed or rejected with data (not assumptions).
- [ ] Before/after table filled in; the change does not degrade features.
- [ ] `npm test` / `npm run check`, `py_compile` / `bash -n` pass and the panel
      still responds.
- [ ] New findings or decisions documented in `docs/DECISIONS.md`.

## Risk / rollback

<!-- Especially important: how to revert a Vercel deployment or ESP32 flash
     if the change increases quota usage or breaks command delivery. -->
