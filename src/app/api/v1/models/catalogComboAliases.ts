import { getModelInfoCore, parseModel } from "@omniroute/open-sse/services/model";

import { implicitPinAllowlist } from "@/lib/combos/steps";
import { getComboPreflightModelInfo } from "@/sse/handlers/chat/comboPreflightModelInfo";
import { getCombinedModelAliases } from "@/sse/services/model";

import type { ComboCatalogTarget } from "./catalogHelpers";

export function getComboAliasConnectionIds(
  target: ComboCatalogTarget,
  eligibleConnectionIds: string[] = []
): string[] {
  const allowlist = implicitPinAllowlist(target.connectionId, target.allowedConnectionIds);
  const selected = allowlist?.length
    ? eligibleConnectionIds.filter((id) => allowlist.includes(id))
    : eligibleConnectionIds;
  // A conflicting or stale pin fails closed; eligible allowlist siblings can receive fallback.
  return target.connectionId && !selected.includes(target.connectionId) ? [] : selected;
}

export async function getExactComboAliasTargets(targets: ComboCatalogTarget[]) {
  const aliases = new Set<string>();
  for (const { provider, providerId, modelStr } of targets) {
    if (!providerId && provider === "unknown" && modelStr && !/[/*?]/.test(modelStr)) {
      aliases.add(modelStr);
    }
  }

  const resolved = new Map<string, { providerId: string; modelId: string }>();
  if (aliases.size === 0) return resolved;

  const modelAliases = await getCombinedModelAliases();
  await Promise.all(
    [...aliases].map(async (alias) => {
      const target = Object.hasOwn(modelAliases, alias) ? modelAliases[alias] : null;
      if (typeof target !== "string" || target.indexOf("/") <= 0) return;
      if (parseModel(alias).model !== alias) return;

      try {
        // A stored, qualified alias must agree with chat preflight. A folded
        // effort selector or any inferred target is not evidence for adjustable tiers.
        const exact = await getModelInfoCore(alias, { [alias]: target });
        const preflight = await getComboPreflightModelInfo(alias);
        if (
          exact.provider &&
          exact.provider !== "unknown" &&
          exact.model &&
          preflight?.provider === exact.provider &&
          preflight.model === exact.model &&
          !preflight.resolvedThinkingEffort &&
          !preflight.wildcardPattern
        ) {
          resolved.set(alias, { providerId: exact.provider, modelId: exact.model });
        }
      } catch {
        // Keep the leaf unknown when its runtime metadata cannot be resolved.
      }
    })
  );
  return resolved;
}
