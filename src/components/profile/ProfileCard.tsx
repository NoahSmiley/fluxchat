import { memo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { AudioLines, Ellipsis, MessageSquare, UserPen } from "lucide-react";
import type { ActivityInfo, MemberRole, MemberWithUser, PresenceStatus } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { bannerUrl } from "@/lib/banner.js";
import { isAdminRole, outranks } from "@/lib/memberRules.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useDMStore } from "@/stores/dm/index.js";
import { useUIStore } from "@/stores/ui.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { Avatar, Badge, Button, DropdownMenu, IconButton, Select, type MenuEntry, type SelectOption } from "@/components/ui/index.js";
import { useVoiceRooms } from "@/components/sidebar/voicePresence.js";
import type { ProfileScope } from "./cardStore.js";
import "./profile-card.css";

export const STATUS_LABELS: Record<PresenceStatus, string> = {
  online: "Online",
  idle: "Idle",
  dnd: "Do not disturb",
  invisible: "Invisible",
  offline: "Offline",
};

type SelectableStatus = Exclude<PresenceStatus, "offline">;

const StatusDot = ({ status }: { status: PresenceStatus }) => (
  <span className="profile-card-status-dot" data-status={status} aria-hidden="true" />
);

const STATUS_OPTIONS: SelectOption<SelectableStatus>[] = [
  { value: "online", label: "Online", icon: <StatusDot status="online" /> },
  { value: "idle", label: "Idle", icon: <StatusDot status="idle" /> },
  { value: "dnd", label: "Do not disturb", description: "Mutes notifications", icon: <StatusDot status="dnd" /> },
  { value: "invisible", label: "Invisible", description: "You appear offline", icon: <StatusDot status="invisible" /> },
];

const ROLE_LABELS: Partial<Record<MemberRole, string>> = { owner: "Owner", admin: "Admin" };

const memberSince = (joinedAt: string) =>
  new Date(joinedAt).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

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

/** Whom a card is about: the server's member, or (in a DM, or after they left) what the app knows of the account. */
interface Person {
  userId: string;
  username: string;
  image: string | null;
  bannerCss: string | null;
  /** In the server, with their nickname, role and join date there. */
  member: MemberWithUser | null;
}

function usePerson(userId: string): Person | null {
  const member = useChatStore((s) => s.members.find((m) => m.userId === userId) ?? null);
  const self = useAuthStore((s) => (s.user?.id === userId ? s.user : null));
  const dmUser = useDMStore((s) => s.dmChannels.find((d) => d.otherUser.id === userId)?.otherUser ?? null);
  if (member) return { userId, username: member.username, image: member.image, bannerCss: member.bannerCss, member };
  if (self) return { userId, username: self.username, image: self.image ?? null, bannerCss: self.bannerCss ?? null, member: null };
  if (dmUser) return { userId, username: dmUser.username, image: dmUser.image, bannerCss: null, member: null };
  return null;
}

/** What someone is doing: the room they're talking in (and whether they're sharing their screen there), and their game or song. */
function Doing({ room, streaming, activity }: { room: string | null; streaming: boolean; activity: ActivityInfo | undefined }) {
  if (!room && !activity) return null;
  return (
    <div className="profile-card-section">
      {room && (
        <div className="profile-card-voice">
          <AudioLines aria-hidden="true" />
          <span className="profile-card-voice-text">In <strong>{room}</strong></span>
          {streaming && <Badge tone="accent" variant="solid">Live</Badge>}
        </div>
      )}
      {activity && (
        <div className="profile-card-activity">
          {activity.activityType === "listening" && activity.albumArt && (
            <img src={activity.albumArt} alt="" className="profile-card-album-art" crossOrigin="anonymous" />
          )}
          <div className="profile-card-activity-info">
            <span className="profile-card-activity-label type-2xs">
              {activity.activityType === "listening" ? "Listening" : "Playing"}
            </span>
            <span className="profile-card-activity-name">{activity.name}</span>
            {activity.activityType === "listening" && activity.artist && (
              <span className="profile-card-activity-artist">{activity.artist}</span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export interface ProfileCardActions {
  /** Close the card (an action took you elsewhere). */
  onClose: () => void;
  /** Change this member's nickname (yours, or as an admin theirs). */
  onNickname: (member: MemberWithUser) => void;
  /** Remove them from the server, after asking. */
  onRemove: (member: MemberWithUser) => void;
}

/**
 * What an admin may do to someone from their card, by the server's rules: their nickname, make or
 * unmake them an admin, server mute and deafen while they're in a call, and remove them, last and
 * in the danger color. Your own card offers your nickname.
 */
function useMenu(person: Person, scope: ProfileScope, actions: ProfileCardActions, setError: (e: string | null) => void): MenuEntry[] {
  const selfId = useAuthStore((s) => s.user?.id);
  const member = person.member;
  const myRole = useChatStore((s) => (member ? s.servers.find((sv) => sv.id === member.serverId)?.role : undefined));
  const flags = useVoiceStore((s) => {
    for (const people of Object.values(s.channelParticipants)) {
      const found = people.find((p) => p.userId === person.userId);
      if (found) return found;
    }
    return null;
  });
  if (scope !== "server" || !member) return [];
  const own = member.userId === selfId;
  const manage = !own && outranks(myRole, member.role);
  const fail = (what: string) => (err: unknown) => setError(err instanceof Error ? err.message : what);

  const entries: MenuEntry[] = [];
  if (own || manage) entries.push({ label: "Change nickname", onClick: () => actions.onNickname(member) });
  if (!own && isAdminRole(myRole) && member.role !== "owner") {
    const promote = member.role === "member";
    entries.push({
      label: promote ? "Make admin" : "Remove admin",
      onClick: () => void api.updateMemberRole(member.userId, promote ? "admin" : "member").catch(fail("Couldn't change their role")),
    });
  }
  if (manage && flags) {
    const moderate = (moderation: { muted: boolean; deafened: boolean }) =>
      void api.setVoiceModeration(member.serverId, member.userId, moderation).catch(fail("Couldn't change that"));
    entries.push(
      { type: "separator" },
      { label: "Server mute", checked: !!flags.serverMuted, onClick: () => moderate({ muted: !flags.serverMuted, deafened: !!flags.serverDeafened }) },
      { label: "Server deafen", checked: !!flags.serverDeafened, onClick: () => moderate({ muted: !!flags.serverMuted, deafened: !flags.serverDeafened }) },
    );
  }
  if (manage) entries.push({ type: "separator" }, { label: "Remove from server", danger: true, onClick: () => actions.onRemove(member) });
  return entries;
}

/**
 * Someone's profile, as Discord's card: their header across the top, a large avatar over its
 * lower edge with their status, their name (in a server, the nickname they go by there, the
 * username under it) and role, their status, what they're doing (the room they're in, a stream, a
 * game or song), since when they've been a member, and what you can do: Message them (Edit
 * profile on your own), with an admin's actions behind More. `preview` is your own as settings
 * shows it: no actions.
 */
export const ProfileCard = memo(function ProfileCard({ userId, scope, preview = false, actions }: {
  userId: string;
  scope: ProfileScope;
  preview?: boolean;
  actions?: ProfileCardActions;
}) {
  const person = usePerson(userId);
  const selfId = useAuthStore((s) => s.user?.id);
  const { status, online, activity } = useChatStore(useShallow((s) => ({
    status: s.userStatuses[userId], online: s.onlineUsers.has(userId), activity: s.userActivities[userId],
  })));
  const room = useVoiceRooms().get(userId)?.name ?? null;
  const streaming = useVoiceStore((s) => s.screenSharers.some((sharer) => sharer.participantId === userId));
  const [error, setError] = useState<string | null>(null);
  const menu = useMenu(person ?? { userId, username: "", image: null, bannerCss: null, member: null }, scope, actions ?? NO_ACTIONS, setError);
  if (!person) return null;

  const isSelf = userId === selfId;
  const inServer = scope === "server" ? person.member : null;
  const nickname = inServer?.nickname || null;
  const name = nickname ?? person.username;
  const banner = bannerUrl(person.bannerCss);
  const effective: PresenceStatus = status ?? (online ? "online" : "offline");
  // Only you see that you're invisible; everyone else sees you offline.
  const shown: PresenceStatus = effective === "invisible" && !isSelf ? "offline" : effective;
  const role = inServer ? ROLE_LABELS[inServer.role] : undefined;

  const message = () => {
    actions?.onClose();
    const dms = useDMStore.getState();
    dms.showDMs();
    dms.openDM(userId);
  };
  const editProfile = () => {
    actions?.onClose();
    useUIStore.getState().openSettingsAt("profile");
  };

  return (
    <div className="profile-card" data-preview={preview || undefined}>
      <div
        className="profile-card-banner"
        style={banner ? { backgroundImage: `url("${banner}")` } : undefined}
        data-empty={!banner || undefined}
      />
      <div className="profile-card-head">
        <span className="profile-card-avatar">
          <Avatar name={name} src={person.image} size={80} status={shown === "offline" ? null : shown} decorative />
        </span>
      </div>

      <div className="profile-card-identity">
        <div className="profile-card-name-row">
          <span className="profile-card-name">{name}</span>
          {role && <Badge>{role}</Badge>}
        </div>
        {nickname && <span className="profile-card-username">{person.username}</span>}
        <div className="profile-card-status">
          {isSelf && !preview ? (
            <StatusPicker status={effective} />
          ) : (
            <span className="profile-card-status-text">
              <StatusDot status={shown} />
              {STATUS_LABELS[shown]}
            </span>
          )}
        </div>
      </div>

      <Doing room={room} streaming={streaming} activity={activity} />

      {inServer && (
        <div className="profile-card-section">
          <div className="profile-card-fact">
            <span className="profile-card-label type-2xs">Member since</span>
            <span className="profile-card-fact-value">{memberSince(inServer.joinedAt)}</span>
          </div>
        </div>
      )}

      {error && <p className="profile-card-error" role="alert">{error}</p>}

      {!preview && actions && (
        <div className="profile-card-actions" data-self={isSelf || undefined}>
          {isSelf ? (
            <>
              {/* Your notes to yourself (docs/E2EE.md, "Notes to yourself"). */}
              <Button size="sm" variant="secondary" fullWidth icon={<MessageSquare />} onClick={message}>Message yourself</Button>
              <Button size="sm" variant="secondary" fullWidth icon={<UserPen />} onClick={editProfile}>Edit profile</Button>
            </>
          ) : (
            <Button size="sm" variant="secondary" fullWidth icon={<MessageSquare />} onClick={message}>Message</Button>
          )}
          {menu.length > 0 && (
            <DropdownMenu
              align="end"
              aria-label={`${name}'s options`}
              items={menu}
              trigger={<IconButton label="More" icon={<Ellipsis />} size="sm" variant="secondary" />}
            />
          )}
        </div>
      )}
    </div>
  );
});

const NO_ACTIONS: ProfileCardActions = { onClose: () => {}, onNickname: () => {}, onRemove: () => {} };
