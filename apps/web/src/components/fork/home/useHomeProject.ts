import { issueTrackerBindingScopes } from "@t3tools/contracts/issue";
import { useProjects } from "~/state/entities";
import { usePrimaryEnvironment } from "~/state/environments";
import { issueTrackerEnvironment } from "~/state/issueTrackers";
import { useEnvironmentQuery } from "~/state/query";

/** The primary environment's project that Home reads: the one bound to Plane's QM. */
export function useHomeProject() {
  const environment = usePrimaryEnvironment();
  const connected = environment?.connection.phase === "connected";
  const projects = useProjects();
  const query = useEnvironmentQuery(
    connected && environment.serverConfig?.environment.capabilities.issues
      ? issueTrackerEnvironment.connections({ environmentId: environment.environmentId, input: {} })
      : null,
  );
  const matches = projects.filter((project) => {
    if (project.environmentId !== environment?.environmentId) return false;
    const binding = query.data?.bindings[project.id];
    return (
      binding?.tracker === "plane" &&
      binding.accountId === undefined &&
      issueTrackerBindingScopes(binding).includes("QM")
    );
  });
  // Other projects can also list QM so their chats can open QM keys.
  const primary = matches.filter((p) => query.data?.bindings[p.id]?.scope === "QM");
  const candidates = primary.length ? primary : matches;
  const project = candidates.length === 1 ? candidates[0] : undefined;
  return { environment, connected, query, candidates, project };
}
