import { describe, expect, it } from "vitest";
import type { CustomEmoji, Embed } from "@/types/shared.js";
import { composeReply, parseReply, renderMessage, snippetOf, visibleEmbeds } from "../renderMessage.js";
import { highlightHtml, searchTerms } from "../searchHighlight.js";

const emoji = (name: string, filename = `${name}.png`): CustomEmoji => ({
  id: `e-${name}`, serverId: "s1", name, attachmentId: `att-${name}`, filename, uploaderId: "u1", uploaderUsername: "maya",
  uploaderImage: null, createdAt: "2026-01-01T00:00:00Z",
});
const members = new Set(["noah", "tim", "_maya_"]);
const ctx = { customEmojis: [emoji("fortune"), emoji("big__smile"), emoji("evil", 'x" onerror="alert(1).png')], apiBase: "/api", memberNames: members, selfUsername: "noah" };
const html = (text: string) => renderMessage(text, ctx).html;
const SPOILER = 'class="msg-spoiler" data-spoiler="0" role="button" tabindex="0" aria-label="Spoiler" aria-expanded="false"';
const plainLink = (url: string) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`;

describe("inline formatting", () => {
  it("draws bold, italics, underline and strikethrough", () => {
    expect(html("**b** *i* _j_ __u__ ~~s~~")).toBe("<strong>b</strong> <em>i</em> <em>j</em> <u>u</u> <s>s</s>");
  });

  it("combines them", () => {
    expect(html("***x***")).toBe("<strong><em>x</em></strong>");
    expect(html("__*x*__")).toBe("<u><em>x</em></u>");
    expect(html("~~**x**~~")).toBe("<s><strong>x</strong></s>");
    expect(html("___x___")).toBe("<u><em>x</em></u>");
    expect(html("*a **b** c*")).toBe("<em>a <strong>b</strong> c</em>");
    expect(html("**bold _and italic_ ~~and gone~~**")).toBe("<strong>bold <em>and italic</em> <s>and gone</s></strong>");
  });

  it("takes _ only at word boundaries, so snake_case stays", () => {
    expect(html("snake_case_names and a_b_c stay, snake_case_ too")).toBe("snake_case_names and a_b_c stay, snake_case_ too");
    expect(html("call _it_ now")).toBe("call <em>it</em> now");
    expect(html("_snake_case_")).toBe("<em>snake_case</em>");
  });

  it("leaves marks that close on nothing, or never close, as typed", () => {
    expect(html("2 * 3 = 6, a ** b, ~~ and a lone || here")).toBe("2 * 3 = 6, a ** b, ~~ and a lone || here");
    expect(html("****, ||||, ~~~~ and a *spaced *star")).toBe("****, ||||, ~~~~ and a *spaced *star");
  });

  it("takes a backslash-escaped character as itself", () => {
    expect(html("\\*not italic\\* \\_x\\_ \\~~y~~ \\|\\|z|| \\`code\\`")).toBe("*not italic* _x_ ~~y~~ ||z|| `code`");
    expect(html("\\# not a heading")).toBe("# not a heading");
    expect(html("\\@noah and \\:fortune:")).toBe("@noah and :fortune:");
    expect(html("a\\\\b")).toBe("a\\b");
  });

  it("keeps mentions, emoji and custom emoji inside formatting, and a mention of you marked", () => {
    const out = renderMessage("**@tim** *@noah* ~~:fortune:~~ __🔥__", ctx);
    expect(out.html).toContain('<strong><span class="mention">@tim</span></strong>');
    expect(out.html).toContain('<em><span class="mention" data-self="">@noah</span></em>');
    expect(out.html).toMatch(/<s><img src="\/api\/files\/att-fortune\/fortune.png" alt=":fortune:" class="custom-emoji"[^>]*><\/s>/);
    expect(out.html).toMatch(/<u><img class="emoji"[^>]*src="\/emoji\/1f525.svg"[^>]*\/><\/u>/);
    expect(out.mentionsMe).toBe(true);
    expect(renderMessage("||@noah|| and ~~@everyone~~", ctx).mentionsMe).toBe(true);
  });

  it("keeps an @name or a custom emoji whole when it holds marks", () => {
    expect(html("hi @_maya_ :big__smile:")).toMatch(/^hi <span class="mention">@_maya_<\/span> <img src="\/api\/files\/att-big__smile\//);
    // "_" belongs to names, so _@noah_ isn't italics around a mention: it stays as typed, as the
    // mention rules read it, rather than a pill that says it mentions you when it doesn't.
    const underscored = renderMessage("_@noah_ and __@noah__", ctx);
    expect(underscored.html).toBe("_@noah_ and __@noah__");
    expect(underscored.mentionsMe).toBe(false);
  });

  it("keeps a link whole, its marks its own, but closes around it", () => {
    // Its trailing _ isn't part of it, as the server reads it.
    expect(html("https://a.example/~~x~~/_y_")).toBe(`${plainLink("https://a.example/~~x~~/_y")}_`);
    expect(html("**https://a.example/x**")).toBe(`<strong>${plainLink("https://a.example/x")}</strong>`);
    expect(html("_see <https://a.example/x>_")).toBe('<em>see <a href="https://a.example/x" target="_blank" rel="noopener noreferrer">https://a.example/x</a></em>');
  });
});

describe("code is never parsed", () => {
  it("keeps inline code, double-backtick code and fenced code as typed", () => {
    expect(html("`**not bold** @noah :fortune:`")).toBe('<code class="msg-code">**not bold** @noah :fortune:</code>');
    expect(html("``a `tick` **x**``")).toBe('<code class="msg-code">a `tick` **x**</code>');
    expect(html("`` `x` ``")).toBe('<code class="msg-code">`x`</code>');
    expect(html("```\n||not a spoiler|| [x](https://a.example)\n# no\n```")).toBe(
      '<pre class="msg-codeblock"><code>||not a spoiler|| [x](https://a.example)\n# no</code></pre>',
    );
  });

  it("never closes a mark inside code", () => {
    expect(html("**a `**` b**")).toBe('<strong>a <code class="msg-code">**</code> b</strong>');
    expect(html("||a `||` b||")).toBe(`<span ${SPOILER}>a <code class="msg-code">||</code> b</span>`);
  });

  it("names a code block's language only when a line break follows it", () => {
    expect(html("```sh\nls\n```")).toBe('<pre class="msg-codeblock" data-lang="sh"><code>ls</code></pre>');
    expect(html("```hello world```")).toBe('<pre class="msg-codeblock"><code>hello world</code></pre>');
  });

  it("gives code blocks inside a quote to the quote", () => {
    expect(html("> ```\n> code\n> ```")).toBe('<blockquote class="msg-quote"><pre class="msg-codeblock"><code>code</code></pre></blockquote>');
    expect(html("```\n> not a quote\n```")).toBe('<pre class="msg-codeblock"><code>&gt; not a quote</code></pre>');
  });
});

