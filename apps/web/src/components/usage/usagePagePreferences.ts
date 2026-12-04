import { UsageProviderKind } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { getLocalStorageItem, setLocalStorageItem } from "../../hooks/useLocalStorage";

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

export function saveUsagePagePreferences(preferences: UsagePagePreferences): void {
  try {
    setLocalStorageItem(STORAGE_KEY, preferences, UsagePagePreferencesSchema);
  } catch (error) {
    console.error("Could not save Usage page preferences.", error);
  }
}
