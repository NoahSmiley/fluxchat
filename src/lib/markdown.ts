import { linkTextAt } from "./links.js";

/**
 * Message markup, read the way Discord reads it, because that is what people type. The parser
 * turns text into blocks and inline nodes; the chat list renders them as HTML
 * (src/components/chat/renderMessage.ts) and notifications and reply quotes read them as plain
 * text (plainTextOf). The text itself is sent and stored as typed.
 *
 * - Blocks: fenced code (```lang), quotes ("> " per line, ">>> " to the end of the message),
 *   headings ("# ", "## ", "### "), subtext ("-# ") and lists ("- ", "* ", "1. "), nested by
 *   indentation.
 * - Inline: code (`x`, ``x``), bold (**x**), italics (*x*, and _x_ at word boundaries, so
 *   snake_case stays), underline (__x__), strikethrough (~~x~~), spoilers (||x||), masked links
 *   ([text](https://...)) and backslash escapes (\*).
 * - Code is never parsed. Web links, @names and :custom: emoji are kept whole, so the marks in
 *   them stay theirs: the server reads links by the same rules (lib/links.ts).
 * - A mark that starts first wins, and its content is read on its own (simple-markdown's rule,
 *   which Discord uses): `||https://a.example||` is a spoiler holding a link.
 */

export type Inline =
  | { type: "text"; text: string }
  | { type: "code"; text: string }
  | { type: "strong" | "em" | "u" | "s" | "spoiler"; children: Inline[] }
  /**
   * A masked link. `href` is where it goes, normalized (punycode host, escaped path); `source` is
   * the address as typed, which is what the server's embed rules see. `embed` is false for
   * `[text](<url>)`.
   */
  | { type: "link"; href: string; source: string; embed: boolean; children: Inline[] };

export interface ListBlock {
  type: "list";
  ordered: boolean;
  /** The first item's number, which the list keeps (ordered lists). */
  start: number;
  /** Each item's text, and the lists indented under it. */
  items: { children: Inline[]; lists: ListBlock[] }[];
}

export type Block =
  | { type: "paragraph"; children: Inline[] }
  | { type: "heading"; level: 1 | 2 | 3; children: Inline[] }
  | { type: "subtext"; children: Inline[] }
  | ListBlock
  | { type: "quote"; children: Block[] }
  | { type: "code"; lang: string; text: string };

export interface MarkupContext {
  /** Whether ":name:" is a custom emoji: kept whole, so ":big__smile:" stays an emoji. */
  isCustomEmoji?: (name: string) => boolean;
}

/** What plain text shows for a spoiler, in place of what it hides. */
const SPOILER_WORD = "Spoiler";

const MAX_INLINE_DEPTH = 10;
const MAX_LIST_DEPTH = 6;

/** Text as blocks. */
export function parseMarkup(text: string, ctx: MarkupContext = {}): Block[] {
  return parseBlocks(text, ctx, true);
}

/**
 * A message as plain text, for notifications, reply quotes and previews: the formatting marks
 * gone, a masked link as its text, and each spoiler as the word "Spoiler", never what it hides.
 * Lines stay lines; list items keep their bullet or number.
 */
export function plainTextOf(content: string): string {
  return blocksText(parseMarkup(content));
}

// ── Blocks ──

