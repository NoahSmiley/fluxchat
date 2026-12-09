/**
 * Who is who in a call's screen room (docs/STREAMING.md, "Rooms and identities").
 *
 * - `<userId>`: the member's webview, watching (a browser share, from older clients, came from it).
 * - `<userId>-stream`: the desktop app's native stream publisher. It publishes and never watches.
 * - `<userId>-viewer`: a screen share pop-out window. It watches and never publishes.
 *
 * All three are the member `<userId>`: names, avatars, pins and sharer lists show the member, and
 * frames from `<userId>-stream` decrypt with that member's `screen` key (docs/E2EE.md).
 */

const STREAM_SUFFIX = "-stream";
const VIEWER_SUFFIX = "-viewer";

/** The native stream publisher's identity for a member. */
export function streamIdentity(userId: string): string {
  return `${userId}${STREAM_SUFFIX}`;
}

/** A screen share pop-out's identity for a member. */
export function viewerIdentity(userId: string): string {
  return `${userId}${VIEWER_SUFFIX}`;
}

/** A native stream publisher (which subscribes to nothing, so never counts as a viewer). */
export function isStreamIdentity(identity: string): boolean {
  return identity.endsWith(STREAM_SUFFIX) && identity.length > STREAM_SUFFIX.length;
}

/** The member behind a screen room identity. */
export function memberOf(identity: string): string {
  for (const suffix of [STREAM_SUFFIX, VIEWER_SUFFIX]) {
    if (identity.endsWith(suffix) && identity.length > suffix.length) return identity.slice(0, -suffix.length);
  }
  return identity;
}

/**
 * The member whose frames a screen room identity sends: `<userId>` and `<userId>-stream` are that
 * member. Anything else (a pop-out's `<userId>-viewer`, which never publishes) stands for itself,
 * so it never passes as a member.
 */
export function screenSenderOf(identity: string): string {
  return isStreamIdentity(identity) ? identity.slice(0, -STREAM_SUFFIX.length) : identity;
}

/** The screen room identities whose frames a member's `screen` key decrypts. */
export function screenKeyIdentities(memberId: string): [string, string] {
  return [memberId, streamIdentity(memberId)];
}
