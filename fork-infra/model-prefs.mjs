#!/usr/bin/env node
// Writes this host's canonical Pi model preferences into ~/.t3/userdata/settings.json
// (watched; no restart). One set for all four hosts; idempotent; keeps other keys.
// Run: node model-prefs.mjs
// The set and its reasons: fork-infra/README.md "Host model preferences".

import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const file = NodePath.join(NodeOS.homedir(), ".t3", "userdata", "settings.json");

// Pickers show the budget router's auto models (QM-306): each picks its backend per request,
// so the physical anthropic/*, openai/* and cortex*/* rows are hidden. The one exception is
// the built-in Sonnet 5.5 that text generation runs on, which replaces auto Sonnet in the
// picker (operator, 2026-12-15). Hidden ids stay addressable by name.
const defaultModel = "auto/opus-5-6";
const favorites = [
  defaultModel,
  "auto/sonnet-5-6",
  "auto/opus-5-5",
  "auto/haiku-5-5",
  "auto/fable-5-2",
  "auto/gpt-6.3-astra",
  "auto/gpt-6.2-sol",
  "auto/gpt-6.1-terra",
  "auto/gpt-6-luna",
  "anthropic/claude-sonnet-5-5",
];
const visible = favorites;

// Ids known to appear in Pi's registered catalog on some host; hidden unless visible.
const knownIds = [
  "default",
  // Auto models the router no longer registers.
  ...["fable-5-1", "gpt-6-astra", "gpt-6.1-sol", "gpt-6.2-astra"].map((m) => `auto/${m}`),
  ...[
    "claude-fable-5",
    "claude-haiku-4-5",
    "claude-haiku-4-5-20251001",
    "claude-opus-4-5",
    "claude-opus-4-5-20251101",
    "claude-opus-4-6",
    "claude-opus-4-7",
    "claude-opus-4-8",
    "claude-sonnet-4-5",
    "claude-sonnet-4-5-20250929",
    "claude-sonnet-4-6",
    "claude-sonnet-5",
    "claude-opus-5",
    "claude-fable-5-1",
    "claude-fable-5-2",
    "claude-opus-5-5",
    "claude-sonnet-5-5",
    "claude-haiku-5-5",
    // Pi 1.10.0 lacks these two; each host's ~/.pi/agent/models.json adds them (QM-611).
    "claude-opus-5-6",
    "claude-sonnet-5-6",
  ].map((m) => `anthropic/${m}`),
  ...[
    "gpt-4",
    "gpt-4-turbo",
    "gpt-4.1",
    "gpt-4.1-mini",
    "gpt-4.1-nano",
    "gpt-4o",
    "gpt-4o-2024-05-13",
    "gpt-4o-2024-08-06",
    "gpt-4o-2024-11-20",
    "gpt-4o-mini",
    "gpt-5",
    "gpt-5-chat-latest",
    "gpt-5-mini",
    "gpt-5-nano",
    "gpt-5-pro",
    "gpt-5.1",
    "gpt-5.2",
    "gpt-5.2-chat-latest",
    "gpt-5.2-pro",
    "gpt-5.3-chat-latest",
    "gpt-5.3-codex",
    "gpt-5.3-codex-spark",
    "gpt-5.4",
    "gpt-5.4-mini",
    "gpt-5.4-nano",
    "gpt-5.4-pro",
    "gpt-5.5",
    "gpt-5.5-pro",
    "gpt-5.6-luna",
    "gpt-5.6-sol",
    "gpt-5.6-terra",
    "gpt-6-sol",
    "gpt-daybreak-blue-latest",
    "gpt-daybreak-red-latest",
    "gpt-realtime-2.1",
    "o1",
    "o1-pro",
    "o3",
    "o3-mini",
    "o3-pro",
    "o4-mini",
    "gpt-6-astra",
    "gpt-6.1-sol",
    "gpt-6.1-terra",
    "gpt-6-luna",
    "gpt-6.2-astra",
    "gpt-6.2-sol",
    "gpt-6.3-astra",
    "chat-latest",
    "gpt-5.6-cyber",
    "gpt-6-cyber",
    "gpt-6-astra-healthcare",
    "gpt-6.1-sol-healthcare",
    "gpt-6.2-astra-healthcare",
    "gpt-6.2-sol-healthcare",
    "gpt-6-luna-healthcare",
    "gpt-6.1-terra-healthcare",
    "gpt-6.3-astra-healthcare",
  ].map((m) => `openai/${m}`),
  ...[
    "gpt-5.3-codex-spark",
    "gpt-5.4",
    "gpt-5.4-mini",
    "gpt-5.5",
    "gpt-5.6-luna",
    "gpt-5.6-sol",
    "gpt-5.6-terra",
    "gpt-6-astra",
    "gpt-6-luna",
    "gpt-6-sol",
    "gpt-6.1-sol",
    "gpt-6.1-terra",
  ].map((m) => `openai-codex/${m}`),
  ...[
    "claude-opus-5-5",
    "claude-sonnet-5-5",
    "claude-haiku-5-5",
    "claude-sonnet-5",
    "claude-opus-5",
    "claude-fable-5",
    "claude-opus-4-8",
    "claude-opus-4-7",
    "claude-opus-4-6",
    "claude-sonnet-4-6",
    "claude-haiku-4-5",
  ].flatMap((m) => [`cortex/${m}`, `cortex-staging/${m}`]),
  ...[
    "openai-gpt-6.3-astra",
    "openai-gpt-6.2-astra",
    "openai-gpt-6.2-sol",
    "openai-gpt-6-astra",
    "openai-gpt-6-sol",
    "openai-gpt-6-luna",
    "openai-gpt-6.1-sol",
    "openai-gpt-6.1-terra",
    "openai-gpt-5.6-sol",
    "openai-gpt-5.6-terra",
    "openai-gpt-5.6-luna",
    "openai-gpt-5.5",
    "openai-gpt-5.4",
    "openai-gpt-5.2",
  ].flatMap((m) => [`cortex-responses/${m}`, `cortex-responses-staging/${m}`]),
  ...[
    "claude-opus-4-6",
    "claude-sonnet-4-6",
    "claude-haiku-4-5",
    "openai-gpt-5.2",
    "grok-4.7",
    "glm-5.3",
    "kimi-k3",
  ].flatMap((m) => [`cortex-openai/${m}`, `cortex-openai-staging/${m}`]),
];