const FENCE = "```";
const FENCE_LANG = /^([A-Za-z0-9_+-]+)\n/;
const QUOTE_ALL = ">>> ";
const HEADING = /^(#{1,3}) +(\S.*)$/;
const SUBTEXT = /^-# +(\S.*)$/;
const LIST_ITEM = /^([ \t]*)([-*]|(\d{1,9})\.) +(\S.*)$/;

const isQuoteLine = (line: string) => line.startsWith("> ") || line === ">";

type Segment = { code: false; text: string; midLine: boolean } | { code: true; lang: string; text: string };

/**
 * Splits off fenced code. A fence starts at "```" anywhere outside a quote and runs to the next
 * "```", across lines, as the server reads it (embeds::urls). Quote lines keep their fences, and
 * so does everything after a ">>> " line: the quote parses them itself.
 */
function fences(text: string, quotes: boolean): Segment[] {
  const segments: Segment[] = [];
  let start = 0;
  let midLine = false;
  // The line being looked at, and where on it to look for a fence.
  let line = 0;
  let from = 0;
  while (line < text.length) {
    const newline = text.indexOf("\n", line);
    const lineEnd = newline < 0 ? text.length : newline;
    if (quotes && from === line) {
      const lineText = text.slice(line, lineEnd);
      if (lineText.startsWith(QUOTE_ALL)) break;
      if (isQuoteLine(lineText)) {
        line = from = lineEnd + 1;
        continue;
      }
    }
    const open = text.indexOf(FENCE, from);
    if (open < 0 || open >= lineEnd) {
      line = from = lineEnd + 1;
      continue;
    }
    const close = text.indexOf(FENCE, open + FENCE.length);
    if (close < 0) break;
    // The text before it, less the line break that leads into it.
    segments.push({ code: false, text: text.slice(start, open).replace(/\n$/, ""), midLine });
    const body = text.slice(open + FENCE.length, close);
    const lang = FENCE_LANG.exec(body);
    const code = lang ? body.slice(lang[0].length) : body.replace(/^\n/, "");
    segments.push({ code: true, lang: lang?.[1] ?? "", text: code.replace(/\n$/, "") });
    let after = close + FENCE.length;
    midLine = after < text.length && text[after] !== "\n";
    if (!midLine && after < text.length) after++;
    start = from = after;
    line = midLine ? text.lastIndexOf("\n", after) + 1 : after;
  }
  segments.push({ code: false, text: text.slice(start), midLine });
  return segments;
}

function parseBlocks(text: string, ctx: MarkupContext, quotes: boolean): Block[] {
  const blocks: Block[] = [];
  for (const segment of fences(text, quotes)) {
    if (segment.code) blocks.push({ type: "code", lang: segment.lang, text: segment.text });
    else parseLines(segment.text.split("\n"), segment.midLine, ctx, quotes, blocks);
  }
  return blocks;
}

/** Lines into blocks. `midLine`: the first line continues one a fence ended on, so it is text. */
function parseLines(lines: string[], midLine: boolean, ctx: MarkupContext, quotes: boolean, out: Block[]) {
  let paragraph: string[] = [];
  const flush = () => {
    const text = paragraph.join("\n");
    if (text) out.push({ type: "paragraph", children: parseInline(text, ctx) });
    paragraph = [];
  };
  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    if (i === 0 && midLine) {
      paragraph.push(line);
      i++;
      continue;
    }
    if (quotes && line.startsWith(QUOTE_ALL)) {
      const rest = lines.slice(i).join("\n").slice(QUOTE_ALL.length);
      if (rest.trim()) {
        flush();
        // Quotes don't nest: inside one, ">" is text.
        out.push({ type: "quote", children: parseBlocks(rest, ctx, false) });
        return;
      }
    }
    if (quotes && isQuoteLine(line)) {
      const run: string[] = [];
      let end = i;
      for (; end < lines.length && isQuoteLine(lines[end]); end++) run.push(lines[end].slice(2));
      if (run.join("").trim()) {
        flush();
        out.push({ type: "quote", children: parseBlocks(run.join("\n"), ctx, false) });
      } else {
        paragraph.push(...lines.slice(i, end));
      }
      i = end;
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      flush();
      out.push({ type: "heading", level: heading[1].length as 1 | 2 | 3, children: parseInline(heading[2], ctx) });
      i++;
      continue;
    }
    const subtext = SUBTEXT.exec(line);
    if (subtext) {
      flush();
      out.push({ type: "subtext", children: parseInline(subtext[1], ctx) });
      i++;
      continue;
    }
    if (LIST_ITEM.test(line)) {
      flush();
      i = parseList(lines, i, ctx, out);
      continue;
    }
    paragraph.push(line);
    i++;
  }
  flush();
}

interface DraftItem {
  lines: string[];
  lists: DraftList[];
}

interface DraftList {
  ordered: boolean;
  start: number;
  items: DraftItem[];
}

const indentOf = (space: string) => space.replace(/\t/g, "    ").length;
const draftList = (item: RegExpExecArray): DraftList => ({ ordered: item[3] !== undefined, start: item[3] ? Number(item[3]) : 1, items: [] });

/**
 * A list from line `i` on: items deeper than the one above them nest under it; an indented line
 * that isn't an item goes on with the item above. Returns the first line after the list.
 */
