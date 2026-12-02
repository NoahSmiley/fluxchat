const URL_REGEX = /https?:\/\/[^\s<]+/g;

/** Plain text with its URLs turned into links that open in the browser. */
export function Linkified({ text }: { text: string }) {
  const parts: React.ReactNode[] = [];
  let position = 0;
  for (const match of text.matchAll(URL_REGEX)) {
    if (match.index > position) parts.push(text.slice(position, match.index));
    parts.push(
      <a key={match.index} href={match[0]} target="_blank" rel="noopener noreferrer">{match[0]}</a>,
    );
    position = match.index + match[0].length;
  }
  if (position < text.length) parts.push(text.slice(position));
  return <>{parts}</>;
}
