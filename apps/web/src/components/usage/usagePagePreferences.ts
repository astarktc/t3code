import { UsageProviderKind } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import {
  getLocalStorageItem,
  useLocalStorage,
  writeLocalStorageValue,
} from "../../hooks/useLocalStorage";

/**
 * The 13 Mo period's `windowDays`: its window runs from the first of the month a year back
 * through today, so it is at most 396 days long. Windows are built from it, never by counting.
 */
export const MONTHS_WINDOW_DAYS = 396;
/** Calendar months the 13 Mo period covers, the current one month-to-date. */
export const MONTHS_WINDOW_MONTHS = 13;

const STORAGE_KEY = "t3code:usage-page-preferences:v1";
const UsagePagePreferencesSchema = Schema.Struct({
  metric: Schema.Literals(["cost", "tokens", "limits"]),
  windowDays: Schema.Literals([1, 7, 30, 90, MONTHS_WINDOW_DAYS]),
  hiddenProviders: Schema.optional(Schema.Array(UsageProviderKind)),
  /** Absent in preferences saved before grouping existed; reads as harness. */
  groupBy: Schema.optionalKey(Schema.Literals(["harness", "family", "environment"])),
});
export type UsagePagePreferences = typeof UsagePagePreferencesSchema.Type;

const DEFAULT_PREFERENCES: UsagePagePreferences = { metric: "limits", windowDays: 30 };

export function readUsagePagePreferences(): UsagePagePreferences {
  try {
    return getLocalStorageItem(STORAGE_KEY, UsagePagePreferencesSchema) ?? DEFAULT_PREFERENCES;
  } catch (error) {
    console.error("Could not read Usage page preferences.", error);
    return DEFAULT_PREFERENCES;
  }
}

/** Notifies `useUsageHiddenProviders` readers in this tab too. */
export function saveUsagePagePreferences(preferences: UsagePagePreferences): void {
  writeLocalStorageValue(STORAGE_KEY, preferences, DEFAULT_PREFERENCES, UsagePagePreferencesSchema);
}

/** Providers hidden on the Usage page, kept current for surfaces outside it. */
export function useUsageHiddenProviders(): readonly UsageProviderKind[] {
  const [preferences] = useLocalStorage(
    STORAGE_KEY,
    DEFAULT_PREFERENCES,
    UsagePagePreferencesSchema,
  );
  return preferences.hiddenProviders ?? [];
}

/** Makes the Usage page open on Limits next time it mounts. */
export function showLimitsOnUsagePage(): void {
  writeLocalStorageValue(
    STORAGE_KEY,
    (preferences): UsagePagePreferences => ({ ...preferences, metric: "limits" }),
    DEFAULT_PREFERENCES,
    UsagePagePreferencesSchema,
  );
}
