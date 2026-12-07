// DM keys on the server (docs/E2EE.md, "Direct messages"). Servers before 0.7 answer 404 to
// all of these but the two public-key routes.
import { get, getStoredToken, post, put } from "./base.js";

export interface PublicKeyHistory {
  /** The key the person sends with now (base64 JWK). */
  current: string | null;
  /** The current key comes from a key backup: it changes only when they reset or remove a computer. */
  setUp: boolean;
  /** Keys they have had, most recently seen first (the server keeps 256). */
  keys: { publicKey: string; firstSeen?: string; lastSeen?: string }[];
}

export interface KeyBackup {
  version: number;
  /** The ring's current key (base64 JWK). */
  publicKey: string;
  /** The backup key sealed by the recovery key. */
  sealedKey: string;
  /** The backup key sealed for each computer, by device id. */
  deviceKeys: Record<string, string>;
  /** The ring sealed by the backup key. */
  data: string;
  createdAt: string;
  /** The computer that wrote it, and its signature over it (dm-keys/versions.ts). */
  writer?: string | null;
  signature?: string | null;
}

export interface KeyBackupWrite {
  /** The version this one replaces (0 for the first); 409 if another was written meanwhile. */
  expectedVersion: number;
  publicKey: string;
  sealedKey: string;
  deviceKeys: Record<string, string>;
  data: string;
  pastPublicKeys: string[];
  writer?: string;
  signature?: string;
  /** Computers this version removes: the server signs their sessions out (needs a grant). */
  removeDevices?: string[];
  /** Starting over: the server signs out every other session of the account (needs a grant). */
  signOutOthers?: boolean;
  /** SHA-256 of the write key this version's backup key makes (dm-keys/versions.ts writeFields). */
  writeVerifier: string;
  /** The write key of the backup key of the version this one replaces: proof the writer holds it. */
  writeProof?: string;
}

export interface DeviceSeen {
  id: string;
  createdAt: string;
  lastSeen: string;
}

export interface KeyShare {
  id: string;
  senderId: string;
  data: string;
  createdAt: string;
}

/** The 0.6 routes: the current key only, and an upload that replaces it until the account has a backup. */
export const setPublicKey = (publicKey: string) => put("/users/me/public-key", { publicKey });
export const getPublicKey = (userId: string) => get<{ publicKey: string | null }>(`/users/${userId}/public-key`);

export const getPublicKeys = (userId: string) => get<PublicKeyHistory>(`/users/${userId}/public-keys`);

export const getKeyBackup = (version?: number) =>
  get<{ backup: KeyBackup | null }>(`/users/me/dm-key-backup${version === undefined ? "" : `?version=${version}`}`);

export const listKeyBackups = () =>
  get<{ versions: { version: number; sealedKey: string; createdAt: string }[] }>("/users/me/dm-key-backups");

/** `grant` is a fresh Athion approval (reauthenticate), which a version changing the key needs. */
export const putKeyBackup = (write: KeyBackupWrite, grant?: string) =>
  put<{ version: number; createdAt?: string }>("/users/me/dm-key-backup", write, grant ? { "x-flux-reauth": grant } : undefined);

/** Athion's status for an approval code from ssoInitiate until the person approves Flux; then a grant. */
export interface ApprovalStatus {
  status: string;
  grant?: string;
}

/**
 * Approving Flux again in Athion before a DM key change (docs/E2EE.md, "A fresh sign-in"): the
 * code comes from ssoInitiate, as when signing in; once the person approves, a grant for one key
 * change by this session, for five minutes. 403 when another Athion account approved.
 */
export const reauthenticate = (code: string) => post<ApprovalStatus>("/auth/sso/reauth", { code });

/** Development only, as localSignIn: a grant without Athion, from a server with a `test-` secret. */
export const localReauthenticate = (change: KeyChange) => post<ApprovalStatus>("/auth/test-reauth", change);

/** A key change, named before its approval: starting over or removing which computer, and the new key's id. */
export interface KeyChange {
  action: "setup" | "start-over" | "remove";
  deviceId?: string;
  keyId: string;
}

/**
 * Starts Athion's approval for exactly `change` (crates/server/src/reauth.rs), on which Athion
 * asks the person for their password; then reauthenticate() with the code.
 */
export const startReauth = (change: KeyChange) =>
  post<{ code: string; expiresAt: string; loginUrl: string }>("/auth/sso/reauth/start", change);

/** A computer saying which one a session is: its signing key, and its signature over the session. */
export interface DeviceClaim {
  signingKey: string;
  proof: string;
}

export const touchDevice = (deviceId: string, claim?: DeviceClaim) =>
  put(`/users/me/dm-devices/${encodeURIComponent(deviceId)}`, claim ?? {});

/** SHA-256 of this session's token, base64: what a computer signs to claim a session (keys.rs). */
export async function sessionHash(): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(getStoredToken() ?? ""));
  return btoa(String.fromCharCode(...new Uint8Array(digest)));
}
export const listDevices = () => get<DeviceSeen[]>("/users/me/dm-devices");

export const shareKeys = (dmChannelId: string, data: string) => post(`/dms/${dmChannelId}/key-shares`, { data });
export const getKeyShares = (dmChannelId: string) => get<{ items: KeyShare[] }>(`/dms/${dmChannelId}/key-shares`);
