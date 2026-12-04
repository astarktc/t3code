import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { useRightPanelStore } from "../rightPanelStore";

const threadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
};
const projectId = ProjectId.make("project");
const plane = IssueTrackerKind.make("plane");

const serverConfig = vi.hoisted(() => ({
  availableEditors: [],
  environment: { platform: { os: "darwin" }, capabilities: { issues: true } },
}));
const answers = vi.hoisted(() => ({ trackers: null as unknown, detail: null as unknown }));

vi.mock(import("../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const config = Atom.make(() => serverConfig);
  // A link click reads the configs at click time, through the app's atom registry.
  const configs = Atom.make(() => new Map([[threadRef.environmentId, serverConfig]]));
  return {
    ...actual,
    serverEnvironment: { ...actual.serverEnvironment, configValueAtom: (() => config) as never },
    environmentServerConfigsAtom: configs as never,
  };
});
const projects = vi.hoisted(() => () => [
  { id: "project", environmentId: "environment", repositoryIdentity: null },
]);
vi.mock(import("../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: projects as never,
  readProjects: projects as never,
  useServerConfigs: (() => new Map([[threadRef.environmentId, serverConfig]])) as never,
}));
// The message reads the tracker connections; its hover card reads the issue.
vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((atom: { label?: readonly [string, ...unknown[]] } | null) => ({
    data:
      atom === null
        ? null
        : atom.label?.[0].includes("issue-trackers:connections")
          ? answers.trackers
          : answers.detail,
    dataUpdatedAt: 0,
    error: null,
    failure: null,
    isPending: false,
    isSuccess: atom !== null,
    refresh: () => undefined,
  })) as never,
}));
vi.mock(import("../remoteOpen"), async (original) => ({
  ...(await original()),
  useRemoteOpenResolution: () => ({ state: { mode: "local-exec" }, isResolved: true }) as never,
}));

import ChatMarkdown from "./ChatMarkdown";
import { FileMarkdownPreview } from "./files/FileMarkdownPreview";
import { markdownPieces } from "./files/markdownPieces";

const connected = {
  trackers: [
    {
      tracker: plane,
      displayName: "Plane",
      host: "plane",
      scopeNoun: "project",
      credential: { label: "API key", helpUrl: null },
      connected: true,
      account: "julius",
      detail: null,
      workspace: "plane.acme.test/acme",
      fields: { site: "https://plane.acme.test", workspace: "acme" },
      scopes: [{ key: "QM", name: "Quartermaster" }],
    },
  ],
  bindings: { [projectId]: { tracker: plane, scope: "QM" } },
};

/** Records what the panel is asked to open, and restores the store's own action after. */
function stubOpenIssue() {
  const { openIssue: real } = useRightPanelStore.getState();
  const openIssue = vi.fn();
  useRightPanelStore.setState({ openIssue });
  return Object.assign(openIssue, {
    [Symbol.dispose]: () => useRightPanelStore.setState({ openIssue: real }),
  });
}

async function renderMarkdown(text: string) {
  answers.trackers = connected;
  answers.detail = {
    scope: "QM",
    displayKey: "QM-438",
    title: "Dashboard over the main projects",
    state: { category: "open", name: "In Progress" },
    author: { login: "julius" },
    createdAt: "2026-12-02T00:00:00Z",
  };
  const screen = await render(<ChatMarkdown cwd="/work" threadRef={threadRef} text={text} />);
  const links = () => [...screen.container.querySelectorAll("a")];
  return Object.assign(screen, { links });
}

it("opens a bare work-item key in the issue panel, as its Plane link would", async () => {
  using openIssue = stubOpenIssue();
  await using screen = await renderMarkdown("Picked up QM-438 today.");
  const [link, ...rest] = screen.links();
  expect(rest).toEqual([]);
  expect(link?.textContent).toBe("QM-438");
  expect(link?.getAttribute("href")).toBe("https://plane.acme.test/acme/browse/QM-438/");
  // It copies as the key it was written as.
  expect(link?.getAttribute("data-markdown-copy")).toBe("QM-438");

  await userEvent.hover(link!);
  await expect.element(page.getByText("Dashboard over the main projects")).toBeVisible();

  await act(async () => link!.click());
  expect(openIssue).toHaveBeenCalledWith(threadRef, {
    projectId,
    tracker: plane,
    host: "plane",
    scope: "QM",
    key: "QM-438",
    url: "https://plane.acme.test/acme/browse/QM-438/",
  });
});

it("leaves code blocks, partial code spans and prefixes no Plane project has alone", async () => {
  await using screen = await renderMarkdown(
    ["UTF-8, GPT-6 and AI-7; `QM-1 later` but `QM-2`.", "", "```", "QM-3", "```"].join("\n"),
  );
  expect(screen.links().map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
    ["QM-2", "https://plane.acme.test/acme/browse/QM-2/"],
  ]);
});

it("links a bare key in a Markdown file preview, which renders a tree parsed before", async () => {
  answers.trackers = connected;
  const [piece] = markdownPieces("Picked up QM-438 today.\n", false);
  await using screen = await render(
    <FileMarkdownPreview
      cwd="/work"
      relativePath="notes.md"
      piece={piece!}
      threadRef={threadRef}
      workspaceMutationId={null}
    />,
  );
  const links = [...screen.container.querySelectorAll("a")];
  expect(links.map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
    ["QM-438", "https://plane.acme.test/acme/browse/QM-438/"],
  ]);
});
