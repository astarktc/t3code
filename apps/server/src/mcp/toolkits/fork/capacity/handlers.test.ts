// `t3_usage_capacity` through its production registration and real access declaration. Every
// provider snapshot is synthetic; strings that must never leave the server carry "sentinel".
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
} from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { ServerSettingsError } from "@t3tools/contracts/settings";
import {
  applyUsageLimitsUpdate,
  makeUnavailableUsageLimits,
  makeUsageLimits,
  resolveUsageLimitsAfterProbe,
} from "@t3tools/provider-core/server/usageLimits";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema, McpServer } from "effect/ai";

import * as ThreadManagement from "../../../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../../../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../../../serverSettings.ts";
import * as McpHttpServer from "../../../McpHttpServer.ts";
import * as McpInvocationContext from "../../../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../../McpToolAccess.testkit.ts";
import * as CapacityHandlers from "./handlers.ts";
import { CapacityToolkit } from "./tools.ts";

const NOW = Date.parse("2026-12-14T12:00:00.000Z");
const MINUTE = 60_000;
const at = (offsetMs: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW + offsetMs));

const threadId = ThreadId.make("thread:capacity");
const projectId = McpToolAccessTestkit.liveThreadShell(threadId).projectId;
const threadScope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:capacity"),
  requestNamespace: "provider-session:capacity",
  thread: {
    threadId,
    providerSessionId: "provider-session:capacity",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
};
const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "capacity", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "capacity", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const provider = (input: {
  readonly id: string;
  readonly driver: string;
  readonly email?: string;
  readonly limits?: ServerProviderUsageLimits;
  readonly overrides?: Partial<ServerProvider>;
}): ServerProvider => ({
  instanceId: ProviderInstanceId.make(input.id),
  driver: ProviderDriverKind.make(input.driver),
  displayName: "Sentinel display name",
  accentColor: "sentinel-accent",
  enabled: true,
  installed: true,
  version: "sentinel-version",
  status: "ready",
  auth: {
    status: "authenticated",
    label: "Sentinel plan",
    profileId: "sentinel-profile",
    endpoint: "https://sentinel.example",
    ...(input.email === undefined ? {} : { email: input.email }),
  },
  checkedAt: at(0),
  message: "Sentinel provider message",
  models: [{ slug: "sentinel-model", name: "Sentinel model", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
  ...(input.limits === undefined ? {} : { usageLimits: input.limits }),
  ...input.overrides,
});

const window = (
  id: string,
  kind: "session" | "weekly" | "monthly" | "other",
  usedPercent: number,
  extra: { readonly resetsAt?: string; readonly windowDurationMins?: number } = {},
) => ({
  id,
  kind,
  label: "Sentinel window label",
  modelIds: ["sentinel-model"],
  usedPercent,
  ...extra,
});

/** A real in-memory service with some operations replaced. */
const overriding = <I, S extends object, E, R>(
  service: Context.Key<I, S>,
  base: Layer.Layer<I, E, R>,
  replace: (real: S) => Partial<S>,
) =>
  Layer.effect(
    service,
    Effect.map(Effect.service(service), (real) => ({ ...real, ...replace(real) })),
  ).pipe(Layer.provide(base));

interface Harness {
  readonly providers: ReadonlyArray<ServerProvider>;
  /** Settings beyond each provider's own enabled instance entry. */
  readonly instances?: Record<string, Partial<ProviderInstanceConfig>>;
  readonly projectOverrides?: Record<string, unknown>;
  readonly settingsLayer?: Layer.Layer<ServerSettings.ServerSettingsService, ServerSettingsError>;
  readonly scope?: McpInvocationContext.McpInvocationScope;
  readonly shell?: Partial<ReturnType<typeof McpToolAccessTestkit.liveThreadShell>>;
  readonly refreshes?: Array<string>;
}

const callCapacity = (harness: Harness) => {
  const refreshes = harness.refreshes ?? [];
  const refused = (name: string) => () =>
    Effect.sync(() => {
      refreshes.push(name);
      return [];
    });
  // The clock is set before the layers start: the real orchestrator behind liveThreadsLayer
  // schedules work, and a later jump from 0 to NOW would replay every tick in between.
  const call = Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    return yield* server
      .callTool({ name: "t3_usage_capacity", arguments: {} })
      .pipe(
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          harness.scope ?? threadScope,
        ),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
      );
  }).pipe(
    Effect.provide(
      McpHttpServer.toolkitRegistration(CapacityToolkit, CapacityHandlers.layer).pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          Layer.mergeAll(
            overriding(ProviderRegistry.ProviderRegistry, ProviderRegistry.layerEmpty, () => ({
              getProviders: Effect.succeed(harness.providers),
              refresh: refused("refresh"),
              refreshInstance: refused("refreshInstance"),
              refreshUsageLimits: refused("refreshUsageLimits"),
            })),
            harness.settingsLayer ??
              ServerSettings.layerTest({
                providerInstances: Object.fromEntries(
                  harness.providers.map((entry) => [
                    entry.instanceId,
                    {
                      driver: entry.driver,
                      enabled: true,
                      ...(harness.instances?.[entry.instanceId] ?? { usageAccess: "allowed" }),
                    },
                  ]),
                ),
                projectSettingsOverrides: harness.projectOverrides ?? {},
              } as Parameters<typeof ServerSettings.layerTest>[0]),
            overriding(
              ThreadManagement.ThreadManagementService,
              McpToolAccessTestkit.liveThreadsLayer,
              () => ({
                getThreadShell: (id: ThreadId) =>
                  Effect.succeed({ ...McpToolAccessTestkit.liveThreadShell(id), ...harness.shell }),
              }),
            ),
          ),
        ),
      ),
    ),
  );
  return TestClock.setTime(NOW).pipe(Effect.andThen(call));
};

