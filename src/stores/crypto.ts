import { create } from "zustand";
import * as crypto from "@/lib/crypto.js";
import * as api from "@/lib/api/index.js";
import { dbg } from "@/lib/debug.js";

/** DM encryption: this device's identity key and the derived key per DM. Calls have their own (docs/E2EE.md). */
interface CryptoState {
  keyPair: CryptoKeyPair | null;
  /** Derived DM keys, by DM channel id. */
  dmKeys: Record<string, CryptoKey>;
  initialized: boolean;

  initialize: () => Promise<void>;
  getDMKey: (dmChannelId: string, otherUserId: string) => Promise<CryptoKey>;
}

async function fetchPublicKey(userId: string): Promise<CryptoKey | null> {
  const { publicKey } = await api.getPublicKey(userId);
  return publicKey ? crypto.importPublicKey(publicKey) : null;
}

export const useCryptoStore = create<CryptoState>((set, get) => ({
  keyPair: null,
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
  },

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
}));