describe("headings and subtext", () => {
  it("draws #, ## and ### at the start of a line, and -# subtext", () => {
    expect(html("# One\n## Two\n### Three\n-# small print\ntext")).toBe(
      '<h1 class="msg-h1">One</h1><h2 class="msg-h2">Two</h2><h3 class="msg-h3">Three</h3><small class="msg-subtext">small print</small>text',
    );
  });

  it("needs the space and some text: #hashtags, #### and marks mid-line stay text", () => {
    expect(html("#general")).toBe("#general");
    expect(html("#### four")).toBe("#### four");
    expect(html("a # b\n-#nope")).toBe("a # b\n-#nope");
  });

  it("formats inside them", () => {
    expect(html("# **Big** ||news||")).toBe(`<h1 class="msg-h1"><strong>Big</strong> <span ${SPOILER}>news</span></h1>`);
  });
});

describe("lists", () => {
  it("draws - and * bullets", () => {
    expect(html("- one\n* two")).toBe('<ul class="msg-list"><li>one</li><li>two</li></ul>');
  });

  it("nests by indentation", () => {
    expect(html("- a\n  - b\n    - c\n  - d\n- e")).toBe(
      '<ul class="msg-list"><li>a<ul class="msg-list"><li>b<ul class="msg-list"><li>c</li></ul></li><li>d</li></ul></li><li>e</li></ul>',
    );
  });

  it("keeps a numbered list's first number", () => {
    expect(html("3. three\n4. four")).toBe('<ol class="msg-list" start="3" data-digits="1"><li>three</li><li>four</li></ol>');
    expect(html("9. nine\n7. ten")).toBe('<ol class="msg-list" start="9" data-digits="2"><li>nine</li><li>ten</li></ol>');
  });

  it("nests numbered under bullets, and starts a new list when the kind changes", () => {
    expect(html("- a\n  1. b\n- c\n1. d")).toBe(
      '<ul class="msg-list"><li>a<ol class="msg-list" start="1" data-digits="1"><li>b</li></ol></li><li>c</li></ul>'
      + '<ol class="msg-list" start="1" data-digits="1"><li>d</li></ol>',
    );
  });

  it("needs a space after the mark: -1, *em* and 1.5 stay text", () => {
    expect(html("-1 degrees")).toBe("-1 degrees");
    expect(html("*em* here")).toBe("<em>em</em> here");
    expect(html("1.5 million")).toBe("1.5 million");
  });

  it("goes on with an item on an indented line, and ends at an unindented one", () => {
    expect(html("intro\n- a\n  more\nafter")).toBe('intro<ul class="msg-list"><li>a\nmore</li></ul>after');
  });
});

