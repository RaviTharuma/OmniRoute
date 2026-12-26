/**
 * chatCore leaf for PROVIDER_ERROR_TYPES.ACCOUNT_DEACTIVATED on a
 * compatible-provider connection (aidev-n1tz).
 *
 * A compatible-provider node (openai-compatible-* / anthropic-compatible-*)
 * is an operator-defined proxy that multiplexes MANY upstream vendor accounts
 * behind one connection credential (e.g. CLIProxyAPI). When the proxy relays a
 * vendor-side ToS ban — Google's 403 "This service has been disabled in this
 * account for violation of Terms of Service" — the banned entity is ONE
 * account INSIDE the proxy, not the proxy connection itself: the proxy keeps
 * serving the models backed by its other accounts, and typically disables the
 * offending account on its own. Terminal-deactivating the whole connection
 * (testStatus deactivated + isActive 0) killed every model on the node
 * (incident 2026-12-25: node 72e9eab6, prefix cpa).
 *
 * So on a compatible-provider connection the failure is scoped to the failing
 * MODEL (the identifiable routing unit for the banned account family): a
 * bounded model lockout plus a record-only lastError write, connection stays
 * active. A genuine connection-level auth failure (proxy-wide 401 →
 * UNAUTHORIZED → "expired") is NOT affected and still deactivates the node.
 *
 * Probe-origin failures already never reach terminal writes
 * (writeTerminalStatus origin gate); this leaf is record-only anyway.
 */
import { updateProviderConnection } from "@/lib/db/providers";
import { isCompatibleProviderConnectionId } from "@/shared/utils/compatibleProviderId";
import { sanitizeErrorMessage } from "../../utils/error.ts";
import { COOLDOWN_MS } from "../../config/constants.ts";
import { lockModel } from "../../services/accountFallback.ts";

/**
 * Cooldown for the model lockout. Deliberately bounded (not the 1-year
 * `permanent` cooldown the connection-level ACCOUNT_DEACTIVATED path implies):
 * the proxy rotates to its remaining accounts, and the lock re-arms on each
 * repeated failure if the model keeps resolving to banned accounts.
 */
export const PROXY_RELAYED_ACCOUNT_BAN_MODEL_COOLDOWN_MS = COOLDOWN_MS.rateLimit;

/**
 * True when `provider` is a compatible-provider connection id — the
 * operator-defined multi-account proxy nodes this scoping applies to.
 * Built-in providers (openai, anthropic, ollama-cloud, ...) return false and
 * keep the existing whole-connection ACCOUNT_DEACTIVATED semantics: for them
 * a deactivated-account body IS about the connection's own credential.
 */
export function isMultiAccountProxyProvider(provider: string | null | undefined): boolean {
  return isCompatibleProviderConnectionId(provider);
}

/**
 * Record a proxy-relayed account ban as a MODEL-scoped failure: lock the
 * failing model, persist lastErrorType account_deactivated for observability,
 * and leave the connection active for sibling models/accounts.
 */
export async function handleProxyRelayedAccountDeactivated(params: {
  connectionId: string;
  provider: string;
  statusCode: number;
  message: string;
  targetModel: string | null;
}): Promise<void> {
  const { connectionId, provider, statusCode, targetModel } = params;
  // Sanitize at the write, not only at the caller (docs/security/ERROR_SANITIZATION.md).
  const persistentMessage = sanitizeErrorMessage(params.message) || "Provider request failed";
  const nowIso = new Date().toISOString();

  if (targetModel) {
    lockModel(
      provider,
      connectionId,
      targetModel,
      "account_deactivated",
      PROXY_RELAYED_ACCOUNT_BAN_MODEL_COOLDOWN_MS
    );
  }

  await updateProviderConnection(connectionId, {
    lastErrorType: "account_deactivated",
    lastError: targetModel
      ? `Upstream account deactivated for ${targetModel} (multi-account proxy) — model excluded, connection stays active`
      : persistentMessage,
    lastErrorAt: nowIso,
    errorCode: statusCode,
  });
}
