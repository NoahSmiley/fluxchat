import { useShallow } from "zustand/react/shallow";
import { DoorOpen, UserPlus } from "lucide-react";
import { useChatStore } from "@/stores/chat/index.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import * as api from "@/lib/api/index.js";
import { namesById } from "@/lib/names.js";
import { Button } from "@/components/ui/index.js";
import { AnimatedList } from "@/components/AnimatedList.js";
import { Toast, ToastPortal, TOAST_EXIT_MS } from "@/layouts/Toasts.js";

type RoomNotice =
  | { key: string; kind: "knock"; timestamp: number; channelId: string; userId: string; username: string }
  | { key: string; kind: "invite"; timestamp: number; channelId: string; channelName: string; inviterId?: string; inviterUsername: string };

/** Someone knocking on a room you can open, and invitations to rooms, as toasts. */
export function RoomToasts() {
  const { roomKnocks, roomInvites, dismissKnock, dismissRoomInvite, activeServerId, channels, members } = useChatStore(useShallow((s) => ({
    roomKnocks: s.roomKnocks, roomInvites: s.roomInvites, dismissKnock: s.dismissKnock,
    dismissRoomInvite: s.dismissRoomInvite, activeServerId: s.activeServerId, channels: s.channels, members: s.members,
  })));
  // People by the names the server shows (their nicknames there).
  const names = namesById(members);

  const notices: RoomNotice[] = [
    ...roomKnocks.map((k) => ({ key: `knock-${k.timestamp}`, kind: "knock" as const, ...k })),
    ...roomInvites.map((i) => ({ key: `invite-${i.timestamp}`, kind: "invite" as const, ...i })),
  ].sort((a, b) => a.timestamp - b.timestamp);

  return (
    <ToastPortal>
      <AnimatedList
        items={notices}
        duration={TOAST_EXIT_MS}
        renderItem={(notice, state) => {
          if (notice.kind === "knock") {
            const roomName = channels.find((c) => c.id === notice.channelId)?.name ?? "a room";
            const letIn = () => {
              if (activeServerId) api.acceptKnock(activeServerId, notice.channelId, notice.userId).catch(() => {});
              dismissKnock(notice.timestamp);
            };
            return (
              <Toast
                key={notice.key}
                state={state}
                icon={<DoorOpen />}
                title={<><strong>{names.get(notice.userId) ?? notice.username}</strong> is knocking on <strong>{roomName}</strong></>}
                actions={(
                  <>
                    <Button size="sm" variant="ghost" onClick={() => dismissKnock(notice.timestamp)}>Ignore</Button>
                    <Button size="sm" variant="primary" onClick={letIn}>Let in</Button>
                  </>
                )}
              />
            );
          }
          const join = () => {
            useVoiceStore.getState().joinVoiceChannel(notice.channelId);
            dismissRoomInvite(notice.timestamp);
          };
          return (
            <Toast
              key={notice.key}
              state={state}
              icon={<UserPlus />}
              title={<><strong>{(notice.inviterId && names.get(notice.inviterId)) || notice.inviterUsername}</strong> invited you to <strong>{notice.channelName}</strong></>}
              actions={(
                <>
                  <Button size="sm" variant="ghost" onClick={() => dismissRoomInvite(notice.timestamp)}>Dismiss</Button>
                  <Button size="sm" variant="primary" onClick={join}>Join</Button>
                </>
              )}
            />
          );
        }}
      />
    </ToastPortal>
  );
}
