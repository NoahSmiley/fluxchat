import { memo, useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode, type WheelEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import { MessagesSquare, Settings } from "lucide-react";
import type { MemberWithUser, PresenceStatus } from "@/types/shared.js";
import { Avatar, IconButton, Popover, Tooltip, type Side } from "@/components/ui/index.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useDMStore } from "@/stores/dm/index.js";
import { useUIStore, type SidebarPosition } from "@/stores/ui.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { useScrollMore } from "@/hooks/useScrollMore.js";
import { glideFlow } from "@/lib/glideFlow.js";
import { speakingLevelOf } from "@/components/voice/speakingLevel.js";
import { FluxLogo } from "@/components/FluxLogo.js";
import { STATUS_LABELS, UserCard } from "./MemberList.js";
import { MEMBER_DRAG_TYPE, useVoiceRooms } from "./voicePresence.js";

/** How long after the members load their presence is still arriving (the server sends it person by person). */
const PRESENCE_SETTLE_MS = 1500;

/** Floating things open away from the window edge the rail sits on. */
const FACING: Record<SidebarPosition, Side> = { left: "right", right: "left", top: "bottom", bottom: "top" };

/**
 * You first, then online members, then offline members, each alphabetically. The offline ones sit
 * at the far end of the list (sidebar-server.css), apart from the online ones while it has room.
 */
function sortMembers(members: MemberWithUser[], onlineUsers: Set<string>, selfId: string | undefined) {
  const others = members.filter((m) => m.userId !== selfId).sort((a, b) => a.username.localeCompare(b.username));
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

/** Memoized, with callbacks that take the member's id: a presence change re-renders that member alone. */
const RailMember = memo(function RailMember({ member, status, isSelf, isOnline, firstOffline, room, speaking, selected, side, onOpen, onCard }: {
  member: MemberWithUser;
  status: PresenceStatus;
  isSelf: boolean;
  isOnline: boolean;
  /** The first of the offline members, who sit together at the far end of the list. */
  firstOffline: boolean;
  /** The room they're in, if any. */
  room: string | null;
  /** In your room, while its card is off screen: their avatar rings while they talk. */
  speaking: boolean;
  selected: boolean;
  side: Side;
  onOpen: (userId: string, anchor: HTMLElement) => void;
  onCard: (userId: string, anchor: HTMLElement) => void;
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
      <Tooltip
        side={side}
        describe={false}
        content={<span className="rail-tooltip">{member.username}<span className="rail-tooltip-detail">{detail}</span></span>}
      >
        <button
          type="button"
          className="rail-member"
          aria-label={`${member.username}${isSelf ? " (you)" : ""}, ${detail}`}
          data-offline={!isOnline && !isSelf ? "" : undefined}
          data-selected={selected || undefined}
          draggable={!isSelf}
          onDragStart={isSelf ? undefined : startDrag}
          onClick={(e) => onOpen(member.userId, e.currentTarget)}
          onContextMenu={(e) => {
            e.preventDefault();
            onCard(member.userId, e.currentTarget);
          }}
        >
          <Avatar
            name={member.username}
            src={member.image}
            size={32}
            status={dot}
            level={speaking ? speakingLevelOf(member.userId) : undefined}
            decorative
          />
        </button>
      </Tooltip>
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
  const { servers, selectServer, members, onlineUsers, userStatuses, userActivities } = useChatStore(useShallow((s) => ({
    servers: s.servers, selectServer: s.selectServer, members: s.members,
    onlineUsers: s.onlineUsers, userStatuses: s.userStatuses, userActivities: s.userActivities,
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
  // (src/lib/glideFlow.ts). From once the members are in, and past the presence that arrives with
  // them: a load, not a change.
  const membersIn = members.length > 0;
  useEffect(() => {
    const list = membersRef.current;
    return membersIn && list ? glideFlow(list, { settle: PRESENCE_SETTLE_MS }) : undefined;
  }, [membersIn]);

  const [card, setCard] = useState<{ userId: string; anchor: HTMLElement } | null>(null);
  const [cardOpen, setCardOpen] = useState(false);
  const sortedMembers = useMemo(() => sortMembers(members, onlineUsers, selfId), [members, onlineUsers, selfId]);
  const firstOfflineId = sortedMembers.find((m) => m.userId !== selfId && !onlineUsers.has(m.userId))?.userId;
  const cardMember = card && members.find((m) => m.userId === card.userId);
  const homeServer = servers[0];

  const openCard = useCallback((userId: string, anchor: HTMLElement) => {
    setCard({ userId, anchor });
    setCardOpen(true);
  }, []);

  const openDM = useCallback((userId: string) => {
    setCardOpen(false);
    const dms = useDMStore.getState();
    dms.showDMs();
    dms.openDM(userId);
  }, []);
  // Clicking yourself opens your card; anyone else, a conversation with them.
  const openMember = useCallback((userId: string, anchor: HTMLElement) => (
    userId === selfId ? openCard(userId, anchor) : openDM(userId)
  ), [selfId, openCard, openDM]);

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
              status={userStatuses[m.userId] ?? (onlineUsers.has(m.userId) ? "online" : "offline")}
              isSelf={isSelf}
              isOnline={onlineUsers.has(m.userId)}
              firstOffline={m.userId === firstOfflineId}
              room={room?.name ?? null}
              speaking={ringing.has(m.userId)}
              selected={cardOpen && card?.userId === m.userId}
              side={side}
              onOpen={openMember}
              onCard={openCard}
            />
          );
        })}
      </div>

      <div className="rail-group">
        <IconButton
          label="Settings"
          icon={<Settings />}
          tooltipSide={side}
          className="rail-settings"
          onClick={() => useUIStore.getState().openSettings()}
        />
      </div>

      <Popover
        open={cardOpen && !!cardMember}
        onOpenChange={(open) => { if (!open) setCardOpen(false); }}
        anchor={card?.anchor}
        side={side}
        align="start"
        offset={8}
        flush
        aria-label={cardMember ? `${cardMember.username}'s profile` : "Profile"}
      >
        {cardMember && (
          <UserCard
            member={cardMember}
            activity={userActivities[cardMember.userId]}
            isOnline={onlineUsers.has(cardMember.userId)}
            status={userStatuses[cardMember.userId]}
            voiceRoom={roomOf.get(cardMember.userId)?.name}
            onDM={() => openDM(cardMember.userId)}
            onEditProfile={() => {
              setCardOpen(false);
              useUIStore.getState().openSettings();
            }}
            isSelf={cardMember.userId === selfId}
          />
        )}
      </Popover>
    </nav>
  );
}
