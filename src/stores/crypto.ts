import { create } from "zustand";
import * as crypto from "@/lib/crypto.js";
import * as api from "@/lib/api/index.js";
import { gateway } from "@/lib/ws.js";
import { dbg } from "@/lib/debug.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/store.js";

interface CryptoState {
  keyPair: CryptoKeyPair | null;
  /** Server group keys (used for voice E2EE), by server id. */
  serverKeys: Record<string, CryptoKey>;
  /** Derived DM keys, by DM channel id. */
  dmKeys: Record<string, CryptoKey>;
  initialized: boolean;

  initialize: () => Promise<void>;
  getServerKey: (serverId: string) => CryptoKey | null;
  getDMKey: (dmChannelId: string, otherUserId: string) => Promise<CryptoKey>;
  handleKeyShared: (serverId: string, encryptedKey: string, senderId: string) => Promise<void>;
  handleKeyRequested: (serverId: string, requesterId: string) => Promise<void>;
  requestServerKey: (serverId: string) => void;
}

async function fetchPublicKey(userId: string): Promise<CryptoKey | null> {
  const { publicKey } = await api.getPublicKey(userId);
  return publicKey ? crypto.importPublicKey(publicKey) : null;
}

export const useCryptoStore = create<CryptoState>((set, get) => {
  async function unwrapServerKey(serverId: string, encryptedKey: string, senderId: string, privateKey: CryptoKey) {
    const senderPublic = await fetchPublicKey(senderId);
    if (!senderPublic) return;
    const groupKey = await crypto.unwrapGroupKey(encryptedKey, senderPublic, privateKey);
    set((s) => ({ serverKeys: { ...s.serverKeys, [serverId]: groupKey } }));
  }

  return {
    keyPair: null,
    serverKeys: {},
    dmKeys: {},
    initialized: false,

    initialize: async () => {
      if (get().initialized) return;

      let keyPair = await crypto.loadKeyPair();
      if (!keyPair) {
        keyPair = await crypto.generateKeyPair();
        await crypto.storeKeyPair(keyPair);
      }
      set({ keyPair, initialized: true });

      try {
        await api.setPublicKey(await crypto.exportPublicKey(keyPair.publicKey));
      } catch (e) {
        dbg("crypto", "Failed to upload public key:", e);
      }

      for (const server of useChatStore.getState().servers) {
        try {
          const stored = await api.getMyServerKey(server.id);
          if (stored) await unwrapServerKey(server.id, stored.encryptedKey, stored.senderId, keyPair.privateKey);
          else get().requestServerKey(server.id);
        } catch (e) {
          dbg("crypto", `Failed to load key for server ${server.id}:`, e);
          get().requestServerKey(server.id);
        }
      }
    },

    getServerKey: (serverId) => get().serverKeys[serverId] ?? null,

    getDMKey: async (dmChannelId, otherUserId) => {
      const cached = get().dmKeys[dmChannelId];
      if (cached) return cached;

      const { keyPair } = get();
      if (!keyPair) throw new Error("Crypto not initialized");
      const theirPublic = await fetchPublicKey(otherUserId);
      if (!theirPublic) throw new Error("Other user has no public key");

      const dmKey = await crypto.deriveDMKey(keyPair.privateKey, theirPublic, dmChannelId);
      set((s) => ({ dmKeys: { ...s.dmKeys, [dmChannelId]: dmKey } }));
      return dmKey;
    },

    handleKeyShared: async (serverId, encryptedKey, senderId) => {
      const { keyPair } = get();
      if (!keyPair) return;
      try {
        await unwrapServerKey(serverId, encryptedKey, senderId, keyPair.privateKey);
      } catch (e) {
        dbg("crypto", `Failed to unwrap server key for ${serverId}:`, e);
      }
    },

    // Wrap our copy of the group key for the requester: over WS for an immediate
    // handoff, and via REST so it is waiting for them on later logins.
    handleKeyRequested: async (serverId, requesterId) => {
      const { keyPair, serverKeys } = get();
      const groupKey = serverKeys[serverId];
      const selfId = useAuthStore.getState().user?.id;
      if (!keyPair || !groupKey || !selfId) return;

      try {
        const requesterPublic = await fetchPublicKey(requesterId);
        if (!requesterPublic) return;
        const wrapped = await crypto.wrapGroupKey(groupKey, requesterPublic, keyPair.privateKey);
        gateway.send({ type: "share_server_key", serverId, userId: requesterId, encryptedKey: wrapped });
        // The recipient unwraps with our public key, which it looks up by this user id.
        await api.shareServerKeyWith(serverId, requesterId, wrapped, selfId).catch(() => {});
      } catch (e) {
        dbg("crypto", `Failed to share key for server ${serverId}:`, e);
      }
    },

    requestServerKey: (serverId) => {
      gateway.send({ type: "request_server_key", serverId });
    },
  };
});
