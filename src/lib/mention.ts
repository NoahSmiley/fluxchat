// "@name" counts only when not glued to other word characters, e.g. not in "a@everyone".
const BEFORE = "(?<![a-zA-Z0-9_])";
const AFTER = "(?![a-zA-Z0-9_])";

export const EVERYONE_MENTION_RE = new RegExp(`${BEFORE}@everyone${AFTER}`, "i");
export const HERE_MENTION_RE = new RegExp(`${BEFORE}@here${AFTER}`, "i");

export function mentionPattern(username: string): RegExp {
  const escaped = username.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`${BEFORE}@${escaped}${AFTER}`, "i");
}

/** True if `content` mentions `username` directly or through @everyone / @here. */
export function isUserMentioned(content: string, username: string): boolean {
  return EVERYONE_MENTION_RE.test(content) || HERE_MENTION_RE.test(content) || mentionPattern(username).test(content);
}