const readCapacity = (harness: Harness) =>
  callCapacity(harness).pipe(
    Effect.map((result) => {
      expect(result.isError).not.toBe(true);
      const serialized = JSON.stringify(result);
      expect(serialized).not.toMatch(/sentinel/i);
      expect(Buffer.byteLength(serialized, "utf8")).toBeLessThan(10_000);
      return result.structuredContent as {
        readonly asOf: string;
        readonly note: string;
        readonly pools: ReadonlyArray<Record<string, unknown>>;
      };
    }),
  );

it.effect("counts each shared pool once and shows only allow-listed facts", () =>
  Effect.gen(function* () {
    const refreshes: Array<string> = [];
    const capacity = yield* readCapacity({
      refreshes,
      providers: [
        provider({
          id: "claude-sentinel-a",
          driver: "claudeAgent",
          email: "Sentinel.Person@Example.com",
          limits: {
            ...makeUsageLimits({
              checkedAt: at(-10 * MINUTE),
              windows: [
                window("five_hour", "session", 40, {
                  resetsAt: at(120 * MINUTE),
                  windowDurationMins: 300,
                }),
                window("seven_day", "weekly", 70, {
                  resetsAt: at(3 * 24 * 60 * MINUTE),
                  windowDurationMins: 10_080,
                }),
                window("seven_day_fable", "weekly", 10),
                window("seven_day_sentinel_model", "weekly", 5),
                window("monthly_spend", "monthly", 50),
                window("sentinel_unknown", "other", 99),
              ],
            }),
            credentialFingerprint: "sentinel-fingerprint",
            externalUsage: { label: "Sentinel usage", url: "https://sentinel.example/usage" },
            resetCredits: {
              availableCount: 2,
              nextCreditId: "sentinel-credit",
              nextExpiresAt: at(5 * 24 * 60 * MINUTE),
              options: [
                {
                  creditId: "sentinel-credit",
                  label: "Weekly reset",
                  description: "Sentinel description",
                  availableCount: 1,
                  expiresAt: at(5 * 24 * 60 * MINUTE),
                },
                {
                  creditId: "sentinel-credit-2",
                  label: "Sentinel reset",
                  description: "Sentinel description",
                  availableCount: 1,
                  expiresAt: at(-60 * MINUTE),
                },
              ],
            },
          },
        }),
        provider({
          id: "claude-sentinel-b",
          driver: "claudeAgent",
          email: "sentinel.person@example.com",
          // A later failed read on another route must not hide the account's readings.
          limits: makeUnavailableUsageLimits({
            checkedAt: at(-MINUTE),
            reason: "probeFailed",
            message: "Sentinel failure detail",
          }),
          overrides: { status: "error" },
        }),
        provider({
          id: "codex-sentinel",
          driver: "codex",
          email: "sentinel.other@example.com",
          limits: {
            ...makeUsageLimits({
              checkedAt: at(-2 * MINUTE),
              windows: [
                window("primary", "session", 20, {
                  resetsAt: at(60 * MINUTE),
                  windowDurationMins: 300,
                }),
                window("individual", "monthly", 80),
              ],
            }),
            resetCredits: { availableCount: 1, nextExpiresAt: at(24 * 60 * MINUTE) },
          },
        }),
        provider({
          id: "claude-sentinel-c",
          driver: "claudeAgent",
          email: "sentinel.second@example.com",
          limits: makeUsageLimits({
            checkedAt: at(-5 * MINUTE),
            windows: [window("seven_day", "weekly", 25)],
          }),
        }),
        // An older grant from the same account must not inherit the selected snapshot's age.
        provider({
          id: "claude-sentinel-d",
          driver: "claudeAgent",
          email: "sentinel.second@example.com",
          limits: {
            ...makeUsageLimits({
              checkedAt: at(-24 * 60 * MINUTE),
              windows: [window("seven_day", "weekly", 10)],
            }),
            resetCredits: { availableCount: 1, nextCreditId: "sentinel-retained" },
          },
        }),
        provider({ id: "pi-sentinel", driver: "pi" }),
      ],
    });

    expect(refreshes).toEqual([]);
    expect(capacity.asOf).toBe(at(0));
    expect(capacity.pools).toEqual([
      {
        pool: "p1",
        service: "claude",
        identity: "account",
        routes: { available: 1, unavailable: 1 },
        status: "readings",
        updatedAt: at(-10 * MINUTE),
        ageMins: 10,
        windows: [
          {
            kind: "session",
            scope: "all",
            state: "unverified",
            remainingPercent: 60,
            resetsAt: at(120 * MINUTE),
            windowMins: 300,
            elapsedPercent: 60,
            pace: "under",
          },
          {
            kind: "weekly",
            scope: "all",
            state: "unverified",
            remainingPercent: 30,
            resetsAt: at(3 * 24 * 60 * MINUTE),
            windowMins: 10_080,
            elapsedPercent: 57,
            pace: "ahead",
          },
          { kind: "weekly", scope: "fable", state: "unverified", remainingPercent: 90 },
          { kind: "weekly", scope: "one-model", state: "unverified", remainingPercent: 95 },
        ],
        omittedWindows: 2,
        resets: {
          available: 2,
          nextExpiresAt: at(5 * 24 * 60 * MINUTE),
          kinds: [
            { scope: "weekly", available: 1, expiresAt: at(5 * 24 * 60 * MINUTE) },
            { scope: "unspecified", available: 1, expiresAt: at(-60 * MINUTE), expired: true },
          ],
        },
      },
      {
        pool: "p2",
        service: "claude",
        identity: "account",
        routes: { available: 2, unavailable: 0 },
        status: "readings",
        updatedAt: at(-5 * MINUTE),
        ageMins: 5,
        windows: [{ kind: "weekly", scope: "all", state: "unverified", remainingPercent: 75 }],
      },
      {
        pool: "p3",
        service: "codex",
        identity: "account",
        routes: { available: 1, unavailable: 0 },
        status: "readings",
        updatedAt: at(-2 * MINUTE),
        ageMins: 2,
        windows: [
          {
            kind: "session",
            scope: "all",
            state: "unverified",
            remainingPercent: 80,
            resetsAt: at(60 * MINUTE),
            windowMins: 300,
            elapsedPercent: 80,
            pace: "under",
          },
        ],
        omittedWindows: 1,
        resets: { available: 1, nextExpiresAt: at(24 * 60 * MINUTE) },
      },
    ]);
  }),
);

