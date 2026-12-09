import type { MemberWithUser } from "@/types/shared.js";

/**
 * What a server calls someone: their nickname there, as Discord's, else their username. Everything
 * the server shows of a person uses it (messages, the rail, rooms, calls, mentions, typing);
 * direct messages and the account itself keep the username. Messages still mention `@username`,
 * so a mention reaches the person whatever they are called.
 */
export function displayName(member: Pick<MemberWithUser, "username" | "nickname">): string {
  return member.nickname || member.username;
}

/** Discord's limit, counted in characters as the server counts them. */
const MAX_NICKNAME_LENGTH = 32;

/** The bidirectional embeddings, overrides and isolates: they turn the text after them around. */
const DIRECTION_CONTROL = /[\u202A-\u202E\u2066-\u2069]/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001F\u007F-\u009F]/;
/** What draws nothing besides spaces, as code point ranges: a name of only these would show as no name. */
const INVISIBLE: [number, number][] = [
  [0x00ad, 0x00ad], [0x034f, 0x034f], [0x061c, 0x061c], [0x115f, 0x1160], [0x17b4, 0x17b5], [0x180e, 0x180e],
  [0x200b, 0x200f], [0x202a, 0x202e], [0x2060, 0x2064], [0x2066, 0x206f], [0x3164, 0x3164], [0xfeff, 0xfeff],
  [0xffa0, 0xffa0],
];
const drawsNothing = (c: string) => {
  const code = c.codePointAt(0) ?? 0;
  return /\s/.test(c) || INVISIBLE.some(([from, to]) => code >= from && code <= to);
};

/**
 * A nickname as the server keeps it (validation::validate_nickname): trimmed, `null` to clear it,
 * or why it can't be one, in the server's words.
 */
export function checkNickname(text: string): { nickname: string | null } | { error: string } {
  const trimmed = text.trim();
  if (!trimmed) return { nickname: null };
  if ([...trimmed].length > MAX_NICKNAME_LENGTH) return { error: `Nickname must be at most ${MAX_NICKNAME_LENGTH} characters` };
  if (CONTROL.test(trimmed) || DIRECTION_CONTROL.test(trimmed)) return { error: "Nickname can't contain control characters" };
  if ([...trimmed].every(drawsNothing)) return { error: "Nickname must have a visible character" };
  return { nickname: trimmed };
}

const byId = new WeakMap<readonly MemberWithUser[], Map<string, string>>();
const byUsername = new WeakMap<readonly MemberWithUser[], Map<string, string>>();

/** Each member's name in the server, by user id: worked out once per members list. */
export function namesById(members: readonly MemberWithUser[]): Map<string, string> {
  let names = byId.get(members);
  if (!names) {
    names = new Map(members.map((m) => [m.userId, displayName(m)]));
    byId.set(members, names);
  }
  return names;
}

/**
 * The nicknames of those who have one, by username: a message's `@username` shows as the
 * nickname, and a reply quote's author too. Empty while nobody has one.
 */
export function nicknamesByUsername(members: readonly MemberWithUser[]): Map<string, string> {
  let names = byUsername.get(members);
  if (!names) {
    names = new Map(members.flatMap((m) => (m.nickname ? [[m.username, m.nickname] as const] : [])));
    byUsername.set(members, names);
  }
  return names;
}
