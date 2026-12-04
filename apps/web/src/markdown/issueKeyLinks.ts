import type { Element, ElementContent, Root, RootContent } from "hast";
import {
  issueKeyMatches,
  mayContainIssueKey,
  wholeIssueKeyHref,
  type IssueKeyLinker,
} from "@t3tools/client-runtime/issue-key-links";
import { mayContainStandaloneIssueLink as mayContainStandaloneIssueUrl } from "@t3tools/client-runtime/issue-links";

/**
 * Upstream's cheap hint, widened to bare work-item keys: ChatMarkdown imports this in place of
 * upstream's, so every site that decides whether to fetch tracker connections (the whole text,
 * a streamed reply's finished blocks and its open tail) also sees a key.
 */
export function mayContainStandaloneIssueLink(text: string): boolean {
  return mayContainStandaloneIssueUrl(text) || mayContainIssueKey(text);
}

/** The same hint for a tree parsed before; each text is read alone, so neighbours never join a key. */
export function treeMayContainIssueKey(node: Root | RootContent): boolean {
  if (node.type === "text") return mayContainIssueKey(node.value);
  return "children" in node && node.children.some(treeMayContainIssueKey);
}

/** Elements whose text is never a key to link: links already, code blocks, and what is not prose. */
const SKIP = new Set(["a", "pre", "script", "style", "svg", "math", "textarea"]);

const keyLink = (href: string, children: ElementContent[]): Element => ({
  type: "element",
  tagName: "a",
  properties: { href, dataIssueKeyAutolink: "" },
  children,
});

function linkText(value: string, linker: IssueKeyLinker): ElementContent[] | null {
  const found = issueKeyMatches(value, linker);
  if (found.length === 0) return null;
  const parts: ElementContent[] = [];
  let at = 0;
  for (const { index, key, href } of found) {
    if (index > at) parts.push({ type: "text", value: value.slice(at, index) });
    parts.push(keyLink(href, [{ type: "text", value: key }]));
    at = index + key.length;
  }
  if (at < value.length) parts.push({ type: "text", value: value.slice(at) });
  return parts;
}

const plainText = (node: ElementContent): string =>
  node.type === "text"
    ? node.value
    : node.type === "element"
      ? node.children.map(plainText).join("")
      : "";

/** The children with keys linked, or null when none changed, so untouched subtrees keep identity. */
function linkChildren<Child extends RootContent>(
  children: ReadonlyArray<Child>,
  linker: IssueKeyLinker,
): Child[] | null {
  let next: Child[] | null = null;
  for (const [index, child] of children.entries()) {
    let replaced: ElementContent[] | null = null;
    if (child.type === "text") {
      replaced = linkText(child.value, linker);
    } else if (child.type === "element" && !SKIP.has(child.tagName)) {
      if (child.tagName === "code") {
        // Inline code links only when the whole span is one key.
        const href = wholeIssueKeyHref(plainText(child), linker);
        if (href !== null) replaced = [keyLink(href, [child])];
      } else {
        const inner = linkChildren(child.children, linker);
        if (inner !== null) replaced = [{ ...child, children: inner }];
      }
    }
    if (replaced === null) {
      next?.push(child);
      continue;
    }
    next ??= children.slice(0, index);
    next.push(...(replaced as Child[]));
  }
  return next;
}

const linkedTrees = new WeakMap<Root, { readonly id: string; readonly tree: Root }>();

/**
 * The parsed tree with every bare work-item key the linker knows turned into the link a pasted
 * tracker URL would be, so it opens and previews the same way. The parse stays untouched: it is
 * cached and shared, and a tree is kept per linker so a re-render reuses it.
 */
export function linkIssueKeys(tree: Root, linker: IssueKeyLinker): Root {
  const kept = linkedTrees.get(tree);
  if (kept?.id === linker.id) return kept.tree;
  const children = linkChildren(tree.children, linker);
  const linked = children === null ? tree : { ...tree, children };
  linkedTrees.set(tree, { id: linker.id, tree: linked });
  return linked;
}