it.effect("never vouches for a window that a failed read left behind", () =>
  Effect.gen(function* () {
    // A full read, then a failed weekly refresh, then a fresh session-only update.
    const fullRead = makeUsageLimits({
      checkedAt: at(-3 * 60 * MINUTE),
      windows: [
        window("five_hour", "session", 30, { resetsAt: at(-2 * 60 * MINUTE) }),
        window("seven_day", "weekly", 60, { resetsAt: at(2 * 24 * 60 * MINUTE) }),
      ],
    });
    const afterFailure = resolveUsageLimitsAfterProbe({
      published: fullRead,
      probed: makeUnavailableUsageLimits({
        checkedAt: at(-2 * 60 * MINUTE),
        reason: "probeFailed",
        message: "Sentinel failure detail",
      }),
    });
    const afterSession = applyUsageLimitsUpdate({
      previous: afterFailure,
      update: { windows: [window("five_hour", "session", 5, { resetsAt: at(4 * 60 * MINUTE) })] },
      checkedAt: at(-MINUTE),
    });
    // A reading taken before its window reset.
    const resetSinceRead = makeUsageLimits({
      checkedAt: at(-60 * MINUTE),
      windows: [window("gemini-5h", "session", 100, { resetsAt: at(-30 * MINUTE) })],
    });
    // Only session-stream updates, never a complete read.
    const partialOnly = applyUsageLimitsUpdate({
      previous: undefined,
      update: { windows: [window("primary", "session", 10)] },
      checkedAt: at(-MINUTE),
    });
    const capacity = yield* readCapacity({
      providers: [
        provider({
          id: "claude-sentinel",
          driver: "claudeAgent",
          email: "sentinel@example.com",
          limits: afterSession!,
        }),
        provider({ id: "codex-sentinel", driver: "codex", limits: partialOnly! }),
        provider({ id: "antigravity-sentinel", driver: "antigravity", limits: resetSinceRead }),
      ],
    });
    expect(capacity.pools).toEqual([
      {
        pool: "p1",
        service: "antigravity",
        identity: "route",
        routes: { available: 1, unavailable: 0 },
        status: "readings",
        updatedAt: at(-60 * MINUTE),
        ageMins: 60,
        windows: [
          { kind: "session", scope: "gemini", state: "reset_passed", resetsAt: at(-30 * MINUTE) },
        ],
      },
      {
        // The fresh update time vouches for neither window: the weekly one is three hours old.
        pool: "p2",
        service: "claude",
        identity: "account",
        routes: { available: 1, unavailable: 0 },
        status: "readings",
        updatedAt: at(-MINUTE),
        ageMins: 1,
        windows: [
          {
            kind: "session",
            scope: "all",
            state: "unverified",
            remainingPercent: 95,
            resetsAt: at(4 * 60 * MINUTE),
          },
          {
            kind: "weekly",
            scope: "all",
            state: "unverified",
            remainingPercent: 40,
            resetsAt: at(2 * 24 * 60 * MINUTE),
          },
        ],
      },
      {
        pool: "p3",
        service: "codex",
        identity: "route",
        routes: { available: 1, unavailable: 0 },
        status: "partial",
        updatedAt: at(-MINUTE),
        ageMins: 1,
        windows: [{ kind: "session", scope: "all", state: "unverified", remainingPercent: 90 }],
      },
    ]);
    expect(capacity.note).toMatch(/unverified/);
  }),
);

