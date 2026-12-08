import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { describe, expect, it } from "vite-plus/test";

import { collectLimitRings } from "./SidebarLimitRings.logic";

const checkedAt = "2026-12-04T12:00:00.000Z";
const now = Date.parse(checkedAt);
const hour = 60 * 60_000;

function window(
  id: string,
  kind: ServerProviderUsageWindow["kind"],
  usedPercent: number,
  extra: Partial<ServerProviderUsageWindow> = {},
): ServerProviderUsageWindow {
  return { id, kind, label: id, usedPercent, ...extra };
}

function provider(
  driver: string,
  usageLimits: ServerProviderUsageLimits | undefined,
  email?: string,
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(driver),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated", ...(email ? { email } : {}) },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    ...(usageLimits ? { usageLimits } : {}),
  };
}

const limits = (...windows: ServerProviderUsageWindow[]): ServerProviderUsageLimits => ({
  checkedAt,
  windows,
});

function environments(...hosts: ReadonlyArray<readonly [string, readonly ServerProvider[]]>) {
  return new Map(
    hosts.map(([label, providers]) => [
      EnvironmentId.make(label),
      { entry: { target: { label } }, serverConfig: { providers } },
    ]),
  );
}

const shape = (rings: ReturnType<typeof collectLimitRings>) =>
  rings.map((ring) => ({
    driver: ring.account.driver,
    outer: ring.outer?.window.id ?? null,
    inner: ring.inner?.window.id ?? null,
  }));

describe("collectLimitRings", () => {
  it("draws the weekly arc outside and the 5-hour arc inside only when the account reports one", () => {
    const rings = collectLimitRings(
      environments([
        "MBP",
        [
          provider("claudeAgent", limits(window("seven_day", "weekly", 38))),
          provider(
            "codex",
            limits(
              window("individual", "monthly", 5),
              window("secondary", "weekly", 12),
              window("primary", "session", 4),
            ),
          ),
        ],
      ]),
      now,
    );
    expect(shape(rings)).toEqual([
      { driver: "claudeAgent", outer: "seven_day", inner: null },
      { driver: "codex", outer: "secondary", inner: "primary" },
    ]);
    // A monthly-only plan (Codex Free/Go) keeps its icon and card but draws no arc.
    expect(
      shape(
        collectLimitRings(
          environments(["MBP", [provider("codex", limits(window("individual", "monthly", 80)))]]),
          now,
        ),
      ),
    ).toEqual([{ driver: "codex", outer: null, inner: null }]);
    // The monthly cap draws no arc but stays in the card, 5-hour first as on the Limits page.
    expect(rings[1]!.account.limits.windows.map((entry) => entry.id)).toEqual([
      "primary",
      "secondary",
      "individual",
    ]);
  });

  it("keeps Antigravity's Gemini quota and drops its Claude and GPT group", () => {
    const rings = collectLimitRings(
      environments([
        "MBP",
        [
          provider(
            "antigravity",
            limits(
              window("3p-5h", "session", 0, { label: "Claude and GPT models · 5-hour" }),
              window("3p-renamed", "weekly", 0, { label: "Claude and GPT models · Weekly" }),
              window("gemini-5h", "session", 100, { label: "Gemini Models · 5-hour" }),
              window("gemini-weekly", "weekly", 56, { label: "Gemini Models · Weekly" }),
              window("pool-weekly", "weekly", 1, { label: "Claude and GPT models · Weekly" }),
            ),
          ),
        ],
      ]),
      now,
    );
    expect(shape(rings)).toEqual([
      { driver: "antigravity", outer: "gemini-weekly", inner: "gemini-5h" },
    ]);
    expect(rings[0]!.account.limits.windows.map((entry) => [entry.id, entry.label])).toEqual([
      ["gemini-5h", "5-hour"],
      ["gemini-weekly", "Weekly"],
    ]);
  });

  it("drops an Antigravity account whose only quota is the Claude and GPT group", () => {
    const rings = collectLimitRings(
      environments([
        "MBP",
        [
          provider(
            "antigravity",
            limits(window("3p-5h", "session", 0, { label: "Claude and GPT models · 5-hour" })),
          ),
        ],
      ]),
      now,
    );
    expect(rings).toEqual([]);
  });

  it("turns an arc warning under 30% left and destructive under 10% left", () => {
    const tones = [70, 71, 90, 91].map(
      (usedPercent) =>
        collectLimitRings(
          environments(["MBP", [provider("codex", limits(window("w", "weekly", usedPercent)))]]),
          now,
        )[0]!.outer!.tone,
    );
    expect(tones).toEqual(["accent", "warning", "warning", "destructive"]);
  });

  it("marks even pace by the time left in each window", () => {
    const [ring] = collectLimitRings(
      environments([
        "MBP",
        [
          provider(
            "codex",
            limits(
              window("secondary", "weekly", 20, {
                windowDurationMins: 7 * 24 * 60,
                resetsAt: new Date(now + 84 * hour).toISOString(),
              }),
              window("primary", "session", 20, { windowDurationMins: 300 }),
            ),
          ),
        ],
      ]),
      now,
    );
    expect(ring!.outer!.paceRemaining).toBe(50);
    expect(ring!.inner!.paceRemaining).toBeNull();
  });

  it("gives one account read on several hosts one ring, and none to accounts without limits", () => {
    const weekly = limits(window("seven_day", "weekly", 10));
    const rings = collectLimitRings(
      environments(
        [
          "MBP",
          [
            provider("claudeAgent", weekly, "alex@example.com"),
            provider("pi", undefined),
            provider("codex", {
              checkedAt,
              windows: [],
              unavailable: { reason: "unsupported", message: "Sign in to see limits." },
            }),
          ],
        ],
        ["Work Mac", [provider("claudeAgent", weekly, "Alex@example.com")]],
      ),
      now,
    );
    expect(shape(rings)).toEqual([{ driver: "claudeAgent", outer: "seven_day", inner: null }]);
    expect(rings[0]!.account.environments.map((environment) => environment.label)).toEqual([
      "MBP",
      "Work Mac",
    ]);
  });
});
