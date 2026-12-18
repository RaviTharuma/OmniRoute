# W29 paired filtering replay regression (synthetic, offline)

Regression tests for the W29 paired raw/filtered replay checker. Everything
here is synthetic and offline: no gateway, account or credential operations.
This is not a live cache claim — byte savings are serialized client-side JSON
bytes and cache counters are correlated fixtures, not billed or upstream data.

## What it exercises

`replay_harness.py` factors the append-only replay and prefix assertion out
of `pre-ingestion.py` so tests exercise the real replay code path — not a
local reimplementation. It accepts optional mid-stream transforms modeling a
filter/compression engine that rewrites previously saved items.

`test_paired_filtering.py` builds paired synthetic chat histories that vary
**only** in one-time pre-ingestion filtering: the raw arm keeps 250 progress
lines in each of 8 tool results; the filtered arm drops them before saving,
keeping only the `RESULT W29-CHECK-<turn>` line. Assertions:

- The two arms differ in exactly the eight tool results, nothing else.
- Exact byte savings: raw 37,734 B → filtered 2,598 B, saving 35,136 B
  (93.11% of the serialized payload). Per-turn dropped payload is the 250
  progress lines plus one byte per newline re-escaped by JSON serialization.
- Exact answer retention: 8/8 when filtering keeps the required facts
  (RESULT lines); 6/8 when required facts are dropped — the regression case,
  scored through the harness's model surrogate.
- Mismatched model outputs (stale echo via the harness) lose exactly one
  exact answer each.
- Append-only client prefix invariant holds in both arms through the shared
  harness, and a mid-stream rewrite of a saved tool result is detected as a
  violation.
- `cache_usage.report_pair` / `report_usage` never credit reused upstream
  request IDs, `cached > input` conflicts, or missing native input counts.

## Run

```sh
python3 -B -m unittest test_paired_filtering -v
python3 -B test-cache-usage.py
python3 -B -m unittest test_cache_usage -v
```

All offline; no fixture contact with either gateway.

## Relationship to live measurements (2026-12-17, worker-w29.md)

These tests encode the regression lessons of the fresh-seed control run,
whose gateway-reported numbers were: raw cached/input 90,581/93,730;
filtered 49,391/50,288 (deltas −41,190/−43,442), share +1.5759pp, with
exact-answer retention 8/8 in both arms after reseeding. Those were
reported usage counts with unverified provenance — **not** native cache
proof and not billed savings. Nothing here changes that verdict: adoption
remains "don't" until the gateway owner provides correlated upstream
evidence through an approved isolated route (W31 owns the scorer, W70 owns
PRs).

## Conservative matched live candidate (18 Dec 2026)

`pre-ingestion.py ... gpt-luna paired` drops only the first 125 of 250
synthetic progress rows, preserving the final 125 rows and exact opaque
RESULT fact in every tool output. The offline matched fixture checks all
eight turns and rejects incorrect answers at turns 4, 5 and 7. The older
receipt recorded only pass/fail and not the seed or wrong text; the reason
for the model errors is not established. This candidate tests whether a
larger retained context helps, not a proven fix. Each new receipt prints
the synthetic seed for replay. Both arms must reach 8/8 and save bytes;
native attribution remains separate.
