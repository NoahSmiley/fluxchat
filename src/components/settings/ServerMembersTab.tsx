import { useState } from "react";
import { useShallow } from "zustand/react/shallow";
import type { MemberRole, MemberWithUser, ServerWithRole } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { outranks } from "@/lib/memberRules.js";
import { displayName } from "@/lib/names.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { Avatar, Button } from "@/components/ui/index.js";
import { profileTrigger } from "@/components/profile/cardStore.js";
import { NicknameDialog, type NicknameTarget } from "@/components/modals/NicknameDialog.js";
import { RemoveMemberDialog, type RemoveTarget } from "@/components/modals/RemoveMemberDialog.js";
import { AccountCodeDialog, type AccountCodeTarget } from "@/components/modals/AccountCodeDialog.js";
import { InvitesSection } from "./InvitesSection.js";
import { SettingsSection } from "./SettingsSection.js";

const ROLE_ORDER: Record<MemberRole, number> = { owner: 0, admin: 1, member: 2 };
const ROLE_LABELS: Record<MemberRole, string> = { owner: "Owner", admin: "Admin", member: "Member" };

async function toggleAdmin(userId: string, role: MemberRole) {
  try {
    await api.updateMemberRole(userId, role === "admin" ? "member" : "admin");
  } catch (err) {
    alert(err instanceof Error ? err.message : "Failed to update role");
  }
}

/**
 * Everyone on the server with their role as text, by the name the server shows (a nickname, with
 * the username after it). What you may do to someone (Nickname, Reset password, Promote or Demote, Remove) shows on
 * the row you point at or tab to, the way channel rows show their gear, instead of buttons on every
 * row. The owner can remove anyone else, or reset their password; admins can do both to members. Anyone changes their own
 * nickname, admins those of the people they could remove. A face opens that person's card.
 * Admins see the invites first.
 */
export function ServerMembersTab({ server }: { server: ServerWithRole }) {
  const selfId = useAuthStore((s) => s.user?.id);
  const members = useChatStore(useShallow((s) => s.members.filter((m) => m.serverId === server.id)));
  const sorted = [...members].sort((a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role] || displayName(a).localeCompare(displayName(b)));
  const isAdmin = server.role === "owner" || server.role === "admin";
  const canRemove = (m: MemberWithUser) => m.userId !== selfId && outranks(server.role, m.role);
  const canRename = (m: MemberWithUser) => m.userId === selfId || outranks(server.role, m.role);
  const [removing, setRemoving] = useState<RemoveTarget | null>(null);
  const [renaming, setRenaming] = useState<NicknameTarget | null>(null);

  const [resetting, setResetting] = useState<AccountCodeTarget | null>(null);
  // Someone joined, or a password code was made: the list of codes has changed.
  const [codesMade, setCodesMade] = useState(0);

  return (
    <>
      {isAdmin && <InvitesSection serverId={server.id} version={members.length + codesMade} />}
      <SettingsSection label={`${members.length} ${members.length === 1 ? "member" : "members"}`}>
        {sorted.map((m) => (
          <div key={m.userId} className="settings-row member-row">
            <div className="member-row-who">
              <button
                type="button"
                className="profile-trigger"
                aria-label={`${displayName(m)}'s profile`}
                {...profileTrigger(m.userId, "server", { side: "right", align: "center" })}
              >
                <Avatar name={displayName(m)} src={m.image} size={32} decorative />
              </button>
              <span className="settings-row-label member-row-name">
                {displayName(m)}
                {m.nickname && <span className="member-row-username">{m.username}</span>}
                {m.userId === selfId && <span className="member-row-you"> (you)</span>}
              </span>
            </div>
            <div className="member-row-end">
              {canRename(m) && (
                <Button size="sm" className="member-row-action" onClick={() => setRenaming(m)}>
                  Nickname
                </Button>
              )}
              {canRemove(m) && (
                <Button
                  size="sm"
                  className="member-row-action"
                  onClick={() => setResetting({ kind: "reset", serverId: server.id, userId: m.userId, name: displayName(m) })}
                >
                  Reset password
                </Button>
              )}
              {isAdmin && m.role !== "owner" && m.userId !== selfId && (
                <Button size="sm" className="member-row-action" onClick={() => toggleAdmin(m.userId, m.role)}>
                  {m.role === "admin" ? "Demote" : "Promote"}
                </Button>
              )}
              {canRemove(m) && (
                <Button
                  size="sm"
                  variant="danger"
                  className="member-row-action"
                  onClick={() => setRemoving({ serverId: server.id, userId: m.userId, name: displayName(m) })}
                >
                  Remove
                </Button>
              )}
              <span className="member-row-role">{ROLE_LABELS[m.role]}</span>
            </div>
          </div>
        ))}
        <p className="settings-footnote">
          The owner can demote any admin, and remove anyone or reset their password. Admins can promote and remove members and reset their passwords, and can demote an admin within 72 hours of that admin&rsquo;s promotion. Everyone sets their own nickname; admins can set those of the people they can remove.
        </p>

        <NicknameDialog target={renaming} onClose={() => setRenaming(null)} />
        <RemoveMemberDialog target={removing} onClose={() => setRemoving(null)} />
        <AccountCodeDialog target={resetting} onClose={() => setResetting(null)} onMade={() => setCodesMade((n) => n + 1)} />
      </SettingsSection>
    </>
  );
}
