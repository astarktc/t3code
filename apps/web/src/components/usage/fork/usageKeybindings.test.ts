import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { assert, describe, expect, it } from "vite-plus/test";

import { resolveShortcutCommand, type ShortcutEventLike } from "../../../keybindings";
import {
  buildKeybindingCommandOptions,
  buildKeybindingRows,
  filterKeybindingRows,
} from "../../settings/KeybindingsSettings.logic";

function event(overrides: Partial<ShortcutEventLike>): ShortcutEventLike {
  return {
    key: "",
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    ...overrides,
  };
}

describe("Usage view shortcuts", () => {
  it.each([
    ["h", "usage.group.harness"],
    ["m", "usage.group.family"],
    ["e", "usage.group.environment"],
  ] as const)("groups usage with %s on Usage", (key, command) => {
    assert.strictEqual(
      resolveShortcutCommand(event({ key }), DEFAULT_RESOLVED_KEYBINDINGS, {
        platform: "Linux",
        context: { usagePageOpen: true },
      }),
      command,
    );
  });

  it("selects the 13-month period with Cmd+Option+5 on macOS, where Cmd+Shift+5 is the screenshot toolbar", () => {
    const onMac = { platform: "MacIntel", context: { usagePageOpen: true } };
    assert.strictEqual(
      resolveShortcutCommand(
        event({ key: "5", code: "Digit5", metaKey: true, altKey: true }),
        DEFAULT_RESOLVED_KEYBINDINGS,
        onMac,
      ),
      "usage.period.year",
    );
    assert.isNull(
      resolveShortcutCommand(
        event({ key: "%", code: "Digit5", metaKey: true, shiftKey: true }),
        DEFAULT_RESOLVED_KEYBINDINGS,
        onMac,
      ),
    );
  });

  it("selects the 13-month period with mod+shift+5 elsewhere, only on Usage", () => {
    const shortcut = event({ key: "%", code: "Digit5", ctrlKey: true, shiftKey: true });
    assert.strictEqual(
      resolveShortcutCommand(shortcut, DEFAULT_RESOLVED_KEYBINDINGS, {
        platform: "Linux",
        context: { usagePageOpen: true },
      }),
      "usage.period.year",
    );
    assert.isNull(
      resolveShortcutCommand(shortcut, DEFAULT_RESOLVED_KEYBINDINGS, { platform: "Linux" }),
    );
  });

  it("orders Usage bindings and command choices in Settings like the page", () => {
    const expected = [
      "usage.open",
      "usage.group.harness",
      "usage.group.family",
      "usage.group.environment",
      "usage.cost",
      "usage.tokens",
      "usage.limits",
      "usage.period.day",
      "usage.period.week",
      "usage.period.month",
      "usage.period.quarter",
      "usage.period.year",
    ];
    // Month, quarter and 13 Mo have a macOS key and another one: one row each.
    const twoKeys = new Set(["usage.period.month", "usage.period.quarter", "usage.period.year"]);
    const expectedRows = expected.flatMap((command) =>
      twoKeys.has(command) ? [command, command] : [command],
    );
    for (const bindings of [
      DEFAULT_RESOLVED_KEYBINDINGS,
      DEFAULT_RESOLVED_KEYBINDINGS.toReversed(),
    ]) {
      expect(
        filterKeybindingRows(buildKeybindingRows(bindings), "usage").map((row) => row.command),
      ).toEqual(expectedRows);
      expect(
        buildKeybindingCommandOptions(bindings).filter((command) => command.startsWith("usage.")),
      ).toEqual(expected);
    }
  });
});