it.effect("says why a pool has no readings and keeps withheld snapshots out", () =>
  Effect.gen(function* () {
    const retained = makeUsageLimits({
      checkedAt: at(-MINUTE),
      windows: [window("seven_day", "weekly", 20)],
    });
    const capacity = yield* readCapacity({
      instances: {
        "claude-sentinel-denied": { usageAccess: "denied" },
        "claude-sentinel-unasked": {},
      },
      providers: [
        provider({
          id: "claude-sentinel-failed",
          driver: "claudeAgent",
          email: "sentinel.failed@example.com",
          limits: makeUnavailableUsageLimits({
            checkedAt: at(-MINUTE),
            reason: "probeFailed",
            message: "Sentinel failure detail",
          }),
        }),
        provider({
          id: "codex-sentinel-shared",
          driver: "codex",
          email: "sentinel.shared@example.com",
          limits: {
            ...makeUnavailableUsageLimits({
              checkedAt: at(-MINUTE),
              reason: "unsupported",
              message: "Sentinel unsupported detail",
            }),
            externalUsage: { label: "Sentinel usage", url: "https://sentinel.example" },
          },
        }),
        provider({
          id: "cursor-sentinel",
          driver: "cursor",
          limits: makeUsageLimits({ checkedAt: at(-MINUTE), windows: [] }),
        }),
        provider({
          id: "antigravity-sentinel",
          driver: "antigravity",
          limits: { checkedAt: at(-MINUTE), windows: [], needsUsageAccess: true },
        }),
        // The user denied usage access after this snapshot was read.
        provider({
          id: "claude-sentinel-denied",
          driver: "claudeAgent",
          email: "sentinel.denied@example.com",
          limits: retained,
        }),
        provider({
          id: "claude-sentinel-unasked",
          driver: "claudeAgent",
          limits: {
            ...retained,
            resetCredits: { availableCount: 1, nextCreditId: "sentinel-withheld" },
          },
        }),
        provider({
          id: "claude-sentinel-allowed",
          driver: "claudeAgent",
          email: "sentinel.denied@example.com",
          limits: retained,
          overrides: { status: "error" },
        }),
      ],
    });
    expect(capacity.pools).toEqual([
      {
        pool: "p1",
        service: "antigravity",
        identity: "route",
        routes: { available: 1, unavailable: 0 },
        status: "needs_usage_access",
      },
      {
        pool: "p2",
        service: "claude",
        identity: "account",
        routes: { available: 1, unavailable: 0 },
        status: "read_failed",
        updatedAt: at(-MINUTE),
        ageMins: 1,
      },
      {
        pool: "p3",
        service: "claude",
        identity: "route",
        routes: { available: 1, unavailable: 0 },
        status: "usage_access_denied",
      },
      {
        pool: "p4",
        service: "claude",
        identity: "route",
        routes: { available: 1, unavailable: 0 },
        status: "needs_usage_access",
      },
      {
        pool: "p5",
        service: "claude",
        identity: "account",
        routes: { available: 0, unavailable: 1 },
        status: "readings",
        updatedAt: at(-MINUTE),
        ageMins: 1,
        windows: [{ kind: "weekly", scope: "all", state: "unverified", remainingPercent: 80 }],
      },
      {
        pool: "p6",
        service: "codex",
        identity: "account",
        routes: { available: 1, unavailable: 0 },
        status: "no_readout",
        updatedAt: at(-MINUTE),
        ageMins: 1,
      },
      {
        pool: "p7",
        service: "cursor",
        identity: "route",
        routes: { available: 1, unavailable: 0 },
        status: "none_reported",
        updatedAt: at(-MINUTE),
        ageMins: 1,
      },
    ]);
  }),
);

