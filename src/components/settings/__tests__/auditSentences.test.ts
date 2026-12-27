import { describe as group, it, expect } from "vitest";
import type { AuditAction, AuditEntry } from "@/types/shared.js";
import { describe, sentence } from "@/components/settings/audit/describe.js";

const NOAH = { id: "u0", username: "noah", image: null };
const MAYA = { id: "u2", username: "maya", image: null };

function entry(action: AuditAction | string, target: [string, string | null], details: Record<string, unknown> = {}, extra: Partial<AuditEntry> = {}): AuditEntry {
  return {
    id: 1, action: action as AuditAction, targetType: target[0], targetId: "t1", targetName: target[1], details,
    createdAt: "2026-12-07T10:15:00Z", actor: NOAH, ...extra,
  };
}
const said = (e: AuditEntry) => sentence(describe(e));

group("audit log sentences", () => {
  it.each([
    [entry("member_role_update", ["member", "tim"], { from: "member", to: "admin" }), "noah made tim an admin"],
    [entry("member_role_update", ["member", "tim"], { from: "admin", to: "member" }), "noah demoted tim to member"],
    [entry("member_remove", ["member", "jordan"], { role: "member" }), "noah removed jordan from the server"],
    [entry("invite_create", ["invite", "Keaton"]), "noah made an invite for Keaton"],
    [entry("invite_create", ["invite", null]), "noah made an invite"],
    [entry("member_password_code", ["member", "tim"]), "noah made a code to reset tim's password"],
    [entry("code_cancel", ["invite", "Keaton"], { kind: "invite" }), "noah cancelled the invite for Keaton"],
    [entry("code_cancel", ["invite", null], { kind: "invite" }), "noah cancelled an invite"],
    [entry("code_cancel", ["invite", "tim"], { kind: "reset" }), "noah cancelled the password code for tim"],
    [entry("member_nickname", ["member", "jordan"], { from: null, to: "Jordy" }), "noah changed jordan's nickname to Jordy"],
    [entry("member_nickname", ["member", "jordan"], { from: "Jordy", to: null }, { actor: MAYA }), "maya cleared jordan's nickname"],
    [entry("member_move", ["member", "tim"], { from: "Room 1", to: "Late night" }), "noah moved tim from Room 1 to Late night"],
    [entry("member_voice", ["member", "tim"], { muted: { from: false, to: true } }), "noah server muted tim"],
    [entry("member_voice", ["member", "tim"], { muted: { from: true, to: false }, deafened: { from: false, to: true } }),
      "noah lifted the server mute of and server deafened tim"],
    [entry("member_voice", ["member", "tim"], { deafened: { from: true, to: false } }), "noah lifted the server deafen of tim"],
    [entry("channel_create", ["channel", "memes"], { parent: "games" }), "noah created the channel memes in games"],
    [entry("channel_create", ["category", "games"]), "noah created the category games"],
    [entry("channel_create", ["voice_channel", "lounge"]), "noah created the voice channel lounge"],
    [entry("channel_update", ["channel", "general"], { name: { from: "general", to: "lobby" } }), "noah renamed the channel general to lobby"],
    [
      entry("channel_update", ["voice_channel", "lounge"], { name: { from: "lounge", to: "hangout" }, bitrate: { from: 64000, to: 96000 } }),
      "noah renamed the voice channel lounge to hangout and set its bitrate to 96 kbps",
    ],
    [entry("channel_update", ["room", "Late night"], { locked: { from: false, to: true } }), "noah locked the room Late night"],
    [
      entry("channel_update", ["room", "a"], { name: { from: "a", to: "b" }, bitrate: { from: 64000, to: 128000 }, locked: { from: true, to: false } }),
      "noah renamed the room a to b, set its bitrate to 128 kbps and unlocked it",
    ],
    [entry("channel_update", ["voice_channel", "lounge"], { bitrate: { from: 64000, to: 32000 } }), "noah set the bitrate of the voice channel lounge to 32 kbps"],
    [entry("channel_delete", ["channel", "old-server"], {}, { actor: MAYA }), "maya deleted the channel old-server"],
    [entry("channel_delete", ["category", "archive"], { channels: ["a", "b"] }), "noah deleted the category archive and the 2 channels in it"],
    [entry("channel_delete", ["category", "archive"], { channels: ["a"] }), "noah deleted the category archive and the channel in it"],
    [entry("channel_delete", ["room", "Late night"]), "noah deleted the room Late night"],
    [entry("channel_reorder", ["channels", null], { moved: 3 }), "noah reordered the channels"],
    [entry("message_delete", ["message", "tim"], { channel: "general" }), "noah deleted a message by tim in general"],
    [entry("message_pin", ["message", "tim"], { channel: "general" }), "noah pinned a message by tim in general"],
    [entry("message_unpin", ["message", "tim"], { channel: "general" }), "noah unpinned a message by tim in general"],
    [entry("message_delete", ["message", "tim"], { channel: "pizza plans", inThread: true }), "noah deleted a message by tim in the thread pizza plans"],
    [entry("poll_end", ["message", "tim"], { channel: "general" }), "noah ended a poll by tim in general"],
    [
      entry("channel_update", ["thread", "pizza plans"], { name: { from: "pizza plans", to: "pizza friday" }, channel: "general" }),
      "noah renamed the thread pizza plans to pizza friday",
    ],
    [entry("channel_delete", ["thread", "pizza friday"], { channel: "general" }), "noah deleted the thread pizza friday in general"],
    [entry("emoji_create", ["emoji", "party"]), "noah added the emoji :party:"],
    [entry("emoji_delete", ["emoji", "party"]), "noah deleted the emoji :party:"],
    [entry("sticker_create", ["sticker", "wave"]), "noah added the sticker wave"],
    [entry("sticker_update", ["sticker", "wave"], { name: { from: "wave", to: "hello" } }), "noah renamed the sticker wave to hello"],
    [entry("sticker_delete", ["sticker", "hello"]), "noah deleted the sticker hello"],
    [entry("sound_create", ["sound", "airhorn"], { emoji: "📯" }), "noah added the sound airhorn"],
    [
      entry("sound_update", ["sound", "airhorn"], { name: { from: "airhorn", to: "horn" }, volume: { from: 0.8, to: 0.5 } }),
      "noah renamed the sound airhorn to horn and set its volume to 50%",
    ],
    [entry("sound_update", ["sound", "horn"], { emoji: { from: null, to: "📯" } }), "noah set the emoji of the sound horn to 📯"],
    [entry("sound_update", ["sound", "horn"], { emoji: { from: "📯", to: null } }), "noah removed the emoji of the sound horn"],
    [entry("sound_delete", ["sound", "horn"]), "noah deleted the sound horn"],
    [entry("server_update", ["server", "flux"], { name: { from: "flux", to: "friends" } }), "noah renamed the server flux to friends"],
    [entry("server_update", ["server", "flux"], { threadCleanup: { from: true, to: false } }), "noah turned off automatic thread cleanup"],
    [entry("server_update", ["server", "flux"], { voiceServer: { from: null, to: "Trevor's" } }), "noah set the default voice server to Trevor's"],
    [entry("channel_update", ["room", "Late night"], { voiceServer: { from: null, to: "Trevor's" } }), "noah set the voice server of the room Late night to Trevor's"],
    [entry("server_update", ["server", "flux"], { musicServer: { from: "Trevor's", to: null } }), "noah set the default music server to the first one"],
    [entry("server_update", ["server", "flux"], { fileServer: { from: null, to: "Trevor's" } }), "noah set the image and file server to Trevor's"],
    [entry("channel_update", ["room", "Late night"], { musicServer: { from: null, to: "Trevor's" } }), "noah set the music server of the room Late night to Trevor's"],
    [
      entry("channel_update", ["room", "a"], { name: { from: "a", to: "b" }, voiceServer: { from: "Trevor's", to: null } }),
      "noah renamed the room a to b and set its voice server to the default",
    ],
    [entry("server_update", ["server", "flux"], { threadCleanup: { from: false, to: true } }), "noah turned on automatic thread cleanup"],
    // From a server newer than the app.
    [entry("something_new", ["thing", "x"]), "noah made a change"],
  ])("%#: %s", (e, expected) => {
    expect(said(e)).toBe(expected);
  });

  it("marks the names, and only the names", () => {
    const names = describe(entry("message_delete", ["message", "maya"], { channel: "general" }, { actor: { ...NOAH, username: "tim" } }))
      .filter((part) => typeof part !== "string");
    expect(names).toEqual([{ name: "tim" }, { name: "maya" }, { name: "general" }]);
  });
});
