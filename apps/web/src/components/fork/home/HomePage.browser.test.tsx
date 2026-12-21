import { RegistryContext } from "@effect/atom-react";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  IssueTrackerKind,
  type IssueDetailInput,
  type IssueListEntry,
} from "@t3tools/contracts/issue";
import * as Effect from "effect/Effect";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { environmentCatalog } from "~/connection/catalog";
import "~/index.css";
import { issueTrackerEnvironment } from "~/state/issueTrackers";
import { issueEnvironment } from "~/state/issues";
import { environmentPresentations } from "~/state/presentation";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { environmentProjects } from "~/state/projects";
import { environmentThreadShells } from "~/state/threads";
import { render } from "../../../../test/render";
import { SidebarProvider } from "~/components/ui/sidebar";
import { HomePage } from "./HomePage";
import { SidebarHome } from "./SidebarHome";

const environmentId = EnvironmentId.make("primary");
const projectId = ProjectId.make("project");
const tracker = IssueTrackerKind.make("plane");
const scope = { projectId, tracker, host: "plane", scope: "QM" };
const item: IssueListEntry = {
  ...scope,
  projectTitle: "Test",
  key: "QM-1",
  displayKey: "QM-1",
  title: "Build dashboard",
  state: { category: "open", name: "In progress" },
  author: null,
  url: "https://example.org/QM-1",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  closedAt: null,
  labels: [],
  assignees: [],
  commentCount: 0,
  itemId: "work",
  parent: null,
  targetDate: "2026-01-01",
  priority: "high",
};
const proposal: IssueListEntry = {
  ...item,
  itemId: "pending",
  key: "QM-2",
  displayKey: "QM-2",
  title: "A proposal",
  intakeStatus: "pending",
};

function setup(connectionDetail: string | null = null) {
  const input: IssueDetailInput = { ...scope, key: item.key };
  const withBlockers: IssueDetailInput = { ...input, blockers: true };
  const detail = { ...item, body: "Work description", comments: [] };
  const seeds = [
    [primaryEnvironmentIdAtom, environmentId],
    [environmentCatalog.catalogAtom, AsyncResult.success({ isReady: true, entries: new Map() })],
    [
      environmentPresentations.presentationAtom(environmentId),
      {
        entry: { target: { _tag: "PrimaryConnectionTarget", label: "Test" } },
        connection: { phase: "connected" },
        serverConfig: { environment: { capabilities: { issues: true } } },
      },
    ],
    [
      environmentProjects.projectsAtom,
      [
        { id: ProjectId.make("other"), environmentId, title: "Other" },
        { id: projectId, environmentId, title: "Test" },
      ],
    ],
    [environmentThreadShells.visibleThreadShellsAtom, []],
    [
      issueTrackerEnvironment.connections({ environmentId, input: {} }),
      AsyncResult.success({
        bindings: connectionDetail
          ? {}
          : {
              other: { tracker, scope: "AI", additionalScopes: ["LAB", "QM"] },
              [projectId]: { tracker, scope: "QM", additionalScopes: ["AI", "LAB"] },
            },
        trackers: [{ tracker, host: "plane", connected: true, detail: connectionDetail }],
      }),
    ],
    [issueEnvironment.detail({ environmentId, input }), AsyncResult.success(detail)],
    [
      issueEnvironment.detail({ environmentId, input: withBlockers }),
      AsyncResult.success({ ...detail, blockers: { blockedBy: [], blocking: [] } }),
    ],
  ] as const;
  const registry = AtomRegistry.make({
    initialValues: seeds.map(([atom, value]) => [atom, value, { skipInitialRun: true }] as const),
  });
  for (const [atom] of seeds) registry.mount<unknown>(atom);
  return { registry, [Symbol.dispose]: () => registry.dispose() };
}

