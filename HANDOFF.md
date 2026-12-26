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

## Accomplished

- [OK] `src/sse/services/auth.ts`: `markAccountUnavailable` early branch — `ACCOUNT_DEACTIVATED` on a compatible-provider connection → record-only lastErrorType account_deactivated + model-scoped lockout (`recordModelLockoutFailure`, base cooldown `COOLDOWN_MS.rateLimit`, capped by `maxCooldownMs`); connection stays active; genuine proxy-wide 401 (UNAUTHORIZED) still → terminal "expired".
- [OK] `open-sse/handlers/chatCore/accountDeactivatedFailure.ts` (new leaf, mirrors `requestRejectedFailure.ts`): `handleProxyRelayedAccountDeactivated()` record-only + model lockout; `isMultiAccountProxyProvider()` gate used by chatCore ACCOUNT_DEACTIVATED branch.
- [OK] `tests/unit/compatible-provider-per-account-ban.test.ts` (new): 4 tests — classifier pin (ToS-ban 403 still ACCOUNT_DEACTIVATED), per-account ban does not deactivate connection (incl. cooldown == rateLimit proof ~2min), proxy-wide 401 still terminal "expired", chatCore leaf keeps connection active / locks only failing model / sibling model routable.
- [OK] Red/green against exact base: base fails test 2 (connection deactivated), fixed passes 4/4.
- [OK] Pinned suites 86/86 pass (auth-ollama-cloud-per-model-403-3027 incl. whole-key-403-still-terminal regression, auto-disable-banned, sse-auth, provider-test-account-deactivated, probe-production-path).
- [OK] `typecheck:core` exit 0; `lint` exit 0.

## CI head-causation finding (run 51873160170 on head 8dec44b4d8)

Four CI steps red; none head-caused — base 55ccad495c is byte-identical to head on every input these gates consume:

- **Docs Sync (Strict) 160375964667** — i18n drift on 14 pre-existing sources (CLAUDE.md, README.md, docs/*.md). None are files in this diff. `git diff 55ccad495c HEAD -- docs/ CLAUDE.md README.md` = empty → pre-existing base drift.
- **Lint / npm run audit:deps 160375964632** — `npm audit --audit-level=critical` reports advisories in lockfile deps (@azure/msal-node, @hono/node-server, @openai/codex-security, @opencode-ai/sdk, minimatch, axios, …). `git diff 55ccad495c HEAD -- package.json package-lock.json` = empty → pre-existing base advisory state.
- **Quality Gates (Extended) / OSV vuln-ratchet 160375964628** — `check:vuln-ratchet -- --ratchet`: 168 vulnerabilities > baseline 27 (OSV advisory DB drift). Lockfile unchanged → pre-existing on base.
- **Unit Tests (2/8) 160375965033** — `tests/unit/perplexity-web-stream-error-boundary.test.ts` fails: "Perplexity stream failures preserve protocol semantics in an isolated full pipeline" with four stream-finalization subtests failing. **Deterministic pre-existing on base — NOT flaky.** Real A/B evidence (Hermes, isolated checkouts, Node 26.11.1, installed deps): base 55ccad495c **exit 1** and candidate 8dec44b4d8 **exit 1** with the **same four subtests** (thrown-failures prefix, partial-content preservation, same-packet prefix across readiness handoffs, delayed success hook). Candidate side independently reproduced in this worktree: exit 1, same four subtests (`node --import tsx/esm --test tests/unit/perplexity-web-stream-error-boundary.test.ts`). The fixture imports chatCore and this patch modifies chatCore — so "unrelated code" is NOT claimed; the identical base/candidate failure signature is the evidence this is not head-caused. An earlier session summary wrongly said "all unit test shards green" and labeled this "flaky" — both statements are corrected here.

**Head-caused regressions: none.** No gate weakened. Docs/audit/vuln-ratchet inputs are byte-identical on base; the Perplexity boundary failure is A/B-identical on base and head.

## Accomplished (delivery complete)

- [OK] Commit `8dec44b4d8` on `fix/per-account-ban-isolation`, pushed to RaviTharuma/OmniRoute.
- [OK] Fork PR #5 referencing aidev-n1tz: https://github.com/RaviTharuma/OmniRoute/pull/5 (head 8dec44b4d8, base main, OPEN; no force-push, no upstream PR).
- [OK] Beads evidence comment posted to aidev-n1tz (changes, tests, PR link, not-verified items).
- [OK] New regression tests 4/4 pass in CI run 51873160170 shard 6/8 (job 160375965128, success): classifier pin / per-account ban does not deactivate / chatCore model-scoped lockout / proxy-wide 401 still terminal.
- [OK] Red/green vs exact base: base fails test 2, fixed passes 4/4. Pinned suites 86/86. typecheck:core exit 0; lint exit 0. Pre-commit gates green.
- [OK] Scratch `_artifacts/` removed; worktree clean (only untracked .task-prompt.md remains).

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
