import { describe, expect, it } from "bun:test";
import { markdownPage } from "./markdown-page";

describe("markdownPage", () => {
  it("shows HTML written in the file as text", () => {
    const page = markdownPage(
      "Hi <b onclick=x>you</b>\n\n<script>alert(1)</script>\n\n<meta http-equiv=refresh content=0>\n",
      "a.md",
    );
    expect(page).not.toContain("<script");
    expect(page).not.toContain("<b ");
    expect(page).not.toContain("<meta http-equiv");
    expect(page).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("shows frontmatter as code, and leaves a rule at the top alone", () => {
    const skill = markdownPage(
      "---\nname: x\nuse: $1\n---\n\n# Skill\n",
      "s.md",
    );
    expect(skill).toContain(
      '<pre><code class="language-yaml">name: x\nuse: $1\n</code></pre>',
    );
    expect(skill).toContain(">Skill</h1>");

    const ruled = markdownPage("---\n\nText\n\n---\n\nMore\n", "r.md");
    expect(ruled).not.toContain("<pre>");
    expect(ruled.match(/<hr/g)).toHaveLength(2);
  });

  it("is titled by its first heading, or by the file's name", () => {
    expect(markdownPage("Intro\n\n# A & *b* <i>\n", "docs/a.md")).toContain(
      "<title>A &amp; b &lt;i&gt;</title>",
    );
    expect(markdownPage("No heading", "docs/<x>.md")).toContain(
      "<title>&lt;x&gt;.md</title>",
    );
  });
});
