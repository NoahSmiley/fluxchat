import { useEffect, useState } from "react";
import type { Message } from "@/types/shared.js";
import { applyTheme } from "@/lib/applyTheme.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useDMStore } from "@/stores/dm/index.js";
import { useUIStore } from "@/stores/ui.js";
import { ChatView } from "@/components/chat/ChatView.js";
import { DMChatView } from "@/components/chat/DMChatView.js";
import { PopoutChatView } from "@/components/popout/PopoutChatView.js";
import { fixtureFileUrls } from "@/components/chat/MessageAttachments.js";
import { primeLinkPreview } from "@/components/chat/LinkEmbed.js";
import { lastSeen, useChatUi } from "@/components/chat/chatUiStore.js";
import { SegmentedControl } from "@/components/ui/index.js";
import * as fx from "./chatFixture/data.js";
import "./chatFixture/fixture.css";

type View = "channel" | "dm" | "popout";

/**
 * The real chat components on fixture data (dev builds only, at /__chat). Nothing here talks to
 * the server: the store actions that would send, react, edit, delete or upload are replaced with
 * local ones. URL options: ?view=channel|dm|popout, ?search=1, ?reply=1, ?uploads=1, ?edit=1,
 * ?start=1 (a short history that shows the channel start), ?theme=minimal.
 */