function parseList(lines: string[], i: number, ctx: MarkupContext, out: Block[]): number {
  const first = LIST_ITEM.exec(lines[i])!;
  const root = draftList(first);
  const stack = [{ indent: indentOf(first[1]), list: root }];
  let last: DraftItem | null = null;
  for (; i < lines.length; i++) {
    const item = LIST_ITEM.exec(lines[i]);
    if (!item) {
      if (last && /^[ \t]+\S/.test(lines[i])) {
        last.lines.push(lines[i].trim());
        continue;
      }
      break;
    }
    const indent = indentOf(item[1]);
    const ordered = item[3] !== undefined;
    while (stack.length > 1 && indent < stack[stack.length - 1].indent) stack.pop();
    let level = stack[stack.length - 1];
    const parent = level.list.items[level.list.items.length - 1];
    if (indent > level.indent && parent && stack.length < MAX_LIST_DEPTH) {
      // Under the item above: in its list of this kind, or a new one.
      let nested = parent.lists[parent.lists.length - 1];
      if (!nested || nested.ordered !== ordered) parent.lists.push(nested = draftList(item));
      stack.push(level = { indent, list: nested });
    } else if (ordered !== level.list.ordered) {
      // Another kind of list: at the top a new list starts, deeper it sits beside this one.
      if (stack.length === 1) break;
      const owner = stack[stack.length - 2].list;
      const sibling = draftList(item);
      owner.items[owner.items.length - 1].lists.push(sibling);
      stack[stack.length - 1] = level = { indent: level.indent, list: sibling };
    }
    last = { lines: [item[4]], lists: [] };
    level.list.items.push(last);
  }
  out.push(finishList(root, ctx));
  return i;
}

function finishList(list: DraftList, ctx: MarkupContext): ListBlock {
  return {
    type: "list",
    ordered: list.ordered,
    start: list.start,
    items: list.items.map((item) => ({
      children: parseInline(item.lines.join("\n"), ctx),
      lists: item.lists.map((nested) => finishList(nested, ctx)),
    })),
  };
}

// ── Inline ──

/** ASCII punctuation: what a backslash escapes. */
const ESCAPABLE = /[!-/:-@[-`{-~]/;
const WORD = /[\p{L}\p{N}_]/u;
const SPACE = /\s/;
const CUSTOM_EMOJI = /:([a-zA-Z0-9_]+):/y;
const MENTION = /@([a-zA-Z0-9_-]+)/y;
const KEYCAP = /[#*0-9]\uFE0F?\u20E3/y;

/** Pieces read before anything else, which nothing inside of can start or end a mark. */
interface Atom {
  end: number;
  /** code and escapes become their own nodes; keep is text (a mention, a custom emoji, a keycap). */
  kind: "code" | "escape" | "keep";
  text: string;
}

const runAt = (s: string, i: number, char: string) => {
  let end = i;
  while (s[end] === char) end++;
  return end - i;
};

/** The pieces of `s` that formatting can't reach into, by where they start. */
function atomsOf(s: string, ctx: MarkupContext): Map<number, Atom> {
  const atoms = new Map<number, Atom>();
  const sticky = (re: RegExp, i: number) => {
    re.lastIndex = i;
    return re.exec(s);
  };
  for (let i = 0; i < s.length;) {
    const c = s[i];
    if (c === "\\" && i + 1 < s.length && ESCAPABLE.test(s[i + 1])) {
      atoms.set(i, { end: i + 2, kind: "escape", text: s[i + 1] });
      i += 2;
      continue;
    }
    if (c === "`") {
      // A run of backticks opens code that the next run of the same length on the line closes.
      const n = runAt(s, i, "`");
      let close = -1;
      for (let j = i + n; j < s.length && s[j] !== "\n"; j++) {
        if (s[j] !== "`") continue;
        const m = runAt(s, j, "`");
        if (m === n && j > i + n) {
          close = j;
          break;
        }
        j += m - 1;
      }
      if (close < 0) {
        i += n;
        continue;
      }
      let code = s.slice(i + n, close);
      // `` `x` ``: one space each side lets code start or end with a backtick.
      if (code.length > 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim()) code = code.slice(1, -1);
      atoms.set(i, { end: close + n, kind: "code", text: code });
      i = close + n;
      continue;
    }
    // Every "@name" whole, as the mention rules read it (lib/mention.ts): "_" is a name's own
    // character, so _@noah_ stays as typed rather than italics that looked like it mentioned noah.
    const keep = c === ":" ? sticky(CUSTOM_EMOJI, i) : c === "@" ? sticky(MENTION, i) : "#*0123456789".includes(c) ? sticky(KEYCAP, i) : null;
    if (keep && (c !== ":" || ctx.isCustomEmoji?.(keep[1]))) {
      atoms.set(i, { end: i + keep[0].length, kind: "keep", text: keep[0] });
      i += keep[0].length;
      continue;
    }
    i++;
  }
  return atoms;
}