it("keeps Intake separate and layout local; only explicit inspection reads details and then blockers", async () => {
  using state = setup();
  using list = vi.spyOn(issueEnvironment.listPage, "run").mockImplementation((_, { input }) =>
    Effect.succeed({
      entries: input.intake
        ? [proposal]
        : [
            { ...item, parent: { itemId: "root", key: null } },
            {
              ...item,
              key: "QM-3",
              displayKey: "QM-3",
              itemId: "root",
              title: "Ship workspace improvements",
              state: { category: "closed", name: "Done" },
            },
            {
              ...item,
              key: "QM-4",
              displayKey: "QM-4",
              itemId: "closed",
              title: "Make old work inspectable",
              state: { category: "closed", name: "Done" },
            },
          ],
      nextCursors: {},
      errors: [],
      scopes: [scope],
      viewers: {},
      trackers: [
        {
          tracker,
          host: "plane",
          projectCount: 1,
          configured: true,
          detail: null,
          capabilities: null,
        },
      ],
    }),
  );
  using detail = vi.spyOn(issueEnvironment, "detail");
  await using screen = await render(
    <RegistryContext value={state.registry}>
      <HomePage />
    </RegistryContext>,
  );
  await expect.element(screen.getByText("Build dashboard")).toBeVisible();
  await expect.element(screen.getByText("A proposal")).toBeVisible();
  expect(list.mock.calls.map(([, { input }]) => [input.projectId, input.scopes])).toEqual([
    [projectId, ["QM"]],
    [projectId, ["QM"]],
  ]);
  expect(screen.container.textContent).toContain("1 open");
  expect(screen.getByRole("button", { name: /Build dashboard/ }).element().textContent).toContain(
    "Target: 2026-01-01",
  );
  await expect.element(screen.getByText("Ship workspace improvements")).toBeVisible();
  await screen.getByRole("button", { name: /Completed/ }).click();
  await expect.element(screen.getByText("Make old work inspectable")).toBeVisible();
  await screen.getByRole("checkbox", { name: "Select QM-1" }).click();
  await screen.getByText("Compact").click();
  await screen.getByRole("button", { name: "2" }).click();
  await screen.getByRole("button", { name: /Review selection/ }).click();
  expect(list).toHaveBeenCalledTimes(2);
  expect(detail).not.toHaveBeenCalled();
  await screen.getByText("Build dashboard").click();
  await expect.element(page.getByText("Work description")).toBeVisible();
  expect(detail).not.toHaveBeenCalledWith(
    expect.objectContaining({ input: expect.objectContaining({ blockers: true }) }),
  );
  await page.getByRole("button", { name: "Check blockers" }).click();
  await expect.element(page.getByText("No blockers")).toBeVisible();
  expect(list).toHaveBeenCalledTimes(2);
});

it("does not treat a rate-limited Plane connection as a missing binding or retry it", async () => {
  using state = setup("Plane HTTP 429: do not display");
  using list = vi.spyOn(issueEnvironment.listPage, "run");
  await using screen = await render(
    <RegistryContext value={state.registry}>
      <HomePage />
    </RegistryContext>,
  );
  expect(screen.container.textContent).toContain("Plane rate limit");
  expect(screen.container.textContent).not.toContain("do not display");
  expect(list).not.toHaveBeenCalled();
});

it("lists Home in the sidebar only where a project is bound to QM", async () => {
  const sidebar = (state: ReturnType<typeof setup>) => {
    const router = createRouter({
      routeTree: createRootRoute({
        component: () => (
          <SidebarProvider>
            <SidebarHome />
            <span>Footer</span>
          </SidebarProvider>
        ),
      }),
      history: createMemoryHistory(),
    });
    return render(
      <RegistryContext value={state.registry}>
        <RouterProvider router={router as never} />
      </RegistryContext>,
    );
  };
  using bound = setup();
  await using withQm = await sidebar(bound);
  await expect.element(withQm.getByRole("button", { name: "Home" })).toBeVisible();
  using unbound = setup("no bindings");
  await using withoutQm = await sidebar(unbound);
  await expect.element(withoutQm.getByText("Footer")).toBeVisible();
  expect(withoutQm.container.textContent).not.toContain("Home");
});
