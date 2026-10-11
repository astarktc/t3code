/**
 * Keybinding commands of our Usage views (Group by: Harness / Model / Env and the 13 Mo
 * period). Fork-owned: spread into `STATIC_KEYBINDING_COMMANDS` in `../keybindings.ts`, so the
 * ids decode wherever upstream's do. Their defaults are in
 * `packages/shared/src/fork/usageKeybindings.ts`.
 */
export const FORK_USAGE_KEYBINDING_COMMANDS = [
  "usage.group.harness",
  "usage.group.family",
  "usage.group.environment",
  "usage.period.year",
] as const;
