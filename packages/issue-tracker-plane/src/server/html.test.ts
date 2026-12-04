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
    expect(hasUnwritableContent('<p><image-component src="x"></image-component></p>')).toBe(true);
    expect(hasUnwritableContent('<table><tr><td colspan="2">x</td></tr></table>')).toBe(true);
    expect(hasUnwritableContent("<p><strong>plain</strong> text</p>")).toBe(false);
  });
});
