import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  UsageDay,
  USAGE_CONTRACT_VERSION,
  type UsageBucket,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import { enumerateMonths, formatMonthLong } from "@t3tools/shared/fork/usage";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../../test/render";

const testState = vi.hoisted(() => ({
  useUsage: vi.fn(),
  groupBy: "harness" as UsageGroupBy,
  metric: "cost" as "cost" | "limits",
  windowDays: 30 as 30 | 396,
}));

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => vi.fn()) as never,
  useCanGoBack: () => true,
  // AppRouteModal's close handler and blur-on-navigate subscription read the router; the page
  // renders without one.
  useRouter: (() => ({
    history: {},
    state: { location: { state: {} } },
    subscribe: () => () => {},
  })) as never,
}));
vi.mock(import("../../../state/usage"), async (original) => ({
  ...(await original()),
  useUsage: testState.useUsage,
}));
vi.mock(import("../usagePagePreferences"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    readUsagePagePreferences: () => ({
      ...actual.readUsagePagePreferences(),
      metric: testState.metric,
      windowDays: testState.windowDays,
      groupBy: testState.groupBy,
    }),
    saveUsagePagePreferences: vi.fn(),
  };
});

import {
  mergeAnsweredUsage,
  type EnvironmentUsageStatus,
} from "@t3tools/client-runtime/state/usage-selection";
import { UsagePage } from "../UsagePage";
import type { UsageGroupBy } from "./usageViewOptions";

function bucket(overrides: Partial<UsageBucket>): UsageBucket {
  return {
    day: UsageDay.make("2026-08-11"),
    provider: "claude",
    model: "claude-opus-5-5",
    totals: {
      uncachedInputTokens: 100,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
    },
    costUsd: 10,
    cacheSavingsUsd: 0,
    costSource: "modelPriced",
    records: 2,
    unpricedRecords: 0,
    sessions: 1,
    ...overrides,
  };
}

const summary: UsageSummary = {
  contractVersion: USAGE_CONTRACT_VERSION,
  readAt: "2026-08-11T12:37:00.000Z",
  sinceDay: UsageDay.make("2026-08-10"),
  untilDay: UsageDay.make("2026-08-11"),
  timeZone: "UTC",
  buckets: [
    bucket({}),
    bucket({ provider: "codex", model: "claude-opus-5-5" }),
    bucket({ provider: "codex", model: "gpt-6-1-sol", records: 1 }),
    // Requests with no tokens or cost still count toward their family.
    bucket({
      model: "my-local-model",
      records: 3,
      costUsd: 0,
      totals: {
        uncachedInputTokens: 0,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
      },
    }),
  ],
  sources: (["claude", "codex"] as const).map((provider) => ({
    fingerprint: {
      hostId: "host",
      provider,
      resolvedHomePath: `/home/${provider}`,
      volumeId: "1:1",
    },
    status: "ok" as const,
    scannedFiles: 1,
    skippedFiles: 0,
    malformedRecords: 0,
    distinctSessions: 3,
    message: null,
  })),
  pricing: { status: "fresh", source: "test", fetchedAt: null, knownModels: 1 },
  scanDurationMs: 1,
};
function environment(
  id: string,
  label: string,
  environmentSummary: UsageSummary,
): EnvironmentUsageStatus {
  return {
    environmentId: EnvironmentId.make(id),
    label,
    pinned: false,
    isPending: false,
    canReadDiagnostics: true,
    accessRequests: [],
    isConnected: true,
    error: null,
    summary: environmentSummary,
  };
}
const testEnvironment = () => [environment("test-environment", "Test environment", summary)];