describe("quotes", () => {
  it("quotes > lines, and everything after >>>", () => {
    expect(html("> a\n> b\nafter")).toBe('<blockquote class="msg-quote">a\nb</blockquote>after');
    expect(html("before\n>>> all\n> of\nthis")).toBe('before<blockquote class="msg-quote">all\n&gt; of\nthis</blockquote>');
  });

  it("holds formatting, lists and code", () => {
    expect(html(">>> # Title\n- **item**\n```\ncode\n```\nend")).toBe(
      '<blockquote class="msg-quote"><h1 class="msg-h1">Title</h1><ul class="msg-list"><li><strong>item</strong></li></ul>'
      + '<pre class="msg-codeblock"><code>code</code></pre>end</blockquote>',
    );
  });

  it("is text when nothing follows the mark", () => {
    expect(html(">>> ")).toBe("&gt;&gt;&gt; ");
    expect(html(">")).toBe("&gt;");
  });
});

describe("spoilers", () => {
  it("hides each one in a button that reveals it, numbered in the message", () => {
    expect(html("a ||b|| c ||**d**||")).toBe(
      `a <span ${SPOILER}>b</span> c <span ${SPOILER.replace('"0"', '"1"')}><strong>d</strong></span>`,
    );
  });

  it("gives no embed to a link inside one, and drops the server's", () => {
    const body = renderMessage("||https://a.example/x|| ||[t](https://c.example/y)|| and https://b.example", ctx);
    expect(body.urls).toEqual(["https://b.example"]);
    const embeds = ["https://a.example/x||", "https://c.example/y", "https://b.example"].map((url) => ({ url, kind: "link" }) as Embed);
    expect(visibleEmbeds(embeds, body)?.map((e) => e.url)).toEqual(["https://b.example"]);
    // The same answer for the same message, so the embeds' memo holds.
    expect(visibleEmbeds(embeds, body)).toBe(visibleEmbeds(embeds, body));
  });

  it("keeps every embed when nothing is hidden, as the very same array", () => {
    const body = renderMessage("see https://b.example and [notes](https://c.example/notes.)", ctx);
    const embeds = [{ url: "https://b.example", kind: "link" }, { url: "https://c.example/notes", kind: "link" }] as Embed[];
    expect(body.urls).toEqual(["https://b.example", "https://c.example/notes"]);
    expect(visibleEmbeds(embeds, body)).toBe(embeds);
  });
});

