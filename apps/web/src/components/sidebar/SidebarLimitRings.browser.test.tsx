import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { LimitRings } from "./SidebarLimitRings";

const checkedAt = "2026-12-04T12:00:00.000Z";

function provider(
  driver: string,
  email: string,
  windows: readonly ServerProviderUsageWindow[],
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(driver),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated", email },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: { checkedAt, windows },
  };
}

const claude = provider("claudeAgent", "alex@example.com", [
  { id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 40 },
]);
const antigravity = provider("antigravity", "alex@example.com", [
  { id: "3p-5h", kind: "session", label: "Claude and GPT models · 5-hour", usedPercent: 0 },
  { id: "gemini-5h", kind: "session", label: "Gemini Models · 5-hour", usedPercent: 75 },
  { id: "gemini-weekly", kind: "weekly", label: "Gemini Models · Weekly", usedPercent: 8 },
]);
const presentations = new Map([
  [
    EnvironmentId.make("mbp"),
    { entry: { target: { label: "MBP" } }, serverConfig: { providers: [claude, antigravity] } },
  ],
  [
    EnvironmentId.make("gpc"),
    { entry: { target: { label: "GPC" } }, serverConfig: { providers: [antigravity] } },
  ],
]);

it("rings each account, opens its card on hover and Usage on click, and collapses", async () => {
  localStorage.removeItem("t3code:sidebar:limits-expanded");
  const onOpenUsage = vi.fn();
  await using screen = await render(
    <LimitRings
      presentations={presentations}
      now={Date.parse(checkedAt)}
      onOpenUsage={onOpenUsage}
    />,
  );

  const weeklyOnly = screen.getByRole("link", { name: "Claude, Weekly: 60% left" });
  const gemini = screen.getByRole("link", {
    name: "Antigravity, Weekly: 92% left, 5-hour: 25% left",
  });
  await expect.element(weeklyOnly).toBeVisible();
  // A weekly-only account draws its track and arc, with no empty inner track.
  expect(weeklyOnly.element().querySelectorAll("circle")).toHaveLength(2);
  expect(gemini.element().querySelectorAll("circle")).toHaveLength(4);

  await userEvent.hover(gemini);
  await expect.element(screen.getByText("MBP, GPC")).toBeVisible();
  await expect.element(screen.getByText("5-hour", { exact: true })).toBeVisible();
  await expect.element(screen.getByText(/Claude and GPT models/)).not.toBeInTheDocument();

  await userEvent.click(weeklyOnly);
  expect(onOpenUsage).toHaveBeenCalled();
  expect(screen.router?.state.location.pathname).toBe("/usage");

  await userEvent.click(screen.getByTestId("sidebar-limits-toggle"));
  await expect.element(weeklyOnly).not.toBeInTheDocument();
  expect(localStorage.getItem("t3code:sidebar:limits-expanded")).toBe("false");
});
