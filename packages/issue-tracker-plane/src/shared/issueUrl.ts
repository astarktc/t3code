/**
 * Plane work-item links, shared by the server driver and the client's link resolver. Plane is
 * self-hosted on any host, so a link is recognised by its path alone and names its workspace as
 * `<host>/<slug>`; only a connected account whose site and slug produce that same workspace ever
 * resolves it, which is what keeps a lookalike path on another site an ordinary link.
 */
import { IssueTrackerKind } from "@t3tools/contracts/issue";

export const PLANE_KIND = IssueTrackerKind.make("plane");
/** What `IssueRef.host` carries for every Plane site; the site itself is the account's. */
export const PLANE_HOST = "plane";

/** A project identifier and a sequence number: `QM-438`. Plane caps identifiers at 12. */
export const PLANE_KEY_PATTERN = /^([A-Z][A-Z0-9]{0,11})-([1-9][0-9]*)$/;
const SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]*$/i;

/**
 * `plane.example.com`, `https://plane.example.com/` or any page of the site, as the origin
 * requests go to. Plain http is allowed for a site typed with it, as LAN installs often are.
 */
export function planeSiteOrigin(site: string): string | null {
  const trimmed = site.trim();
  if (trimmed.length === 0) return null;
  const url = URL.parse(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
  return url === null || (url.protocol !== "https:" && url.protocol !== "http:")
    ? null
    : url.origin;
}

export function planeWorkspaceSlug(slug: string): string | null {
  const trimmed = slug.trim().replace(/^\/+|\/+$/g, "");
  return SLUG_PATTERN.test(trimmed) ? trimmed : null;
}

/** How links and the connected account both name a workspace: `plane.example.com/team`. */
export function planeWorkspace(origin: string, slug: string): string {
  return `${new URL(origin).host}/${slug}`.toLowerCase();
}

export function planeIssueUrl(origin: string, slug: string, key: string): string {
  return `${origin}/${slug}/browse/${key}/`;
}

/** `https://<site>/<slug>/browse/<PROJECT>-<n>/`, keeping `<host>/<slug>` as the workspace. */
export function parsePlaneIssueUrl(url: URL) {
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const [, slug, resource, key, ...rest] = url.pathname.split("/");
  if (rest.some((segment) => segment.length > 0)) return null;
  if (slug === undefined || !SLUG_PATTERN.test(slug) || resource !== "browse") return null;
  const scope = key === undefined ? undefined : PLANE_KEY_PATTERN.exec(key)?.[1];
  return scope === undefined
    ? null
    : { host: PLANE_HOST, workspace: planeWorkspace(url.origin, slug), scope, key: key! };
}