describe("UsagePage grouping", () => {
  async function renderPage(
    groupBy: UsageGroupBy,
    metric: "cost" | "limits" = "cost",
    {
      windowDays = 30,
      environmentsFor = testEnvironment,
    }: {
      readonly windowDays?: 30 | 396;
      readonly environmentsFor?: (window: UsageSummaryInput) => ReturnType<typeof testEnvironment>;
    } = {},
  ) {
    testState.groupBy = groupBy;
    testState.metric = metric;
    testState.windowDays = windowDays;
    testState.useUsage.mockReset();
    testState.useUsage.mockImplementation((window: UsageSummaryInput) => {
      const environments = environmentsFor(window);
      // The production merge, so the page's own import of the fork merger is under test.
      const merged = mergeAnsweredUsage(environments);
      return {
        merged,
        environments,
        selectedEnvironments: environments,
        isPending: false,
        shown: { window, merged },
        isPartial: false,
        refresh: vi.fn(),
      };
    });
    const screen = await render(<UsagePage />, { router: false });
    // The page portals into AppRouteModal; wait for its header before reading it.
    await vi.waitFor(() =>
      expect(document.querySelector('[data-app-modal] [aria-label="Usage metric"]')).not.toBeNull(),
    );
    return screen;
  }

  // The page renders inside AppRouteModal, which portals to document.body.
  function pageText(): string {
    return document.querySelector("[data-app-modal]")?.textContent ?? "";
  }

  it("keeps harness rows with their session counts by default", async () => {
    await using _screen = await renderPage("harness");

    const text = pageText();
    expect(text).toContain("Claude Code");
    expect(text).toContain("3 sessions");
    expect(text).not.toContain("requests");
  });

  it("re-keys rows by model family with request counts", async () => {
    await using _screen = await renderPage("family");

    const text = pageText();
    // Opus run by both harnesses lands in one Anthropic row.
    expect(text).toContain("Anthropic");
    expect(text).toContain("4 requests");
    expect(text).toContain("OpenAI");
    expect(text).toContain("1 request");
    expect(text).toContain("Other / unknown");
    expect(text).toContain("3 requests");
    expect(text).not.toContain("3 sessions");
  });

  it("switches the grouping with H, M and E", async () => {
    await using _screen = await renderPage("harness");

    await userEvent.keyboard("m");
    await vi.waitFor(() => expect(pageText()).toContain("4 requests"));
    expect(pageText()).not.toContain("Claude Code");
    await userEvent.keyboard("e");
    await vi.waitFor(() => expect(pageText()).toContain("Test environment6 sessions"));
    await userEvent.keyboard("h");
    await vi.waitFor(() => expect(pageText()).toContain("Claude Code"));
  });

  it("re-keys rows by environment with each machine's sessions", async () => {
    const workMac: UsageSummary = {
      ...summary,
      buckets: [bucket({ provider: "pi", costUsd: 5 })],
      sources: [
        {
          ...summary.sources[0]!,
          fingerprint: {
            hostId: "work-mac",
            provider: "pi",
            resolvedHomePath: "/home/pi",
            volumeId: "2:1",
          },
          distinctSessions: 2,
        },
      ],
    };
    await using _screen = await renderPage("environment", "cost", {
      environmentsFor: () => [...testEnvironment(), environment("work-mac", "Work Mac", workMac)],
    });

    const groupOptions = document.querySelector(
      '[data-app-modal] [aria-label="Group usage by"]',
    )?.textContent;
    expect(groupOptions).toBe("HarnessModelEnv");
    const text = pageText();
    expect(text).toContain("Test environment6 sessions$30.00");
    expect(text).toContain("Work Mac2 sessions$5.00");
    expect(text).not.toContain("Claude Code");
  });

  it("draws 13 Mo as one stacked bar per month and breaks it down by month", async () => {
    await using _screen = await renderPage("harness", "cost", {
      windowDays: 396,
      environmentsFor: (window) => [
        environment("test-environment", "Test environment", {
          ...summary,
          sinceDay: window.sinceDay,
          untilDay: window.untilDay,
          buckets: [
            bucket({ day: window.sinceDay, provider: "codex", costUsd: 4 }),
            bucket({ day: window.sinceDay, costUsd: 6 }),
            bucket({ day: window.untilDay, costUsd: 2 }),
          ],
        }),
      ],
    });
    const window = testState.useUsage.mock.lastCall![0] as UsageSummaryInput;
    const months = enumerateMonths(window.sinceDay, window.untilDay);
    expect(months).toHaveLength(13);
    const modal = document.querySelector("[data-app-modal]")!;

    expect(pageText()).toContain("Monthly cost");
    // Every month keeps a slot, the empty ones too.
    const table = [...modal.querySelectorAll("table")].find(
      (candidate) => candidate.caption?.textContent === "Monthly cost by provider",
    );
    expect(table?.tBodies[0]?.rows).toHaveLength(13);
    const bars = [...modal.querySelectorAll<SVGRectElement>("rect[data-usage-bar]")];
    expect(new Set(bars.map((bar) => bar.dataset.usageBar))).toEqual(
      new Set([months[0], months[12]]),
    );
    // Codex reads first, so it stacks at the bottom of the first month's bar.
    const firstMonth = (series: string) =>
      bars.find((bar) => bar.dataset.usageBar === months[0] && bar.dataset.usageSeries === series)!;
    expect(Number(firstMonth("codex").getAttribute("y"))).toBeGreaterThan(
      Number(firstMonth("claude").getAttribute("y")),
    );

    const svg = modal.querySelector('svg[viewBox="0 0 960 260"]')!;
    await page.elementLocator(svg).hover({ position: { x: 4, y: 100 } });
    const tooltip = svg.parentElement!.querySelector(":scope > div")?.textContent ?? "";
    expect(tooltip).toContain(formatMonthLong(months[0]!));
    expect(tooltip).toContain("Codex$4.00");
    expect(tooltip).toContain("Claude Code$6.00");
    expect(tooltip).toContain("Total$10.00");

    const breakdown = modal.querySelector('[aria-label="Usage breakdown"]')!;
    const monthToggle = [...breakdown.querySelectorAll("button")].find(
      (button) => button.textContent === "Month",
    )!;
    await page.elementLocator(monthToggle).click();
    const monthRows = [
      ...modal.querySelectorAll('[aria-label="Usage breakdown by time"] tbody tr'),
    ].map((row) => row.querySelector("td")?.textContent);
    expect(monthRows).toEqual([formatMonthLong(months[12]!), formatMonthLong(months[0]!)]);
  });

  // Header controls in document order: the wide toolbar, then the narrow one.
  function headerControls(): string[] {
    const labels = ["Group usage by", "Usage period", "Usage metric"];
    return [...(document.querySelector("[data-app-modal]")?.querySelectorAll("[aria-label]") ?? [])]
      .map((element) => element.getAttribute("aria-label") ?? "")
      .filter((label) => labels.includes(label));
  }

  it("puts Group by leftmost, before the period and the metric tabs", async () => {
    await using _screen = await renderPage("family");

    expect(headerControls()).toEqual([
      "Group usage by",
      "Usage period",
      "Usage metric",
      "Group usage by",
      "Usage period",
      "Usage metric",
    ]);
  });

  it("drops Group by and the period on Limits, leaving the metric tabs in place", async () => {
    await using _screen = await renderPage("family", "limits");

    expect(headerControls()).toEqual(["Usage metric", "Usage metric"]);
  });
});
