import type { DMMessage } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { decryptMessage } from "@/lib/crypto.js";
import { gateway } from "@/lib/ws.js";
import { dbg } from "@/lib/debug.js";
import { playMessageSound, showDesktopNotification } from "@/lib/notifications.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/store.js";
import { useNotifStore } from "@/stores/notifications.js";
import { dmSnapshots, getDMKey, rememberDecrypted, useDMStore } from "./store.js";

async function receiveDM(message: DMMessage) {
  const { activeDMChannelId, dmChannels } = useDMStore.getState();
  if (message.dmChannelId === activeDMChannelId) {
    useDMStore.setState((s) => (s.activeDMChannelId === message.dmChannelId ? { dmMessages: [...s.dmMessages, message] } : s));
  } else {
    const snapshot = dmSnapshots.get(message.dmChannelId);
    if (snapshot) snapshot.messages = [...snapshot.messages, message];
    else dmSnapshots.set(message.dmChannelId, { messages: [message], hasMore: true, cursor: null });
  }

  let dm = dmChannels.find((d) => d.id === message.dmChannelId);
  if (!dm) {
    // First message of a conversation we haven't loaded yet; we need it to derive the key.
    try {
      const channels = await api.getDMChannels();
      useDMStore.setState({ dmChannels: channels });
      dm = channels.find((d) => d.id === message.dmChannelId);
    } catch (e) {
      dbg("chat", "Failed to refresh DM channels", e);
    }
  }
  const text = await decryptMessage(message.ciphertext, dm ? await getDMKey(dm.id, dm.otherUser.id) : null);
  rememberDecrypted({ [message.id]: text });

  const self = useAuthStore.getState().user;
  if (!self || message.senderId === self.id || useNotifStore.getState().isUserMuted(message.senderId)) return;
  if (message.dmChannelId === useDMStore.getState().activeDMChannelId && document.hasFocus()) return;
  playMessageSound();
  showDesktopNotification(dm?.otherUser.username ?? "Someone", text);
}

gateway.on((event) => {
  if (event.type === "dm_message") receiveDM(event.message);
});

gateway.onConnect(() => {
  const { activeDMChannelId, loadDMChannels } = useDMStore.getState();
  if (activeDMChannelId) gateway.send({ type: "join_dm", dmChannelId: activeDMChannelId });
  loadDMChannels();
});

// Selecting a server ends the DM view.
useChatStore.subscribe((state, prev) => {
  if (state.activeServerId && state.activeServerId !== prev.activeServerId) {
    useDMStore.setState({ showingDMs: false, activeDMChannelId: null, dmMessages: [] });
  }
});
