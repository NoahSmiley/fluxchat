import { memo } from "react";
import { AudioLines, MessageSquare, UserPen } from "lucide-react";
import type { MemberWithUser, ActivityInfo, PresenceStatus } from "@/types/shared.js";
import { bannerBackground } from "@/lib/banner.js";
import { Avatar, Badge, Button, Select, type SelectOption } from "@/components/ui/index.js";
import { useChatStore } from "@/stores/chat/index.js";

export const STATUS_LABELS: Record<PresenceStatus, string> = {
  online: "Online",
  idle: "Idle",
  dnd: "Do not disturb",
  invisible: "Invisible",
  offline: "Offline",
};

type SelectableStatus = Exclude<PresenceStatus, "offline">;

const StatusDot = ({ status }: { status: PresenceStatus }) => (
  <span className="user-card-status-dot" data-status={status} aria-hidden="true" />
);

const STATUS_OPTIONS: SelectOption<SelectableStatus>[] = [
  { value: "online", label: "Online", icon: <StatusDot status="online" /> },
  { value: "idle", label: "Idle", icon: <StatusDot status="idle" /> },
  { value: "dnd", label: "Do not disturb", description: "Mutes notifications", icon: <StatusDot status="dnd" /> },
  { value: "invisible", label: "Invisible", description: "You appear offline", icon: <StatusDot status="invisible" /> },
];

const joinedLabel = (joinedAt: string) =>
  `Joined ${new Date(joinedAt).toLocaleDateString("en-US", { month: "short", year: "numeric" })}`;

const ROLE_LABELS: Partial<Record<MemberWithUser["role"], string>> = { owner: "Owner", admin: "Admin" };

/** Your own status, switchable from your card. */
function StatusPicker({ status }: { status: PresenceStatus }) {
  const setMyStatus = useChatStore((s) => s.setMyStatus);
  return (
    <Select
      aria-label="Status"
      size="sm"
      width="auto"
      value={status === "offline" ? "invisible" : status}
      onChange={setMyStatus}
      options={STATUS_OPTIONS}
    />
  );
}

/**
 * A member's profile: who they are, their status, what they're doing, and a way to message them.
 * Content for a Popover (`flush`); for yourself it switches your status instead.
 */
export const UserCard = memo(function UserCard({ member, activity, isOnline, status, voiceRoom, onDM, onEditProfile, isSelf }: {
  member: MemberWithUser;
  activity?: ActivityInfo;
  isOnline: boolean;
  status?: PresenceStatus;
  /** The room they're talking in, if any. */
  voiceRoom?: string | null;
  onDM: () => void;
  onEditProfile?: () => void;
  isSelf: boolean;
}) {
  const banner = bannerBackground(member.bannerCss);
  const effectiveStatus = status ?? (isOnline ? "online" : "offline");
  // Only you see that you're invisible; everyone else sees you offline.
  const shownStatus: PresenceStatus = effectiveStatus === "invisible" && !isSelf ? "offline" : effectiveStatus;
  const role = ROLE_LABELS[member.role];

  return (
    <div className="user-card" data-banner={banner ? "" : undefined}>
      {banner && <div className="user-card-banner" style={{ background: banner }} />}

      <div className="user-card-head">
        <Avatar name={member.username} src={member.image} size={56} status={shownStatus === "offline" ? null : shownStatus} decorative />
        <div className="user-card-name">
          <span className="user-card-username">{member.username}</span>
          {role && <Badge>{role}</Badge>}
        </div>
        <div className="user-card-meta">
          {isSelf ? (
            <StatusPicker status={effectiveStatus} />
          ) : (
            <span className="user-card-status">
              <StatusDot status={shownStatus} />
              {STATUS_LABELS[shownStatus]}
            </span>
          )}
          <span className="user-card-joined">{joinedLabel(member.joinedAt)}</span>
        </div>
      </div>

      {(voiceRoom || activity) && (
        <div className="user-card-section">
          {voiceRoom && (
            <div className="user-card-voice">
              <AudioLines aria-hidden="true" />
              <span>In <strong>{voiceRoom}</strong></span>
            </div>
          )}
          {activity && (
            <div className="user-card-activity">
              {activity.activityType === "listening" && activity.albumArt && (
                <img src={activity.albumArt} alt="" className="user-card-album-art" crossOrigin="anonymous" />
              )}
              <div className="user-card-activity-info">
                <span className="user-card-activity-label type-2xs">
                  {activity.activityType === "listening" ? "Listening" : "Playing"}
                </span>
                <span className="user-card-activity-name">{activity.name}</span>
                {activity.activityType === "listening" && activity.artist && (
                  <span className="user-card-activity-artist">{activity.artist}</span>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      <div className="user-card-actions">
        {isSelf ? (
          <div className="user-card-actions-pair">
            <Button size="sm" variant="secondary" fullWidth icon={<MessageSquare />} onClick={onDM}>Message yourself</Button>
            {onEditProfile && <Button size="sm" variant="secondary" fullWidth icon={<UserPen />} onClick={onEditProfile}>Edit profile</Button>}
          </div>
        ) : (
          <Button size="sm" variant="secondary" fullWidth icon={<MessageSquare />} onClick={onDM}>Message</Button>
        )}
      </div>
    </div>
  );
});
