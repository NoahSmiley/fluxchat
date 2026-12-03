import { get, put } from "./base.js";

export const setPublicKey = (publicKey: string) => put("/users/me/public-key", { publicKey });

export const getPublicKey = (userId: string) => get<{ publicKey: string | null }>(`/users/${userId}/public-key`);

