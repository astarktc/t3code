import type { KeybindingRule } from "@t3tools/contracts/keybindings";

/**
 * Default keys of our Usage views. Fork-owned: spread into `DEFAULT_KEYBINDINGS` in
 * `../keybindings.ts`. A changed default reaches no installed host by itself: the server writes
 * every default into keybindings.json once (fork-infra/README.md, Patch triage).
 */
export const FORK_USAGE_DEFAULT_KEYBINDINGS: ReadonlyArray<KeybindingRule> = [
  { key: "h", command: "usage.group.harness", when: "usagePageOpen" },
  { key: "m", command: "usage.group.family", when: "usagePageOpen" },
  { key: "e", command: "usage.group.environment", when: "usagePageOpen" },
  // Like upstream's month and quarter keys: macOS takes Cmd+Shift+5 for its screenshot toolbar.
  { key: "mod+shift+5", command: "usage.period.year", when: "usagePageOpen && !isMac" },
  { key: "mod+alt+5", command: "usage.period.year", when: "usagePageOpen && isMac" },
];
