// Writes the cases the iPhone's parser (FluxKit's Markdown.swift) is held to, made by the desktop's
// own parser (src/lib/markdown.ts): each input's blocks and plain text, exactly as the desktop reads
// them. The inputs are the ones the desktop's formatting tests use, and a corpus of our own. Run it
// when the desktop's parser changes, then `swift test` in ios/FluxKit:
//   node ios/scripts/markdown-cases.mjs
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../..");
const out = join(here, "../FluxKit/Tests/FluxKitTests/Fixtures/markdown-cases.json");

const scratch = mkdtempSync(join(tmpdir(), "markdown-cases-"));
const bundle = join(scratch, "markdown.mjs");
execFileSync(join(root, "node_modules/.bin/esbuild"), [
  join(root, "src/lib/markdown.ts"), "--bundle", "--format=esm", "--platform=neutral", `--outfile=${bundle}`, "--log-level=warning",
]);
const { parseMarkup, plainTextOf } = await import(pathToFileURL(bundle).href);
rmSync(scratch, { recursive: true });

// The community's emoji in every case: ":name:" of one of these is kept whole.
const customEmoji = ["big__smile", "party_parrot"];
const context = { isCustomEmoji: (name) => customEmoji.includes(name) };

// The desktop tests' inputs: the first string given to the parser or the renderer.
const tests = ["src/lib/__tests__/markdown.test.ts", "src/components/chat/__tests__/formatting.test.ts"];
const call = /\b(?:html|parseMarkup|plainTextOf|renderMessage)\(\s*("(?:[^"\\\n]|\\.)*")/g;
const fromTests = tests.flatMap((file) => [...readFileSync(join(root, file), "utf8").matchAll(call)].flatMap((m) => {
  try {
    return [JSON.parse(m[1])];
  } catch {
    return [];
  }
}));

const corpus = [
  "plain text",
  "**bold** and *italic* and _italic_ and __underline__ and ~~gone~~",
  "***both***", "**a*b*c**", "*a **b** c*", "snake_case_name and _x_", "2*3*4", "*nope *", "_a_b_", "**unclosed",
  "||secret|| and ||https://a.example||", "`code **x**` and ``a`b``", "`` `x` ``", "a\\*b\\* \\_c\\_ \\\\",
  "# One\n## Two\n### Three\n#### Four", "#nospace", "-# small print", "-#no",
  "- a\n- b\n  - c\n    - d\n- e", "1. one\n2. two\n10. ten", "3. starts at three\n4. four", "- item\n  continued\n- next",
  "- a\n1. b", "  - a\n- b", "* star\n* list", "- a\n  1. inner\n  - other kind",
  "> quoted\n> more\nafter", ">>> all of\nthis\nis quoted", "> ", ">", "> ```\ncode\n```", "> # heading in a quote",
  "```js\nlet x = 1\n```", "```\nno lang\n```", "text ```inline fence``` more", "```unclosed", "```a``` # not a heading",
  "[docs](https://example.com)", "[docs](<https://example.com>)", "[https://evil.example](https://good.example)",
  "[paypal.com](https://evil.example)", "[click](javascript:alert(1))", "[www.site](https://a.example)",
  "[Rust](https://en.wikipedia.org/wiki/Rust_(programming_language))", "[**bold** link](https://a.example/x)",
  "[  ](https://a.example)", "[a](https://a.example) [b](https://b.example)", "[a [b] c](https://a.example)",
  "[unclosed](https://a.example", "[x](https://a.example/path?q=1#frag)", "[1.2.3.4](https://a.example)",
  "see https://a.example/x_y_z and <https://b.example/*>", "https://a.example/**not bold**", "<https://a.example>",
  "@noah_dev and @everyone", "_@noah_", "mail@example.com", ":party_parrot: and :big__smile: and :not_known:",
  "#⃣ keycap *️⃣ and 1️⃣", "~~**nested** strike~~", "||**bold** spoiler||", "**||spoiler in bold||**",
  "a\nb\n\nc", "  leading spaces", "trailing  ", "🔥 emoji 🔥", "日本語 _テスト_",
  "~~ ~~", "|| ||", "**", "****", "__ __", "*", "_", "x_y_ z", "a__b__c", "**a**b**c**",
];

const inputs = [...new Set([...fromTests, ...corpus])];
const cases = inputs.map((input) => ({ input, blocks: parseMarkup(input, context), plain: plainTextOf(input) }));
writeFileSync(out, JSON.stringify({ source: "src/lib/markdown.ts", customEmoji, cases }, null, 1) + "\n");
console.log(`wrote ${cases.length} cases (${fromTests.length} from the desktop's tests) to ${out}`);
