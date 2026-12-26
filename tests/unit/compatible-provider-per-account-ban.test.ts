/**
 * aidev-n1tz — a per-account ToS ban relayed by a multi-account proxy must not
 * deactivate the whole compatible-provider connection.
 *
 * Reproduction of the incident (2026-12-25 14:15:07Z): one Google account
 * inside CLIProxyAPI returned 403 "This service has been disabled in this
 * account for violation of Terms of Service" (account_deactivated). OmniRoute
 * classified the single per-account 403 as a node-level failure and set the
 * WHOLE multi-account proxy connection (openai-compatible-chat node, prefix
 * cpa) to is_active=0 / test_status=banned, killing every cpa/* model although
 * the proxy's other accounts were fine.
 *
 * Scoping is operator-opted-in: only a connection whose
 * providerSpecificData.multiAccountProxy is true gets the per-account model
 * scoping. A direct single-account compatible endpoint keeps the existing
 * whole-connection deactivation — intentional upstream bans are not bypassed,
 * and a direct endpoint whose own account is disabled IS a connection-level
 * failure.
 *
 * Layers pinned here:
 * 1. classifyProviderError() still yields ACCOUNT_DEACTIVATED for the ToS-ban
 *    body on a compatible provider (the branch must be REACHED, not skipped).
 * 2. markAccountUnavailable() on a FLAGGED multi-account proxy connection
 *    scopes the failure to the failing model: the connection stays active
 *    (no terminal status, no cooldown, no auto-disable even with
 *    autoDisableBannedAccounts ON), the failing model is locked out, a
 *    sibling model stays routable, effective cooldown is rateLimit (~2min).
 * 3. A direct compatible-provider connection WITHOUT the flag still
 *    deactivates on ACCOUNT_DEACTIVATED (intentional ban preserved).
 * 4. A genuine connection-level auth failure (proxy-wide 401 invalid key)
 *    still deactivates the node (terminal "expired").
 * 5. The chatCore classification leaf handleProxyRelayedAccountDeactivated()
 *    keeps the connection active, locks only the failing model.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-cpa-ban-"));
process.env.DATA_DIR = TEST_DATA_DIR;

const core = await import("../../src/lib/db/core.ts");
const settingsDb = await import("../../src/lib/db/settings.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const auth = await import("../../src/sse/services/auth.ts");
const accountFallback = await import("../../open-sse/services/accountFallback.ts");
const { classifyProviderError, PROVIDER_ERROR_TYPES } =
  await import("../../open-sse/services/errorClassifier.ts");
const { handleProxyRelayedAccountDeactivated, isMultiAccountProxyConnection } =
  await import("../../open-sse/handlers/chatCore/accountDeactivatedFailure.ts");

// Shape of the incident node: a dynamic compatible-provider chat node.
const CPA_PROVIDER = "openai-compatible-chat-b524a192";
const TOS_BAN_BODY =
  "This service has been disabled in this account for violation of Terms of Service. Please submit an appeal";

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function resetStorage() {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
}

async function seedCpaProxyConnection(overrides: Record<string, unknown> = {}) {
  return providersDb.createProviderConnection({
    provider: CPA_PROVIDER,
    authType: "apikey",
    name: "CLIProxyAPI @ Homelab (test)",
    apiKey: "cpa-proxy-key", // pragma: allowlist secret
    isActive: true,
    testStatus: "active",
    providerSpecificData: { multiAccountProxy: true, ...overrides },
  });
}

async function seedDirectCompatibleConnection() {
  // A direct single-account compatible endpoint — NOT flagged as a proxy.
  return providersDb.createProviderConnection({
    provider: "openai-compatible-chat-direct1",
    authType: "apikey",
    name: "direct compatible endpoint (test)",
    apiKey: "direct-compatible-key", // pragma: allowlist secret
    isActive: true,
    testStatus: "active",
  });
}

test("classifier pin: the ToS-ban 403 still classifies ACCOUNT_DEACTIVATED on a compatible provider", () => {
  assert.equal(
    classifyProviderError(403, TOS_BAN_BODY, CPA_PROVIDER),
    PROVIDER_ERROR_TYPES.ACCOUNT_DEACTIVATED
  );
  assert.equal(isMultiAccountProxyConnection(CPA_PROVIDER, { multiAccountProxy: true }), true);
  assert.equal(
    isMultiAccountProxyConnection("openai", {}),
    false,
    "built-in providers stay terminal"
  );
  assert.equal(
    isMultiAccountProxyConnection(CPA_PROVIDER, {}),
    false,
    "unflagged compatible provider is not treated as multiplexed"
  );
});

test("flagged multi-account proxy: per-account ToS ban 403 does NOT deactivate the connection", async () => {
  await resetStorage();
  // Incident conditions: auto-disable ON (the setting that flipped is_active=0).
  await settingsDb.updateSettings({ autoDisableBannedAccounts: true });
  const conn = await seedCpaProxyConnection();
  const connId = String((conn as { id: string }).id);

  const result = await auth.markAccountUnavailable(
    connId,
    403,
    TOS_BAN_BODY,
    CPA_PROVIDER,
    "gemini-3.1-flash-lite"
  );
  assert.equal(result.shouldFallback, true);
  // aidev-n1tz cooldown proof: effective base cooldown is rateLimit (2min),
  // NOT the apikey profile's transientCooldown (3s) — that would re-probe the
  // banned account every few seconds.
  assert.ok(
    result.cooldownMs >= 100_000 && result.cooldownMs <= 130_000,
    `effective cooldown must be rateLimit (~2min), got ${result.cooldownMs}ms`
  );

  const after = await providersDb.getProviderConnectionById(connId);
  assert.equal(after.testStatus, "active", "connection must keep its active status");
  assert.equal(after.isActive, true, "is_active must stay 1 — no auto-disable");
  assert.ok(!after.rateLimitedUntil, "connection must not be cooled down");
  assert.equal(after.lastErrorType, "account_deactivated", "classification is still persisted");
  assert.equal(Number(after.errorCode), 403);

  // The failing model (routed to the banned Google account) is locked out...
  const bannedModelLockout = accountFallback.getModelLockoutInfo(
    CPA_PROVIDER,
    connId,
    "gemini-3.1-flash-lite"
  );
  assert.equal(bannedModelLockout?.reason, "account_deactivated");

  // ...but sibling models served by the proxy's other accounts stay routable.
  const siblingLockout = accountFallback.getModelLockoutInfo(
    CPA_PROVIDER,
    connId,
    "claude-opus-5-6"
  );
  assert.equal(siblingLockout, null);
});

test("direct compatible provider (unflagged): account-deactivated 403 still deactivates the node", async () => {
  await resetStorage();
  await settingsDb.updateSettings({ autoDisableBannedAccounts: true });
  const conn = await seedDirectCompatibleConnection();
  const connId = String((conn as { id: string }).id);

  const result = await auth.markAccountUnavailable(
    connId,
    403,
    TOS_BAN_BODY,
    "openai-compatible-chat-direct1",
    "some-model"
  );
  assert.equal(result.shouldFallback, true);

  const after = await providersDb.getProviderConnectionById(connId);
  assert.equal(after.testStatus, "banned", "direct compatible endpoint is terminally deactivated");
  assert.equal(after.isActive, false, "direct endpoint is_active flipped off");
  assert.equal(after.lastErrorType, "account_deactivated");
  assert.equal(Number(after.errorCode), 403);

  // No model lockout on the whole-connection path.
  assert.equal(
    accountFallback.getModelLockoutInfo("openai-compatible-chat-direct1", connId, "some-model"),
    null
  );
});

test("connection-level auth failure (proxy-wide 401) still deactivates the node", async () => {
  await resetStorage();
  await settingsDb.updateSettings({ autoDisableBannedAccounts: true });
  const conn = await seedCpaProxyConnection();
  const connId = String((conn as { id: string }).id);

  const result = await auth.markAccountUnavailable(
    connId,
    401,
    "Invalid API key provided",
    CPA_PROVIDER,
    "claude-opus-5-6"
  );
  assert.equal(result.shouldFallback, true);

  const after = await providersDb.getProviderConnectionById(connId);
  assert.equal(after.testStatus, "expired", "genuine proxy-wide 401 stays terminal (expired)");
  const lockout = accountFallback.getModelLockoutInfo(CPA_PROVIDER, connId, "claude-opus-5-6");
  assert.equal(lockout, null);
});

test("chatCore leaf: proxy-relayed account ban keeps the connection active, locks only the model", async () => {
  await resetStorage();
  const conn = await seedCpaProxyConnection();
  const connId = String((conn as { id: string }).id);

  await handleProxyRelayedAccountDeactivated({
    connectionId: connId,
    provider: CPA_PROVIDER,
    statusCode: 403,
    message: TOS_BAN_BODY,
    targetModel: "gemini-3.1-flash-lite",
    providerProfile: null,
    maxCooldownMs: 1_800_000,
  });

  const after = await providersDb.getProviderConnectionById(connId);
  assert.equal(after.testStatus, "active", "leaf is record-only — no terminal write");
  assert.equal(after.isActive, true, "leaf never flips is_active");
  assert.equal(after.lastErrorType, "account_deactivated");

  const bannedModelLockout = accountFallback.getModelLockoutInfo(
    CPA_PROVIDER,
    connId,
    "gemini-3.1-flash-lite"
  );
  assert.equal(bannedModelLockout?.reason, "account_deactivated");
  // leaf proof: model lockout window is rateLimit (~2min), not 3s.
  assert.ok(
    bannedModelLockout &&
      bannedModelLockout.remainingMs >= 100_000 &&
      bannedModelLockout.remainingMs <= 130_000,
    `leaf cooldown window must be ~rateLimit (~2min), got remainingMs=${bannedModelLockout?.remainingMs}`
  );
  assert.equal(
    accountFallback.getModelLockoutInfo(CPA_PROVIDER, connId, "devin/swe-2-1"),
    null,
    "sibling model stays routable"
  );
});
