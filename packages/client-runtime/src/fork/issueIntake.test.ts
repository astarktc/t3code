import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  IssueOperationError,
  IssueTrackerKind,
  IssueUnavailableError,
  type IssueDetail,
} from "@t3tools/contracts/issue";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";

import { issueWriteAccess } from "../issuePresentation.ts";
import { EnvironmentRpcUnavailableError, scopeRequiredError } from "../rpc/client.ts";
import { editIssueCommentDraft, issueCommentDraftAtom } from "../state/issues.ts";
import type { AtomCommandResult } from "../state/runtime.ts";
import {
  checkIssueCommentDoubt,
  decideIssueIntake,
  intakeChoice,
  intakeInitialDue,
  intakeToday,
  issueCommentDoubtAtom,
  issueDraftUrl,
  type PendingIssueDetail,
} from "./issueIntake.ts";

const ENVIRONMENT = EnvironmentId.make("env");
const comment = (id: string, login: string, body: string) => ({
  id,
  author: { login, name: null, avatarUrl: null },
  body,
  createdAt: "2026-01-02T00:00:00.000Z",
  url: null,
});
const pending = {
  tracker: IssueTrackerKind.make("plane"),
  key: "QM-5",
  itemId: "item-5",
  url: "https://plane.example.org/team/projects/p1/intake?currentTab=open&inboxIssueId=item-5",
  intakeStatus: "pending",
  viewer: "alex",
  comments: [comment("old", "alex", "Good idea.")],
} as unknown as PendingIssueDetail;
const draftUrl = issueDraftUrl(pending, pending.url);
const refused = (reason?: "rate-limited") =>
  new IssueOperationError({ operation: "comment", detail: "No.", ...(reason ? { reason } : {}) });

/** Posts the draft "Good idea." and accepts; the thread then reads as `thread`. */
async function decideWithDraft(
  posted: AtomCommandResult<void, unknown>,
  thread: AtomCommandResult<IssueDetail, unknown> = AsyncResult.success(pending),
) {
  const registry = AtomRegistry.make();
  const draft = issueCommentDraftAtom(ENVIRONMENT, draftUrl);
  const doubt = issueCommentDoubtAtom(ENVIRONMENT, draftUrl);
  editIssueCommentDraft(registry, draft, { body: "Good idea." });
  const send = vi.fn(async (_value: unknown) => posted);
  const decide = vi.fn(async (_value: unknown) => AsyncResult.success(undefined));
  const post = () =>
    decideIssueIntake(registry, {
      environmentId: ENVIRONMENT,
      reference: {
        projectId: ProjectId.make("project"),
        tracker: pending.tracker,
        scope: "QM",
        key: "QM-5",
      },
      detail: pending,
      choice: { decision: "accept", state: "Backlog" },
      postDraft: true,
      comment: send,
      readThread: async () => thread,
      decide,
    });
  const result = await post();
  await vi.waitFor(() => expect(registry.get(doubt)?.thread).not.toBe("reading"));
  return { registry, draft, doubt, send, decide, post, result };
}

describe("a pending Intake entry the viewer may decide (QM-637)", () => {
  // Every client's ordinary state picker, mobile's included, sends `issues.setState`.
  it("offers no ordinary state change, though its destinations are listed", () => {
    const states = [{ category: "open", name: "Backlog" }];
    const detail = {
      writable: true,
      state: { category: "open", name: "Pending in Intake" },
      states,
      capabilities: {},
      viewerPermissions: { setState: true },
    } as unknown as IssueDetail;
    expect(issueWriteAccess(detail, true).states).toEqual(states);
    expect(issueWriteAccess({ ...detail, intakeStatus: "pending" }, true).states).toEqual([]);
  });

  it("takes a Scheduled date from the viewer's own today on", () => {
    const today = intakeToday(
      DateTime.toDate(
        DateTime.makeZonedUnsafe("2027-01-05T23:30:00", {
          timeZone: DateTime.zoneMakeLocal(),
          adjustForTimeZone: true,
        }),
      ),
    );
    expect(today).toBe("2027-01-05");
    expect(intakeInitialDue({ targetDate: "2027-01-04" }, today)).toBe("");
    expect(intakeInitialDue({ targetDate: "2027-01-05" }, today)).toBe("2027-01-05");
    const scheduled = {
      decision: "accept",
      state: { category: "open", name: "Scheduled" },
    } as const;
    const choose = (due: string) => intakeChoice(scheduled, { due, today, target: null });
    expect(choose("")).toBeNull();
    expect(choose("2027-01-04")).toBeNull();
    expect(choose("2027-01-05")).toEqual({
      decision: "accept",
      state: "Scheduled",
      due: "2027-01-05",
    });
  });

  it.each([
    ["the tracker's refusal", refused("rate-limited")],
    ["a disconnected tracker", new IssueUnavailableError({ reason: "unauthenticated" })],
    ["a missing scope", scopeRequiredError("source-control:write")],
    [
      "an environment that is not connected",
      new EnvironmentRpcUnavailableError({ environmentId: "env", message: "Not connected." }),
    ],
  ])("lets the draft be sent again after %s", async (_name, error) => {
    const run = await decideWithDraft(AsyncResult.failure(Cause.fail(error)));
    expect(run.result.status).toBe("comment-failed");
    expect(run.registry.get(run.doubt)).toBeNull();
    await run.post();
    expect(run.send).toHaveBeenCalledTimes(2);
    expect(run.decide).not.toHaveBeenCalled();
  });

  it.each([
    ["a gateway error", Cause.fail(refused())],
    ["a lost connection", Cause.interrupt()],
    ["a server defect", Cause.die("boom")],
  ])("neither decides nor sends again after %s", async (_name, cause) => {
    const run = await decideWithDraft(AsyncResult.failure(cause));
    expect(run.result.status).toBe("comment-unconfirmed");
    // The same words were there before it was sent, so they prove nothing.
    expect(run.registry.get(run.doubt)?.thread).toBe("read");
    expect(run.registry.get(run.draft).body).toBe("Good idea.");
    expect(await run.post()).toEqual({ status: "busy" });
    expect(run.send).toHaveBeenCalledTimes(1);
    expect(run.decide).not.toHaveBeenCalled();
  });

  it("drops the draft only for the viewer's own new comment on the same entry", async () => {
    const lost: AtomCommandResult<never, unknown> = AsyncResult.failure(Cause.fail(refused()));
    const added = (login: string, itemId = "item-5") =>
      AsyncResult.success({
        ...pending,
        itemId,
        comments: [...pending.comments, comment("new", login, "Good  idea\\.")],
      });
    for (const thread of [added("sam"), added("alex", "item-6"), lost]) {
      const run = await decideWithDraft(lost, thread);
      expect(run.registry.get(run.draft).body).toBe("Good idea.");
      expect(run.registry.get(run.doubt)?.thread).toBe(thread === lost ? "unread" : "read");
      await checkIssueCommentDoubt(run.registry, {
        environmentId: ENVIRONMENT,
        draftUrl,
        readThread: async () => added("alex"),
      });
      expect(run.registry.get(run.doubt)).toBeNull();
      expect(run.registry.get(run.draft).body).toBe("");
    }
  });
});