describe("masked links", () => {
  it("draws [text](url) as a link with no target, to the address normalized", () => {
    expect(html("[release notes](https://example.com/notes)")).toBe('<a class="msg-link" href="https://example.com/notes" data-masked-link="">release notes</a>');
    expect(html("[home](https://example.com)")).toContain('href="https://example.com/"');
    // A look-alike host shows as the punycode it is.
    expect(html("[login](https://раураl.com/login)")).toContain('href="https://xn--l-7sba6dbr.com/login"');
    expect(html("[wiki](https://en.wikipedia.org/wiki/Rust_(programming_language))"))
      .toContain('href="https://en.wikipedia.org/wiki/Rust_(programming_language)"');
  });

  it("embeds its address by the server's rules, unless it is written <url>", () => {
    expect(renderMessage("[notes](https://example.com/notes)", ctx).urls).toEqual(["https://example.com/notes"]);
    expect(renderMessage("[notes](<https://example.com/notes>)", ctx).urls).toEqual([]);
    expect(html("[notes](<https://example.com/notes>)")).toContain("data-masked-link");
  });

  it("only ever goes to http and https", () => {
    for (const address of ["javascript:alert(1)", "JaVaScRiPt:alert(1)", "data:text/html,hi", "file:///etc/passwd", "ftp://a.example", "mailto:a@b.example", "//a.example", "/relative"]) {
      const out = html(`[x](${address})`);
      expect(out, address).not.toContain("<a");
      expect(out, address).toBe(`[x](${address.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")})`);
    }
  });

  it("won't let its text pass for an address: the source shows, and the address links to where it goes", () => {
    const texts = ["https://paypal.com", "www.paypal.com", "paypal.com", "PayPal.com/login", "pay\u200Bpal.com", "ｐａｙｐａｌ．ｃｏｍ", "paypal。com", "help@paypal.com", "192.168.0.1", "http:paypal", "sub.domain.co.uk"];
    for (const text of texts) {
      const out = html(`[${text}](https://evil.example/x)`);
      expect(out, text).not.toContain("data-masked-link");
      expect(out, text).toContain(plainLink("https://evil.example/x"));
    }
    // A web address in the text links to itself.
    expect(html("[https://paypal.com](https://evil.example)")).toBe(`[${plainLink("https://paypal.com")}](${plainLink("https://evil.example")})`);
    // Words with dots in them are fine.
    for (const text of ["e.g. this", "v1.2 notes", "Ph.D. thesis", "3.14"]) expect(html(`[${text}](https://a.example)`), text).toContain("data-masked-link");
  });

  it("isn't a link when its text is empty, or only spaces, zero-width or direction characters", () => {
    for (const text of ["", " ", "\u200B", "\u200B\u200D\u2060\uFEFF", "\u202E", "\u2066\u2069", "\u3164", "\u2800", "** **", "\u0301"]) {
      expect(html(`[${text}](https://a.example)`), JSON.stringify(text)).not.toContain("data-masked-link");
    }
  });

  it("drops direction controls from its text", () => {
    expect(html("[\u202Eevil\u202C safe\u200F](https://a.example)")).toBe('<a class="msg-link" href="https://a.example/" data-masked-link="">evil safe</a>');
  });

  it("formats its text, and holds no link inside", () => {
    expect(html("[**bold** link](https://a.example)")).toBe('<a class="msg-link" href="https://a.example/" data-masked-link=""><strong>bold</strong> link</a>');
    expect(html("[[inner](https://a.example)](https://b.example)")).toBe(
      `[<a class="msg-link" href="https://a.example/" data-masked-link="">inner</a>](${plainLink("https://b.example")})`,
    );
  });

  it("needs the whole shape: no space in the address, no title", () => {
    expect(html("[x](https://a.example/a b)")).not.toContain("data-masked-link");
    expect(html('[x](https://a.example "title")')).not.toContain("data-masked-link");
    expect(html("[x] (https://a.example)")).not.toContain("data-masked-link");
    expect(html("\\[x](https://a.example)")).toBe(`[x](${plainLink("https://a.example")})`);
  });
});

