/**
 * Bare work-item keys (`QM-438`) in chat, read as links to the connected Plane site. A key links
 * only when its prefix is a project the environment's Plane account reaches and the link it
 * makes resolves the way a pasted Plane URL would, so `UTF-8` or `GPT-6` stay text.
 */
import {
  issueTrackerBindingScopes,
  type IssueTrackerConnectionList,
} from "@t3tools/contracts/issue";
import {
  PLANE_KIND,
  planeIssueUrl,
  planeSiteOrigin,
  planeWorkspaceSlug,
} from "@t3tools/issue-tracker-plane/shared/issueUrl";

import { resolveIssueLinkTarget } from "./issueLinks.ts";
import type { EnvironmentProject } from "./state/shell.ts";

type LinkProject = Pick<EnvironmentProject, "id" | "environmentId" | "repositoryIdentity">;

/** A key standing alone: not inside a word, a path, a version or a longer hyphenated name. */
const KEY = String.raw`(?<![\w./-])([A-Z][A-Z0-9]{0,11})-([1-9][0-9]*)(?![\w-]|\.\d)`;
const KEY_IN_TEXT = new RegExp(KEY, "g");
const WHOLE_KEY = new RegExp(`^${KEY}$`);

/** A cheap pre-check, so text without a key-shaped token never asks for the trackers. */
export function mayContainIssueKey(text: string): boolean {
  return new RegExp(KEY).test(text);
}

export interface IssueKeyLinker {
  /** Equal for linkers that link the same keys to the same places. */
  readonly id: string;
  /** The link for exactly one key, or null for anything else. */
  readonly hrefFor: (key: string) => string | null;
}

export interface IssueKeyMatch {
  readonly index: number;
  readonly key: string;
  readonly href: string;
}

/** Every linkable key in `text`, in order. */
export function issueKeyMatches(text: string, linker: IssueKeyLinker): IssueKeyMatch[] {
  const found: IssueKeyMatch[] = [];
  for (const match of text.matchAll(KEY_IN_TEXT)) {
    const href = linker.hrefFor(match[0]);
    if (href !== null) found.push({ index: match.index, key: match[0], href });
  }
  return found;
}

/** The link for text that is one key and nothing else, such as an inline code span. */
export function wholeIssueKeyHref(text: string, linker: IssueKeyLinker): string | null {
  return linker.hrefFor(text.trim());
}

const linkers = new WeakMap<
  IssueTrackerConnectionList,
  { readonly projects: string; readonly linker: IssueKeyLinker | null }
>();

/**
 * Which key prefixes link where, for one environment's projects and trackers: each scope a
 * connected Plane account lists or a project binds, kept only when the link it makes resolves.
 * Null when nothing would link. The same inputs give the same object.
 */
export function issueKeyLinker(input: {
  readonly projects: ReadonlyArray<LinkProject>;
  readonly trackers: IssueTrackerConnectionList;
}): IssueKeyLinker | null {
  const projectsKey = input.projects.map((project) => project.id).join(" ");
  const cached = linkers.get(input.trackers);
  if (cached?.projects === projectsKey) return cached.linker;
  const sites = new Map<string, { readonly origin: string; readonly slug: string }>();
  const bindings = { ...input.trackers.bindings, ...input.trackers.accountBindings };
  for (const connection of [...input.trackers.trackers, ...(input.trackers.accounts ?? [])]) {
    if (connection.tracker !== PLANE_KIND || connection.account === null) continue;
    const origin = planeSiteOrigin(connection.fields?.["site"] ?? "");
    const slug = planeWorkspaceSlug(connection.fields?.["workspace"] ?? "");
    if (origin === null || slug === null) continue;
    const accountId = connection.accountId ?? null;
    const bound = input.projects.flatMap((project) => {
      const binding = bindings[project.id];
      return binding?.tracker === PLANE_KIND && (binding.accountId ?? null) === accountId
        ? issueTrackerBindingScopes(binding)
        : [];
    });
    for (const scope of [...bound, ...connection.scopes.map((listed) => listed.key)]) {
      const prefix = scope.trim().toUpperCase();
      if (sites.has(prefix) || !WHOLE_KEY.test(`${prefix}-1`)) continue;
      const resolves = resolveIssueLinkTarget({
        url: planeIssueUrl(origin, slug, `${prefix}-1`),
        projects: input.projects,
        trackers: input.trackers,
      });
      if (resolves !== null) sites.set(prefix, { origin, slug });
    }
  }
  const linker =
    sites.size === 0
      ? null
      : {
          id: [...sites].map(([prefix, site]) => `${prefix}=${site.origin}/${site.slug}`).join(" "),
          hrefFor: (key: string) => {
            const prefix = WHOLE_KEY.exec(key)?.[1];
            const site = prefix === undefined ? undefined : sites.get(prefix);
            return site === undefined ? null : planeIssueUrl(site.origin, site.slug, key);
          },
        };
  linkers.set(input.trackers, { projects: projectsKey, linker });
  return linker;
}
