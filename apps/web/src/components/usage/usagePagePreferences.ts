import { UsageProviderKind } from "@t3tools/contracts/usage";
import * as Schema from "effect/Schema";

import {
  getLocalStorageItem,
  useLocalStorage,
  writeLocalStorageValue,
} from "../../hooks/useLocalStorage";
import { FORK_USAGE_PREFERENCE_FIELDS, MONTHS_WINDOW_DAYS } from "./fork/usageViewOptions";

const STORAGE_KEY = "t3code:usage-page-preferences:v1";
const UsagePagePreferencesSchema = Schema.Struct({
  metric: Schema.Literals(["cost", "tokens", "limits"]),
  windowDays: Schema.Literals([1, 7, 30, 90, MONTHS_WINDOW_DAYS]),
  hiddenProviders: Schema.optional(Schema.Array(UsageProviderKind)),
  ...FORK_USAGE_PREFERENCE_FIELDS,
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