describe("safe HTML", () => {
  const ALLOWED: Record<string, string[]> = {
    STRONG: [], EM: [], U: [], S: [], LI: [],
    SMALL: ["class"], H1: ["class"], H2: ["class"], H3: ["class"], UL: ["class"], BLOCKQUOTE: ["class"], CODE: ["class"],
    OL: ["class", "start", "data-digits"],
    PRE: ["class", "data-lang"],
    SPAN: ["class", "data-self", "data-spoiler", "role", "tabindex", "aria-label", "aria-expanded"],
    A: ["class", "href", "target", "rel", "data-masked-link"],
    IMG: ["src", "alt", "class", "title", "data-uploader", "draggable", "data-emoji-id"],
  };
  const attacks = [
    "**<img src=x onerror=alert(1)>**",
    "*<script>alert(1)</script>*",
    "_<svg onload=alert(1)>_",
    "__<b onclick=alert(1)>u</b>__",
    "~~<iframe src=javascript:alert(1)>~~",
    "||<img src=x onerror=alert(1)>||",
    "# <script>alert(1)</script>",
    "## <img src=x onerror=alert(1)>",
    "### <a href=javascript:alert(1)>x</a>",
    "-# <style>*{}</style>",
    "- <li onclick=alert(1)>x",
    "1. <ol start=\"x\" onclick=alert(1)>",
    "> <iframe>",
    ">>> <object data=x>",
    "```\"><script>alert(1)</script>\n<b>bold</b>```",
    "```js\" onmouseover=\"alert(1)\ncode```",
    "`<img src=x onerror=alert(1)>`",
    "``<b>`</b>``",
    "[<img src=x onerror=alert(1)>](https://a.example)",
    "[x](https://a.example/\"onmouseover=\"alert(1))",
    "[x](https://a.example/'onmouseover='alert(1))",
    "[x](https://a.example/<script>)",
    "[x](https://a.example/&quot;onmouseover=alert(1))",
    "[x](javascript:alert(1))",
    "[x](data:text/html,<script>alert(1)</script>)",
    "[x](<javascript:alert(1)>)",
    "[\" onmouseover=\"alert(1)](https://a.example)",
    "<https://a.example/\"onmouseover=alert(1)>",
    "https://a.example/\"><script>alert(1)</script>",
    "@noah<img src=x onerror=alert(1)>",
    ":fortune:<img src=x>",
    ":evil:",
    "\\<script>alert(1)\\</script>",
  ];

  it("escapes markup through every construct", () => {
    for (const attack of attacks) {
      const template = document.createElement("template");
      template.innerHTML = html(attack);
      for (const el of template.content.querySelectorAll("*")) {
        expect(Object.keys(ALLOWED), `${attack}: <${el.tagName}>`).toContain(el.tagName);
        for (const name of el.getAttributeNames()) expect(ALLOWED[el.tagName], `${attack}: ${el.tagName} ${name}`).toContain(name);
        if (el.tagName === "A") expect(el.getAttribute("href"), attack).toMatch(/^https?:\/\//);
        if (el.tagName === "IMG") expect(el.getAttribute("src"), attack).toMatch(/^\/(api\/files|emoji)\//);
      }
    }
  });

  it("keeps what an attack typed as text", () => {
    const template = document.createElement("template");
    template.innerHTML = html("**<img src=x onerror=alert(1)>** [<b>x</b>](https://a.example)");
    expect(template.content.textContent).toBe("<img src=x onerror=alert(1)> <b>x</b>");
  });
});

describe("plain text for replies and previews", () => {
  it("drops the marks and never shows a spoiler", () => {
    expect(snippetOf("**the** killer is ||Bob|| in [the film](https://a.example)")).toBe("the killer is Spoiler in the film");
  });

  it("quotes a reply as plain text, and reads it back the same", () => {
    const text = composeReply("tim", "# Plan\n- **8 PM** ||secret||", "ok", true, members);
    expect(text).toBe("> @tim: Plan - 8 PM Spoiler\nok");
    expect(parseReply(text, members).reply?.text).toBe("Plan - 8 PM Spoiler");
  });

  it("escapes what would read as formatting in a quote, so it reads back as it was", () => {
    const text = composeReply("tim", "a \\*literal\\* star", "ok", false, members);
    expect(text).toBe("> tim: a \\*literal\\* star\nok");
    expect(parseReply(text, members).reply?.text).toBe("a *literal* star");
  });

  it("hides the spoilers in a quote an older app wrote", () => {
    expect(renderMessage("> @tim: the killer is ||Bob||\nno way", ctx).reply?.text).toBe("the killer is Spoiler");
  });
});

describe("what formatting leaves as it was", () => {
  it("marks search hits inside formatting and keeps the markup whole", () => {
    const out = html("**stream** _streams_ ||stream|| [stream notes](https://a.example/stream)");
    const marked = highlightHtml(out, searchTerms("stream"));
    expect(marked.replace(/<\/?mark[^>]*>/g, "")).toBe(out);
    expect(marked).toContain('<strong><mark class="msg-hit">stream</mark></strong>');
    expect(marked).toContain('<em><mark class="msg-hit">streams</mark></em>');
    expect(marked).toContain('href="https://a.example/stream"');
  });

  it("keeps emoji-only messages jumbo, and a lone link standing in for its embed", () => {
    expect(renderMessage("🔥 :fortune:", ctx).emojiOnly).toBe(true);
    expect(renderMessage("https://tenor.com/view/x", ctx).linkOnly).toBe(true);
    expect(renderMessage("[gif](https://tenor.com/view/x)", ctx).linkOnly).toBe(false);
    expect(renderMessage("||https://tenor.com/view/x||", ctx).linkOnly).toBe(false);
  });
});
