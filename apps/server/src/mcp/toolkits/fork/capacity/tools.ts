import { NonNegativeInt as Count } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../../../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../../../serverSettings.ts";
import * as McpInvocationContext from "../../../McpInvocationContext.ts";

// Every field is a closed literal, a count, a percentage or a time the projection re-serializes,
// so no provider text, identifier or URL can reach an agent through this schema.
const Percent = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 }));

const CapacityService = Schema.Literals([
  "claude",
  "codex",
  "antigravity",
  "cursor",
  "opencode",
  "other",
]);

const CapacityWindowScope = Schema.Literals([
  "all",
  "opus",
  "sonnet",
  "haiku",
  "fable",
  "one-model",
  "gemini",
  "claude-gpt",
  "cursor-models",
  "other-models",
  "opencode-go",
]);

const CapacityPoolStatus = Schema.Literals([
  "readings",
  "partial",
  "read_failed",
  "no_readout",
  "none_reported",
  "needs_usage_access",
  "usage_access_denied",
]);

const CapacityWindow = Schema.Struct({
  kind: Schema.Literals(["session", "weekly", "monthly", "other"]),
  scope: CapacityWindowScope,
  state: Schema.Literals(["unverified", "reset_passed"]),
  remainingPercent: Schema.optionalKey(Percent),
  resetsAt: Schema.optionalKey(Schema.String),
  windowMins: Schema.optionalKey(Count),
  elapsedPercent: Schema.optionalKey(Percent),
  pace: Schema.optionalKey(Schema.Literals(["ahead", "on", "under"])),
});

const CapacityResetKind = Schema.Struct({
  scope: Schema.Literals(["session", "weekly", "fable", "full", "unspecified"]),
  available: Count,
  expiresAt: Schema.optionalKey(Schema.String),
  expired: Schema.optionalKey(Schema.Literal(true)),
});

const CapacityPool = Schema.Struct({
  pool: Schema.String,
  service: CapacityService,
  identity: Schema.Literals(["account", "route"]),
  routes: Schema.Struct({ available: Count, unavailable: Count }),
  status: CapacityPoolStatus,
  updatedAt: Schema.optionalKey(Schema.String),
  ageMins: Schema.optionalKey(Count),
  windows: Schema.optionalKey(Schema.Array(CapacityWindow)),
  omittedWindows: Schema.optionalKey(Count),
  resets: Schema.optionalKey(
    Schema.Struct({
      available: Count,
      nextExpiresAt: Schema.optionalKey(Schema.String),
      expired: Schema.optionalKey(Schema.Literal(true)),
      kinds: Schema.optionalKey(Schema.Array(CapacityResetKind)),
    }),
  ),
});

const UsageCapacityReport = Schema.Struct({
  asOf: Schema.String,
  note: Schema.String,
  pools: Schema.Array(CapacityPool),
  truncated: Schema.optionalKey(Schema.Literal(true)),
});
export type UsageCapacityReport = typeof UsageCapacityReport.Type;
export type CapacityPool = typeof CapacityPool.Type;
export type CapacityWindow = typeof CapacityWindow.Type;
export type CapacityService = typeof CapacityService.Type;
export type CapacityWindowScope = typeof CapacityWindowScope.Type;

const UsageCapacityTool = Tool.make("t3_usage_capacity", {
  description:
    "Read this machine's subscription usage limits for agent routes, per quota pool: remaining %, resets, pace, reset credits. From cached snapshots, no refresh. Advisory only: not permission, a reservation or a pick, and never a reason to redeem a reset.",
  success: UsageCapacityReport,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ProviderRegistry.ProviderRegistry,
    ServerSettings.ServerSettingsService,
  ],
})
  .annotate(Tool.Title, "Read usage capacity")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const CapacityToolkit = Toolkit.make(UsageCapacityTool);
