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

## PENDING

- [ ] Full `npm run test:unit` suite was launched (background PID, task btaav4exm) — it reproduces exit 124 on two warmupScheduler Redis fixture workers (known, unrelated to this change, in isolation); do not wait indefinitely / do not block on it.
- [ ] Commit on branch `fix/per-account-ban-isolation`, push to RaviTharuma/OmniRoute, open fork PR referencing aidev-n1tz (no force-push, no upstream PR).
- [ ] Beads evidence comment on aidev-n1tz: changes, tests run with exit codes, PR link, what was NOT verified.
- [ ] Tear down scratch `_artifacts/base` after commit.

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