/**
 * Where a web link (or a "<link>") that starts at `i` ends, or -1: read by the server's rules, to
 * whitespace or an angle bracket, and cut where code starts, as the server blanks code first.
 */
function linkEnd(s: string, i: number, atoms: Map<number, Atom>): number {
  const angle = s[i] === "<";
  const start = angle ? i + 1 : i;
  if (!s.startsWith("http://", start) && !s.startsWith("https://", start)) return -1;
  let stop = start;
  while (stop < s.length && !/[\s<>]/.test(s[stop]) && atoms.get(stop)?.kind !== "code") stop++;
  const { url, valid } = linkTextAt(s.slice(0, stop), start);
  if (angle) return valid && s[start + url.length] === ">" ? start + url.length + 1 : -1;
  // Whether or not it is a web link, it reads as one piece.
  return start + Math.max(url.length, 1);
}

/** For each "[", the "]" on its line that closes it, past nested pairs, code and escapes (one pass). */
function bracketPairs(s: string, atoms: Map<number, Atom>): Map<number, number> {
  const pairs = new Map<number, number>();
  const open: number[] = [];
  for (let j = 0; j < s.length;) {
    const atom = atoms.get(j);
    if (atom) {
      j = atom.end;
      continue;
    }
    if (s[j] === "\n") open.length = 0;
    else if (s[j] === "[") open.push(j);
    else if (s[j] === "]" && open.length > 0) pairs.set(open.pop()!, j);
    j++;
  }
  return pairs;
}

/** Longer than this, an address isn't a masked link's. */
const MAX_ADDRESS = 2048;

interface Destination {
  text: string;
  end: number;
  /** Written `<address>`: no embed. */
  angle: boolean;
}

/**
 * Reads the "(address)" of a masked link from `k`, just past its "(". An address stops at
 * whitespace or an angle bracket, and ends at the ")" that closes it: brackets inside it balance
 * (Wikipedia's "Rust_(programming_language)"). Worked out for every start in one pass, since
 * scanning each "](" in turn would take quadratic time on hostile text.
 */
function addressReader(s: string): (k: number) => Destination | null {
  const n = s.length;
  // depth[x]: "(" less ")" before x. An address from k ends at the ")" that first takes the depth below depth[k].
  const depth = new Int32Array(n + 1);
  for (let x = 0; x < n; x++) depth[x + 1] = depth[x] + (s[x] === "(" ? 1 : s[x] === ")" ? -1 : 0);
  const below = new Int32Array(n + 1).fill(-1);
  const pending: number[] = [];
  for (let x = 0; x <= n; x++) {
    while (pending.length > 0 && depth[x] < depth[pending[pending.length - 1]]) below[pending.pop()!] = x;
    pending.push(x);
  }
  // stop[x]: the first whitespace or angle bracket at or after x.
  const stop = new Int32Array(n + 1).fill(n);
  for (let x = n - 1; x >= 0; x--) stop[x] = /[\s<>]/.test(s[x]) ? x : stop[x + 1];
  return (k) => {
    if (s[k] === "<") {
      const close = stop[k + 1];
      return close > k + 1 && close - k <= MAX_ADDRESS && s[close] === ">" && s[close + 1] === ")"
        ? { text: s.slice(k + 1, close), end: close + 2, angle: true }
        : null;
    }
    const close = below[k] - 1;
    return close > k && close < stop[k] && close - k <= MAX_ADDRESS ? { text: s.slice(k, close), end: close + 1, angle: false } : null;
  };
}

