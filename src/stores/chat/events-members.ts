import type { WSServerEventOf } from "@/types/shared.js";
import { useAuthStore } from "@/stores/auth.js";
import { useDMStore } from "@/stores/dm/store.js";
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

/**
 * Someone's profile changed: everywhere that shows them takes it at once (calls follow in
 * src/stores/voice/events.ts). Absent JSON keys mean "unchanged", so spreading only overwrites
 * what the server sent.
 */
export function handleProfileUpdate({ type: _type, userId, ...changes }: WSServerEventOf<"profile_update">) {
  useChatStore.setState((s) => ({
    members: s.members.map((m) => (m.userId === userId ? { ...m, ...changes } : m)),
  }));

  // Yourself: your own profile, also when it changed on another device or by signing in again.
  const self = useAuthStore.getState().user;
  if (self?.id === userId) useAuthStore.setState({ user: { ...self, ...changes } });

  // Direct messages name the other person from the conversation list.
  const { username, image } = changes;
  if (username !== undefined || image !== undefined) {
    useDMStore.setState((s) => ({
      dmChannels: s.dmChannels.map((dm) => (dm.otherUser.id !== userId ? dm : {
        ...dm,
        otherUser: {
          ...dm.otherUser,
          ...(username !== undefined && { username }),
          ...(image !== undefined && { image }),
        },
      })),
    }));
  }
}
