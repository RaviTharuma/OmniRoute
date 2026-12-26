/**
 * chatCore leaf for PROVIDER_ERROR_TYPES.ACCOUNT_DEACTIVATED on an
 * operator-flagged multi-account proxy connection (aidev-n1tz).
 *
 * A multi-account proxy (CLIProxyAPI) multiplexes MANY upstream vendor
 * accounts behind one compatible-provider connection credential. When it
 * relays a vendor ToS ban — Google's 403 "This service has been disabled in
 * this account for violation of Terms of Service" — the banned entity is ONE
 * account INSIDE the proxy, not the proxy connection itself: the proxy keeps
 * serving the models backed by its other accounts. Terminal-deactivating the
 * whole connection (testStatus deactivated + isActive 0) killed every model
 * on it (incident 2026-12-25: node 72e9eab6, prefix cpa).
 *
 * So the failure is scoped to the failing MODEL (the identifiable routing
 * unit for the banned account family): an escalating, operator-capped model
 * lockout plus a record-only lastError write, connection stays active.
 *
 * The scoping ONLY applies when the operator has explicitly marked the
 * connection as multiplexing (`providerSpecificData.multiAccountProxy ===
 * true`). A direct single-account compatible endpoint keeps the existing
 * whole-connection deactivation — intentional upstream bans are not bypassed,
 * and a direct endpoint whose own account is disabled IS a connection-level
 * failure. A genuine connection-level auth failure (proxy-wide 401 →
 * UNAUTHORIZED → "expired") is not ACCOUNT_DEACTIVATED and still deactivates
 * the node.
 *
 * ChatCore gates the call with isMultiAccountProxyConnection(); this leaf is
 * a pure record-only action and never flips isActive or writes a terminal
 * status (probe-origin failures are isolated by writeTerminalStatus's origin
 * gate anyway).
 */
import { updateProviderConnection } from "@/lib/db/providers";
import { sanitizeErrorMessage } from "../../utils/error.ts";
import { COOLDOWN_MS } from "../../config/constants.ts";
import { isMultiAccountProxyConnection } from "@/shared/utils/compatibleProviderId";

export { isMultiAccountProxyConnection };
import { recordModelLockoutFailure, type ProviderProfile } from "../../services/accountFallback.ts";

export const PROXY_RELAYED_ACCOUNT_BAN_MODEL_COOLDOWN_MS = COOLDOWN_MS.rateLimit;

export interface ProxyRelayedAccountDeactivatedParams {
  connectionId: string;
  provider: string;
  statusCode: number;
  message: string;
  targetModel: string | null;
  providerProfile: ProviderProfile | null;
  maxCooldownMs: number | null;
}

/**
 * Record a proxy-relayed account ban as a MODEL-scoped failure: an escalating
 * model lockout (base rateLimit ~2min, capped by maxCooldownMs) plus a
 * record-only lastErrorType account_deactivated, connection stays active.
 */
export async function handleProxyRelayedAccountDeactivated(
  params: ProxyRelayedAccountDeactivatedParams
): Promise<void> {
  const { connectionId, provider, statusCode, targetModel, providerProfile, maxCooldownMs } =
    params;
  // Sanitize at the write, not only at the caller (docs/security/ERROR_SANITIZATION.md).
  const persistentMessage = sanitizeErrorMessage(params.message) || "Provider request failed";
  const nowIso = new Date().toISOString();

  if (targetModel) {
    const lockout = recordModelLockoutFailure(
      provider,
      connectionId,
      targetModel,
      "account_deactivated",
      statusCode,
      PROXY_RELAYED_ACCOUNT_BAN_MODEL_COOLDOWN_MS,
      providerProfile,
      { maxCooldownMs }
    );
    logModelLockout(provider, targetModel, statusCode, lockout.cooldownMs);
  }

  await updateProviderConnection(connectionId, {
    lastErrorType: "account_deactivated",
    lastError: targetModel
      ? `Upstream account deactivated for ${targetModel} (multi-account proxy) — model excluded, connection stays active`
      : persistentMessage,
    lastErrorAt: nowIso,
    errorCode: statusCode,
  }).catch(() => {});
}

function logModelLockout(
  provider: string,
  model: string | null,
  statusCode: number,
  cooldownMs: number
): void {
  if (!model) return;
  console.info(
    `Model-only lockout for ${provider}:${model} — ${statusCode} account_deactivated ${Math.ceil(cooldownMs / 1000)}s (multi-account proxy, connection stays active)`
  );
}
