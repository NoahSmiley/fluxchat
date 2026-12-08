import type { DMMessage } from "@/types/shared.js";
import { gateway } from "@/lib/ws.js";
import { playMessageSound, showDesktopNotification } from "@/lib/notifications.js";
import { plainTextOf } from "@/lib/markdown.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/store.js";
import { useCryptoStore } from "@/stores/crypto.js";
import { decryptDM, dmSnapshots, newMessages, rememberDecrypted, unansweredDMs, useDMStore } from "./store.js";

async function receiveDM(message: DMMessage) {
  const { activeDMChannelId, dmChannels } = useDMStore.getState();
  // A message already here, delivered again, is the same message: it isn't shown twice.
  if (message.dmChannelId === activeDMChannelId) {
    if (newMessages(useDMStore.getState().dmMessages, [message]).length === 0) return;
    useDMStore.setState((s) => (s.activeDMChannelId === message.dmChannelId ? { dmMessages: [...s.dmMessages, message] } : s));
  } else {
    const snapshot = dmSnapshots.get(message.dmChannelId);
    if (snapshot && newMessages(snapshot.dmMessages, [message]).length === 0) return;
    if (snapshot) snapshot.dmMessages = [...snapshot.dmMessages, message];
    else dmSnapshots.set(message.dmChannelId, { dmMessages: [message], dmHasMore: true, dmCursor: null });
  }

  let dm = dmChannels.find((d) => d.id === message.dmChannelId);
  if (!dm) {
    // First message of a conversation we haven't loaded yet; we need it to derive the key.
    await useDMStore.getState().loadDMChannels();
    dm = useDMStore.getState().dmChannels.find((d) => d.id === message.dmChannelId);
  }
  const text = await decryptDM(dm, message);
  rememberDecrypted({ [message.id]: text });

  const self = useAuthStore.getState().user;
  if (!self || message.senderId === self.id) return;
  if (message.dmChannelId === useDMStore.getState().activeDMChannelId && document.hasFocus()) return;
  playMessageSound();
  showDesktopNotification(dm?.otherUser.username ?? "Someone", plainTextOf(text));
}

gateway.on((event) => {
  if (event.type === "dm_message") {
    unansweredDMs.delete(event.message.id);
    receiveDM(event.message);
  }
  // The server didn't take a DM sent from here: said in the conversation, never shown as sent.
  if (event.type === "error" && event.nonce && unansweredDMs.delete(event.nonce)) useDMStore.setState({ dmError: event.message });
  // The other person re-shared earlier conversation keys (docs/E2EE.md, "Re-sharing history").
  if (event.type === "dm_key_share") {
    const dm = useDMStore.getState().dmChannels.find((d) => d.id === event.dmChannelId);
    if (dm) void useCryptoStore.getState().receiveShares(dm.id, dm.otherUser.id);
  }
});

// Signing out: nothing one account read stays in memory for the next.
useAuthStore.subscribe((state, prev) => {
  if (!prev.user || state.user?.id === prev.user.id) return;
  dmSnapshots.clear();
  useDMStore.setState({ showingDMs: false, dmChannels: [], activeDMChannelId: null, dmMessages: [], decrypted: {}, dmSearchResults: null, dmSearchQuery: "" });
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