export default function ChatFixture() {
  const params = new URLSearchParams(window.location.search);
  const [view, setView] = useState<View>((params.get("view") as View) || "channel");
  const [ready, setReady] = useState(false);
  const authLoading = useAuthStore((s) => s.loading);

  // Seed the stores once the real session check has finished, so it can't overwrite the fixture.
  useEffect(() => {
    if (authLoading) return;
    seed(params);
    setReady(true);
    // Once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authLoading]);

  useEffect(() => {
    const theme = params.get("theme") === "minimal" ? "minimal" : "liminal";
    applyTheme({ activeTheme: { type: "preset", id: theme }, customThemes: [] });
    return () => applyTheme(useUIStore.getState());
    // Once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!ready) return null;
  return (
    <div className="fx-page">
      <aside className="fx-rail" aria-hidden="true" />
      <aside className="fx-sidebar">
        <div className="fx-sidebar-title">Chat fixture</div>
        <SegmentedControl
          aria-label="View"
          size="sm"
          fullWidth
          value={view}
          onChange={setView}
          options={[{ value: "channel", label: "Channel" }, { value: "dm", label: "DM" }, { value: "popout", label: "Pop-out" }]}
        />
        <p className="fx-note">Real components, local data. Nothing is sent.</p>
      </aside>
      <main className="fx-main main-content">
        {view === "channel" && <ChatView />}
        {view === "dm" && <DMChatView />}
        {view === "popout" && (
          <div className="fx-popout">
            <PopoutChatView
              initial={{
                messages: fx.MESSAGES.slice(-8),
                channelName: "general",
                directory: { self: fx.SELF, members: fx.MEMBERS, customEmojis: [] },
              }}
            />
          </div>
        )}
      </main>
    </div>
  );
}

let localId = 0;
const nextId = () => `fx-local-${++localId}`;

function seed(params: URLSearchParams) {
  for (const [id, url] of Object.entries(fx.FILE_URLS)) fixtureFileUrls.set(id, url);
  for (const [url, preview] of Object.entries(fx.LINK_PREVIEWS)) primeLinkPreview(url, preview);

  const start = params.get("start") === "1";
  const messages = start ? fx.MESSAGES.slice(-6) : fx.MESSAGES;
  if (!start) lastSeen.set(fx.CHANNEL_ID, fx.LAST_SEEN_ID);

  useAuthStore.setState({ user: fx.SELF, loading: false });

  const set = useChatStore.setState;
  const get = useChatStore.getState;
  const statuses = { ...fx.STATUSES };

  // For scripts: a message "arrives" from someone else, as it would over the gateway.
  Object.assign(window, {
    __chatFixture: {
      receive: (content: string, senderId = "fx-tim") => set((s) => ({
        messages: [...s.messages, { id: nextId(), channelId: fx.CHANNEL_ID, senderId, content, createdAt: new Date().toISOString() }],
      })),
    },
  });
  set({
    servers: [{ id: fx.SERVER_ID, name: "Flux", ownerId: fx.SELF.id, inviteCode: "fixture", createdAt: "2025-06-01T12:00:00Z", role: "owner" }],
    activeServerId: fx.SERVER_ID,
    channels: fx.CHANNELS,
    activeChannelId: fx.CHANNEL_ID,
    members: fx.MEMBERS,
    userStatuses: statuses,
    onlineUsers: new Set(Object.entries(statuses).filter(([, s]) => s !== "offline").map(([id]) => id)),
    messages,
    reactions: structuredClone(fx.REACTIONS),
    hasMoreMessages: false,
    loadingMessages: false,
    typingUsers: { [fx.CHANNEL_ID]: new Set(fx.TYPING) },
    customEmojis: [],
    pendingAttachments: params.get("uploads") === "1" ? fx.PENDING_ATTACHMENTS : [],
    uploadProgress: params.get("uploads") === "1" ? fx.UPLOAD_PROGRESS : {},
    searchQuery: "",
    searchFilters: {},
    searchResults: null,

    // Local stand-ins for everything that would reach the server.
    sendMessage: (content) => {
      const { activeChannelId, pendingAttachments } = get();
      if (!activeChannelId || (!content.trim() && pendingAttachments.length === 0)) return;
      const message: Message = {
        id: nextId(), channelId: activeChannelId, senderId: fx.SELF.id, content: content || " ", createdAt: new Date().toISOString(),
        ...(pendingAttachments.length > 0 && { attachments: pendingAttachments }),
      };
      set((s) => ({ messages: [...s.messages, message], pendingAttachments: [], uploadProgress: {} }));
    },
    editMessage: (id, content) => set((s) => ({
      messages: s.messages.map((m) => (m.id === id ? { ...m, content, editedAt: new Date().toISOString() } : m)),
    })),
    deleteMessage: (id) => set((s) => ({ messages: s.messages.filter((m) => m.id !== id) })),
    addReaction: (id, emoji) => set((s) => {
      const groups = [...(s.reactions[id] ?? [])];
      const at = groups.findIndex((g) => g.emoji === emoji);
      if (at >= 0) groups[at] = { ...groups[at], userIds: [...new Set([...groups[at].userIds, fx.SELF.id])] };
      else groups.push({ emoji, userIds: [fx.SELF.id] });
      return { reactions: { ...s.reactions, [id]: groups } };
    }),
    removeReaction: (id, emoji) => set((s) => ({
      reactions: {
        ...s.reactions,
        [id]: (s.reactions[id] ?? [])
          .map((g) => (g.emoji === emoji ? { ...g, userIds: g.userIds.filter((u) => u !== fx.SELF.id) } : g))
          .filter((g) => g.userIds.length > 0),
      },
    })),
    uploadFile: async (file) => {
      const attachment = { id: nextId(), filename: file.name, contentType: file.type || "application/octet-stream", size: file.size };
      fixtureFileUrls.set(attachment.id, URL.createObjectURL(file));
      set((s) => ({ pendingAttachments: [...s.pendingAttachments, attachment] }));
    },
    removePendingAttachment: (id) => set((s) => ({ pendingAttachments: s.pendingAttachments.filter((a) => a.id !== id) })),
    loadMoreMessages: async () => {},
    selectChannel: async (channelId) => set({ activeChannelId: channelId, messages: channelId === fx.CHANNEL_ID ? messages : [], searchResults: null, searchQuery: "", searchFilters: {} }),
    searchMessages: async (query, filters = {}) => {
      const q = query.toLowerCase();
      const results = fx.MESSAGES
        .filter((m) => (!q || m.content.toLowerCase().includes(q)) && (!filters.fromUserId || m.senderId === filters.fromUserId)
          && (!filters.has || (filters.has === "link" ? /https?:\/\//.test(m.content) : !!m.attachments?.length)))
        .reverse();
      set({ searchQuery: query, searchFilters: filters, searchResults: results });
    },
    searchUserActivity: async (userId, username) => {
      const results = fx.MESSAGES.filter((m) => m.senderId === userId || m.content.includes(`@${username}`)).reverse();
      set({ searchQuery: "", searchFilters: { fromUserId: userId, fromUsername: username }, searchResults: results });
    },
    clearSearch: () => set({ searchQuery: "", searchFilters: {}, searchResults: null }),
    markChannelRead: () => {},
  });

  if (params.get("search") === "1") void get().searchMessages("the", { has: undefined });

  useDMStore.setState({
    dmChannels: [{ id: fx.DM_ID, otherUser: fx.DM_OTHER, createdAt: "2025-06-01T12:00:00Z" }],
    activeDMChannelId: fx.DM_ID,
    dmMessages: fx.DM_MESSAGES,
    decrypted: {},
    dmHasMore: false,
    loadingDMMessages: false,
    dmSearchResults: null,
    dmSearchQuery: "",
    dmError: null,
    sendDM: async (content) => useDMStore.setState((s) => ({
      dmMessages: [...s.dmMessages, {
        id: nextId(), dmChannelId: fx.DM_ID, senderId: fx.SELF.id, mlsEpoch: 0, createdAt: new Date().toISOString(),
        ciphertext: btoa(String.fromCharCode(...new TextEncoder().encode(content))),
      }],
    })),
    loadMoreDMMessages: async () => {},
    searchDMMessages: async (query) => useDMStore.setState({
      dmSearchQuery: query,
      dmSearchResults: fx.DM_MESSAGES.filter((m) => atob(m.ciphertext).toLowerCase().includes(query.toLowerCase())),
    }),
    clearDMSearch: () => useDMStore.setState({ dmSearchQuery: "", dmSearchResults: null }),
  });

  if (params.get("reply") === "1") {
    const target = fx.MESSAGES[14];
    useChatUi.getState().startReply({ channelId: fx.CHANNEL_ID, messageId: target.id, author: "maya", content: target.content });
  }
  // After the list has settled, as when you pick Edit on a message.
  if (params.get("edit") === "1") setTimeout(() => useChatUi.getState().startEditing(fx.MESSAGES[11].id), 300);
}
