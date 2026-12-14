import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  ServerProviderResetCredits,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import { isProviderAvailable, type ServerProvider } from "@t3tools/contracts/server";
import {
  resolveProjectProviderInstanceEnabled,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import {
  accountKeyResolver,
  elapsedShare,
  paceOf,
  remainingPercent,
} from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";

import type {
  CapacityPool,
  CapacityWindow,
  CapacityWindowScope,
  CapacityService,
  UsageCapacityReport,
} from "./tools.ts";

const MINUTE = 60_000;
// Antigravity caps inline MCP results around 10 KB, and a result carries the report twice (text
// and structured content), so the report stops adding pools at half of that, less headroom.
const MAX_REPORT_BYTES = 4_500;
const MAX_WINDOWS = 8;
const MAX_RESET_KINDS = 6;

const CAPACITY_NOTE =
  "Cached local limits, advisory only. Pace is consumption: ahead = spending faster. " +
  "Available routes indicate provider status, not model eligibility. Missing limits are unknown. " +
  "`updatedAt` is when a pool's snapshot last changed, not when each window was read: a window " +
  "can be older (kept after a failed read), so every reading is unverified. `reset_passed`: " +
  "the window reset after its reading, so its current value is unknown. `no_readout`: the " +
  "route gives no limits readout, which proves neither capacity nor its absence. " +
  "`none_reported`: the last read reported no limits. Routes that keep no snapshot, such as " +
  "Pi `auto/*` models, are left out and their pool is unknown. `identity: route` may share " +
  "an allowance with another pool. Pool keys are valid only within this response.";

const SERVICES: Readonly<Record<string, CapacityService>> = {
  claudeAgent: "claude",
  codex: "codex",
  antigravity: "antigravity",
  cursor: "cursor",
  opencode: "opencode",
};

const CLAUDE_FAMILIES = ["opus", "sonnet", "haiku", "fable"] as const;

const RESET_SCOPES: Readonly<Record<string, "session" | "weekly" | "fable" | "full">> = {
  "5-hour reset": "session",
  "Weekly reset": "weekly",
  "Fable reset": "fable",
  "Full reset": "full",
};

const WINDOW_KINDS = new Set<string>(["session", "weekly", "monthly", "other"]);

/**
 * The quota a window meters, from ids each driver sets itself. Spend and credit caps (Claude
 * `monthly_spend`, Codex `individual`, OpenCode budgets) and unknown ids are left out.
 */
function scopeOf(driver: string, id: string): CapacityWindowScope | undefined {
  switch (driver) {
    case "claudeAgent": {
      if (id === "five_hour" || id === "seven_day") return "all";
      if (!id.startsWith("seven_day_")) return undefined;
      const words = id.slice("seven_day_".length).split("_");
      return CLAUDE_FAMILIES.find((family) => words.includes(family)) ?? "one-model";
    }
    case "codex":
      return id === "primary" || id === "secondary" ? "all" : undefined;
    case "antigravity":
      return id.startsWith("gemini-") ? "gemini" : id.startsWith("3p-") ? "claude-gpt" : undefined;
    case "cursor":
      return id === "totalPercentUsed"
        ? "all"
        : id === "autoPercentUsed"
          ? "cursor-models"
          : id === "apiPercentUsed"
            ? "other-models"
            : undefined;
    case "opencode":
      return id.startsWith("go_") ? "opencode-go" : undefined;
    default:
      return undefined;
  }
}

const timeOf = (value: string | undefined): number | undefined => {
  const millis = value === undefined ? Number.NaN : Date.parse(value);
  return Number.isFinite(millis) ? millis : undefined;
};

const isoOf = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

function projectWindow(
  window: ServerProviderUsageWindow,
  scope: CapacityWindowScope,
  now: number,
): CapacityWindow | undefined {
  if (!WINDOW_KINDS.has(window.kind) || !Number.isFinite(window.usedPercent)) return undefined;
  const resetAt = timeOf(window.resetsAt);
  const resetsAt = resetAt === undefined ? {} : { resetsAt: isoOf(resetAt) };
  if (resetAt !== undefined && resetAt <= now) {
    return { kind: window.kind, scope, state: "reset_passed", ...resetsAt };
  }
  const windowMins = window.windowDurationMins;
  const elapsed = elapsedShare(window, now);
  const pace = paceOf(window, now);
  return {
    kind: window.kind,
    scope,
    state: "unverified",
    remainingPercent: remainingPercent(window),
    ...resetsAt,
    ...(windowMins !== undefined && Number.isInteger(windowMins) && windowMins > 0
      ? { windowMins }
      : {}),
    ...(elapsed === null ? {} : { elapsedPercent: Math.round(elapsed * 100) }),
    ...(pace === null ? {} : { pace }),
  };
}

function projectResets(credits: ServerProviderResetCredits, now: number) {
  const expired = (millis: number | undefined) =>
    millis !== undefined && millis <= now ? { expired: true as const } : {};
  const next = timeOf(credits.nextExpiresAt);
  const kinds = (credits.options ?? []).slice(0, MAX_RESET_KINDS).map((option) => {
    const expires = timeOf(option.expiresAt);
    return {
      scope: Object.hasOwn(RESET_SCOPES, option.label)
        ? RESET_SCOPES[option.label]!
        : ("unspecified" as const),
      available: Math.max(0, Math.trunc(option.availableCount)),
      ...(expires === undefined ? {} : { expiresAt: isoOf(expires) }),
      ...expired(expires),
    };
  });
  return {
    available: Math.max(0, Math.trunc(credits.availableCount)),
    ...(next === undefined ? {} : { nextExpiresAt: isoOf(next) }),
    ...expired(next),
    ...(kinds.length > 0 ? { kinds } : {}),
  };
}

function statusOf(limits: ServerProviderUsageLimits) {
  if (limits.unavailable?.reason === "unsupported") return "no_readout" as const;
  const failed = limits.unavailable?.reason === "probeFailed";
  if (limits.windows.length > 0) return failed ? ("partial" as const) : ("readings" as const);
  return failed ? ("read_failed" as const) : ("none_reported" as const);
}

/** A snapshot the user's usage access does not cover any more, or never did. */
function withheldStatus(provider: ServerProvider, settings: ServerSettings) {
  const instance = Object.hasOwn(settings.providerInstances, provider.instanceId)
    ? settings.providerInstances[provider.instanceId]
    : undefined;
  if (instance?.usageAccess === "denied") return "usage_access_denied" as const;
  if (
    instance?.usageAccess !== "allowed" ||
    instance.driver !== provider.driver ||
    provider.usageLimits?.needsUsageAccess
  ) {
    return "needs_usage_access" as const;
  }
  return undefined;
}

const accountReport = (provider: ServerProvider) => ({
  driver: provider.driver,
  email: provider.auth.email,
  workspaceId: provider.auth.workspaceId,
  usageLimits: provider.usageLimits,
});

const routeUsable = (provider: ServerProvider) =>
  provider.installed &&
  isProviderAvailable(provider) &&
  provider.status !== "error" &&
  provider.status !== "disabled" &&
  provider.auth.status !== "unauthenticated";

const checkedAt = (provider: ServerProvider) =>
  timeOf(provider.usageLimits?.checkedAt) ?? Number.NEGATIVE_INFINITY;

/** The member whose snapshot the pool shows: one with readings first, then the freshest. */
function pickSnapshot(members: ReadonlyArray<ServerProvider>): ServerProvider {
  const hasReadings = (provider: ServerProvider) =>
    provider.usageLimits !== undefined &&
    provider.usageLimits.windows.length > 0 &&
    provider.usageLimits.unavailable?.reason !== "unsupported";
  return members.reduce((best, candidate) => {
    const byReadings = Number(hasReadings(candidate)) - Number(hasReadings(best));
    return byReadings > 0 || (byReadings === 0 && checkedAt(candidate) > checkedAt(best))
      ? candidate
      : best;
  });
}

function projectPool(
  members: ReadonlyArray<ServerProvider>,
  identity: "account" | "route",
  withheld: "usage_access_denied" | "needs_usage_access" | undefined,
  now: number,
): Omit<CapacityPool, "pool"> {
  const first = members[0]!;
  const available = members.filter(routeUsable).length;
  const base = {
    service: Object.hasOwn(SERVICES, first.driver) ? SERVICES[first.driver]! : "other",
    identity,
    routes: { available, unavailable: members.length - available },
  } as const;
  if (withheld !== undefined) return { ...base, status: withheld };

  const limits = pickSnapshot(members).usageLimits!;
  const updated = timeOf(limits.checkedAt);
  const windows: Array<CapacityWindow> = [];
  let omitted = 0;
  for (const window of limits.windows) {
    const scope = scopeOf(first.driver, window.id);
    const projected = scope === undefined ? undefined : projectWindow(window, scope, now);
    if (projected === undefined || windows.length >= MAX_WINDOWS) omitted += 1;
    else windows.push(projected);
  }
  const credits = limits.resetCredits;
  return {
    ...base,
    status: statusOf(limits),
    ...(updated === undefined
      ? {}
      : { updatedAt: isoOf(updated), ageMins: Math.max(0, Math.floor((now - updated) / MINUTE)) }),
    ...(windows.length > 0 ? { windows } : {}),
    ...(omitted > 0 ? { omittedWindows: omitted } : {}),
    ...(credits === undefined ? {} : { resets: projectResets(credits, now) }),
  };
}

/**
 * What one machine's cached provider snapshots say about the quota its routes draw on, for a
 * thread in `projectId`. Routes signed in to one account here count once, as Usage → Limits
 * merges them (`accountKeyResolver`); everything else stands alone.
 */
export function projectCapacity(input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: ServerSettings;
  readonly projectId: ProjectId;
  readonly now: number;
}): UsageCapacityReport {
  const { settings, projectId, now } = input;
  const visible = input.providers.filter(
    (provider) =>
      provider.enabled &&
      provider.usageLimits !== undefined &&
      resolveProjectProviderInstanceEnabled(settings, projectId, provider.instanceId),
  );
  const readable = visible.filter((provider) => withheldStatus(provider, settings) === undefined);
  const resolveKey = accountKeyResolver(readable.map(accountReport));

  const groups = new Map<
    string,
    {
      readonly order: number;
      readonly identity: "account" | "route";
      readonly withheld: ReturnType<typeof withheldStatus>;
      readonly members: Array<ServerProvider>;
    }
  >();
  visible.forEach((provider, order) => {
    const withheld = withheldStatus(provider, settings);
    const account = withheld === undefined ? resolveKey(accountReport(provider)) : null;
    const key = account === null ? `route\0${order}` : `account\0${account}`;
    const group = groups.get(key);
    if (group !== undefined) group.members.push(provider);
    else
      groups.set(key, {
        order,
        identity: account === null ? "route" : "account",
        withheld,
        members: [provider],
      });
  });

  const pools = [...groups.values()]
    .map((group) => ({
      order: group.order,
      pool: projectPool(group.members, group.identity, group.withheld, now),
    }))
    .sort(
      (left, right) =>
        left.pool.service.localeCompare(right.pool.service) || left.order - right.order,
    );
  const report = { asOf: isoOf(now), note: CAPACITY_NOTE, pools: [] as Array<CapacityPool> };
  let bytes = JSON.stringify(report).length;
  for (const [index, { pool }] of pools.entries()) {
    const numbered = { pool: `p${index + 1}`, ...pool };
    bytes += JSON.stringify(numbered).length + 1;
    if (bytes > MAX_REPORT_BYTES) return { ...report, truncated: true };
    report.pools.push(numbered);
  }
  return report;
}
