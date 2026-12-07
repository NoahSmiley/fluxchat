/**
 * Search results mark the words that matched. The server's full-text search splits text into words
 * at anything but letters and digits, ignores case and accents, and matches each word of the query
 * as the start of a word (FTS5's unicode61 tokenizer and prefix queries,
 * crates/server/src/routes/messages/search.rs). These mark the words of a message that start with
 * one of the query's.
 */

const WORD = /[\p{L}\p{N}]+/gu;
/** Case and accents aside, as the server's tokenizer compares. */
const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/**
 * The query's words as the server searches for them. A one-letter piece of a longer query
 * ("don't" is "don" and "t") would mark nearly every word, so it is left out.
 */
export function searchTerms(query: string): string[] {
  const words = fold(query).match(WORD) ?? [];
  return [...new Set(words.length > 1 ? words.filter((word) => word.length > 1) : words)];
}

function markWords(text: string, terms: string[]): string {
  return text.replace(WORD, (word) => {
    const folded = fold(word);
    return terms.some((term) => folded.startsWith(term)) ? `<mark class="msg-hit">${word}</mark>` : word;
  });
}

/**
 * `html` (a rendered message: our own markup, its text escaped) with the matching words in its
 * text wrapped in <mark>. Tags and entities are left as they are: entities stand for &, <, > and
 * ", which never sit inside a word.
 */
export function highlightHtml(html: string, terms: string[]): string {
  if (terms.length === 0) return html;
  return html.replace(/(^|>)([^<]+)/g, (_match, open: string, text: string) => (
    open + text.split(/(&[#\w]+;)/).map((part, i) => (i % 2 ? part : markWords(part, terms))).join("")
  ));
}