it.effect("shows only providers the calling thread's project may use", () =>
  Effect.gen(function* () {
    const limits = makeUsageLimits({
      checkedAt: at(-MINUTE),
      windows: [window("primary", "session", 50)],
    });
    const capacity = yield* readCapacity({
      instances: { "codex-sentinel-off": { enabled: false } },
      projectOverrides: {
        [projectId]: { providerInstances: { "codex-sentinel-hidden": { enabled: false } } },
      },
      providers: [
        provider({ id: "codex-sentinel-hidden", driver: "codex", limits }),
        provider({
          id: "codex-sentinel-off",
          driver: "codex",
          limits,
          overrides: { enabled: false },
        }),
        provider({ id: "codex", driver: "codex", limits }),
      ],
    });
    expect(capacity.pools.map(({ pool, routes }) => ({ pool, routes }))).toEqual([
      { pool: "p1", routes: { available: 1, unavailable: 0 } },
    ]);
  }),
);

it.effect("stays inside an ACP client's inline result limit however many routes report", () =>
  Effect.gen(function* () {
    const capacity = yield* readCapacity({
      providers: Array.from({ length: 40 }, (_, index) =>
        provider({
          id: `codex-sentinel-${index}`,
          driver: "codex",
          email: `sentinel.${index}@example.com`,
          limits: makeUsageLimits({
            checkedAt: at(-MINUTE),
            windows: [
              window("primary", "session", 10, { resetsAt: at(MINUTE), windowDurationMins: 300 }),
              window("secondary", "weekly", 10, {
                resetsAt: at(MINUTE),
                windowDurationMins: 10_080,
              }),
            ],
          }),
        }),
      ),
    });
    expect(capacity).toMatchObject({ truncated: true });
    expect(capacity.pools.length).toBeGreaterThan(3);
  }),
);

it.effect("refuses outside clients, fenced links and failures without detail", () =>
  Effect.gen(function* () {
    const providers = [
      provider({
        id: "claude-sentinel",
        driver: "claudeAgent",
        limits: makeUsageLimits({ checkedAt: at(0), windows: [window("seven_day", "weekly", 1)] }),
      }),
    ];
    const failureOf = (harness: Harness) =>
      callCapacity(harness).pipe(
        Effect.map((result) => {
          expect(result.isError).toBe(true);
          expect(result.structuredContent).toBeUndefined();
          const serialized = JSON.stringify(result);
          expect(serialized).not.toMatch(/sentinel/i);
          return serialized;
        }),
        Effect.catch((error) =>
          Effect.sync(() => {
            const serialized = JSON.stringify(error);
            expect(serialized).not.toMatch(/sentinel/i);
            return serialized;
          }),
        ),
      );

    expect(yield* failureOf({ providers, scope: { ...threadScope, thread: undefined } })).toMatch(
      /not found/,
    );
    expect(
      yield* failureOf({ providers, scope: { ...threadScope, capabilities: new Set() } }),
    ).toMatch(/capability_denied/);
    expect(
      yield* failureOf({
        providers,
        shell: {
          linkOrigin: { sessionId: "sentinel-session", label: "Sentinel laptop", access: "auto" },
        },
      }),
    ).toMatch(/capability_denied.*a link paired below full access/);
    expect(
      yield* failureOf({
        providers,
        settingsLayer: overriding(
          ServerSettings.ServerSettingsService,
          ServerSettings.layerTest(),
          () => ({
            getSettings: Effect.fail(
              new ServerSettingsError({
                settingsPath: "/sentinel/settings.json",
                operation: "read-file",
                providerInstanceId: "sentinel-instance",
              }),
            ),
          }),
        ),
      }),
    ).toMatch(/orchestration_error/);
  }),
);
