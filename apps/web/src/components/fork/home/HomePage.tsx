import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { IssueListInput } from "@t3tools/contracts/issue";
import * as Cause from "effect/Cause";
import { useAtomValue } from "@effect/atom-react";
import * as Equal from "effect/Equal";
import { Atom } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { HouseIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { Button } from "~/components/ui/button";
import { SidebarInset } from "~/components/ui/sidebar";
import { isElectron } from "~/env";
import { useStableCallback } from "~/hooks/useStableCallback";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { environmentThreadShells } from "~/state/threads";
import { issueEnvironment } from "~/state/issues";
import { useAtomCommand } from "~/state/use-atom-command";
import { HomeBoard } from "./HomeBoard";
import { isQuartermaster, rateLimited, readHomeIssues, type HomeSnapshot } from "./homeIssues";
import { useHomeProject } from "./useHomeProject";

export function HomePage() {
  const gt = useGT();
  const { environment, connected, query, candidates, project } = useHomeProject();
  const plane = query.data?.trackers.find(
    (t) => t.tracker === "plane" && t.host === "plane" && t.accountId === undefined,
  );
  const limited =
    rateLimited(query.failure) || rateLimited(query.error) || rateLimited(plane?.detail);
  return (
    <SidebarInset
      {...workspaceAreaProps("home", 1, gt`Home`)}
      className="h-dvh min-h-0 overflow-hidden"
    >
      <WorkspacePageHeader electron={isElectron} className="border-b">
        <HouseIcon className="size-4 text-muted-foreground" />
        <h1 className="text-sm font-medium">
          <T>Home</T>
        </h1>
        <span className="truncate text-xs text-muted-foreground">
          {environment?.label} · <T>Read-only</T>
        </span>
      </WorkspacePageHeader>
      {connected && query.isSuccess && project && plane?.connected && !plane.detail && !limited ? (
        <Quartermaster
          key={`${project.environmentId}:${project.id}`}
          environmentId={project.environmentId}
          projectId={project.id}
        />
      ) : (
        <div
          role="status"
          className="m-auto grid justify-items-center gap-3 p-6 text-sm text-muted-foreground"
        >
          {!connected
            ? gt`Disconnected. Activity unknown.`
            : query.isPending
              ? gt`Loading…`
              : limited
                ? gt`Plane rate limit reached. Try again later.`
                : !query.isSuccess || !plane?.connected || plane.detail
                  ? gt`Plane connection unavailable`
                  : candidates.length > 1
                    ? gt`Multiple projects are bound to QM.`
                    : gt`No project is bound to QM on this environment.`}
          {connected && !query.isPending && (query.isSuccess || query.error) && (
            <Button size="sm" variant="outline" onClick={query.refresh}>
              <T>Retry</T>
            </Button>
          )}
        </div>
      )}
    </SidebarInset>
  );
}

function Quartermaster({
  environmentId,
  projectId,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
}) {
  const load = useAtomCommand(issueEnvironment.listPage, { reportFailure: false });
  const read = useStableCallback(load);
  const [generation, setGeneration] = useState(0);
  const [snapshot, setSnapshot] = useState<{
    work: HomeSnapshot | null;
    intake: HomeSnapshot | null;
    checkedAt: number | null;
  }>({ work: null, intake: null, checkedAt: null });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Own the sequential Plane cursor read for this binding, cancelling it on exit or refresh.
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function page(input: IssueListInput) {
      if (signal.aborted) return null;
      const result = await read(
        {
          environmentId,
          input: generation > 0 && !input.cursors ? { ...input, refresh: true } : input,
        },
        { signal },
      );
      if (result._tag === "Success") return result.value;
      return rateLimited(Cause.squash(result.cause)) ? ("rate-limited" as const) : null;
    }
    async function loadBoard() {
      const work = await readHomeIssues(projectId, page, {
        progress: (work) => {
          if (!signal.aborted && generation === 0)
            setSnapshot({ work, intake: null, checkedAt: null });
        },
      });
      if (signal.aborted) return;
      let intake = null;
      // No Intake capability bit: avoid repeating an entire legacy listing. A project with no
      // work may still have proposals, and every returned proposal needs its own pending marker.
      if (
        work.coverage.complete &&
        (!work.items.length || work.items.some((item) => item.itemId !== undefined))
      ) {
        setSnapshot({ work, intake: null, checkedAt: null });
        intake = await readHomeIssues(projectId, page, { intake: true });
      }
      if (!signal.aborted) setSnapshot({ work, intake, checkedAt: Date.now() });
    }
    void loadBoard();
    return () => controller.abort();
  }, [environmentId, projectId, generation, read]);

  const [linkAtom] = useState(() =>
    Atom.map(environmentThreadShells.visibleThreadShellsAtom, (threads) => {
      const links = new Map<string, string[]>();
      for (const thread of threads) {
        if (thread.environmentId !== environmentId || thread.projectId !== projectId) continue;
        for (const ref of thread.issues ?? []) {
          if (!isQuartermaster(ref, projectId)) continue;
          const statuses = links.get(ref.key) ?? [];
          statuses.push(thread.runtime?.status ?? "unknown");
          links.set(ref.key, statuses);
        }
      }
      return links;
    }).pipe(Atom.withEquality(Equal.equals)),
  );
  const links = useAtomValue(linkAtom);
  return (
    <HomeBoard
      environmentId={environmentId}
      snapshot={snapshot}
      links={links}
      onRefresh={() => {
        setSnapshot((current) => ({ ...current, checkedAt: null }));
        setGeneration(generation + 1);
      }}
    />
  );
}
