import type { AuditAction, AuditEntry } from "@/types/shared.js";

/** A piece of an entry's sentence: plain words, or a name (a person, a channel, an emoji). */
export type Part = string | { name: string };

/** The action filter's choices: one kind of action, or a group of them. */
export const ACTION_FILTERS: { value: string; label: string; actions: readonly AuditAction[] }[] = [
  { value: "all", label: "All actions", actions: [] },
  { value: "roles", label: "Role changes", actions: ["member_role_update"] },
  { value: "nicknames", label: "Nicknames", actions: ["member_nickname"] },
  { value: "removals", label: "Removals", actions: ["member_remove"] },
  { value: "codes", label: "Invites and password codes", actions: ["invite_create", "member_password_code", "code_cancel"] },
  { value: "moves", label: "Room moves", actions: ["member_move"] },
  { value: "voice", label: "Server mutes", actions: ["member_voice"] },
  { value: "channels", label: "Channels", actions: ["channel_create", "channel_update", "channel_delete", "channel_reorder"] },
  { value: "messages", label: "Deleted messages", actions: ["message_delete"] },
  { value: "pins", label: "Pins", actions: ["message_pin", "message_unpin"] },
  { value: "polls", label: "Ended polls", actions: ["poll_end"] },
  { value: "emoji", label: "Emoji", actions: ["emoji_create", "emoji_delete"] },
  { value: "stickers", label: "Stickers", actions: ["sticker_create", "sticker_update", "sticker_delete"] },
  { value: "soundboard", label: "Soundboard", actions: ["sound_create", "sound_update", "sound_delete"] },
  { value: "server", label: "Server settings", actions: ["server_update"] },
];

const KINDS: Record<string, string> = {
  channel: "the channel",
  voice_channel: "the voice channel",
  category: "the category",
  room: "the room",
  thread: "the thread",
  emoji: "the emoji",
  sticker: "the sticker",
  sound: "the sound",
  server: "the server",
};

interface Change<T> {
  from: T;
  to: T;
}

/** `details[key]` when it holds an old and a new value. */
function changeOf<T>(details: Record<string, unknown>, key: string): Change<T> | null {
  const value = details[key];
  return value && typeof value === "object" && "to" in value ? (value as Change<T>) : null;
}

const text = (value: unknown) => (typeof value === "string" && value ? value : null);

/** A name as the app shows it: emoji between colons. */
function shown(entry: AuditEntry, name: string): Part {
  return { name: entry.targetType === "emoji" ? `:${name}:` : name };
}

/** "the channel general", or just the name for a kind this app doesn't know. */
function target(entry: AuditEntry): Part[] {
  const name = shown(entry, entry.targetName ?? "");
  const kind = KINDS[entry.targetType];
  return kind ? [`${kind} `, name] : [name];
}

/** One change of an edit: said with its target in full when it comes first, as "it" after. */
interface Clause {
  full: Part[];
  short: Part[];
}

function editClauses(entry: AuditEntry): Clause[] {
  const subject = target(entry);
  const { details } = entry;
  const clauses: Clause[] = [];
  const name = changeOf<string>(details, "name");
  if (name) clauses.push({ full: ["renamed ", ...subject, " to ", shown(entry, name.to)], short: ["renamed it to ", shown(entry, name.to)] });
  const bitrate = changeOf<number | null>(details, "bitrate");
  if (bitrate?.to) {
    const kbps = `${Math.round(bitrate.to / 1000)} kbps`;
    clauses.push({ full: ["set the bitrate of ", ...subject, ` to ${kbps}`], short: [`set its bitrate to ${kbps}`] });
  }
  const locked = changeOf<boolean>(details, "locked");
  if (locked) {
    const verb = locked.to ? "locked" : "unlocked";
    clauses.push({ full: [`${verb} `, ...subject], short: [`${verb} it`] });
  }
  const voiceServer = changeOf<string | null>(details, "voiceServer");
  if (voiceServer) {
    const to: Part = voiceServer.to ? { name: voiceServer.to } : "the default";
    clauses.push({ full: ["set the voice server of ", ...subject, " to ", to], short: ["set its voice server to ", to] });
  }
  const musicServer = changeOf<string | null>(details, "musicServer");
  if (musicServer) {
    const to: Part = musicServer.to ? { name: musicServer.to } : "the default";
    clauses.push({ full: ["set the music server of ", ...subject, " to ", to], short: ["set its music server to ", to] });
  }
  const volume = changeOf<number>(details, "volume");
  if (volume) {
    const percent = `${Math.round(volume.to * 100)}%`;
    clauses.push({ full: ["set the volume of ", ...subject, ` to ${percent}`], short: [`set its volume to ${percent}`] });
  }
  const emoji = changeOf<string | null>(details, "emoji");
  if (emoji) {
    clauses.push(emoji.to
      ? { full: ["set the emoji of ", ...subject, ` to ${emoji.to}`], short: [`set its emoji to ${emoji.to}`] }
      : { full: ["removed the emoji of ", ...subject], short: ["removed its emoji"] });
  }
  return clauses;
}

