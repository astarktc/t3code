import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import {
  collectLimitAccounts,
  type LimitAccount,
  type LimitPresentations,
  paceRemainingPercent,
  remainingPercent,
} from "@t3tools/shared/usageLimits";

export type LimitRingTone = "accent" | "warning" | "destructive";

export interface LimitRingArc {
  readonly window: ServerProviderUsageWindow;
  readonly remaining: number;
  /** Where even spending would be, as percent of the window left; null without a reset clock. */
  readonly paceRemaining: number | null;
  readonly tone: LimitRingTone;
}

export interface LimitRing {
  /** The account as Usage → Limits merges it, with only the windows the ring and its card show. */
  readonly account: LimitAccount;
  readonly outer: LimitRingArc | null;
  readonly inner: LimitRingArc | null;
}

const KIND_ORDER: Record<ServerProviderUsageWindow["kind"], number> = {
  session: 0,
  weekly: 1,
  monthly: 2,
  other: 3,
};

function limitRingTone(remaining: number): LimitRingTone {
  if (remaining < 10) return "destructive";
  if (remaining < 30) return "warning";
  return "accent";
}

/**
 * `agy usage` meters Gemini and the Claude/GPT models ("3p-" bucket ids, a "Claude and GPT
 * models" group label) apart. Only the Gemini quota is shown; `exhaustedUsageWindow` in
 * `@t3tools/shared/usageLimits` splits the same pools by the same id prefix.
 */
function isAntigravityThirdPartyWindow(window: ServerProviderUsageWindow): boolean {
  if (/^3p-/i.test(window.id)) return true;
  const group = window.label.split(" · ")[0] ?? "";
  return /\b(claude|gpt)\b/i.test(group) && !/\bgemini\b/i.test(group);
}

function shownWindows(account: LimitAccount): readonly ServerProviderUsageWindow[] {
  const windows =
    account.driver === "antigravity"
      ? account.limits.windows.flatMap((window) =>
          isAntigravityThirdPartyWindow(window)
            ? []
            : // With one group left, its name only crowds out the window's own label.
              [{ ...window, label: window.label.replace(/^[^·]*\bgemini\b[^·]*·\s*/i, "") }],
        )
      : account.limits.windows;
  return windows.toSorted((left, right) => KIND_ORDER[left.kind] - KIND_ORDER[right.kind]);
}

function arc(window: ServerProviderUsageWindow, now: number): LimitRingArc {
  const remaining = remainingPercent(window);
  return {
    window,
    remaining,
    paceRemaining: paceRemainingPercent(window, now),
    tone: limitRingTone(remaining),
  };
}

/**
 * One ring per account Usage → Limits shows. The outer arc is the weekly window and the inner
 * arc the 5-hour (session) window, each drawn only when the account reports it. Any other window
 * (a monthly cap) stays in the card, so an account with only such windows shows its icon alone.
 */
export function collectLimitRings(
  presentations: LimitPresentations,
  now: number,
): readonly LimitRing[] {
  const rings: LimitRing[] = [];
  for (const merged of collectLimitAccounts(presentations)) {
    const windows = shownWindows(merged);
    if (windows.length === 0) continue;
    const weekly = windows.find((window) => window.kind === "weekly");
    const session = windows.find((window) => window.kind === "session");
    rings.push({
      account: { ...merged, limits: { ...merged.limits, windows } },
      outer: weekly ? arc(weekly, now) : null,
      inner: session ? arc(session, now) : null,
    });
  }
  // Group by provider in first-seen order, as the Limits page does, so rings never reshuffle.
  const drivers = [...new Set(rings.map((ring) => ring.account.driver))];
  return rings.toSorted(
    (left, right) => drivers.indexOf(left.account.driver) - drivers.indexOf(right.account.driver),
  );
}