/** Where a masked link may go: an http(s) address with a host, normalized. Nothing else is a link. */
function webAddress(text: string): string | null {
  try {
    const url = new URL(text);
    return (url.protocol === "https:" || url.protocol === "http:") && url.host ? url.href : null;
  } catch {
    return null;
  }
}

/** Characters that change direction; link text drops them, so its words can't be reordered. */
const BIDI = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
/** What draws nothing: spaces, zero-width and format characters, combining marks alone, fillers. */
const BLANK = /[\s\p{Z}\p{Cf}\p{M}\u115F\u1160\u3164\uFFA0\u2800]/gu;
const DOT = "[.\\u3002\\uFF0E\\uFF61]";
const LABEL = "[\\p{L}\\p{N}](?:[\\p{L}\\p{N}-]*[\\p{L}\\p{N}])?";
/** paypal.com, www.x.co.uk, xn--80ak6aa92e.com: labels and dots, ending in a name of letters. */
const DOMAIN = new RegExp(`(?:${LABEL}${DOT})+(?:\\p{L}[\\p{L}\\p{N}-]*\\p{L}|xn--[a-z0-9-]+)(?![\\p{L}\\p{N}])`, "iu");
const IPV4 = new RegExp(`\\d{1,3}(?:${DOT}\\d{1,3}){3}`, "u");
const SCHEME = /:\/\/|\bwww\d*[.\u3002\uFF0E\uFF61]|\b(?:https?|ftp|file|mailto|javascript|data):/iu;

/**
 * Whether link text could pass for an address: a scheme, "www.", a domain or an IP address,
 * after compatibility forms are folded (full-width letters and dots) and what draws nothing is
 * dropped (zero-width spaces inside "paypal.com").
 */
function looksLikeAddress(text: string): boolean {
  const folded = text.normalize("NFKC").replace(/[\p{Cf}\p{M}\u115F\u1160\u3164\uFFA0\u2800]/gu, "");
  return SCHEME.test(folded) || DOMAIN.test(folded) || IPV4.test(folded);
}

function withoutBidi(nodes: Inline[]): Inline[] {
  return nodes.map((node) => {
    if (node.type === "text" || node.type === "code") return { ...node, text: node.text.replace(BIDI, "") };
    return { ...node, children: withoutBidi(node.children) };
  });
}

/**
 * Inline nodes of `s`. `links`: masked links may start here (not inside a link's own text).
 * Deeper than MAX_INLINE_DEPTH, marks are text.
 */
