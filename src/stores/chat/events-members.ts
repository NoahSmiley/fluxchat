import type { WSServerEventOf } from "@/types/shared.js";
import { useAuthStore } from "@/stores/auth.js";
import { useCryptoStore } from "@/stores/crypto.js";
import { useChatStore } from "./store.js";

export function handlePresence({ userId, status }: WSServerEventOf<"presence">) {
  // The server masks invisible users as "offline" to everyone, including the user
  // themselves; ignore that echo so our own invisible status survives.
  if (status === "offline" && userId === useAuthStore.getState().user?.id) return;

  useChatStore.setState((s) => {
    const wasOnline = s.onlineUsers.has(userId);
    if (status === "offline" ? !wasOnline : wasOnline && s.userStatuses[userId] === status) return s;

    const onlineUsers = new Set(s.onlineUsers);
    const userStatuses = { ...s.userStatuses };
    if (status === "offline") {
      onlineUsers.delete(userId);
      delete userStatuses[userId];
    } else {
      onlineUsers.add(userId);
      userStatuses[userId] = status;
    }
    return { onlineUsers, userStatuses };
  });
}

export function handleActivityUpdate({ userId, activity }: WSServerEventOf<"activity_update">) {
  useChatStore.setState((s) => {
    const userActivities = { ...s.userActivities };
    if (activity) userActivities[userId] = activity;
    else delete userActivities[userId];
    return { userActivities };
  });
}

export function handleMemberJoined(event: WSServerEventOf<"member_joined">) {
  const { activeServerId, members } = useChatStore.getState();
  if (event.serverId === activeServerId && !members.some((m) => m.userId === event.userId)) {
    useChatStore.setState((s) => ({
      members: [...s.members, {
        userId: event.userId,
        serverId: event.serverId,
        username: event.username,
        image: event.image,
        role: event.role,
        joinedAt: new Date().toISOString(),
        ringStyle: event.ringStyle,
        ringSpin: event.ringSpin,
        steamId: null,
        ringPatternSeed: event.ringPatternSeed ?? null,
        bannerCss: event.bannerCss ?? null,
        bannerPatternSeed: event.bannerPatternSeed ?? null,
      }],
    }));
  }
  // A newcomer has no copy of the server's group key; whoever holds it shares it.
  useCryptoStore.getState().handleKeyRequested(event.serverId, event.userId);
}

export function handleMemberLeft({ serverId, userId }: WSServerEventOf<"member_left">) {
  if (serverId !== useChatStore.getState().activeServerId) return;
  useChatStore.setState((s) => ({ members: s.members.filter((m) => m.userId !== userId) }));
}

export function handleServerUpdated({ serverId, name }: WSServerEventOf<"server_updated">) {
  useChatStore.setState((s) => ({
    servers: s.servers.map((sv) => (sv.id === serverId ? { ...sv, name } : sv)),
  }));
}

export function handleServerDeleted({ serverId }: WSServerEventOf<"server_deleted">) {
  useChatStore.setState((s) => ({
    servers: s.servers.filter((sv) => sv.id !== serverId),
    ...(s.activeServerId === serverId && {
      activeServerId: null,
      activeChannelId: null,
      activeGameId: null,
      channels: [],
      messages: [],
      members: [],
    }),
  }));
}

export function handleMemberRoleUpdated({ serverId, userId, role }: WSServerEventOf<"member_role_updated">) {
  const isSelf = userId === useAuthStore.getState().user?.id;
  useChatStore.setState((s) => ({
    members: s.members.map((m) => (m.userId === userId && m.serverId === serverId ? { ...m, role } : m)),
    servers: isSelf ? s.servers.map((sv) => (sv.id === serverId ? { ...sv, role } : sv)) : s.servers,
  }));
}

export function handleProfileUpdate({ type: _type, userId, ...changes }: WSServerEventOf<"profile_update">) {
  // Absent JSON keys mean "unchanged", so spreading only overwrites what the server sent.
  useChatStore.setState((s) => ({
    members: s.members.map((m) => (m.userId === userId ? { ...m, ...changes } : m)),
  }));
}

export function handleServerKeyShared({ serverId, encryptedKey, senderId }: WSServerEventOf<"server_key_shared">) {
  useCryptoStore.getState().handleKeyShared(serverId, encryptedKey, senderId);
}

export function handleServerKeyRequested({ serverId, userId }: WSServerEventOf<"server_key_requested">) {
  useCryptoStore.getState().handleKeyRequested(serverId, userId);
}