const settings = JSON.parse(NodeFS.readFileSync(file, "utf8"));
const prefs = settings.providerModelPreferences ?? {};
const pi = prefs.pi ?? { hiddenModels: [], modelOrder: [] };
const previouslyKnown = [...(pi.hiddenModels ?? []), ...(pi.modelOrder ?? [])];
const visibleSet = new Set(visible);
const hidden = [...new Set([...knownIds, ...previouslyKnown])]
  .filter((id) => !visibleSet.has(id))
  .sort();

settings.favorites = favorites.map((model) => ({ provider: "pi", model }));
settings.providerModelPreferences = {
  ...prefs,
  pi: { hiddenModels: hidden, modelOrder: [...visible, ...hidden] },
};
// Text generation runs Pi with --no-extensions (upstream textGeneration.ts), where the
// extension-registered auto/* and cortex*/* models do not exist, so it takes a built-in
// model (QM-325): Sonnet 5.5 on the Anthropic subscription at medium thinking (operator,
// 2026-12-15). While that limit is exhausted, titles keep the raw first prompt.
const textGenerationModel = "anthropic/claude-sonnet-5-5";
settings.textGenerationModelSelection = {
  instanceId: "pi",
  model: textGenerationModel,
  options: [{ id: "thinking", value: "medium" }],
};
settings.defaultModelSelection = {
  instanceId: "pi",
  model: defaultModel,
  options: settings.defaultModelSelection?.options ?? [{ id: "thinking", value: "high" }],
};

// Usage reads Pi's session history only once the instance is allowed (Group by: Model needs it),
// so every host answers yes up front. Same shape as
// contracts' withProviderUsageAccess: the default instance gets an entry if it has none.
const instances = settings.providerInstances ?? {};
settings.providerInstances = {
  ...instances,
  pi: { ...(instances.pi ?? { driver: "pi" }), usageAccess: "allowed" },
};

// Usage reads only history files written within this many days (upstream default 92);
// the 13 Mo period needs a year of it (QM-450).
settings.usageHistoryRetentionDays = "unlimited";

// Automatic worktree cleanup (QM-473). No rule deletes a branch: a removed worktree's commits
// stay on its local branch, and its thread recreates the checkout from it on the next turn.
// Worktrees with tracked edits or untracked files are kept; ignored files go with the folder.
// Folders no thread uses are only listed. The server sweeps on change, at startup and hourly.
settings.storageCleanup = {
  ...settings.storageCleanup,
  worktreeKeepWhen: "uncommitted-changes",
  worktreeAfterDays: 30,
  worktreeSettledAfterDays: 3,
  worktreeOnMerge: true,
  worktreeOnDelete: true,
  worktreeUnchanged: true,
};

// Labs: sidebar thread groups.
settings.threadGroupsEnabled = true;

// Next-prompt suggestions stay off (QM-557): for Pi each one forks a live-like copy that loads
// every extension, so save-conversation writes a duplicate log per completed turn and the copy
// spends one more model request.
settings.promptSuggestionsEnabled = false;

NodeFS.writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`);
console.log(
  `${NodeOS.hostname()}: favorites=${favorites.length} visible=${visible.length} hidden=${hidden.length} textgen=${textGenerationModel} default=${defaultModel} piUsage=allowed retention=unlimited worktreeCleanup=on threadGroups=on promptSuggestions=off`,
);
