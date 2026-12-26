format: toon
spec: "https://github.com/toon-format/spec"
version: "4.4"

## Goal

Durable root-cause fix for aidev-n1tz (P1, OPEN): a per-account ToS ban relayed by a multi-account proxy (CLIProxyAPI) must not deactivate the whole compatible-provider connection (incident 2026-12-25 14:15:07Z: one Google account 403 account_deactivated flipped node 72e9eab6 prefix cpa to is_active=0/test_status=banned, killing every cpa/* model).

## Discoveries

- kill path 1 (the incident path): `src/sse/services/auth.ts` `markAccountUnavailable()` → `checkFallbackError` classifies ACCOUNT_DEACTIVATED (1-year "permanent" cooldown) → `resolveTerminalConnectionStatus()` → terminal "banned"/"deactivated" + `maybeAutoDisableBannedAccount()` flips is_active=0 — whole connection dies for one account's ban.
- kill path 2: `open-sse/handlers/chatCore.ts` `applyProviderFailureClassification()` ACCOUNT_DEACTIVATED branch → `writeTerminalStatus(testStatus: deactivated, isActive: false)`.
- classification itself (`classifyProviderError`, `isAccountDeactivated`) is correct and must stay — the ToS-ban body classifies ACCOUNT_DEACTIVATED; what was wrong was scoping that verdict to the connection instead of the offending account/model.
- compatible-provider connections are dynamic IDs matching `openai-compatible-chat-* | responses-* | anthropic-compatible-* | anthropic-compatible-cc-*` (`src/shared/utils/compatibleProviderId.ts` `isCompatibleProviderConnectionId`). A dynamic compatible-provider id is categorized `apikey` by `getRuntimeProviderProfile` → `profile.baseCooldownMs` = `PROVIDER_PROFILES.apikey.transientCooldown` = 3s — must NOT be used as the ban-model cooldown base (re-probes every 3s); `COOLDOWN_MS.rateLimit` (2min) is explicit.

## Discoveries (narrowing)

- **ID pattern alone is NOT a safe gate.** Probing the narrowed fix at a direct single-account compatible endpoint whose own account was deactivated showed `is_active=true` stayed — an intentional ban was being suppressed because every compatible-provider ID shape matched. A compatible-provider id pattern alone cannot distinguish a multiplexed proxy from a direct endpoint.
- **Opt-in flag required:** scoping applies only when `providerSpecificData.multiAccountProxy === true` on the connection; an unflagged direct compatible endpoint keeps whole-connection deactivation (intentional upstream bans preserved). No such marker existed anywhere in the repo — it's a new operator opt-in on the connection.

## Accomplished

- [OK] Narrowed fix committed at `e8eef1d04d` and pushed to PR #5 head:
  - `src/sse/services/auth.ts`: `markAccountUnavailable` early branch — `ACCOUNT_DEACTIVATED` on an operator-flagged multi-account proxy connection → record-only lastErrorType account_deactivated + model-scoped lockout (`recordModelLockoutFailure`, base cooldown `COOLDOWN_MS.rateLimit`, capped by `maxCooldownMs`); connection stays active; genuine proxy-wide 401 (UNAUTHORIZED) still → terminal "expired"; direct unflagged compatible endpoint → terminal banned.
  - `open-sse/handlers/chatCore/accountDeactivatedFailure.ts` (new leaf, mirrors `requestRejectedFailure.ts`): `handleProxyRelayedAccountDeactivated()` record-only + model lockout; `isMultiAccountProxyConnection()` gate used by chatCore ACCOUNT_DEACTIVATED branch.
  - `src/shared/utils/compatibleProviderId.ts`: new `isMultiAccountProxyConnection(provider, providerSpecificData)` — requires BOTH dynamic compatible-provider ID shape AND `providerSpecificData.multiAccountProxy === true`.
  - `tests/unit/compatible-provider-per-account-ban.test.ts` (new): 5 tests — classifier pin (ToS-ban 403 still ACCOUNT_DEACTIVATED), flagged proxy per-account ban does not deactivate (incl. cooldown == rateLimit proof ~2min), direct unflagged endpoint still deactivates (intentional ban preserved), proxy-wide 401 still terminal "expired", chatCore leaf keeps connection active / locks only failing model / sibling model routable. **All 5 pass.**
- [OK] Red/green against exact base: base whole-connection deactivates for the flagged proxy (negative control at `55ccad495c` confirmed, isolated worktree removed), fixed passes 5/5 for the flagged proxy AND correctly deactivates the direct endpoint.
- [OK] Pinned suites 86/86 pass (auth-ollama-cloud-per-model-403-3027 incl. whole-key-403-still-terminal regression, auto-disable-banned, sse-auth, provider-test-account-deactivated, probe-production-path).
- [OK] `typecheck:core` exit 0; `lint` exit 0; `check-api-typecheck` OK (248 pre-existing errors, no regressions — fixed a NEW head-caused TS2304/TS2552 regression in chatCore.ts where `effectiveProviderProfile`/`mlSettings` were undefined; resolved by importing resolveModelLockoutSettings and passing null profile + mlSettings.maxCooldownMs); pre-commit gates green; commit `e8eef1d04d` pushed to `fix/per-account-ban-isolation` → PR #5 head.

## PENDING

- [ ] Full `npm run test:unit` suite never observed green (exit 124 on two warmupScheduler Redis fixture workers since 2026-12-25 23:53 UTC — environmental, not head-caused; warmupScheduler tests ran GREEN in CI Unit Tests shard 8/8 on the exact head).
- [ ] Beads evidence comment on aidev-n1tz: changes, tests run with exit codes, PR link, what was NOT verified.
- [ ] Exact-head independent Opus review: all routes blocked from this seat (OpenRouter key limit, omniroute MCP scope, codex/CPA reconnect drops, child claude silent fallback detected twice, claude-opus 429 until ~04:02 UTC); the ~04:10 UTC probe returned PONG but the Opus review output was cut by a 429 mid-stream (reset ~1h40m) — re-attempt when quota returns.
- [ ] CI head check on `e8eef1d04d` — previous head had 5 pre-existing red steps (i18n drift, npm audit advisories, vuln-ratchet 168>27, Perplexity boundary x2). Verify no NEW red step on the narrowed fix.

## Independent review (exact head 8dec44b4d8) — evidence and route blockers

Reviewer route attempts, in order:

- OpenRouter-vira (`anthropic/claude-opus-5.6`): **blocked** — API key hit a hard per-key spend limit ($0.02 of $0.01, does not reset).
- OmniRoute gateway MCP (`omniroute_route_request`): **blocked** — session lacks `execute:completions` scope.
- codex (different harness) via direct CLIProxyAPI `cpa-coding` (Opus coding preset): **3 attempts, all interrupted** by gateway reconnect drops on long turns (~1.3–1.7M tokens each). A resumed session produced "VERDICT: ACCEPT / FINDINGS: none" but explicitly stated it had no verification left after compaction and _inferred_ the verdict — **rejected as evidence** (an unverified inferred ACCEPT is not an acceptance).
- `claude -p --model claude-opus-5-6` / `claude-opus-5-5`: **blocked** — 429 rate limit / all targets skipped, reset ~04:02 UTC (timed retry pending).

**Achieved review** (separate fresh instance, no context inheritance, read-only): self-identified **claude-sonnet-4.5** (below the requested Opus class — class gap recorded). **VERDICT: ACCEPT, FINDINGS: none**, with each requirement verified against code with line citations (branch gating, 401 fall-through, built-in provider rejection via the ID regex, cooldown precedence via `getModelLockBaseCooldown` fallbackCooldownMs-first, no earlier branch interception). Its RISKS were then verified in code by this session:

- `exactCooldownMs` spread risk — moot: `modelLockoutOptions` is `{ maxCooldownMs }` only (auth.ts:2893); the branch spread cannot carry an exact cooldown.
- Dual lock-key risk — moot: `getModelLockKey` builds `canonicalProvider:connectionId:lockModel` with **no reason/status in the key** (accountFallback.ts:646-662), so the auth path (`recordModelLockoutFailure`) and the chatCore leaf (`lockModel`) write the SAME key; `lockModel`'s preserve-longer logic prevents a chatCore re-lock from downgrading a longer auth-path lock.
- Classifier edge — **accepted tradeoff, documented**: a proxy-wide failure whose _body_ matches `isAccountDeactivated` on a compatible provider is model-scoped instead of terminal. Genuine proxy auth failures are 401-shaped (→ terminal "expired"); degradation is graceful (per-model locks, connection observable via lastErrorType account_deactivated).
- Cooldown values — confirmed: `COOLDOWN_MS.rateLimit` = 120000 (errorConfig.ts), default `maxCooldownMs` = 1,800,000 (modelLockoutSettings.ts).

warmupScheduler: its tests ran GREEN in CI Unit Tests shard 8/8 (job 160375964993, success) on the exact head — the local exit-124 hang (two Redis fixture workers since 2026-12-25 23:53 UTC) is environmental, not head-caused; not locally A/B'd.

## Round 2 (current head ad20325e0b, 2026-12-26 ~02:45 UTC)

### CI on the CURRENT head (run 51883032102 + fast-path 51883032133) — 5 red, all pre-existing signatures re-verified

- Docs Sync (Strict, 160407486537): same 14-source i18n drift (CLAUDE.md/README.md/docs/*) — unchanged inputs.
- Lint (160407486601): same `npm audit --audit-level=critical` lockfile advisories — lockfile unchanged since base.
- Quality Gates (160407486562): vuln-ratchet 168 vulnerabilities > baseline 27 — same as previous run.
- Unit Tests 2/8 (160407486807) AND fast-path 2/4 (160407983609): both fail the SAME `perplexity-web-stream-error-boundary.test.ts` with the same four stream-finalization subtests ("isolated Perplexity fixture failed (signal=none)") — the A/B-proven pre-existing failure.
- New regression tests: 4/4 pass in the current run (Unit Tests 3/8, job 160407486824). Build, E2E (9/9), Security, Integration, PR Test Policy, all other unit shards: green.
- Head-caused regressions on the current head: none. (Base-vs-head A/B evidence remains scoped to the code head 8dec44b4d8; ad20325e0b is docs-only — code diff byte-identical.)

### Second independent review attempt (`claude -p --model claude-code-opus --allowedTools Read`, bounded, read-only, on ad20325e0b)

- **Silent fallback DETECTED and rejected as the Opus review**: the child SDK logs `[claude-code:unrecognized_model] {"model":"claude-code-opus","query_source":"sdk"}` and the reviewer self-identified as **claude-sonnet-4.5** — same class gap. The launcher model string is not addressable by the child `claude -p` SDK; a PONG through this route does NOT prove Opus served it.
- Content (second fresh sonnet-4.5 instance, again substantive): **VERDICT: ACCEPT**, 2 low-severity findings + risks. Dispositions:
  - Finding 1 (no-model divergence auth.ts vs leaf): unreachable from chatCore — `targetModel` is a required `string` (chatCore.ts:2699); auth.ts keeps documented legacy behavior when model is null. Informational.
  - Finding 2 (leaf flat 2min lock, no escalation): deliberate (leaf comment: re-arms on repeat); flat 2min can never exceed the cap; the incident path (auth.ts) fully complies with escalation + maxCooldownMs cap. **Accepted deviation, documented.**
  - Risk "side-channel auto-disable on lastErrorType account_deactivated": **VERIFIED CLEARED** — `autoDisabledRevalidation.ts` only sweeps already-inactive connections (getProviderConnections({ isActive: false })) and `isRetestHeldBack` explicitly refuses BAN_ERROR_TYPE; `credentialHealth/cache.ts` INVALID_CREDENTIAL_DIAGNOSES gates combo dispatch on cached probe diagnoses (default-off flag), not on the record-only lastErrorType write. No consumer flips an active connection off from lastErrorType account_deactivated.
  - Risk "lock-key split": reviewer's claim that recordModelLockoutFailure's key "includes status" is incorrect — the key string is `canonicalProvider:connectionId:lockModel` (status/reason only transform lockModel for not_found/404); both paths share the key (verified, see round 1).
  - Risk "passthrough-models interception": only with operator-configured passthroughModels on the node; outcome stays model-scoped non-terminal (no recurrence); observability label could differ — noted, not a defect.

### Remaining blocker (acceptance)

- **Opus-class independent review**: every route from this seat is currently blocked — OpenRouter key hard limit; omniroute MCP scope; codex/CPA reconnect drops (3×); child SDK cannot address the launcher model (silent fallback detected twice); explicit `claude-opus-5-6`/`claude-opus-5-5` 429 until ~04:02 UTC. A timed probe fires at ~04:10 UTC (background task); on PONG the bounded Read-only Opus review runs on the current SHA with serving-model verification (self-identification + absence of the unrecognized_model line).
- Until then, acceptance rests on: two substantive independent sonnet-4.5 reviews (both ACCEPT), all reviewer findings/risks verified or dispositioned in code, red/green A/B, pinned suites 86/86, CI green except pre-existing failures.

## Open decisions

- Cooldown base for banned model lockout: explicit `COOLDOWN_MS.rateLimit` (2min) instead of `profile.baseCooldownMs` (3s apikey transientCooldown) — pinned by test cooldown assertion.
- chatCore path: compatible-provider gate first in ACCOUNT_DEACTIVATED branch (before the extra-keys/terminal sub-branches).

## Gotchas

- Two unrelated warmupScheduler Redis fixture workers hung since 2026-12-25 23:53 UTC; the full unit suite exits 124 on them in isolation — not caused by this change; do not hold the PR for the full suite.
- `_artifacts/` is gitignored scratch; delete after commit.

## Relevant files

- src/sse/services/auth.ts — root-cause fix (markAccountUnavailable proxy branch)
- open-sse/handlers/chatCore/accountDeactivatedFailure.ts — new chatCore leaf
- open-sse/handlers/chatCore.ts — ACCOUNT_DEACTIVATED branch gate + import
- tests/unit/compatible-provider-per-account-ban.test.ts — new regression tests
