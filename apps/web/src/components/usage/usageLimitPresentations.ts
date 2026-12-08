import type { EnvironmentId, ServerProvider, UsageProviderKind } from "@t3tools/contracts";
import type { LimitPresentations } from "@t3tools/shared/usageLimits";

import { PROVIDER_PRESENTATION } from "./usageProviders";

/** The environments and providers Usage → Limits reads; `null` selects every environment. */
export function selectLimitPresentations(
  presentations: LimitPresentations,
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null,
  hiddenProviders: Iterable<UsageProviderKind>,
): LimitPresentations {
  const hiddenDrivers = new Set<ServerProvider["driver"]>(
    [...hiddenProviders].map((provider) => PROVIDER_PRESENTATION[provider].driverKind),
  );
  const isVisible = (driver: ServerProvider["driver"]) => !hiddenDrivers.has(driver);
  return new Map(
    [...presentations].flatMap(([id, presentation]) => {
      if (selectedEnvironmentIds !== null && !selectedEnvironmentIds.has(id)) return [];
      const config = presentation.serverConfig;
      if (hiddenDrivers.size === 0 || config === null) return [[id, presentation] as const];
      return [
        [
          id,
          {
            ...presentation,
            serverConfig: {
              ...config,
              providers: config.providers.filter((provider) => isVisible(provider.driver)),
              usageLimitSources: config.usageLimitSources?.flatMap((source) => {
                const accounts = source.accounts.filter((account) => isVisible(account.driver));
                return accounts.length === 0 && source.accounts.length > 0
                  ? []
                  : [{ ...source, accounts }];
              }),
            },
          },
        ] as const,
      ];
    }),
  );
}
