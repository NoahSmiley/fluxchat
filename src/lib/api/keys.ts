import { get, post, put } from "./base.js";

export const setPublicKey = (publicKey: string) => put("/users/me/public-key", { publicKey });

export const getPublicKey = (userId: string) => get<{ publicKey: string | null }>(`/users/${userId}/public-key`);

export const getMyServerKey = (serverId: string) =>
  get<{ encryptedKey: string; senderId: string } | null>(`/servers/${serverId}/keys/me`);

export const shareServerKeyWith = (serverId: string, userId: string, encryptedKey: string, senderId: string) =>
  post(`/servers/${serverId}/keys/${userId}`, { encryptedKey, senderId });
