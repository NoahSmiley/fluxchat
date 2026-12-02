import { useState, memo } from "react";
import { MessageSquare, ChevronDown, Crown, Shield } from "lucide-react";
import type { MemberWithUser, ActivityInfo, PresenceStatus } from "@/types/shared.js";
import { avatarColor, ringClass, ringGradientStyle, bannerBackground } from "@/lib/avatarColor.js";
import { useChatStore } from "@/stores/chat/index.js";

const SELECTABLE_STATUSES: { value: PresenceStatus; label: string }[] = [
  { value: "online", label: "Online" },
  { value: "idle", label: "Idle" },
  { value: "dnd", label: "Do Not Disturb" },
  { value: "invisible", label: "Invisible" },
];

const STATUS_LABELS: Record<PresenceStatus, string> = {
  online: "Online",
  idle: "Idle",
  dnd: "Do Not Disturb",
  invisible: "Invisible",
  offline: "Offline",
};

const joinedLabel = (joinedAt: string) =>
  `Joined ${new Date(joinedAt).toLocaleDateString("en-US", { month: "short", year: "numeric" })}`;

function RoleBadge({ role }: { role: string }) {
  if (role === "owner") return <Crown size={10} className="role-badge owner" />;
  if (role === "admin") return <Shield size={10} className="role-badge admin" />;
  return null;
}

function StatusPicker({ status }: { status: PresenceStatus }) {
  const [open, setOpen] = useState(false);
  const setMyStatus = useChatStore((s) => s.setMyStatus);
  return (
    <>
      <button className="status-selector-btn" onClick={() => setOpen(!open)}>
        <span className={`status-dot ${status}`} />
        {STATUS_LABELS[status]}
        <ChevronDown size={10} className={`status-chevron ${open ? "open" : ""}`} />
      </button>
      {open && (
        <div className="status-picker-dropdown">
          {SELECTABLE_STATUSES.map((opt) => (
            <button
              key={opt.value}
              className={`status-picker-option ${status === opt.value ? "active" : ""}`}
              onClick={() => { setMyStatus(opt.value); setOpen(false); }}
            >
              <span className={`status-dot ${opt.value}`} />
              {opt.label}
            </button>
          ))}
        </div>
      )}
    </>
  );
}

/** Profile popup for a server member; for yourself it also switches your status. */
export const UserCard = memo(function UserCard({ member, activity, isOnline, status, position, onDM, isSelf }: {
  member: MemberWithUser;
  activity?: ActivityInfo;
  isOnline: boolean;
  status?: PresenceStatus;
  position: { top?: number; right?: number; left?: number; bottom?: number };
  onDM: () => void;
  isSelf: boolean;
}) {
  const color = avatarColor(member.username);
  const effectiveStatus = status ?? (isOnline ? "online" : "offline");

  return (
    <div className="user-card" style={position} onClick={(e) => e.stopPropagation()}>
      <div
        className="user-card-banner"
        style={{ background: bannerBackground(member.bannerCss, member.bannerPatternSeed) ?? `linear-gradient(135deg, ${color}, ${color}44)` }}
      />

      <div className="user-card-avatar-wrapper">
        <div
          className={`user-card-avatar-ring ${ringClass(member.ringStyle, member.ringSpin, member.role, false, member.ringPatternSeed)} ${isOnline ? "online" : ""}`}
          style={{ "--ring-color": color, ...ringGradientStyle(member.ringPatternSeed, member.ringStyle) } as React.CSSProperties}
        >
          <div className="user-card-avatar" style={{ background: member.image ? "transparent" : color }}>
            {member.image ? (
              <img
                src={member.image}
                alt={member.username}
                className="user-card-avatar-img"
                onError={(e) => { e.currentTarget.style.display = "none"; }}
              />
            ) : (
              member.username.charAt(0).toUpperCase()
            )}
          </div>
          {effectiveStatus !== "offline" && (effectiveStatus !== "invisible" || isSelf) && (
            <span className={`avatar-status-indicator ${effectiveStatus}`} />
          )}
        </div>
      </div>

      <div className="user-card-body">
        <div className="user-card-name">
          {member.username}
          <RoleBadge role={member.role} />
        </div>

        {isSelf ? (
          <div className="user-card-meta status-selector-wrapper">
            <StatusPicker status={effectiveStatus} />
            <span className="user-card-joined">&middot; {joinedLabel(member.joinedAt)}</span>
          </div>
        ) : (
          <div className="user-card-meta">
            <span className={`status-dot ${effectiveStatus}`} />
            {STATUS_LABELS[effectiveStatus]} &middot; {joinedLabel(member.joinedAt)}
          </div>
        )}

        {activity && (
          <div className="user-card-activity">
            {activity.activityType === "listening" ? (
              <>
                {activity.albumArt && <img src={activity.albumArt} alt="" className="user-card-album-art" crossOrigin="anonymous" />}
                <div className="user-card-activity-info">
                  <span className="user-card-activity-label">Listening to Spotify</span>
                  <span className="user-card-activity-name">{activity.name}</span>
                  {activity.artist && <span className="user-card-activity-artist">{activity.artist}</span>}
                </div>
              </>
            ) : (
              <div className="user-card-activity-info">
                <span className="user-card-activity-label">Playing</span>
                <span className="user-card-activity-name">{activity.name}</span>
              </div>
            )}
          </div>
        )}

        <div className="user-card-actions">
          <button className="user-card-dm-btn" onClick={onDM}>
            <MessageSquare size={12} />
            Message
          </button>
        </div>
      </div>
    </div>
  );
});
