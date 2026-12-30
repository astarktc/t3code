import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  IssueOperationError,
  IssueTrackerKind,
  type IssueCommentInput,
  type IssueDecideIntakeInput,
  type IssueDetail,
  type IssueListEntry,
  type IssueListInput,
  type IssueListResult,
  type IssueRef,
} from "@t3tools/contracts/issue";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { ToastProvider } from "~/components/ui/toast";
import "~/index.css";
import { environmentCatalog } from "~/connection/catalog";
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import {
  answerRpc,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  PROJECT_ID,
  type FakeDriver,
} from "../../../../test/fakeEnvironment";
import { render } from "../../../../test/render";
import { IssueDetailPanel } from "../IssueDetailPanel";

// The socket is the only fake layer: commands, permissions, refreshes and drafts are the app's own.
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fakeEnvironment.ts can only be installed this way, as in the suites already on the rule's allowlist
vi.mock(
  "../../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

const SITE = "https://plane.example.org/team";
const STATES = [
  { category: "open", name: "Todo" },
  { category: "open", name: "Backlog" },
  { category: "open", name: "Scheduled" },
  { category: "closed", name: "Done" },
] as const;

const failure = (detail: string, reason?: IssueOperationError["reason"]) =>
  Effect.fail(
    new IssueOperationError({
      operation: "decideIntake",
      detail,
      ...(reason === undefined ? {} : { reason }),
    }),
  );

function entryOf(key: string, title: string): IssueListEntry {
  return {
    tracker: IssueTrackerKind.make("plane"),
    host: "plane",
    scope: "QM",
    key,
    displayKey: key,
    title,
    url: `${SITE}/browse/${key}/`,
    author: null,
    state: { category: "open", name: "Todo" },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    closedAt: null,
    assignees: [],
    labels: [],
    commentCount: 0,
    projectId: PROJECT_ID,
    projectTitle: "render",
    itemId: `item-${key}`,
  };
}

/** A Plane project whose proposals answer over the fake socket. Keys differ per test: drafts live on. */
function fakePlane(keys: ReadonlyArray<string>, options: { readonly olderServer?: boolean } = {}) {
  const states = new Map<string, string | "closed">();
  const comments = new Map<string, string[]>();
  const sent: string[] = [];
  const posts: IssueCommentInput[] = [];
  const decisions: IssueDecideIntakeInput[] = [];
  const searches: IssueListInput[] = [];
  const next: {
    /** Plane keeps the comment, but the answer that says so is lost. */
    unanswered?: Effect.Effect<never, IssueOperationError>;
    comment?: Effect.Effect<never, IssueOperationError>;
    decide?: Effect.Effect<void, IssueOperationError>;
    detail?: Effect.Effect<never, IssueOperationError>;
    list?: (input: IssueListInput) => Effect.Effect<Partial<IssueListResult>>;
  } = {};

  const detail = (key: string): IssueDetail => {
    const state = states.get(key);
    const pending = state === undefined;
    const posted = comments.get(key) ?? [];
    return {
      ...entryOf(key, `Proposal ${key}`),
      url: pending
        ? `${SITE}/projects/p1/intake?currentTab=open&inboxIssueId=item-${key}`
        : `${SITE}/browse/${key}/`,
      state: { category: "open", name: state ?? "Pending in Intake" },
      ...(pending ? { intakeStatus: "pending" as const, stateGroup: "triage" as const } : {}),
      writable: true,
      capabilities: {
        create: true,
        edit: true,
        comment: true,
        labels: true,
        assignees: true,
        reactions: false,
        templates: false,
        linkedPullRequests: false,
        events: true,
        search: true,
      },
      viewerPermissions: {
        setState: !(pending && options.olderServer),
        comment: !pending,
        ...(pending && !options.olderServer ? { intakeComment: true } : {}),
        edit: !pending,
        labels: !pending,
        assignees: !pending,
      },
      states: pending && options.olderServer ? [] : STATES,
      viewer: "alex",
      body: "",
      commentCount: posted.length,
      comments: posted.map((body, index) => ({
        id: `${key}-${index}`,
        author: { login: "alex", name: null, avatarUrl: null },
        body,
        createdAt: "2026-01-02T00:00:00.000Z",
        url: null,
      })),
      commentsCursor: null,
      events: [],
      linkedPullRequests: [],
    };
  };

  const stack = new DisposableStack();
  stack.use(installFakeEnvironment([]));
  stack.use(
    answerRpc(WS_METHODS.issuesDetail, ({ key }: IssueRef) =>
      states.get(key) === "closed" || !keys.includes(key)
        ? failure(`No work item ${key}.`)
        : (next.detail ?? Effect.sync(() => detail(key))),
    ),
  );
  stack.use(
    answerRpc(WS_METHODS.issuesComment, (input: IssueCommentInput) => {
      sent.push(`comment ${input.key}: ${input.body}`);
      posts.push(input);
      const { comment, unanswered } = next;
      delete next.comment;
      delete next.unanswered;
      return (
        comment ??
        Effect.andThen(
          Effect.sync(
            () => void comments.set(input.key, [...(comments.get(input.key) ?? []), input.body]),
          ),
          unanswered ?? Effect.void,
        )
      );
    }),
  );
  stack.use(
    answerRpc(WS_METHODS.issuesDecideIntake, (input: IssueDecideIntakeInput) => {
      sent.push(`${input.decision} ${input.key}`);
      decisions.push(input);
      const { decide } = next;
      delete next.decide;
      return Effect.andThen(
        decide ?? Effect.void,
        Effect.sync(
          () => void states.set(input.key, input.decision === "accept" ? input.state! : "closed"),
        ),
      );
    }),
  );
  stack.use(
    answerRpc(WS_METHODS.issuesList, (input: IssueListInput) => {
      searches.push(input);
      const answer: IssueListResult = {
        viewers: {},
        trackers: [],
        entries: [
          entryOf("QM-7", "The original"),
          { ...entryOf("QM-8", "Another proposal"), intakeStatus: "pending" as const },
          { ...entryOf("AI-9", "Another project's issue"), scope: "AI" },
        ],
        errors: [],
        nextCursors: {},
      };
      return Effect.map(next.list?.(input) ?? Effect.succeed({}), (page) => ({
        ...answer,
        ...page,
      }));
    }),
  );
  stack.defer(appAtomRegistry.mount(environmentCatalog.catalogAtom));
  return {
    states,
    comments,
    sent,
    posts,
    decisions,
    searches,
    next,
    [Symbol.dispose]: () => stack.dispose(),
  };
}

const panel = (
  key: string,
  {
    onSelectIssue,
    host,
    width,
  }: { onSelectIssue?: (reference: IssueRef) => void; host?: string; width?: number } = {},
) => (
  <AppAtomRegistryProvider>
    <ToastProvider>
      <div style={{ height: 700, width }}>
        <IssueDetailPanel
          environmentId={ENVIRONMENT_ID as EnvironmentId}
          reference={{
            projectId: PROJECT_ID,
            tracker: IssueTrackerKind.make("plane"),
            ...(host === undefined ? {} : { host }),
            scope: "QM",
            key,
          }}
          url={`${SITE}/browse/${key}/`}
          onSelectIssue={onSelectIssue}
        />
      </div>
    </ToastProvider>
  </AppAtomRegistryProvider>
);

const trigger = page.getByRole("button", { name: "Issue state, Pending in Intake" });
const composer = page.getByRole("textbox", { name: "Add a comment" });
const dialog = page.getByRole("dialog");
const button = (name: string) => page.getByRole("button", { name, exact: true });
async function pick(item: string) {
  await trigger.click();
  await page.getByRole("menuitem", { name: item }).click();
}

describe("deciding a pending Intake entry in the issue panel (QM-637)", () => {
  it("accepts into Backlog at once and shows the ordinary issue in place", async () => {
    using plane = fakePlane(["QM-101"]);
    await using _screen = await render(panel("QM-101"));
    await trigger.click();
    await expect
      .element(page.getByRole("menuitem").first())
      .toHaveTextContent("Accept into Backlog");
    await page.getByRole("menuitem", { name: "Accept into Backlog" }).click();

    await expect.element(button("Issue state, Backlog")).toBeVisible();
    await expect.element(button("Edit title")).toBeVisible();
    await expect.element(dialog).not.toBeInTheDocument();
    expect(plane.decisions).toEqual([
      expect.objectContaining({
        key: "QM-101",
        itemId: "item-QM-101",
        decision: "accept",
        state: "Backlog",
      }),
    ]);
  });

  it("asks for a date before accepting into Scheduled", async () => {
    using plane = fakePlane(["QM-102"]);
    await using _screen = await render(panel("QM-102"));
    await pick("Scheduled…");
    await expect.element(button("Accept")).toBeDisabled();
    await userEvent.fill(page.getByLabelText("Scheduled for"), "2020-01-01");
    await expect.element(button("Accept")).toBeDisabled();
    await userEvent.fill(page.getByLabelText("Scheduled for"), "2099-03-04");
    await button("Accept").click();
    await expect.element(button("Issue state, Scheduled")).toBeVisible();
    expect(plane.decisions).toEqual([
      expect.objectContaining({ state: "Scheduled", due: "2099-03-04" }),
    ]);
  });

  it("declines after a confirmation, shows the outcome, and keeps the unposted draft", async () => {
    using plane = fakePlane(["QM-103"]);
    await using screen = await render(panel("QM-103"));
    await userEvent.fill(composer, "Not this quarter.");
    await pick("Decline…");
    await button("Cancel").click();
    await expect.element(dialog).not.toBeInTheDocument();
    expect(plane.sent).toEqual([]);

    await pick("Decline…");
    await button("Decline without posting").click();
    await expect.element(page.getByText("QM-103 was declined")).toBeVisible();
    await expect.element(page.getByText("Could not load this issue")).not.toBeInTheDocument();
    await expect
      .element(page.getByLabelText("Your unsent comment"))
      .toHaveValue("Not this quarter.");
    expect(plane.sent).toEqual(["decline QM-103"]);

    // Closing and reopening the panel finds the outcome again, not a missing issue.
    await screen.rerender(null);
    await screen.rerender(panel("QM-103"));
    await expect.element(page.getByText("QM-103 was declined")).toBeVisible();
  });

  it("marks a duplicate of an ordinary issue of the same project", async () => {
    using plane = fakePlane(["QM-104"]);
    const onSelectIssue = vi.fn();
    await using _screen = await render(panel("QM-104", { onSelectIssue }));
    await pick("Mark as duplicate…");
    await expect.element(button("Mark as duplicate")).toBeDisabled();
    await page.getByRole("combobox", { name: "Choose the original issue" }).click();
    await userEvent.fill(page.getByRole("combobox", { name: "Search issues in QM" }), "original");
    await vi.waitFor(() =>
      expect(plane.searches.at(-1)).toMatchObject({
        state: "all",
        scopes: ["QM"],
        query: "original",
      }),
    );
    await expect.element(page.getByRole("option", { name: /The original/ })).toBeVisible();
    expect(page.getByRole("option").elements()).toHaveLength(1);
    await page.getByRole("option", { name: /The original/ }).click();
    await button("Mark as duplicate").click();

    await expect.element(page.getByText("QM-104 is a duplicate of QM-7")).toBeVisible();
    expect(plane.decisions).toEqual([
      expect.objectContaining({ decision: "duplicate", target: "QM-7" }),
    ]);
    await button("Open QM-7").click();
    expect(onSelectIssue).toHaveBeenCalledWith(expect.objectContaining({ key: "QM-7" }));
  });

  it("carries a search on past a slice without a match, and drops a page of an older search", async () => {
    using plane = fakePlane(["QM-114"]);
    const held = Promise.withResolvers<void>();
    plane.next.list = ({ query, cursors }) => {
      if (query === "old" && cursors)
        return Effect.as(
          Effect.promise(() => held.promise),
          { entries: [entryOf("QM-9", "Old search's match")] },
        );
      return Effect.succeed(
        cursors
          ? {
              entries: [
                query === "by keyboard"
                  ? entryOf("QM-6", "An older one")
                  : entryOf("QM-7", "The original"),
              ],
            }
          : { entries: [], nextCursors: { "plane qm": `after-300-${query}` } },
      );
    };
    await using _screen = await render(panel("QM-114"));
    await pick("Mark as duplicate…");
    await page.getByRole("combobox", { name: "Choose the original issue" }).click();
    const search = page.getByRole("combobox", { name: "Search issues in QM" });
    await userEvent.fill(search, "old");
    await vi.waitFor(() => expect(plane.searches.at(-1)?.query).toBe("old"));
    await expect.element(page.getByText("No match so far.")).toBeVisible();
    await button("Load more").click();
    await vi.waitFor(() => expect(plane.searches.at(-1)?.cursors).toBeDefined());

    await userEvent.fill(search, "later match");
    await vi.waitFor(() => expect(plane.searches.at(-1)?.query).toBe("later match"));
    await button("Load more").click();
    await expect.element(page.getByRole("option", { name: /The original/ })).toBeVisible();
    expect(plane.searches.at(-1)).toMatchObject({
      state: "all",
      projectId: PROJECT_ID,
      host: "plane",
      scopes: ["QM"],
      query: "later match",
      cursors: { "plane qm": "after-300-later match" },
    });
    await expect.element(button("Load more")).not.toBeInTheDocument();
    // Left on the button, the focus would go with it and close the popup.
    await expect.element(search).toHaveFocus();
    await page.getByRole("option", { name: /The original/ }).click();
    await page.getByRole("combobox", { name: "Original issue, QM-7: The original" }).click();

    // The older search's page arrives now, and must not take the place of the later one's.
    held.resolve();
    await userEvent.fill(search, "old");
    await expect.element(page.getByText("No match so far.")).toBeVisible();
    await userEvent.fill(search, "later match");
    await expect.element(page.getByRole("option", { name: /The original/ })).toBeVisible();
    expect(page.getByRole("option").elements()).toHaveLength(1);

    await userEvent.fill(search, "by keyboard");
    await vi.waitFor(() => expect(plane.searches.at(-1)?.query).toBe("by keyboard"));
    await expect.element(button("Load more")).toBeVisible();
    await userEvent.keyboard("{Tab}");
    await expect.element(button("Load more")).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByRole("option", { name: /An older one/ })).toBeVisible();
    await expect.element(search).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect
      .element(page.getByRole("combobox", { name: "Original issue, QM-6: An older one" }))
      .toBeVisible();
  });

  it("stops when the comment fails, and never posts it twice when the decision fails", async () => {
    using plane = fakePlane(["QM-105"]);
    await using _screen = await render(panel("QM-105"));
    await userEvent.fill(composer, "Good idea.");
    plane.next.comment = failure("You cannot comment.", "read-only");
    await button("Comment").click();
    await expect.element(page.getByText("You cannot comment.").first()).toBeVisible();
    await expect.element(composer).toHaveValue("Good idea.");

    await pick("Accept into Backlog");
    plane.next.comment = failure("Comments are down.", "read-only");
    await button("Post comment and accept").click();
    await expect.element(page.getByText("Comments are down.").first()).toBeVisible();
    expect(plane.sent).toEqual(["comment QM-105: Good idea.", "comment QM-105: Good idea."]);
    await expect
      .element(
        page
          .getByRole("region", { name: "Your unsent comment" })
          .getByText("Good idea.", { exact: true }),
      )
      .toBeVisible();

    plane.next.decide = failure("Plane ignored the decision.");
    await button("Post comment and accept").click();
    await expect.element(page.getByText("Plane ignored the decision.").first()).toBeVisible();
    await expect.element(button("Post comment and accept")).not.toBeInTheDocument();
    await button("Accept").click();
    await expect.element(button("Issue state, Backlog")).toBeVisible();
    await expect.element(composer).toHaveValue("");
    expect(plane.sent).toEqual([
      "comment QM-105: Good idea.",
      "comment QM-105: Good idea.",
      "comment QM-105: Good idea.",
      "accept QM-105",
      "accept QM-105",
    ]);
    expect(plane.comments.get("QM-105")).toEqual(["Good idea."]);
    expect(new Set(plane.posts.map((post) => post.intakeItemId))).toEqual(new Set(["item-QM-105"]));
  });

  it("decides nothing on an unanswered comment, and finds it in the thread instead of resending", async () => {
    using plane = fakePlane(["QM-112"]);
    await using _screen = await render(panel("QM-112"));
    await userEvent.fill(composer, "Good idea.");
    await pick("Accept into Backlog");
    plane.next.unanswered = failure("Plane returned HTTP 502.");
    await button("Post comment and accept").click();

    await expect.element(page.getByText(/so nothing was decided/).first()).toBeVisible();
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(page.getByText("Good idea.", { exact: true })).toBeVisible();
    await expect.element(composer).toHaveValue("");

    await pick("Accept into Backlog");
    await expect.element(button("Issue state, Backlog")).toBeVisible();
    expect(plane.sent).toEqual(["comment QM-112: Good idea.", "accept QM-112"]);
  });

  it("holds an unconfirmed composer comment until the thread was read and the viewer says", async () => {
    using plane = fakePlane(["QM-113"]);
    const body = `Please split this.${"\n- one more part".repeat(12)}`;
    plane.comments.set(
      "QM-113",
      Array.from({ length: 12 }, (_, index) => `Earlier comment ${index + 1}`),
    );
    await using screen = await render(panel("QM-113", { width: 320 }));
    await userEvent.fill(composer, body);
    plane.next.comment = failure("Plane could not be reached.");
    plane.next.detail = failure("Plane could not be reached.");
    await button("Comment").click();

    await expect.element(page.getByText("This comment may already be posted")).toBeVisible();
    await expect.element(page.getByText("Please split this.", { exact: false })).toBeVisible();
    await expect.element(composer).not.toBeInTheDocument();
    await expect.element(button("Check again")).toBeEnabled();
    await expect.element(button("It was not posted")).toBeDisabled();

    // The viewer looks for it among the newest comments, so those must scroll clear of the card.
    const card = page.getByRole("region", { name: "Unconfirmed comment" }).element();
    const newest = page.getByText("Earlier comment 12").element();
    const activity = screen.container.querySelector("[data-pull-request-summary-scroll]")!;
    await vi.waitFor(() => {
      activity.scrollTop = activity.scrollHeight;
      expect(newest.getBoundingClientRect().bottom).toBeLessThanOrEqual(
        card.getBoundingClientRect().top,
      );
    });

    await pick("Decline…");
    await expect.element(button("Decline without posting")).toBeVisible();
    await expect.element(button("Post comment and decline")).not.toBeInTheDocument();
    await button("Cancel").click();

    delete plane.next.detail;
    await button("Check again").click();
    await button("It was not posted").click();
    await expect.element(composer).toHaveValue(body);
    expect(plane.sent).toEqual([`comment QM-113: ${body}`]);

    await button("Comment").click();
    await expect.element(composer).toHaveValue("");
    expect(plane.comments.get("QM-113")?.slice(12)).toEqual([body]);
    expect(plane.posts.map((post) => post.intakeItemId)).toEqual(["item-QM-113", "item-QM-113"]);
  });

  it("keeps the draft across the URL change when accepted without posting", async () => {
    using plane = fakePlane(["QM-106"]);
    await using _screen = await render(panel("QM-106"));
    await userEvent.fill(composer, "Still thinking.");
    await pick("Accept into Backlog");
    await button("Accept without posting").click();
    await expect.element(button("Issue state, Backlog")).toBeVisible();
    await expect.element(composer).toHaveValue("Still thinking.");
    expect(plane.sent).toEqual(["accept QM-106"]);
  });

  it("re-reads after a decision that failed part way", async () => {
    using plane = fakePlane(["QM-107"]);
    await using _screen = await render(panel("QM-107"));
    await expect.element(trigger).toBeVisible();
    plane.next.decide = Effect.andThen(
      Effect.sync(() => void plane.states.set("QM-107", "Backlog")),
      failure("QM-107 was accepted, but moving it to Todo could not be confirmed."),
    );
    await pick("Todo");
    await expect.element(page.getByText(/could not be confirmed/).first()).toBeVisible();
    await expect.element(button("Issue state, Backlog")).toBeVisible();
  });

  it("sends one decision, for the entry it was asked about, while the panel moves on", async () => {
    using plane = fakePlane(["QM-108", "QM-109"]);
    const held = Promise.withResolvers<void>();
    plane.next.decide = Effect.promise(() => held.promise);
    await using screen = await render(panel("QM-108"));
    await pick("Decline…");
    await button("Decline").click();
    await expect.element(button("Decline")).toBeDisabled();

    // The same panel instance now shows another entry: no dialog, no lock, no outcome carries over.
    await screen.rerender(panel("QM-109"));
    await expect.element(page.getByRole("heading", { name: "Proposal QM-109" })).toBeVisible();
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(trigger).toBeEnabled();
    await userEvent.fill(composer, "About 109.");

    // Reopened while its decision is still out, the first entry cannot be decided again.
    await screen.rerender(panel("QM-108"));
    await expect.element(button("Declining…")).toBeDisabled();
    await screen.rerender(panel("QM-109"));
    held.resolve();
    await vi.waitFor(() => expect(plane.states.get("QM-108")).toBe("closed"));
    await expect.element(composer).toHaveValue("About 109.");
    await expect.element(trigger).toBeEnabled();
    expect(plane.sent).toEqual(["decline QM-108"]);

    await screen.rerender(panel("QM-108"));
    await expect.element(page.getByText("QM-108 was declined")).toBeVisible();
  });

  it("offers an unsent comment back when the entry was closed in Plane", async () => {
    using plane = fakePlane(["QM-110"]);
    await using screen = await render(panel("QM-110"));
    await userEvent.fill(composer, "Too late?");
    plane.states.set("QM-110", "closed");
    await button("Refresh issue").click();
    await expect.element(page.getByText("Could not refresh this issue")).toBeVisible();
    await expect.element(composer).toHaveValue("Too late?");

    // A first read, as after a reload of the entry, has no earlier answer to fall back on.
    await screen.rerender(null);
    await screen.rerender(panel("QM-110", { host: "plane" }));
    await expect.element(page.getByText("Could not load this issue")).toBeVisible();
    await expect.element(page.getByLabelText("Your unsent comment")).toHaveValue("Too late?");
    await button("Discard").click();
    await expect.element(page.getByLabelText("Your unsent comment")).not.toBeInTheDocument();
  });

  it("stays read-only where the server grants no decision", async () => {
    using plane = fakePlane(["QM-111"], { olderServer: true });
    await using _screen = await render(panel("QM-111"));
    await expect
      .element(page.getByTestId("issue-intake-pending"))
      .toHaveTextContent("Pending in Intake · read-only proposal");
    await expect.element(trigger).not.toBeInTheDocument();
    await expect.element(composer).toBeDisabled();
    expect(plane.sent).toEqual([]);
  });
});
