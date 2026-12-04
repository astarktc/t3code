/**
 * Plane's rich text is HTML from its editor; every client edits markdown. Reading keeps what
 * markdown can say and names the rest; writing renders markdown to the plain HTML the editor
 * reads back, raw HTML in the markdown included only as text.
 */
import type { Element as HastElement, Root as HastRoot } from "hast";
import type { Parent as MdastParent, RootContent as MdastContent } from "mdast";
import { toHtml } from "hast-util-to-html";
import { parseFragment, type DefaultTreeAdapterTypes } from "parse5";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";

type Node = DefaultTreeAdapterTypes.ChildNode;
type Element = DefaultTreeAdapterTypes.Element;

const isElement = (node: Node): node is Element => "tagName" in node;

const attr = (node: Element, name: string): string | null => {
  const value = node.attrs.find((attribute) => attribute.name === name)?.value;
  return value === undefined || value.length === 0 ? null : value;
};

const kids = (node: Element): ReadonlyArray<Node> =>
  node.tagName === "template"
    ? (node as DefaultTreeAdapterTypes.Template).content.childNodes
    : node.childNodes;

/** Literal characters markdown would read as syntax; `_` inside a word is inert. */
const escape = (text: string) =>
  text.replace(/[\\`*~[\]<&]|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, "\\$&");

/** Line openers that would make a paragraph a heading, quote, list or setext underline. */
const escapeLineStarts = (text: string) =>
  text.replace(/^([ \t]*)([#>+=-])/gm, "$1\\$2").replace(/^([ \t]*\d+)([.)])/gm, "$1\\$2");

/** A backtick run longer than any inside `code`, so the code cannot close its own fence. */
const fence = (code: string, least: number) =>
  "`".repeat(Math.max(least, ...(code.match(/`+/g) ?? []).map((run) => run.length + 1)));

function codeSpan(code: string): string {
  const pad = /^`|`$|^ .*[^ ].* $/s.test(code) ? " " : "";
  const ticks = fence(code, 1);
  return `${ticks}${pad}${code}${pad}${ticks}`;
}

function link(text: string, href: string): string {
  const destination = /\s/u.test(href)
    ? `<${href.replace(/[\\<>]/g, "\\$&")}>`
    : href.replace(/[\\()]/g, "\\$&");
  return `[${text}](${destination})`;
}

const textOf = (node: Node): string =>
  node.nodeName === "#text"
    ? (node as DefaultTreeAdapterTypes.TextNode).value
    : isElement(node)
      ? kids(node).map(textOf).join("")
      : "";

/** Wraps the text in a delimiter, leaving edge spaces outside, where a delimiter would not close. */
function marked(text: string, delimiter: string): string {
  const [, before = "", core = "", after = ""] = /^(\s*)(.*?)(\s*)$/su.exec(text) ?? [];
  return core.length === 0 ? text : `${before}${delimiter}${core}${delimiter}${after}`;
}

function inline(node: Node): string {
  if (node.nodeName === "#text") {
    // HTML collapses runs of whitespace, so line breaks in the source are spaces.
    return escape((node as DefaultTreeAdapterTypes.TextNode).value.replace(/\s+/gu, " "));
  }
  if (!isElement(node)) return "";
  switch (node.tagName) {
    case "strong":
    case "b":
      return marked(inlines(node), "**");
    case "em":
    case "i":
      return marked(inlines(node), "*");
    case "s":
    case "del":
    case "strike":
      return marked(inlines(node), "~~");
    case "code":
      return codeSpan(textOf(node));
    case "a": {
      const href = attr(node, "href");
      const text = inlines(node);
      return href === null ? text : link(text || escape(href), href);
    }
    case "br":
      return "\\\n";
    case "img":
    case "image-component": {
      const src = attr(node, "src");
      return src === null || !/^https?:/iu.test(src)
        ? "_(image, open in Plane to view)_"
        : `![${escape(attr(node, "alt") ?? "")}](${src.replace(/[\\()\s]/g, "\\$&")})`;
    }
    case "mention-component":
      return `@${escape(attr(node, "label") ?? attr(node, "entity_name") ?? "mention")}`;
    default:
      return inlines(node);
  }
}

const inlines = (node: Element) => kids(node).map(inline).join("");

const indent = (text: string, prefix: string) =>
  text
    .split("\n")
    .map((line) => (line.length === 0 ? prefix.trimEnd() : prefix + line))
    .join("\n");

const BLOCKS = new Set([
  "p",
  "div",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "ul",
  "ol",
  "li",
  "blockquote",
  "pre",
  "hr",
  "table",
]);

const isBlock = (node: Node) => isElement(node) && BLOCKS.has(node.tagName);

/** A list item's content: loose text runs become paragraphs beside the nested blocks. */
function item(node: Element, lead: string, width = lead.length): string {
  const body = blocks(kids(node), "\n");
  return lead + indent(body, " ".repeat(width)).slice(width);
}

/** `alternate` takes the other marker, which keeps a list apart from the same kind right before it. */
function list(node: Element, alternate = false): string {
  const ordered = node.tagName === "ol";
  const bullet = alternate ? "*" : "-";
  const delimiter = alternate ? ")" : ".";
  const tasks = attr(node, "data-type") === "taskList";
  const start = Number(attr(node, "start") ?? 1) || 1;
  return kids(node)
    .filter((child): child is Element => isElement(child) && child.tagName === "li")
    .map((child, index) => {
      if (tasks || attr(child, "data-type") === "taskItem") {
        const done = attr(child, "data-checked") === "true";
        // The editor keeps a checkbox input in the item; its label is the content.
        const content = kids(child).filter(
          (grand) =>
            !(isElement(grand) && (grand.tagName === "label" || grand.tagName === "input")),
        );
        // The checkbox is the item's text, so what follows indents under the bullet alone.
        return item(
          { ...child, childNodes: [...content] },
          `${bullet} [${done ? "x" : " "}] `,
          bullet.length + 1,
        );
      }
      return item(child, ordered ? `${start + index}${delimiter} ` : `${bullet} `);
    })
    .join("\n");
}

function table(node: Element): string {
  const rows: string[][] = [];
  const visit = (parent: Element) => {
    for (const child of kids(parent)) {
      if (!isElement(child)) continue;
      if (child.tagName === "tr") {
        rows.push(
          kids(child)
            .filter(
              (cell): cell is Element =>
                isElement(cell) && (cell.tagName === "td" || cell.tagName === "th"),
            )
            .map((cell) =>
              blocks(kids(cell), " ")
                .replaceAll("\\\n", " ")
                .replaceAll("\n", " ")
                .replaceAll("|", "\\|"),
            ),
        );
      } else visit(child);
    }
  };
  visit(node);
  const width = Math.max(0, ...rows.map((row) => row.length));
  const [head, ...rest] = rows;
  if (head === undefined || width === 0) return "";
  const line = (cells: ReadonlyArray<string>) =>
    `| ${[...cells, ...Array<string>(width - cells.length).fill("")].join(" | ")} |`;
  return [line(head), line(Array<string>(width).fill("---")), ...rest.map(line)].join("\n");
}

function block(node: Element): string {
  switch (node.tagName) {
    case "p":
      return escapeLineStarts(inlines(node).trim());
    case "h1":
    case "h2":
    case "h3":
    case "h4":
    case "h5":
    case "h6":
      return `${"#".repeat(Number(node.tagName[1]))} ${inlines(node)
        .trim()
        .replace(/#+$/, "\\$&")}`;
    case "ul":
    case "ol":
      return list(node);
    case "li":
      return item(node, "- ");
    case "blockquote":
      return indent(blocks(kids(node)), "> ");
    case "pre": {
      const code = kids(node).find(
        (child): child is Element => isElement(child) && child.tagName === "code",
      );
      const text = textOf(code ?? node).replace(/\n$/, "");
      const language = /(?:^|\s)language-(\S+)/u.exec(attr(code ?? node, "class") ?? "")?.[1];
      const ticks = fence(text, 3);
      return `${ticks}${language ?? ""}\n${text}\n${ticks}`;
    }
    case "hr":
      return "---";
    case "table":
      return table(node);
    default:
      return blocks(kids(node));
  }
}

/** Blocks in order; a run of inline content between them reads as one paragraph. */
function blocks(nodes: ReadonlyArray<Node>, separator = "\n\n"): string {
  const out: string[] = [];
  let run: Node[] = [];
  // Markdown joins neighbouring lists with the same marker into one, so the next one alternates.
  let previousList = null as { readonly tag: string; readonly alternate: boolean } | null;
  const flush = () => {
    const text = escapeLineStarts(run.map(inline).join("").trim());
    if (text.length > 0) {
      out.push(text);
      previousList = null;
    }
    run = [];
  };
  for (const node of nodes) {
    if (isBlock(node)) {
      flush();
      const element = node as Element;
      const isList = element.tagName === "ul" || element.tagName === "ol";
      const alternate = isList && previousList?.tag === element.tagName && !previousList.alternate;
      const text = isList ? list(element, alternate) : block(element);
      if (text.length > 0) {
        out.push(text);
        previousList = isList ? { tag: element.tagName, alternate } : null;
      }
    } else run.push(node);
  }
  flush();
  return out.join(separator);
}

/** Markdown for a description or comment; empty for none. */
export function htmlToMarkdown(html: string | null | undefined): string {
  if (html == null || html.trim().length === 0) return "";
  return blocks(parseFragment(html).childNodes);
}

/** Marks the reader writes as markdown that renders back to the same mark. */
const KEPT_MARKS = new Set(["strong", "b", "em", "i", "s", "del", "strike", "a"]);
/** Blocks the reader writes as markdown that renders back to the same block. */
const KEPT_BLOCKS = new Set([
  "ul",
  "ol",
  "blockquote",
  "hr",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  // Column widths are layout, not content.
  "colgroup",
  "col",
]);

const onlyText = (node: Element) => kids(node).every((child) => !isElement(child));
const isHeading = (tag: string) => /^h[1-6]$/u.test(tag);
const ALIGNED = /text-align:\s*(?:center|right|justify|end)/iu;

/**
 * Where content sits: markdown keeps a heading, and a table cell, to one line of inline text, while
 * the rest of the flow holds blocks and line breaks.
 */
type Place = "flow" | "heading" | "cell";

/**
 * Content markdown cannot carry back, so rewriting the description would drop it in Plane: anything
 * the reader does not turn into markdown that renders back the same. Classes and block ids are the
 * editor's styling and go unremarked.
 */
export function hasUnwritableContent(html: string | null | undefined): boolean {
  if (html == null) return false;
  const kept = (node: Node, place: Place): boolean => {
    if (!isElement(node)) return true;
    const tag = node.tagName;
    const all = (within: Place = place) => kids(node).every((child) => kept(child, within));
    if (KEPT_MARKS.has(tag)) return all();
    if (tag === "br") return place === "flow";
    // The reader keeps a code span's text alone.
    if (tag === "code") return onlyText(node);
    if (tag === "p" || isHeading(tag)) {
      if (ALIGNED.test(attr(node, "style") ?? "")) return false;
      if (tag === "p") return all();
      return place === "flow" && all("heading");
    }
    if (place !== "flow") return false;
    if (KEPT_BLOCKS.has(tag)) return all();
    // An editor wrapper; one with attributes is a block of its own, such as a callout.
    if (tag === "div") return node.attrs.length === 0 && all();
    if (tag === "pre") {
      return kids(node).every(
        (child) => !isElement(child) || (child.tagName === "code" && onlyText(child)),
      );
    }
    if (tag === "li") {
      // The checkbox of a task item is its checked state, which markdown keeps.
      const task = attr(node, "data-type") === "taskItem";
      return kids(node).every(
        (child) =>
          (task && isElement(child) && (child.tagName === "label" || child.tagName === "input")) ||
          kept(child, "flow"),
      );
    }
    if (tag === "td" || tag === "th") {
      const merged =
        Number(attr(node, "colspan") ?? 1) > 1 || Number(attr(node, "rowspan") ?? 1) > 1;
      const paragraphs = kids(node).filter((child) => isElement(child) && child.tagName === "p");
      return !merged && paragraphs.length <= 1 && all("cell");
    }
    return false;
  };
  return !parseFragment(html).childNodes.every((node) => kept(node, "flow"));
}

/** Plane's editor reads a checklist from its own markup, not GitHub's checkbox inputs. */
function taskLists(node: HastRoot | HastElement): void {
  for (const child of node.children) {
    if (child.type !== "element") continue;
    const classes = child.properties.className;
    const has = (name: string) => Array.isArray(classes) && classes.includes(name);
    if (child.tagName === "ul" && has("contains-task-list")) {
      child.properties = { dataType: "taskList" };
    } else if (child.tagName === "li" && has("task-list-item")) {
      // A tight item holds its checkbox; a loose one holds it in its first paragraph.
      const lead = child.children.find((grand) => grand.type === "element");
      const holder = lead?.type === "element" && lead.tagName === "p" ? lead : child;
      const box = holder.children.find(
        (grand) => grand.type === "element" && grand.tagName === "input",
      );
      const checked = box?.type === "element" && box.properties.checked === true;
      holder.children = holder.children.filter((grand) => grand !== box);
      child.properties = { dataType: "taskItem", dataChecked: checked ? "true" : "false" };
    }
    taskLists(child);
  }
}

/** Raw HTML in markdown is what someone typed, so it stays visible as text rather than vanishing. */
function rawHtmlAsText(node: MdastParent): void {
  const block = node.type === "root" || node.type === "blockquote" || node.type === "listItem";
  node.children = node.children.map((child): MdastContent => {
    if (child.type !== "html") {
      if ("children" in child) rawHtmlAsText(child);
      return child;
    }
    const text = { type: "text" as const, value: child.value };
    return block ? { type: "paragraph", children: [text] } : text;
  }) as MdastParent["children"];
}

const processor = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(() => rawHtmlAsText)
  .use(remarkRehype);

/** HTML Plane stores for a markdown body. Raw HTML in the markdown stays text. */
export function markdownToHtml(markdown: string): string {
  const text = markdown.replace(/\r\n/g, "\n").trim();
  if (text.length === 0) return "";
  const tree = processor.runSync(processor.parse(text)) as HastRoot;
  taskLists(tree);
  return toHtml(tree);
}