/** "a", "a and b", "a, b and c". */
function joined(clauses: Clause[]): Part[] {
  return clauses.flatMap((clause, i) => {
    if (i === 0) return clause.full;
    return [i === clauses.length - 1 ? " and " : ", ", ...clause.short];
  });
}

/** "in general", or "in the thread pizza plans": where a message or a thread was. */
function inChannel(entry: AuditEntry): Part[] {
  const channel = text(entry.details.channel);
  if (!channel) return [];
  return [entry.details.inThread ? " in the thread " : " in ", { name: channel }];
}

/**
 * One plain sentence for an entry, its actor first: "noah made tim an admin", "maya deleted the
 * channel old-server", "noah deleted a message by tim in general".
 */
export function describe(entry: AuditEntry): Part[] {
  const actor: Part = { name: entry.actor.username };
  const someone: Part = { name: entry.targetName ?? "someone" };
  const { details } = entry;
  switch (entry.action) {
    case "member_role_update":
      return details.to === "admin" ? [actor, " made ", someone, " an admin"] : [actor, " demoted ", someone, " to member"];
    case "member_nickname": {
      const to = text(details.to);
      return to ? [actor, " changed ", someone, "'s nickname to ", { name: to }] : [actor, " cleared ", someone, "'s nickname"];
    }
    case "member_remove":
      return [actor, " removed ", someone, " from the server"];
    case "invite_create":
      return entry.targetName ? [actor, " made an invite for ", someone] : [actor, " made an invite"];
    case "member_password_code":
      return [actor, " made a code to reset ", someone, "'s password"];
    case "code_cancel": {
      const what = details.kind === "reset" ? "password code" : "invite";
      return entry.targetName ? [actor, ` cancelled the ${what} for `, someone] : [actor, ` cancelled an ${what}`];
    }
    case "member_voice": {
      const change = (key: string, set: string, lifted: string) => {
        const to = (details[key] as { to?: unknown } | undefined)?.to;
        return to === true ? set : to === false ? lifted : null;
      };
      const did = [change("muted", "server muted", "lifted the server mute of"), change("deafened", "server deafened", "lifted the server deafen of")]
        .filter((d): d is string => d !== null);
      return [actor, ` ${did.length > 0 ? did.join(" and ") : "changed the server mute of"} `, someone];
    }
    case "member_move": {
      const from = text(details.from);
      const to = text(details.to);
      return [actor, " moved ", someone, ...(from ? [" from ", { name: from }] : []), " to ", to ? { name: to } : "another room"];
    }
    case "channel_create": {
      const parent = text(details.parent);
      return [actor, " created ", ...target(entry), ...(parent ? [" in ", { name: parent }] : [])];
    }
    case "channel_update":
    case "sound_update":
    case "sticker_update": {
      const clauses = editClauses(entry);
      return clauses.length > 0 ? [actor, " ", ...joined(clauses)] : [actor, " edited ", ...target(entry)];
    }
    case "channel_delete": {
      const taken = Array.isArray(details.channels) ? details.channels.length : 0;
      const along = taken === 0 ? [] : [taken === 1 ? " and the channel in it" : ` and the ${taken} channels in it`];
      // A thread says which channel it was in.
      return [actor, " deleted ", ...target(entry), ...along, ...inChannel(entry)];
    }
    case "channel_reorder":
      return [actor, " reordered the channels"];
    case "message_delete":
      return [actor, " deleted a message by ", someone, ...inChannel(entry)];
    case "message_pin":
      return [actor, " pinned a message by ", someone, ...inChannel(entry)];
    case "message_unpin":
      return [actor, " unpinned a message by ", someone, ...inChannel(entry)];
    case "poll_end":
      return [actor, " ended a poll by ", someone, ...inChannel(entry)];
    case "emoji_create":
    case "sticker_create":
    case "sound_create":
      return [actor, " added ", ...target(entry)];
    case "emoji_delete":
    case "sticker_delete":
    case "sound_delete":
      return [actor, " deleted ", ...target(entry)];
    case "server_update": {
      const name = changeOf<string>(details, "name");
      if (name) return [actor, " renamed the server ", { name: name.from }, " to ", { name: name.to }];
      const cleanup = changeOf<boolean>(details, "threadCleanup");
      if (cleanup) return [actor, cleanup.to ? " turned on" : " turned off", " automatic thread cleanup"];
      const voice = changeOf<string | null>(details, "voiceServer");
      if (voice) return [actor, " set the default voice server to ", voice.to ? { name: voice.to } : "the first one"];
      const music = changeOf<string | null>(details, "musicServer");
      if (music) return [actor, " set the default music server to ", music.to ? { name: music.to } : "the first one"];
      const files = changeOf<string | null>(details, "fileServer");
      if (files) return [actor, " set the image and file server to ", files.to ? { name: files.to } : "the first one"];
      return [actor, " changed the server's settings"];
    }
    default:
      // An action from a newer server than this app.
      return [actor, " made a change"];
  }
}

/** The sentence as plain text. */
export const sentence = (parts: Part[]) => parts.map((part) => (typeof part === "string" ? part : part.name)).join("");
