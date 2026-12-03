import type { ActivityInfo } from "@/types/shared.js";
import { gateway } from "@/lib/ws.js";
import { broadcastState, onCommand, isPopout } from "@/lib/broadcast.js";
import { dbg } from "@/lib/debug.js";
import { useAuthStore } from "@/stores/auth.js";
import { useCryptoStore } from "@/stores/crypto.js";
import { useChatStore } from "./store.js";
import type { ChatState } from "./types.js";
import { voiceStore } from "./voice.js";
import {
  handleMessage,
  handleTyping,
  handleMessageEdit,
  handleMessageDelete,
  handleReactionAdd,
  handleReactionRemove,
} from "./events-messages.js";
import {
  handlePresence,
  handleActivityUpdate,
  handleMemberJoined,
  handleMemberLeft,
  handleServerUpdated,
  handleServerDeleted,
  handleMemberRoleUpdated,
  handleProfileUpdate,
  handleServerKeyShared,
  handleServerKeyRequested,
} from "./events-members.js";
import { handleChannelUpdate, handleRoomCreated, handleRoomCreatorChanged, handleRoomDeleted, handleRoomLockToggled } from "./events-channels.js";
import {
  handleRoomKnock,
  handleRoomKnockAccepted,
  handleRoomInvite,
  handleRoomForceMove,
  handleSoundboardPlay,
  handleVoiceJoinLeave,
} from "./events-voice.js";

const ACTIVITY_POLL_MS = 15_000;

let activityPoll: ReturnType<typeof setInterval> | null = null;
let lastActivityName: string | null = null;

/** Reports the game/app detected by the desktop shell as our activity, while in voice. */
async function pollActivity() {
  try {
    if (!(await voiceStore()).connectedChannelId) return;
    const { invoke } = await import("@tauri-apps/api/core");
    const detected = await invoke<Pick<ActivityInfo, "name" | "activityType"> | null>("detect_activity");
    const name = detected?.name ?? null;
    if (name === lastActivityName) return;
    lastActivityName = name;
    gateway.send({ type: "update_activity", activity: detected && { name: detected.name, activityType: detected.activityType } });
  } catch {
    // Outside Tauri, or the shell couldn't inspect running processes.
  }
}

function stopActivityPolling() {
  if (activityPoll) clearInterval(activityPoll);
  activityPoll = null;
  lastActivityName = null;
}

gateway.onConnect(() => {
  // Presence is re-sent by the server after (re)connect; start from just ourselves.
  const user = useAuthStore.getState().user;
  useChatStore.setState({
    onlineUsers: new Set(user ? [user.id] : []),
    userStatuses: user ? { [user.id]: user.status ?? "online" } : {},
    userActivities: {},
  });

  const { channels, activeChannelId } = useChatStore.getState();
  const textChannels = channels.filter((c) => c.type === "text");
  if (textChannels.length > 0) {
    for (const channel of textChannels) gateway.send({ type: "join_channel", channelId: channel.id });
  } else if (activeChannelId) {
    gateway.send({ type: "join_channel", channelId: activeChannelId });
  }

  useCryptoStore.getState().initialize().catch((e) => dbg("chat", "Crypto init failed:", e));
  import("@/stores/spotify/store.js").then(({ useSpotifyStore }) => {
    useSpotifyStore.getState().loadAccount().catch((e) => dbg("chat", "Spotify init failed:", e));
  });

  stopActivityPolling();
  pollActivity();
  activityPoll = setInterval(pollActivity, ACTIVITY_POLL_MS);
});

gateway.on((event) => {
  switch (event.type) {
    case "message": return handleMessage(event);
    case "typing": return handleTyping(event);
    case "message_edit": return handleMessageEdit(event);
    case "message_delete": return handleMessageDelete(event);
    case "reaction_add": return handleReactionAdd(event);
    case "reaction_remove": return handleReactionRemove(event);

    case "presence": return handlePresence(event);
    case "activity_update": return handleActivityUpdate(event);
    case "member_joined": return handleMemberJoined(event);
    case "member_left": return handleMemberLeft(event);
    case "member_role_updated": return handleMemberRoleUpdated(event);
    case "profile_update": return handleProfileUpdate(event);
    case "server_updated": return handleServerUpdated(event);
    case "server_deleted": return handleServerDeleted(event);
    case "server_key_shared": return handleServerKeyShared(event);
    case "server_key_requested": return handleServerKeyRequested(event);

    case "channel_update": return handleChannelUpdate(event);
    case "room_created": return handleRoomCreated(event);
    case "room_deleted": return handleRoomDeleted(event);
    case "room_lock_toggled": return handleRoomLockToggled(event);
    case "room_creator_changed": return handleRoomCreatorChanged(event);

    case "room_knock": return handleRoomKnock(event);
    case "room_knock_accepted": return handleRoomKnockAccepted(event);
    case "room_invite": return handleRoomInvite(event);
    case "room_force_move": return handleRoomForceMove(event);
    case "soundboard_play": return handleSoundboardPlay(event);
    case "voice_join_leave": return handleVoiceJoinLeave(event);

    case "error": return dbg("chat", `Server error: ${event.message}`);
  }
});

// Popout chat windows mirror the active channel through broadcast.ts.
function publishChatState(state: ChatState) {
  broadcastState({
    type: "chat-state",
    messages: state.messages,
    activeChannelId: state.activeChannelId,
    channelName: state.channels.find((c) => c.id === state.activeChannelId)?.name ?? null,
  });
}

if (!isPopout()) {
  useChatStore.subscribe((state, prev) => {
    if (state.messages !== prev.messages || state.activeChannelId !== prev.activeChannelId || state.channels !== prev.channels) {
      publishChatState(state);
    }
  });

  onCommand((cmd) => {
    if (cmd.type === "send-message") useChatStore.getState().sendMessage(cmd.content);
    if (cmd.type === "request-state") publishChatState(useChatStore.getState());
  });
}

/** Stops background work started on connect; call before `gateway.disconnect()`. */
export function teardownChatEvents() {
  stopActivityPolling();
}
