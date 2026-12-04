import { describe, expect, it } from "@effect/vitest";

import { hasUnwritableContent, htmlToMarkdown, markdownToHtml } from "./html.ts";

describe("htmlToMarkdown", () => {
  it("reads the editor's blocks as markdown", () => {
    const html = [
      "<div>",
      "<h2>Plan #1</h2>",
      '<p>Use <em>this</em> and <s>that</s>, see <a href="https://x.test/a(b)">docs</a><br>next line</p>',
      '<ol start="3"><li><p>three</p><ul><li><p>nested</p></li></ul></li><li><p>four</p></li></ol>',
      "<blockquote><p>quoted</p></blockquote>",
      '<pre><code class="language-ts">const a = `b`;\n</code></pre>',
      "<hr>",
      "<p>1. not a list and 2*3 = 6_</p>",
      '<p>Ask <mention-component entity_name="user_mention" label="theo"></mention-component></p>',
      "</div>",
    ].join("");
    expect(htmlToMarkdown(html)).toBe(
      [
        "## Plan #1",
        "Use *this* and ~~that~~, see [docs](https://x.test/a\\(b\\))\\\nnext line",
        "3. three\n   - nested\n4. four",
        "> quoted",
        "```ts\nconst a = `b`;\n```",
        "---",
        "1\\. not a list and 2\\*3 = 6\\_",
        "Ask @theo",
      ].join("\n\n"),
    );
  });

  it("reads a table and keeps an empty description empty", () => {
    expect(
      htmlToMarkdown(
        "<table><tbody><tr><th><p>a</p></th><th><p>b|c</p></th></tr><tr><td><p>1</p></td></tr></tbody></table>",
      ),
    ).toBe("| a | b\\|c |\n| --- | --- |\n| 1 |  |");
    expect(htmlToMarkdown(null)).toBe("");
    // A task item's nested lists sit under its bullet, not under the checkbox text.
    const nested =
      '<ul data-type="taskList"><li data-type="taskItem" data-checked="true"><p>Parent</p><ul><li><p>child</p></li></ul></li></ul>';
    expect(htmlToMarkdown(nested)).toBe("- [x] Parent\n  - child");
    expect(markdownToHtml(htmlToMarkdown(nested))).toContain("<li>child</li>");
    // Neighbouring lists stay apart: the same marker would join them into one list.
    const lists =
      '<p>After</p><ul><li><p>Reference</p></li></ul><ul data-type="taskList"><li data-type="taskItem" data-checked="true"><p>Done</p></li></ul><ol><li><p>a</p></li></ol><ol><li><p>b</p></li></ol>';
    expect(htmlToMarkdown(lists)).toBe("After\n\n- Reference\n\n* [x] Done\n\n1. a\n\n1) b");
    expect(markdownToHtml(htmlToMarkdown(lists))).toBe(
      '<p>After</p>\n<ul>\n<li>Reference</li>\n</ul>\n<ul data-type="taskList">\n<li data-type="taskItem" data-checked="true"> Done</li>\n</ul>\n<ol>\n<li>a</li>\n</ol>\n<ol>\n<li>b</li>\n</ol>',
    );
    expect(htmlToMarkdown("<p></p>")).toBe("");
  });
});

describe("markdownToHtml", () => {
  it("writes markdown as the HTML Plane's editor reads, raw HTML as text", () => {
    expect(markdownToHtml("Hello <b>x</b> **world**\n\n- [x] done\n- [ ] open")).toBe(
      '<p>Hello &#x3C;b>x&#x3C;/b> <strong>world</strong></p>\n<ul data-type="taskList">\n<li data-type="taskItem" data-checked="true"> done</li>\n<li data-type="taskItem" data-checked="false"> open</li>\n</ul>',
    );
    // A loose checklist puts each checkbox inside the item's paragraph.
    expect(markdownToHtml("- [x] Done\n\n- [ ] Next")).toBe(
      '<ul data-type="taskList">\n<li data-type="taskItem" data-checked="true">\n<p> Done</p>\n</li>\n<li data-type="taskItem" data-checked="false">\n<p> Next</p>\n</li>\n</ul>',
    );
    expect(markdownToHtml("  ")).toBe("");
  });
});

describe("hasUnwritableContent", () => {
  it("names content a markdown rewrite would drop", () => {
    for (const html of [
      '<p><image-component src="x"></image-component></p>',
      '<p>See <mention-component entity_identifier="u1"></mention-component></p>',
      '<table><tr><td colspan="2">x</td></tr></table>',
      "<p><u>Required</u> H<sub>2</sub>O and x<sup>2</sup></p>",
      "<p><mark>hot</mark></p>",
      '<p><span data-text-color="red">red</span></p>',
      '<p style="text-align: center">centred</p>',
      '<div data-block-type="callout-component"><p>note</p></div>',
      "<table><tr><td><ul><li><p>a</p></li></ul></td></tr></table>",
      "<p><code><strong>x</strong></code></p>",
      "<table><tr><td><p>a<br>b</p></td></tr></table>",
      "<table><tr><td><p>a</p><p>b</p></td></tr></table>",
      "<h2>two<br>lines</h2>",
      '<ul><li><input type="checkbox"> not a task item</li></ul>',
    ]) {
      expect(hasUnwritableContent(html), html).toBe(true);
    }
    // What Plane's editor writes for content markdown keeps; block ids and classes are styling.
    const editor = [
      '<h2 class="editor-heading-block" data-id="h">Plan</h2>',
      '<p class="editor-paragraph-block" data-id="p"><strong>b</strong> <em>i</em> <s>s</s> ',
      '<code class="rounded-sm" spellcheck="false">x</code> <a href="https://x.test" rel="noopener">l</a><br>next</p>',
      '<ul class="list-disc" data-tight="true"><li class="not-prose" data-id="l"><p>a</p></li></ul>',
      '<ul data-type="taskList"><li data-type="taskItem" data-checked="true">',
      '<label><input type="checkbox" checked><span></span></label><div><p>done</p></div></li></ul>',
      '<blockquote><p>q</p></blockquote><pre><code class="language-ts">a</code></pre><hr>',
      '<table style="min-width: 50px"><colgroup><col style="min-width: 25px"><col></colgroup><tbody>',
      '<tr><th colspan="1" rowspan="1"><p>a</p></th><th><p>b</p></th></tr>',
      "<tr><td><p><strong>1</strong></p></td><td><p>2</p></td></tr></tbody></table>",
    ].join("");
    expect(hasUnwritableContent(`<div>${editor}</div>`)).toBe(false);
  });
});
