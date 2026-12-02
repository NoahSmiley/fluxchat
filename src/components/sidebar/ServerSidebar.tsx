import { useState, useMemo, useEffect, type CSSProperties } from "react";
import { useShallow } from "zustand/react/shallow";
import { Settings } from "lucide-react";
import type { MemberWithUser } from "@/types/shared.js";
import { avatarColor, ringClass, ringGradientStyle } from "@/lib/avatarColor.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useDMStore } from "@/stores/dm/index.js";
import { useUIStore, type SidebarPosition } from "@/stores/ui.js";
import { FluxLogo } from "@/components/FluxLogo.js";
import { UserCard } from "./MemberList.js";

type CardPosition = { top?: number; right?: number; left?: number; bottom?: number };

const GAP = 8;
const RIGHT_RAIL_CARD_OFFSET = 72;

/** Where a member's card opens, beside the avatar and away from the screen edge the rail is on. */
function cardPosition(rect: DOMRect, rail: SidebarPosition): CardPosition {
  switch (rail) {
    case "right": return { top: rect.top, right: RIGHT_RAIL_CARD_OFFSET };
    case "top": return { top: rect.bottom + GAP, left: rect.left };
    case "bottom": return { bottom: window.innerHeight - rect.top + GAP, left: rect.left };
    default: return { top: rect.top };
  }
}

function tooltipPosition(rect: DOMRect, rail: SidebarPosition): CSSProperties {
  const centerX = rect.left + rect.width / 2;
  const centerY = rect.top + rect.height / 2;
  switch (rail) {
    case "right": return { left: rect.left - GAP, top: centerY, transform: "translate(-100%, -50%)" };
    case "top": return { left: centerX, top: rect.bottom + GAP, transform: "translateX(-50%)" };
    case "bottom": return { left: centerX, top: rect.top - GAP, transform: "translate(-50%, -100%)" };
    default: return { left: rect.right + GAP, top: centerY, transform: "translateY(-50%)" };
  }
}

/** You first, then online members, then offline members, each alphabetically. */
function sortMembers(members: MemberWithUser[], onlineUsers: Set<string>, selfId: string | undefined) {
  const others = members.filter((m) => m.userId !== selfId).sort((a, b) => a.username.localeCompare(b.username));
  const self = members.find((m) => m.userId === selfId);
  return [
    ...(self ? [self] : []),
    ...others.filter((m) => onlineUsers.has(m.userId)),
    ...others.filter((m) => !onlineUsers.has(m.userId)),
  ];
}

export function ServerSidebar() {
  const { servers, selectServer, members, onlineUsers, userStatuses, userActivities } = useChatStore(useShallow((s) => ({
    servers: s.servers, selectServer: s.selectServer, members: s.members,
    onlineUsers: s.onlineUsers, userStatuses: s.userStatuses, userActivities: s.userActivities,
  })));
  const selfId = useAuthStore((s) => s.user?.id);
  const rail = useUIStore((s) => s.sidebarPosition);
  const [card, setCard] = useState<{ userId: string; position: CardPosition } | null>(null);
  const [tooltip, setTooltip] = useState<{ username: string; style: CSSProperties } | null>(null);

  const sortedMembers = useMemo(() => sortMembers(members, onlineUsers, selfId), [members, onlineUsers, selfId]);
  const cardMember = card && members.find((m) => m.userId === card.userId);

  useEffect(() => {
    if (!card) return;
    const close = () => setCard(null);
    document.addEventListener("click", close);
    return () => document.removeEventListener("click", close);
  }, [card]);

  function openDM(userId: string) {
    setCard(null);
    const dms = useDMStore.getState();
    dms.showDMs();
    dms.openDM(userId);
  }

  function toggleCard(e: React.MouseEvent, userId: string) {
    e.preventDefault();
    e.stopPropagation();
    setTooltip(null);
    setCard(card?.userId === userId ? null : { userId, position: cardPosition(e.currentTarget.getBoundingClientRect(), rail) });
  }

  const homeServer = servers[0];

  return (
    <div className="server-sidebar">
      <div
        className="server-sidebar-logo"
        title={homeServer?.name ?? "Flux"}
        onClick={() => { if (homeServer) selectServer(homeServer.id); }}
        style={{ cursor: homeServer ? "pointer" : "default" }}
      >
        <FluxLogo size={24} />
      </div>

      {sortedMembers.length > 0 && (
        <div className="sidebar-members">
          {sortedMembers.map((m) => {
            const isSelf = m.userId === selfId;
            const isOnline = isSelf || onlineUsers.has(m.userId);
            const status = userStatuses[m.userId] ?? "offline";
            const rc = ringClass(m.ringStyle, m.ringSpin, m.role, !!userActivities[m.userId], m.ringPatternSeed);
            const color = avatarColor(m.username);
            const avatarClass = [
              "sidebar-member-avatar",
              isSelf && "sticky-self",
              !isOnline && "offline",
              card?.userId === m.userId && "selected",
              rc.includes("ring-rare-glow") && "has-rare-glow",
            ].filter(Boolean).join(" ");
            return (
              <div
                key={m.userId}
                className={avatarClass}
                style={ringGradientStyle(m.ringPatternSeed, m.ringStyle)}
                onMouseEnter={(e) => setTooltip({ username: m.username, style: tooltipPosition(e.currentTarget.getBoundingClientRect(), rail) })}
                onMouseLeave={() => setTooltip(null)}
                onClick={(e) => {
                  e.stopPropagation();
                  setTooltip(null);
                  openDM(m.userId);
                }}
                onContextMenu={(e) => toggleCard(e, m.userId)}
              >
                <div className={`member-avatar-ring ${rc}`} style={{ "--ring-color": color, ...ringGradientStyle(m.ringPatternSeed, m.ringStyle) } as CSSProperties}>
                  <div className="member-avatar" style={{ background: m.image ? "transparent" : color }}>
                    {m.image ? (
                      <img src={m.image} alt={m.username} className="avatar-img-sm" onError={(e) => { e.currentTarget.style.display = "none"; }} />
                    ) : (
                      m.username.charAt(0).toUpperCase()
                    )}
                  </div>
                </div>
                {status !== "offline" && (status !== "invisible" || isSelf) && <span className={`avatar-status-indicator ${status}`} />}
              </div>
            );
          })}
        </div>
      )}

      {cardMember && (
        <div onClick={(e) => e.stopPropagation()}>
          <UserCard
            member={cardMember}
            activity={userActivities[cardMember.userId]}
            isOnline={onlineUsers.has(cardMember.userId)}
            status={userStatuses[cardMember.userId]}
            position={card.position}
            onDM={() => openDM(cardMember.userId)}
            isSelf={cardMember.userId === selfId}
          />
        </div>
      )}

      {tooltip && <div className="avatar-name-tooltip" style={tooltip.style}>{tooltip.username}</div>}

      <div className="server-sidebar-spacer" />

      <div className="server-sidebar-settings">
        <button className="server-sidebar-settings-btn" onClick={() => useUIStore.getState().openSettings()} title="User Settings">
          <Settings size={18} />
        </button>
      </div>
    </div>
  );
}
