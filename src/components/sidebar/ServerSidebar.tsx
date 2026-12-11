import { memo, useEffect, useMemo, useRef, type DragEvent, type ReactNode, type WheelEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import { MessagesSquare, Settings } from "lucide-react";
import type { MemberWithUser, PresenceStatus } from "@/types/shared.js";
import { Avatar, IconButton, Tooltip, type Side } from "@/components/ui/index.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useDMStore } from "@/stores/dm/index.js";
import { useUIStore, type SidebarPosition } from "@/stores/ui.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { useScrollMore } from "@/hooks/useScrollMore.js";
import { glideFlow } from "@/lib/glideFlow.js";
import { namesById } from "@/lib/names.js";
import { speakingLevelOf } from "@/components/voice/speakingLevel.js";
import { FluxLogo } from "@/components/FluxLogo.js";
import { STATUS_LABELS } from "@/components/profile/ProfileCard.js";
import { closeProfileCard, profileTrigger, toggleProfile, useProfileCard } from "@/components/profile/cardStore.js";
import { MEMBER_DRAG_TYPE, useVoiceRooms } from "./voicePresence.js";

/** How long after the members load their presence is still arriving (the server sends it person by person). */
const PRESENCE_SETTLE_MS = 1500;

/** Floating things open away from the window edge the rail sits on. */
const FACING: Record<SidebarPosition, Side> = { left: "right", right: "left", top: "bottom", bottom: "top" };

/**
 * You first, then online members, then offline members, each alphabetically by the name the server
 * shows (a nickname, else the username). The offline ones sit at the far end of the list
 * (sidebar-server.css), apart from the online ones while it has room.
 */
function sortMembers(members: MemberWithUser[], onlineUsers: Set<string>, selfId: string | undefined) {
  const names = namesById(members);
  const nameOf = (m: MemberWithUser) => names.get(m.userId) ?? m.username;
  const others = members.filter((m) => m.userId !== selfId).sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
  const self = members.find((m) => m.userId === selfId);
  return [
    ...(self ? [self] : []),
    ...others.filter((m) => onlineUsers.has(m.userId)),
    ...others.filter((m) => !onlineUsers.has(m.userId)),
  ];
}

/** A rail destination (home, direct messages): a square with an indicator when it's the open view. */
function RailItem({ label, active, side, onClick, children }: {
  label: string;
  active: boolean;
  side: Side;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip content={label} side={side} describe={false}>
      <button
        type="button"
        className="rail-item"
        aria-label={label}
        aria-current={active ? "page" : undefined}
        onClick={onClick}
      >
        {children}
      </button>
    </Tooltip>
  );
}

/**
 * Someone on the rail: their face, with their presence and (in your room, in the DM view) a ring
 * while they talk. Pointing at it opens their profile card, a click pins it (Message is on it), and
 * so does a right-click. Memoized: a presence change re-renders that member alone.
 */
const RailMember = memo(function RailMember({ member, name, status, isSelf, isOnline, firstOffline, room, speaking, selected, side }: {
  member: MemberWithUser;
  /** As the server shows them: their nickname, else their username. */
  name: string;
  status: PresenceStatus;
  isSelf: boolean;
  isOnline: boolean;
  /** The first of the offline members, who sit together at the far end of the list. */
  firstOffline: boolean;
  /** The room they're in, if any. */
  room: string | null;
  /** In your room, while its card is off screen: their avatar rings while they talk. */
  speaking: boolean;
  /** Their card is open from here. */
  selected: boolean;
  side: Side;
}) {
  // Offline members are dimmed instead of dotted; only you see that you're invisible.
  const shown: PresenceStatus = status === "invisible" && !isSelf ? "offline" : status;
  const dot = shown === "offline" ? null : shown;
  const detail = room ? `In ${room}` : STATUS_LABELS[isOnline || isSelf ? shown : "offline"];

  const startDrag = (e: DragEvent<HTMLButtonElement>) => {
    e.dataTransfer.setData(MEMBER_DRAG_TYPE, JSON.stringify({ userId: member.userId }));
    e.dataTransfer.effectAllowed = "copy";
  };

  return (
    <div
      className="rail-member-slot"
      role="listitem"
      data-self={isSelf || undefined}
      data-offline-start={firstOffline || undefined}
      data-glide=""
    >
      <button
        type="button"
        className="rail-member"
        aria-label={`${name}${isSelf ? " (you)" : ""}, ${detail}`}
        aria-description={isSelf ? "Opens your notes" : "Opens your messages with them"}
        data-offline={!isOnline && !isSelf ? "" : undefined}
        data-selected={selected || undefined}
        draggable={!isSelf}
        onDragStart={isSelf ? undefined : startDrag}
        {...profileTrigger(member.userId, "server", { side, align: "start" })}
        // Hover shows their card; a click opens the conversation (your own face: your notes).
        onClick={() => {
          closeProfileCard();
          const dms = useDMStore.getState();
          dms.showDMs();
          void dms.openDM(member.userId);
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          toggleProfile({ userId: member.userId, anchor: e.currentTarget, scope: "server", side, align: "start" });
        }}
      >
        <Avatar
          name={name}
          src={member.image}
          size={32}
          status={dot}
          level={speaking ? speakingLevelOf(member.userId) : undefined}
          decorative
        />
      </button>
    </div>
  );
});

/**
 * The rail: the Flux mark (home), direct messages, everyone on the server with their presence (the
 * offline ones at the far end), and settings. It runs down the left or right edge, or along the top
 * or bottom as a bar. In the DM view, where no room card shows who is talking, people in your room
 * ring while they speak.
 */
export function ServerSidebar() {
  const { servers, selectServer, members, onlineUsers, userStatuses } = useChatStore(useShallow((s) => ({
    servers: s.servers, selectServer: s.selectServer, members: s.members,
    onlineUsers: s.onlineUsers, userStatuses: s.userStatuses,
  })));
  const selfId = useAuthStore((s) => s.user?.id);
  const showingDMs = useDMStore((s) => s.showingDMs);
  // Who's in your room (from the voice connection, so it holds in the DM view too). Beside the
  // channels your room's card rings them, so the rail doesn't say it again.
  const { connected, voiceParticipants } = useVoiceStore(useShallow((s) => ({
    connected: !!s.connectedChannelId, voiceParticipants: s.participants,
  })));
  const ringing = useMemo(
    () => new Set(connected && showingDMs ? voiceParticipants.map((p) => p.userId) : []),
    [connected, showingDMs, voiceParticipants],
  );
  const rail = useUIStore((s) => s.sidebarPosition);
  const side = FACING[rail];
  const horizontal = rail === "top" || rail === "bottom";
  const roomOf = useVoiceRooms();
  // The list scrolls with its scrollbar hidden: while more members lie past its end, that edge fades.
  const membersRef = useRef<HTMLDivElement>(null);
  useScrollMore(membersRef, horizontal ? "x" : "y");
  // As presence changes people slide to their new places, the way the sidebar's rooms move
  // (src/lib/glideFlow.ts); someone new drops into place and someone gone slides back up out of it.
  // From once the members are in, and past the presence that arrives with
  // them: a load, not a change.
  const membersIn = members.length > 0;
  useEffect(() => {
    const list = membersRef.current;
    return membersIn && list ? glideFlow(list, { settle: PRESENCE_SETTLE_MS, motion: "drop" }) : undefined;
  }, [membersIn]);

  const sortedMembers = useMemo(() => sortMembers(members, onlineUsers, selfId), [members, onlineUsers, selfId]);
  const names = namesById(members);
  const firstOfflineId = sortedMembers.find((m) => m.userId !== selfId && !onlineUsers.has(m.userId))?.userId;
  // Whose card is open from the rail: their face stays marked while it shows.
  const carded = useProfileCard((s) => (s.open?.anchor.classList.contains("rail-member") ? s.open.userId : null));
  const homeServer = servers[0];

  // A vertical wheel scrolls the bar sideways when the rail runs along the top or bottom.
  const scrollSideways = (e: WheelEvent<HTMLDivElement>) => {
    if (!horizontal || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
    e.currentTarget.scrollLeft += e.deltaY;
  };

  return (
    <nav className="rail" data-rail={rail} aria-label="Flux">
      <div className="rail-group">
        <RailItem
          label={homeServer?.name ?? "Flux"}
          active={!showingDMs}
          side={side}
          onClick={() => { if (homeServer) selectServer(homeServer.id); }}
        >
          <FluxLogo size={24} />
        </RailItem>
        <RailItem label="Direct messages" active={showingDMs} side={side} onClick={() => useDMStore.getState().showDMs()}>
          <MessagesSquare />
        </RailItem>
      </div>

      <div className="rail-divider" aria-hidden="true" />

      <div ref={membersRef} className="rail-members" role="list" aria-label="Members" onWheel={scrollSideways}>
        {sortedMembers.map((m) => {
          const isSelf = m.userId === selfId;
          const room = roomOf.get(m.userId) ?? null;
          return (
            <RailMember
              key={m.userId}
              member={m}
              name={names.get(m.userId) ?? m.username}
              status={userStatuses[m.userId] ?? (onlineUsers.has(m.userId) ? "online" : "offline")}
              isSelf={isSelf}
              isOnline={onlineUsers.has(m.userId)}
              firstOffline={m.userId === firstOfflineId}
              room={room?.name ?? null}
              speaking={ringing.has(m.userId)}
              selected={carded === m.userId}
              side={side}
            />
          );
        })}
      </div>

      <div className="rail-group rail-foot">
        <IconButton
          label="Settings"
          icon={<Settings />}
          tooltipSide={side}
          className="rail-settings"
          onClick={() => useUIStore.getState().openSettings()}
        />
      </div>
    </nav>
  );
}