function parseInline(s: string, ctx: MarkupContext, depth = 0, links = true): Inline[] {
  const atoms = atomsOf(s, ctx);
  let brackets: Map<number, number> | undefined;
  let address: ((k: number) => Destination | null) | undefined;
  const nodes: Inline[] = [];
  let text = "";
  const flush = () => {
    if (text) nodes.push({ type: "text", text });
    text = "";
  };

  // A search for a closing mark that found none finds none from anywhere later either.
  const noCloserFrom = new Map<string, number>();
  /** The first closing mark after `from` (so the content isn't empty), past code and escapes. */
  const closer = (key: string, from: number, closes: (j: number) => boolean): number => {
    if (from >= (noCloserFrom.get(key) ?? Infinity)) return -1;
    for (let j = from; j < s.length;) {
      const atom = atoms.get(j);
      if (atom) {
        j = atom.end;
        continue;
      }
      if (j > from && closes(j)) return j;
      j++;
    }
    noCloserFrom.set(key, from);
    return -1;
  };

  /** `mark`...`mark` from `i`: the node, and where it ends; -1 if it doesn't close. */
  const wrap = (type: "strong" | "em" | "u" | "s" | "spoiler", mark: string, i: number, key: string, closes: (j: number) => boolean): number => {
    const from = i + mark.length;
    const j = closer(key, from, closes);
    if (j < 0) return -1;
    flush();
    nodes.push({ type, children: parseInline(s.slice(from, j), ctx, depth + 1, links) });
    return j + mark.length;
  };

  const formatted = (i: number): number => {
    const c = s[i];
    if (c === "|" && s[i + 1] === "|") return wrap("spoiler", "||", i, "||", (j) => s[j] === "|" && s[j + 1] === "|");
    if (c === "~" && s[i + 1] === "~") return wrap("s", "~~", i, "~~", (j) => s[j] === "~" && s[j + 1] === "~");
    if (c === "*") {
      const run = runAt(s, i, "*");
      if (run >= 2) {
        const end = wrap("strong", "**", i, "**", (j) => s[j] === "*" && s[j + 1] === "*" && s[j + 2] !== "*");
        if (end > 0) return end;
      }
      // *x*: opens before a non-space, closes after one, on a single *.
      if (run === 1 && s[i + 1] && !SPACE.test(s[i + 1])) {
        return wrap("em", "*", i, "*", (j) => s[j] === "*" && s[j - 1] !== "*" && s[j + 1] !== "*" && !SPACE.test(s[j - 1]));
      }
      return -1;
    }
    if (c === "_") {
      const run = runAt(s, i, "_");
      if (run >= 2) {
        const end = wrap("u", "__", i, "__", (j) => s[j] === "_" && s[j + 1] === "_" && s[j + 2] !== "_");
        if (end > 0) return end;
      }
      // _x_ only at word boundaries: snake_case_names stay as typed.
      if (run === 1 && !WORD.test(s[i - 1] ?? "") && s[i + 1] && !SPACE.test(s[i + 1])) {
        return wrap("em", "_", i, "_", (j) => s[j] === "_" && s[j - 1] !== "_" && s[j + 1] !== "_" && !SPACE.test(s[j - 1]) && !WORD.test(s[j + 1] ?? ""));
      }
    }
    return -1;
  };

  const maskedLink = (i: number): number => {
    brackets ??= bracketPairs(s, atoms);
    const close = brackets.get(i) ?? -1;
    if (close < 0 || s[close + 1] !== "(") return -1;
    address ??= addressReader(s);
    const target = address(close + 2);
    if (!target) return -1;
    const label = s.slice(i + 1, close);
    const children = parseInline(label, ctx, depth + 1, false);
    const visible = inlineText(children, true);
    const href = webAddress(target.text);
    flush();
    if (href && visible.replace(BLANK, "") && !looksLikeAddress(visible)) {
      nodes.push({ type: "link", href, source: target.text, embed: !target.angle, children: withoutBidi(children) });
    } else {
      // Not a link: the text as typed, and its address a plain link to where it really goes.
      nodes.push(
        { type: "text", text: "[" },
        ...parseInline(label, ctx, depth + 1, links),
        { type: "text", text: "](" },
        { type: "text", text: target.angle ? `<${target.text}>` : target.text },
        { type: "text", text: ")" },
      );
    }
    return target.end;
  };

  for (let i = 0; i < s.length;) {
    const atom = atoms.get(i);
    if (atom) {
      if (atom.kind === "keep") {
        text += atom.text;
      } else {
        // An escaped character is its own text, so nothing reads it together with its neighbors.
        flush();
        nodes.push({ type: atom.kind === "code" ? "code" : "text", text: atom.text });
      }
      i = atom.end;
      continue;
    }
    if (s[i] === "h" || s[i] === "<") {
      const end = linkEnd(s, i, atoms);
      if (end > i) {
        text += s.slice(i, end);
        i = end;
        continue;
      }
    }
    if (depth < MAX_INLINE_DEPTH) {
      const end = links && s[i] === "[" ? maskedLink(i) : formatted(i);
      if (end > i) {
        i = end;
        continue;
      }
    }
    text += s[i];
    i++;
  }
  flush();
  return nodes;
}

// ── Plain text ──

/** Inline nodes as text. `reveal`: a spoiler's own text (checking link text), not "Spoiler". */
function inlineText(nodes: Inline[], reveal = false): string {
  return nodes.map((node) => {
    if (node.type === "text" || node.type === "code") return node.text;
    if (node.type === "spoiler" && !reveal) return SPOILER_WORD;
    return inlineText(node.children, reveal);
  }).join("");
}

function listText(list: ListBlock, indent: string): string {
  return list.items.map((item, n) => [
    `${indent}${list.ordered ? `${list.start + n}.` : "-"} ${inlineText(item.children)}`,
    ...item.lists.map((nested) => listText(nested, `${indent}  `)),
  ].join("\n")).join("\n");
}

function blocksText(blocks: Block[]): string {
  return blocks.map((block) => {
    switch (block.type) {
      case "code": return block.text;
      case "quote": return blocksText(block.children);
      case "list": return listText(block, "");
      default: return inlineText(block.children);
    }
  }).join("\n");
}
